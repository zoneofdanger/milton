// Settings of the two voice services, read once at startup. Any missing or
// malformed value refuses startup; none is ever logged or echoed.
import type { StoreBindings } from "../store";
import { StoreError } from "../store/errors";
import { validUrl, workerTarget } from "../config";

export interface VoiceApiConfig extends StoreBindings {
  /** The sign-in issuer whose tokens and connection keys it accepts. */
  issuer: string;
  /** MCP's resource: the audience voice accepts, so one sign-in serves both. */
  resource: string;
  /** The voice API's own public origin, whose Host it answers. */
  origin: string;
  bucket: string;
  queue: string;
  workerUrl: string;
  workerSecret: string;
  invoker: string;
  /** The Cloud KMS key that wraps provider keys; unset, keys cannot be added. */
  kmsKey?: string;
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
  invoker: string;
  /** The GCP project whose Vertex AI the worker calls. */
  vertexProject: string;
}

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
const KMS_KEY =
  /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;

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
    // milton_voice_runtime's own statement timeout (018-voice-roles.sql).
    statementTimeoutMs: 30_000,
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
  const resource = parse(env.MCP_RESOURCE);
  const origin = parse(env.VOICE_ORIGIN);
  if (
    !issuer ||
    !resource ||
    !origin ||
    !validUrl(env, issuer) ||
    !validUrl(env, resource) ||
    !validUrl(env, origin) ||
    issuer.href.endsWith("/") ||
    resource.pathname !== "/mcp" ||
    origin.href !== origin.origin + "/" ||
    (env.VOICE_KMS_KEY !== undefined && !KMS_KEY.test(env.VOICE_KMS_KEY))
  )
    throw refuse();
  return {
    ...shared(env),
    issuer: issuer.href,
    resource: resource.href,
    origin: origin.origin,
    ...(env.VOICE_KMS_KEY ? { kmsKey: env.VOICE_KMS_KEY } : {}),
  };
}

export function voiceWorkerConfig(env: NodeJS.ProcessEnv): VoiceWorkerConfig {
  const base = shared(env);
  const purgeSecret = env.VOICE_PURGE_SECRET ?? "";
  const previous = env.VOICE_WORKER_SECRET_PREVIOUS;
  if (
    !PROJECT.test(env.VOICE_VERTEX_PROJECT ?? "") ||
    purgeSecret.length < 32 ||
    purgeSecret.length > 512 ||
    purgeSecret === base.workerSecret ||
    (previous !== undefined &&
      (previous.length < 32 ||
        previous.length > 512 ||
        previous === purgeSecret))
  )
    throw refuse();
  return {
    ...base,
    purgeSecret,
    ...(previous !== undefined ? { previousWorkerSecret: previous } : {}),
    vertexProject: env.VOICE_VERTEX_PROJECT!,
  };
}
