// Settings of the two voice services, read once at startup. Any missing or
// malformed value refuses startup; none is ever logged or echoed.
import type { StoreBindings } from "../store";
import { StoreError } from "../store/errors";
import { validUrl, workerTarget } from "../config";

export interface VoiceApiConfig extends StoreBindings {
  /** The sign-in issuer whose voice tokens it accepts. */
  issuer: string;
  /** The voice resource, the only audience it accepts: its own origin with
   * no trailing slash, as auth's VOICE_RESOURCE names it, never MCP's. */
  resource: string;
  /** The voice API's own public origin, whose Host it answers. */
  origin: string;
  bucket: string;
  queue: string;
  workerUrl: string;
  workerSecret: string;
  invoker: string;
}

export interface VoiceWorkerConfig extends StoreBindings {
  bucket: string;
  queue: string;
  workerUrl: string;
  workerSecret: string;
  /** VOICE_PURGE_SECRET: the only secret /internal/voice/purge-user accepts
   * (account deletion's), never the task secret. */
  purgeSecret: string;
  /** VOICE_WORKER_SECRET_PREVIOUS, optional: the worker secret before a
   * rotation, still accepted from stages and the reaper so tasks queued
   * under it are not refused (docs/deploy/cloud.md). Never sent. */
  previousWorkerSecret?: string;
  /** VOICE_PURGE_SECRET_PREVIOUS, optional: the purge secret before a
   * rotation, still accepted until every caller sends the new one
   * (docs/deploy/cloud.md). Never sent. */
  previousPurgeSecret?: string;
  invoker: string;
  /** The GCP project whose Vertex AI the worker calls. */
  vertexProject: string;
}

/** Each service's Cloud Run request timeout, which its server enforces too
 * (voice-api.ts, voice-worker.ts) and server/deploy/voice-runtime.json
 * records: the API's requests are short (audio goes straight to Cloud
 * Storage) and must outlast one statement; the worker's is the longest a
 * Cloud Tasks delivery waits (tasks.ts, DISPATCH_DEADLINE) and holds a whole
 * stage try (worker.ts, STAGE_TIMEOUT_MS). */
export const API_REQUEST_TIMEOUT_MS = 60_000;
export const WORKER_REQUEST_TIMEOUT_MS = 900_000;
/** milton_voice_runtime's own statement timeout (018-voice-roles.sql). */
export const VOICE_STATEMENT_TIMEOUT_MS = 30_000;

const refuse = () =>
  new StoreError(
    "configuration",
    "Milton's voice configuration is unavailable.",
  );
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const QUEUE =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/queues\/[A-Za-z0-9-]{1,100}$/;
const ACCOUNT_EMAIL = /^[a-z0-9-]{6,30}@[a-z0-9-]+\.iam\.gserviceaccount\.com$/;
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

function shared(env: NodeJS.ProcessEnv) {
  const secret = env.VOICE_WORKER_SECRET ?? "";
  if (
    !BUCKET.test(env.VOICE_BUCKET ?? "") ||
    !QUEUE.test(env.VOICE_TASKS_QUEUE ?? "") ||
    !ACCOUNT_EMAIL.test(env.VOICE_TASKS_INVOKER ?? "") ||
    !workerTarget(env.VOICE_WORKER_URL ?? "", env) ||
    secret.length < 32 ||
    secret.length > 512
  )
    throw refuse();
  return {
    DATABASE_URL: env.DATABASE_URL,
    statementTimeoutMs: VOICE_STATEMENT_TIMEOUT_MS,
    bucket: env.VOICE_BUCKET!,
    queue: env.VOICE_TASKS_QUEUE!,
    workerUrl: env.VOICE_WORKER_URL!,
    workerSecret: secret,
    invoker: env.VOICE_TASKS_INVOKER!,
  };
}

export function voiceApiConfig(env: NodeJS.ProcessEnv): VoiceApiConfig {
  const parse = (value: string | undefined) =>
    value && URL.canParse(value) ? new URL(value) : undefined;
  const issuer = parse(env.AUTH_ISSUER);
  const origin = parse(env.VOICE_ORIGIN);
  if (
    !issuer ||
    !origin ||
    !validUrl(env, issuer) ||
    !validUrl(env, origin) ||
    issuer.href.endsWith("/") ||
    origin.href !== origin.origin + "/"
  )
    throw refuse();
  return {
    ...shared(env),
    issuer: issuer.href,
    resource: origin.origin,
    origin: origin.origin,
  };
}

export function voiceWorkerConfig(env: NodeJS.ProcessEnv): VoiceWorkerConfig {
  const base = shared(env);
  const purgeSecret = env.VOICE_PURGE_SECRET ?? "";
  const previous = env.VOICE_WORKER_SECRET_PREVIOUS;
  const previousPurge = env.VOICE_PURGE_SECRET_PREVIOUS;
  const given = (secrets: (string | undefined)[]) =>
    secrets.filter((secret): secret is string => secret !== undefined);
  const workerSecrets = given([base.workerSecret, previous]);
  const purgeSecrets = given([purgeSecret, previousPurge]);
  if (
    !PROJECT.test(env.VOICE_VERTEX_PROJECT ?? "") ||
    // The same bounds as the worker secret's (shared).
    [...workerSecrets, ...purgeSecrets].some(
      (secret) => secret.length < 32 || secret.length > 512,
    ) ||
    // Neither caller may act as the other, mid-rotation too.
    purgeSecrets.some((secret) => workerSecrets.includes(secret))
  )
    throw refuse();
  return {
    ...base,
    purgeSecret,
    ...(previous !== undefined ? { previousWorkerSecret: previous } : {}),
    ...(previousPurge !== undefined
      ? { previousPurgeSecret: previousPurge }
      : {}),
    vertexProject: env.VOICE_VERTEX_PROJECT!,
  };
}
