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
  CAPTURE_MODES,
  MAX_RECORDING_MS,
  MAX_TRACK_BYTES,
  PROVIDER_ID_PATTERN,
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
  recordingPrefixes,
  stagingObject,
  type GcsClient,
} from "./gcs";
import type { TaskQueue } from "./tasks";
import { voiceStore, type AudioTrack, type UploadSession } from "./store";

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

  async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
    const bounded = await boundRequest(request, BODY_BYTES);
    if (bounded instanceof Response)
      throw refusal("request_too_large", "The request is too large.", 413);
    const parsed = schema.safeParse(bodyJson(await bounded.arrayBuffer()));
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
        sessions = [];
        for (const track of declared)
          sessions.push({
            ...track,
            session_uri: await deps.gcs.createUploadSession(track.object, {
              size: track.bytes,
              crc32c: track.crc32c,
            }),
          });
        try {
          await store.saveUploadSessions(recording.id, sessions);
        } catch (error) {
          // Never hand out a session the account (now deleting) can't track.
          for (const s of sessions)
            await deps.gcs.abortUploadSession(s.session_uri!).catch(() => {});
          throw error;
        }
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

  app.post(
    "/v1/recordings/:id/finalize",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const store = storeFor(access);
      const row = await store.recording(id);
      if (!row || row.deleted_at)
        throw refusal("not_found", "No such recording.", 404);
      let tracks: AudioTrack[] | null = null;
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
          let durationMs: number;
          try {
            durationMs = parseFlac(
              await deps.gcs.readRange(s.object, 0, HEADER_BYTES),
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
          tracks.push({
            role: s.role as TrackRole,
            object: audioObject(access.userId, id, s.role as TrackRole),
            bytes: head.size,
            duration_ms: durationMs,
          });
        }
        // Kept audio leaves staging, whose objects expire after a day.
        for (const s of sessions)
          await deps.gcs.copy(s.object, audioObject(access.userId, id, s.role));
      }
      const result = await store.finalize(id, tracks);
      if (result.queued)
        await deps.tasks
          .enqueue("transcribe", {
            user_id: access.userId,
            recording_id: id,
            stage_version: result.stage_version,
          })
          // The reaper requeues a stage that was never leased.
          .catch((error) => logUnexpected("voice_enqueue", error));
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

  /** Deletes a removed recording's storage, best effort: what remains
   * expires (staging, stt-raw) or the reaper and account purge sweep. */
  async function clearStorage(
    userId: string,
    removed: { id: string; upload_sessions: UploadSession[] | null },
  ) {
    for (const s of removed.upload_sessions ?? [])
      if (s.session_uri)
        await deps.gcs.abortUploadSession(s.session_uri).catch(() => {});
    for (const prefix of recordingPrefixes(userId, removed.id))
      await deps.gcs.deletePrefix(prefix).catch(() => {});
  }

  app.post(
    "/v1/recordings/:id/cancel",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const removed = await storeFor(access).remove(id, { uploading: true });
      if (removed) await clearStorage(access.userId, removed);
      return reply({ recording_id: id, deleted: true });
    }),
  );

  app.delete(
    "/v1/recordings/:id",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const removed = await storeFor(access).remove(id);
      if (removed) await clearStorage(access.userId, removed);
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
      return reply(await storeFor(access).sync(Number(after), n));
    }),
  );

  app.get(
    "/v1/recordings/:id",
    route("read", async (c, access) =>
      reply(await storeFor(access).detail(recordingId(c))),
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

  app.post(
    "/v1/recordings/:id/resummarize",
    route("write", async (c, access) => {
      const id = recordingId(c);
      const { stage_version } = await storeFor(access).resummarize(id);
      await deps.tasks
        .enqueue("summarize", {
          user_id: access.userId,
          recording_id: id,
          stage_version,
        })
        .catch((error) => logUnexpected("voice_enqueue", error));
      return reply({ recording_id: id, status: "summarizing" }, 202);
    }),
  );

  app.get(
    "/v1/settings",
    route("read", async (_c, access) =>
      reply(await storeFor(access).settings()),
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
      return reply(await storeFor(access).updateSettings(change));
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

  return (request: Request) => app.fetch(request);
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
