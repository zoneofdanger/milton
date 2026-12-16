// milton-voice: the API the Mac app (and any client of the person's) uses to
// upload recordings and read and change transcripts (docs/voice.md). It
// accepts what MCP accepts, checked the same way: a sign-in token for MCP's
// resource, its native binding read live in the account statement, or a
// connection key. milton:read (a read key) reads; milton:write (a read_write
// key) also changes.
import { Hono, type Context } from "hono";
import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FlacError, parseFlac } from "@milton/voice/flac";
import { ByokError, sealKey, type KmsClient } from "@milton/voice/crypto/byok";
import {
  AUDIO_RETENTIONS,
  BITS_PER_SAMPLE,
  CAPTURE_MODES,
  MAX_RECORDING_MS,
  MAX_TRACK_BYTES,
  PROVIDER_ID_PATTERN,
  SAMPLE_RATE_HZ,
  TRACK_ROLES,
  type TrackRole,
} from "@milton/voice/types";
import {
  connectionKeyAccount,
  lookupIdentityAccount,
  parseConnectionKey,
  StoreError,
} from "../store";
import {
  AuthError,
  createAccessTokenVerifier,
  type AccessTokenVerifier,
} from "../token";
import { bindingStatus, checkBinding, unavailable } from "../auth-authority";
import {
  KeyAttemptsLimited,
  keyAttemptSource,
  keyLookupGate,
} from "../handler";
import { bodyJson, boundRequest, loggedFront, rebuildRequest } from "../http";
import { database } from "../store";
import { logUnexpected } from "../error-log";
import type { VoiceApiConfig } from "./config";
import {
  audioObject,
  clearRecordingStorage,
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
  /** Cloud KMS (encrypt only); unset, provider keys cannot be added. */
  kms?: KmsClient;
  verify?: AccessTokenVerifier;
}

/** Providers a person's own speech-to-text key may be used with. None in v0:
 * transcription runs on Gemini; keys can be stored ahead of a provider. */
export const BYOK_STT_PROVIDERS: readonly string[] = [];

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

const RECORDING_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
    recording_id: z.string().regex(RECORDING_ID),
    capture_mode: z.enum(CAPTURE_MODES),
    recorded_at: z.iso.datetime({ offset: true }),
    title: line(200).optional(),
    space: line(100).optional(),
    audio_retention: z.enum(AUDIO_RETENTIONS).optional(),
    time_anchors: z
      .array(
        z.strictObject({
          track_ms: z.int().min(0).max(MAX_RECORDING_MS),
          wall_time: z.iso.datetime({ offset: true }),
        }),
      )
      .max(2_000)
      .optional(),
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
const renameInput = z.strictObject({
  display_name: line(100).nullable(),
  person_id: z.string().regex(RECORDING_ID).nullable().optional(),
});
const settingsInput = z.strictObject({
  default_audio_retention: z.enum(AUDIO_RETENTIONS).optional(),
  mcp_transcripts_enabled: z.boolean().optional(),
  byok_stt_provider: z
    .string()
    .regex(PROVIDER_ID_PATTERN)
    .nullable()
    .optional(),
  byok_stt_model: line(128).nullable().optional(),
});
const keyInput = z.strictObject({ api_key: z.string().min(1).max(4096) });

const reply = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
const refusal = (code: string, message: string, status: number) =>
  new StoreError(code, message, status);
const invalidInput = (message = "The request is malformed.") =>
  refusal("invalid_input", message, 400);
const invalidKey = () =>
  new AuthError("invalid_token", "Sign in to Milton again.", 401);

type Access = { userId: string; write: boolean };

export function createVoiceApi(config: VoiceApiConfig, deps: VoiceApiDeps) {
  const verify = deps.verify ?? createAccessTokenVerifier(config);
  const keyLookup = keyLookupGate();

  /** Who is calling, refusing unless they may `need`. */
  async function authenticate(
    request: Request,
    need: "read" | "write",
  ): Promise<Access> {
    const authorization = request.headers.get("Authorization");
    const forbidden = () =>
      new AuthError(
        "insufficient_scope",
        need === "write"
          ? "This connection can only read. Connect with Read and write to change recordings."
          : "This connection can't read Milton.",
        403,
      );
    if (authorization !== null && /^Bearer mk_/i.test(authorization)) {
      const parsed = parseConnectionKey(authorization.slice(7));
      if (!parsed) throw invalidKey();
      const key = await keyLookup(keyAttemptSource(request), async () => {
        const found = await connectionKeyAccount(config, parsed);
        return found.ok ? { ok: true as const, value: found } : found;
      });
      if (!key) throw invalidKey();
      const write = key.scope === "read_write";
      if (need === "write" && !write) throw forbidden();
      return { userId: key.auth.userId, write };
    }
    const identity = await verify(authorization);
    const scopes = identity.scope.split(" ");
    const auth = await lookupIdentityAccount(
      config,
      { provider: identity.issuer, subject: identity.subject },
      {
        value: bindingStatus(config, identity),
        admit(status) {
          checkBinding(status, identity);
          if (!scopes.includes("milton:read")) throw forbidden();
          if (need === "write" && !scopes.includes("milton:write"))
            throw forbidden();
        },
        outage: unavailable,
      },
    );
    return { userId: auth.userId, write: scopes.includes("milton:write") };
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
    (
      need: "read" | "write",
      work: (c: Context, access: Access) => Promise<Response>,
    ) =>
    async (c: Context) =>
      work(c, await authenticate(c.req.raw, need));
  const recordingId = (c: Context) => {
    const id = c.req.param("id") ?? "";
    if (!RECORDING_ID.test(id))
      throw refusal("not_found", "No such recording.", 404);
    return id;
  };
  const storeFor = (access: Access) =>
    voiceStore(database(config), access.userId);

  app.onError((error) => {
    if (error instanceof AuthError || error instanceof StoreError) {
      const headers: Record<string, string> = {};
      if (error.status === 401)
        headers["WWW-Authenticate"] = `Bearer error="invalid_token"`;
      if (error.code === "insufficient_scope")
        headers["WWW-Authenticate"] =
          `Bearer error="insufficient_scope", scope="milton:read milton:write"`;
      if (error instanceof KeyAttemptsLimited)
        headers["Retry-After"] = String(error.retryAfter);
      if (error.code === "server_busy") headers["Retry-After"] = "1";
      return reply(
        {
          error: error.code,
          message: error.message,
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
    route("write", async (c, access) => {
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
        time_anchors: input.time_anchors,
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

  /** Queues a stage version and records that it was queued. A failure is
   * logged, never answered: the reaper requeues a version whose enqueue is
   * not on record (store.ts, STALLED). */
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
      await storeFor(access).markEnqueued(id, stageVersion);
    } catch (error) {
      logUnexpected("voice_enqueue", error);
    }
  }

  /** Ends sessions no row will track, best effort: a session left open
   * can only write its staging object, which expires in a day and which
   * finalize reads only at the generation it checked. */
  async function endSessions(sessions: UploadSession[]) {
    for (const uri of sessionUris(sessions))
      await deps.gcs
        .abortUploadSession(uri)
        .catch((error) => logUnexpected("voice_abort_session", error));
  }

  app.post(
    "/v1/recordings/:id/finalize",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const store = storeFor(access);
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
          const head = await deps.gcs.head(s.object);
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
        if (gone)
          for (const object of copied)
            await deps.gcs.deleteObject(object).catch(() => {});
        throw error;
      }
      if (result.queued)
        await enqueue(access, "transcribe", id, result.stage_version);
      if (tracks)
        for (const s of row.upload_sessions ?? [])
          await deps.gcs.deleteObject(s.object).catch(() => {});
      return reply({
        recording_id: id,
        status: result.status,
        remaining_seconds: result.remaining_seconds,
      });
    }),
  );

  /** Clears a removed recording's storage now: its sessions ended and
   * every object under its prefixes deleted, then marked cleared. If any
   * step fails the tombstone keeps what it owes and the reaper finishes
   * it; the removal stands either way. */
  async function clearStorage(access: Access, removed: RecordingRow) {
    try {
      if (
        await clearRecordingStorage(
          deps.gcs,
          access.userId,
          removed.id,
          sessionUris(removed.upload_sessions),
        )
      )
        await storeFor(access).markStorageCleared(removed.id);
    } catch (error) {
      logUnexpected("voice_clear_storage", error);
    }
  }

  app.post(
    "/v1/recordings/:id/cancel",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const removed = await storeFor(access).remove(id, { uploading: true });
      if (removed) await clearStorage(access, removed);
      return reply({ recording_id: id, deleted: true });
    }),
  );

  app.delete(
    "/v1/recordings/:id",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const removed = await storeFor(access).remove(id);
      if (removed) await clearStorage(access, removed);
      return reply({ recording_id: id, deleted: true });
    }),
  );

  app.get(
    "/v1/sync",
    route("read", async (c, access) => {
      const after = c.req.query("after_seq") ?? "0";
      const limit = c.req.query("limit") ?? "20";
      if (!/^\d{1,15}$/.test(after) || !/^\d{1,2}$/.test(limit))
        throw invalidInput();
      const n = Number(limit);
      if (n < 1 || n > 50) throw invalidInput("limit is 1 to 50.");
      return reply(
        await storeFor(access).sync(Number(after), n, {
          readOnly: !access.write,
        }),
      );
    }),
  );

  app.get(
    "/v1/recordings/:id",
    route("read", async (c, access) =>
      reply(
        await storeFor(access).detail(recordingId(c), {
          readOnly: !access.write,
        }),
      ),
    ),
  );

  app.patch(
    "/v1/recordings/:id/speakers/:speakerId",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const speakerId = c.req.param("speakerId") ?? "";
      if (!RECORDING_ID.test(speakerId))
        throw refusal("not_found", "No such speaker.", 404);
      const change = await body(c.req.raw, renameInput);
      return reply(await storeFor(access).renameSpeaker(id, speakerId, change));
    }),
  );

  // The person's Retry of a failed or paused recording.
  app.post(
    "/v1/recordings/:id/retry",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const result = await storeFor(access).retry(id);
      if (result.queued)
        await enqueue(access, "transcribe", id, result.stage_version);
      return reply({ status: result.status });
    }),
  );

  app.post(
    "/v1/recordings/:id/resummarize",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const { stage_version } = await storeFor(access).resummarize(id);
      await enqueue(access, "summarize", id, stage_version);
      return reply({ recording_id: id, status: "summarizing" }, 202);
    }),
  );

  /** Settings with who is asking: the account (the Mac app's owner of its
   * local recordings, whichever credential signed in) and whether this
   * credential may change recordings. */
  const settingsReply = (access: Access, settings: object) =>
    reply({ account_id: access.userId, can_write: access.write, ...settings });
  app.get(
    "/v1/settings",
    route("read", async (_c, access) =>
      settingsReply(access, await storeFor(access).settings()),
    ),
  );
  app.patch(
    "/v1/settings",
    route("write", async (c, access) => {
      const change = await body(c.req.raw, settingsInput);
      if (
        change.byok_stt_provider &&
        !BYOK_STT_PROVIDERS.includes(change.byok_stt_provider)
      )
        throw refusal(
          "byok_provider_unsupported",
          "Transcription with that provider is not available yet.",
          422,
        );
      return settingsReply(
        access,
        await storeFor(access).updateSettings(change),
      );
    }),
  );

  app.get(
    "/v1/byok-keys",
    route("read", async (_c, access) =>
      reply({ keys: await storeFor(access).byokKeys() }),
    ),
  );
  const providerParam = (c: Context) => {
    const provider = c.req.param("provider") ?? "";
    if (!PROVIDER_ID_PATTERN.test(provider)) throw invalidInput();
    return provider;
  };
  app.put(
    "/v1/byok-keys/:provider",
    route("write", async (c, access) => {
      const provider = providerParam(c);
      const { api_key } = await body(c.req.raw, keyInput);
      const kms = deps.kms;
      if (!kms)
        throw refusal(
          "byok_unavailable",
          "Provider keys can't be stored yet.",
          503,
        );
      try {
        const saved = await storeFor(access).saveByokKey(
          provider,
          (keyVersion) =>
            sealKey(
              kms,
              { userId: access.userId, provider, keyVersion },
              api_key,
            ),
        );
        return reply(saved, 201);
      } catch (error) {
        if (error instanceof ByokError && error.code === "invalid_key")
          throw refusal(
            "invalid_key",
            "That doesn't look like a provider key.",
            422,
          );
        throw error;
      }
    }),
  );
  app.delete(
    "/v1/byok-keys/:provider",
    route("write", async (c, access) => {
      const provider = providerParam(c);
      const revoked = await storeFor(access).revokeByokKey(provider);
      if (!revoked) throw refusal("not_found", "No such key.", 404);
      return reply({ provider, revoked: true });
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
