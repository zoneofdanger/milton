// milton-voice: the API the Mac app uses to upload recordings and read and
// change transcripts (docs/voice.md). It accepts only a Milton Voice token:
// one for its own resource holding milton:voice, which auth issues only to an
// app on the person's computer after its own consent screen, its native
// binding read live in the account statement as MCP reads its own. No AI's
// token or connection key reaches it.
import { Hono, type Context } from "hono";
import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FlacError, parseFlac } from "@milton/voice/flac";
import {
  AUDIO_RETENTIONS,
  BITS_PER_SAMPLE,
  CAPTURE_MODES,
  MAX_RECORDING_MS,
  MAX_TRACK_BYTES,
  SAMPLE_RATE_HZ,
  TRACK_ROLES,
  UUID,
  type TrackRole,
} from "@milton/voice/types";
import { lookupIdentityAccount, StoreError } from "../store";
import {
  AuthError,
  createAccessTokenVerifier,
  voiceScopes,
  type AccessTokenVerifier,
} from "../token";
import { bindingStatus, checkBinding, unavailable } from "../auth-authority";
import { bodyJson, boundRequest, loggedFront, rebuildRequest } from "../http";
import { database } from "../store";
import { logUnexpected } from "../error-log";
import { API_REQUEST_TIMEOUT_MS, type VoiceApiConfig } from "./config";
import {
  audioObject,
  clearRecordingStorage,
  stoppedByBudget,
  stagingObject,
  type GcsClient,
} from "./gcs";
import type { Stage, TaskQueue } from "./tasks";
import {
  sessionUris,
  voiceStore,
  type AudioTrack,
  type RecordingRow,
  type UploadSession,
} from "./store";

export interface VoiceApiDeps {
  gcs: GcsClient;
  tasks: TaskQueue;
  verify?: AccessTokenVerifier;
  /** CLEANUP_TIMEOUT_MS, shortened by tests. */
  cleanupTimeoutMs?: number;
}

/** How long the storage clean-up after a request's commit may hold its
 * answer (a removal's clear, finalize's deletes of its staged copies). It is
 * best effort: the reaper clears a tombstone's storage again, and staging/'s
 * one-day rule or the orphan sweep takes a staged copy left behind. Unbounded,
 * one stalled call would wait GCS_CALL_TIMEOUT_MS (60 s), as long as the
 * request's own timeout and the Mac's, which would then show a committed
 * change as failed. A healthy clear of a recording's few objects takes well
 * under a second. */
export const CLEANUP_TIMEOUT_MS = 5_000;

/** How much of an upload finalize reads to check its FLAC header. */
export const HEADER_BYTES = 65_536;
/** The most bytes a track as long as its header says can take: its metadata,
 * which must fit in the HEADER_BYTES finalize reads (parseFlac needs a frame
 * after it there), plus 16 kHz mono 16-bit PCM (32,000 bytes a second) times
 * 1.05 for frame headers, the margin MAX_TRACK_BYTES uses (verbatim frames
 * add under 1%; an encoder never stores more than verbatim). A 1 s header on
 * a 484 MB file is refused instead of reserving 1 s and failing in decode. */
export const maxTrackBytes = (durationMs: number) =>
  HEADER_BYTES +
  Math.ceil(
    ((durationMs * SAMPLE_RATE_HZ * (BITS_PER_SAMPLE / 8)) / 1000) * 1.05,
  );
const BODY_BYTES = 65_536;

/** One line of text: trimmed, no control or bidirectional characters. */
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (v) =>
        v.isWellFormed() &&
        !/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u.test(v),
    );
const createInput = z
  .strictObject({
    recording_id: z.string().regex(UUID),
    capture_mode: z.enum(CAPTURE_MODES),
    recorded_at: z.iso.datetime({ offset: true }),
    title: line(200).optional(),
    space: line(100).optional(),
    audio_retention: z.enum(AUDIO_RETENTIONS).optional(),
    tracks: z
      .array(
        z.strictObject({
          role: z.enum(TRACK_ROLES),
          bytes: z.int().min(44).max(MAX_TRACK_BYTES),
          crc32c: z
            .string()
            .regex(/^[A-Za-z0-9+/]{6}==$/)
            .optional(),
        }),
      )
      .min(1)
      .max(2),
  })
  .refine(
    (v) => {
      const roles = v.tracks.map((t) => t.role).sort();
      return v.capture_mode === "dual_track"
        ? roles.join() === "mic,system"
        : roles.join() === "mic";
    },
    { message: "dual_track sends mic and system; mic_only sends mic" },
  );
const renameInput = z.strictObject({ display_name: line(100).nullable() });
const settingsInput = z.strictObject({
  default_audio_retention: z.enum(AUDIO_RETENTIONS).optional(),
  mcp_transcripts_enabled: z.boolean().optional(),
});

const reply = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
const refusal = (code: string, message: string, status: number) =>
  new StoreError(code, message, status);
const invalidInput = (message = "The request is malformed.") =>
  refusal("invalid_input", message, 400);

type Access = { userId: string };

/** The voice API's token check: signed by auth for this resource, every
 * scope a voice one. */
export function voiceTokenVerifier(
  config: Pick<VoiceApiConfig, "issuer" | "resource">,
  fetchKeys?: Parameters<typeof createAccessTokenVerifier>[1],
) {
  return createAccessTokenVerifier(
    { issuer: config.issuer, resource: config.resource, scopes: voiceScopes },
    fetchKeys,
  );
}

export function createVoiceApi(config: VoiceApiConfig, deps: VoiceApiDeps) {
  const verify = deps.verify ?? voiceTokenVerifier(config);
  /** One deadline for all of a request's post-commit clean-up. */
  const cleanupSignal = () =>
    AbortSignal.timeout(deps.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS);

  /** Whose account is calling. Only a voice token for this resource whose
   * every scope is a voice one passes the verifier (401 otherwise, a
   * connection key included); it must hold milton:voice, and its approval
   * must be live, so a disconnect or a security change ends it at once. */
  async function authenticate(request: Request): Promise<Access> {
    const identity = await verify(request.headers.get("Authorization"));
    const auth = await lookupIdentityAccount(
      config,
      { provider: identity.issuer, subject: identity.subject },
      {
        value: bindingStatus(config, identity),
        admit(status) {
          checkBinding(status, identity);
          if (!identity.scope.split(" ").includes("milton:voice"))
            throw new AuthError(
              "insufficient_scope",
              "Sign in to Milton Voice again.",
              403,
            );
        },
        outage: unavailable,
      },
    );
    return { userId: auth.userId };
  }

  /** A route's JSON body. The front below already read it, bounded to
   * BODY_BYTES, before authentication, so it is read once. */
  async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(bodyJson(await request.arrayBuffer()));
    if (!parsed.success) throw invalidInput();
    return parsed.data;
  }

  const app = new Hono();
  const route =
    (work: (c: Context, access: Access) => Promise<Response>) =>
    async (c: Context) =>
      work(c, await authenticate(c.req.raw));
  const recordingId = (c: Context) => {
    const id = c.req.param("id") ?? "";
    if (!UUID.test(id)) throw refusal("not_found", "No such recording.", 404);
    return id;
  };
  const storeFor = (access: Access) =>
    voiceStore(database(config), access.userId);

  app.onError((error, c) => {
    if (error instanceof AuthError || error instanceof StoreError) {
      const headers: Record<string, string> = {};
      // The shared refusals' wording is for an AI; here the Mac app signs
      // in again. A request with no credential gets a bare challenge, with
      // no error (RFC 6750 section 3.1), as MCP's does, and its body says
      // `unauthorized` rather than a token error.
      const signIn = error instanceof AuthError && error.status === 401;
      const bare =
        error.status === 401 && c.req.header("Authorization") === undefined;
      if (error.status === 401)
        headers["WWW-Authenticate"] = bare
          ? `Bearer scope="milton:voice"`
          : `Bearer error="invalid_token", scope="milton:voice"`;
      if (error.code === "insufficient_scope")
        headers["WWW-Authenticate"] =
          `Bearer error="insufficient_scope", scope="milton:voice"`;
      return reply(
        {
          error: bare ? "unauthorized" : error.code,
          message: signIn ? "Sign in to Milton Voice again." : error.message,
          ...(error instanceof StoreError ? error.details : {}),
        },
        error.status,
        headers,
      );
    }
    logUnexpected("voice_api", error);
    return reply(
      {
        error: "server_unavailable",
        message: "Milton is unavailable. Try again.",
      },
      503,
    );
  });

  app.get("/health", () => reply({ ok: true }));

  app.post(
    "/v1/recordings",
    route(async (c, access) => {
      const input = await body(c.req.raw, createInput);
      const store = storeFor(access);
      const declared: UploadSession[] = input.tracks.map((t) => ({
        role: t.role,
        object: stagingObject(access.userId, input.recording_id, t.role),
        bytes: t.bytes,
        ...(t.crc32c ? { crc32c: t.crc32c } : {}),
      }));
      const { recording, quota } = await store.createRecording({
        id: input.recording_id,
        capture_mode: input.capture_mode,
        recorded_at: new Date(input.recorded_at),
        title: input.title,
        space: input.space,
        audio_retention: input.audio_retention,
        tracks: declared,
      });
      // A retry reuses the sessions made before; otherwise one per track,
      // made outside any transaction (a network call).
      let sessions = recording.upload_sessions?.every((s) => s.session_uri)
        ? recording.upload_sessions
        : null;
      if (!sessions) {
        const made: UploadSession[] = [];
        let saved: { sessions: UploadSession[]; won: boolean };
        try {
          for (const track of declared)
            made.push({
              ...track,
              session_uri: await deps.gcs.createUploadSession(track.object, {
                size: track.bytes,
                crc32c: track.crc32c,
              }),
            });
          saved = await store.saveUploadSessions(recording.id, made);
        } catch (error) {
          // Never leave open a session no row tracks: one made before a
          // later track failed, or for a recording gone or moved on.
          await endSessions(made);
          throw error;
        }
        // A concurrent retry recorded its sessions first: those are the
        // recording's, and these are ended.
        if (!saved.won) await endSessions(made);
        sessions = saved.sessions;
      }
      return reply(
        {
          recording_id: recording.id,
          upload_sessions: sessions.map((s) => ({
            role: s.role,
            upload_url: s.session_uri,
            bytes: s.bytes,
          })),
          remaining_seconds: quota.remaining_seconds,
        },
        201,
      );
    }),
  );

  /** Queues a stage version, recorded as due now. A failure is logged,
   * never answered: the reaper enqueues it again once overdue (store.ts,
   * DUE). */
  async function enqueue(
    access: Access,
    stage: Stage,
    id: string,
    stageVersion: number,
  ) {
    try {
      await deps.tasks.enqueue(stage, {
        user_id: access.userId,
        recording_id: id,
        stage_version: stageVersion,
      });
    } catch (error) {
      logUnexpected("voice_enqueue", error);
    }
  }

  /** Ends sessions no row will track, best effort and within the clean-up
   * deadline: a session left open can only write its staging object, which
   * expires in a day and which finalize reads only at the generation it
   * checked. */
  async function endSessions(sessions: UploadSession[]) {
    const signal = cleanupSignal();
    for (const uri of sessionUris(sessions))
      await deps.gcs.abortUploadSession(uri, { signal }).catch((error) => {
        if (!stoppedByBudget(error, signal.aborted))
          logUnexpected("voice_abort_session", error);
      });
  }

  app.post(
    "/v1/recordings/:id/finalize",
    route(async (c, access) => {
      const id = recordingId(c);
      const store = storeFor(access);
      // Every storage call below ends inside the request's own timeout, so
      // no copy into audio/ lands later than API_REQUEST_TIMEOUT_MS after
      // the account check: account deletion waits that long
      // (ACCOUNT_SETTLE_SECONDS). The server's request timeout alone would
      // not stop this handler.
      const signal = AbortSignal.timeout(API_REQUEST_TIMEOUT_MS);
      // Live, on an open account, before any storage call.
      const row = await store.finalizable(id);
      let tracks: AudioTrack[] | null = null;
      /** The generation each staged track was checked at: only those bytes
       * are copied. */
      const generations = new Map<string, string>();
      const copied: string[] = [];
      if (row.status === "uploading") {
        const sessions = row.upload_sessions;
        if (!sessions?.length)
          throw refusal(
            "upload_incomplete",
            "The upload is not complete.",
            409,
          );
        tracks = [];
        for (const s of sessions) {
          const head = await deps.gcs.head(s.object, { signal });
          if (!head)
            throw new StoreError(
              "upload_incomplete",
              "The upload is not complete.",
              409,
              {
                track: s.role,
              },
            );
          const bad = (code: string, message: string) =>
            new StoreError(code, message, 422, { track: s.role });
          if (head.size > MAX_TRACK_BYTES || head.size !== s.bytes)
            throw bad(
              "invalid_upload",
              "The uploaded track is not the size declared.",
            );
          if (s.crc32c && head.crc32c !== s.crc32c)
            throw bad(
              "invalid_upload",
              "The uploaded track's checksum does not match.",
            );
          generations.set(s.object, head.generation);
          let durationMs: number;
          try {
            durationMs = parseFlac(
              await deps.gcs.readRange(s.object, 0, HEADER_BYTES, {
                generation: head.generation,
                signal,
              }),
            ).durationMs;
          } catch (error) {
            if (error instanceof FlacError)
              throw new StoreError(
                "invalid_flac",
                "The upload is not 16 kHz mono 16-bit FLAC. Keep the recording on this Mac.",
                422,
                { track: s.role, reason: error.code },
              );
            throw error;
          }
          if (durationMs > MAX_RECORDING_MS)
            throw bad("too_long", "Recordings are at most 4 hours.");
          if (head.size > maxTrackBytes(durationMs))
            throw bad(
              "invalid_upload",
              "The uploaded track is larger than its length allows.",
            );
          tracks.push({
            role: s.role as TrackRole,
            object: audioObject(access.userId, id, s.role as TrackRole),
            bytes: head.size,
            duration_ms: durationMs,
          });
        }
        // Kept audio leaves staging, whose objects expire after a day:
        // exactly the generation checked above, never a later upload.
        for (const s of sessions) {
          const to = audioObject(access.userId, id, s.role);
          await deps.gcs.copy(s.object, to, {
            sourceGeneration: generations.get(s.object),
            signal,
          });
          copied.push(to);
        }
      }
      let result: Awaited<ReturnType<typeof store.finalize>>;
      try {
        result = await store.finalize(id, tracks);
      } catch (error) {
        // Delete copied audio/ only when the recording or account is
        // permanently gone or deleted: never on a transient error while still
        // uploading, when a concurrent finalize retry may have committed
        // against the same object. Stale uploads and orphans are reaped.
        const gone =
          (error instanceof StoreError &&
            (error.code === "account_unavailable" ||
              error.code === "not_found")) ||
          (await store
            .recording(id)
            .then((now) => !now || now.deleted_at !== null)
            .catch(() => false));
        if (gone) {
          const cleanup = cleanupSignal();
          for (const object of copied)
            await deps.gcs
              .deleteObject(object, { signal: cleanup })
              .catch(() => {});
        }
        throw error;
      }
      if (result.queued)
        await enqueue(access, "transcribe", id, result.stage_version);
      // The staged copies: one left behind expires with staging/'s one-day
      // rule, or the orphan sweep takes it.
      if (tracks) {
        const cleanup = cleanupSignal();
        for (const s of row.upload_sessions ?? [])
          await deps.gcs
            .deleteObject(s.object, { signal: cleanup })
            .catch(() => {});
      }
      return reply({
        recording_id: id,
        status: result.status,
        remaining_seconds: result.remaining_seconds,
      });
    }),
  );

  /** Clears a removed recording's storage now: its sessions ended and
   * every object under its prefixes deleted. A stage that passed its lease
   * check just before the removal may still write a window after this, so
   * the tombstone keeps what it owes until the reaper clears it again once
   * no such write can land, and only then is it confirmed
   * (RECORDING_SETTLE_SECONDS); the removal stands either way. Stopped by
   * the clean-up deadline it logs nothing: the reaper finishes it. */
  async function clearStorage(access: Access, removed: RecordingRow) {
    const signal = cleanupSignal();
    try {
      await clearRecordingStorage(
        deps.gcs,
        access.userId,
        removed.id,
        sessionUris(removed.upload_sessions),
        { signal },
      );
    } catch (error) {
      if (!stoppedByBudget(error, signal.aborted))
        logUnexpected("voice_clear_storage", error);
    }
  }

  app.post(
    "/v1/recordings/:id/cancel",
    route(async (c, access) => {
      const id = recordingId(c);
      const removed = await storeFor(access).remove(id, { uploading: true });
      if (removed) await clearStorage(access, removed);
      return reply({ recording_id: id, deleted: true });
    }),
  );

  app.delete(
    "/v1/recordings/:id",
    route(async (c, access) => {
      const id = recordingId(c);
      const removed = await storeFor(access).remove(id);
      if (removed) await clearStorage(access, removed);
      return reply({ recording_id: id, deleted: true });
    }),
  );

  app.get(
    "/v1/sync",
    route(async (c, access) => {
      const after = c.req.query("after_seq") ?? "0";
      const limit = c.req.query("limit") ?? "20";
      if (!/^\d{1,15}$/.test(after) || !/^\d{1,2}$/.test(limit))
        throw invalidInput();
      const n = Number(limit);
      if (n < 1 || n > 50) throw invalidInput("limit is 1 to 50.");
      return reply(await storeFor(access).sync(Number(after), n));
    }),
  );

  app.get(
    "/v1/recordings/:id",
    route(async (c, access) =>
      reply(await storeFor(access).detail(recordingId(c))),
    ),
  );

  app.patch(
    "/v1/recordings/:id/speakers/:speakerId",
    route(async (c, access) => {
      const id = recordingId(c);
      const speakerId = c.req.param("speakerId") ?? "";
      if (!UUID.test(speakerId))
        throw refusal("not_found", "No such speaker.", 404);
      const change = await body(c.req.raw, renameInput);
      return reply(await storeFor(access).renameSpeaker(id, speakerId, change));
    }),
  );

  // The person's Retry of a failed, paused or waiting recording.
  app.post(
    "/v1/recordings/:id/retry",
    route(async (c, access) => {
      const id = recordingId(c);
      const result = await storeFor(access).retry(id);
      if (result.queued)
        await enqueue(access, "transcribe", id, result.stage_version);
      return reply({ status: result.status });
    }),
  );

  app.post(
    "/v1/recordings/:id/resummarize",
    route(async (c, access) => {
      const id = recordingId(c);
      const { stage_version } = await storeFor(access).resummarize(id);
      await enqueue(access, "summarize", id, stage_version);
      return reply({ recording_id: id, status: "summarizing" }, 202);
    }),
  );

  /** Settings with whose account they are: the owner of the Mac app's
   * local recordings. */
  const settingsReply = (access: Access, settings: object) =>
    reply({ account_id: access.userId, ...settings });
  app.get(
    "/v1/settings",
    route(async (_c, access) =>
      settingsReply(access, await storeFor(access).settings()),
    ),
  );
  app.patch(
    "/v1/settings",
    route(async (c, access) => {
      const change = await body(c.req.raw, settingsInput);
      return settingsReply(
        access,
        await storeFor(access).updateSettings(change),
      );
    }),
  );

  app.notFound(() => reply({ error: "not_found", message: "Not found." }, 404));

  // Every body is bounded before authentication or any route reads it: too
  // large is 413, a body the client broke off is 400.
  return async (request: Request) => {
    if (request.method === "GET" || request.method === "HEAD")
      return app.fetch(request);
    const bounded = await boundRequest(request, BODY_BYTES);
    if (bounded instanceof Response) {
      await bounded.body?.cancel();
      return bounded.status === 413
        ? reply(
            {
              error: "request_too_large",
              message: "The request is too large.",
            },
            413,
          )
        : reply(
            { error: "invalid_input", message: "The request is malformed." },
            400,
          );
    }
    return app.fetch(bounded);
  };
}

/** The Cloud Run front: the canonical Host, then the configured origin. */
export function createVoiceApp(config: VoiceApiConfig, deps: VoiceApiDeps) {
  const api = createVoiceApi(config, deps);
  return loggedFront(
    async (request) => {
      const refused = hostHeaderValidationResponse(request, [
        new URL(config.origin).hostname,
      ]);
      if (refused) return refused;
      const rebuilt = rebuildRequest(request, config.origin);
      return rebuilt instanceof Response ? rebuilt : api(rebuilt);
    },
    () =>
      reply(
        {
          error: "server_unavailable",
          message: "Milton is unavailable. Try again.",
        },
        503,
      ),
  );
}
