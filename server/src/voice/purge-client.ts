// Account deletion's calls to the private voice worker (docs/deletion.md),
// made only by milton-finish: pre-erase before the account's rows are erased,
// post-erase after. For a run.app worker each call carries a Google-signed ID
// token for its origin in X-Serverless-Authorization, which Cloud Run's
// invoker check reads; the purge secret (VOICE_PURGE_SECRET, never the task
// secret) in Authorization is the worker's own second check, as auth's calls
// to milton-admit do (apps/auth/src/admission.ts). The worker also checks the
// deletion the operation id names before it touches anything.
import { workerTarget, type VoicePurgeConfig } from "../config";
import { StoreError } from "../store/errors";
import { metadataIdToken } from "./google";
import { ACCOUNT_SETTLE_SECONDS } from "./config";

export type PurgePhase = "pre-erase" | "post-erase";
/** Whether the phase finished. Not finished is an expected answer, not a
 * failure: the phase goes on at the deletion's next attempt. */
export type VoicePurge = (
  operationId: string,
  userId: string,
  phase: PurgePhase,
) => Promise<boolean>;

/** How long one purge call works before it answers not finished, checked
 * between its batches (worker.ts): what a pre-erase may wait for writes in
 * flight (ACCOUNT_SETTLE_SECONDS, 70 s) and 20 s of deletes after it. */
export const PURGE_BUDGET_MS = ACCOUNT_SETTLE_SECONDS * 1000 + 20_000;
/** A purge call, its ID token included, ends within this: the budget, a
 * batch begun just before it ran out (a prefix's deletes, about 30 s at
 * DELETE_CONCURRENCY and stopped 30 s past the budget, worker.ts
 * PURGE_PREFIX_GRACE_MS, or a statement under the voice login's 30 s
 * timeout) and 10 s for the token and reply. Well inside the worker's 900 s request
 * timeout (server/deploy/voice-runtime.json); milton-finish starts a call
 * only when it can end by its RUN_DEADLINE_MS (voice-runtime.test.ts checks
 * both). A call that outlasts it
 * fails, keeping what it deleted, and the next attempt goes on. */
export const PURGE_TIMEOUT_MS = PURGE_BUDGET_MS + 40_000;

/** A purge call that failed (no answer, an error status, a body it cannot
 * read): something is wrong, and the deletion stops until it is retried. */
export const purgeUnavailable = () =>
  new StoreError(
    "voice_purge_unavailable",
    "Voice storage could not be cleared yet. Try again.",
  );

// One client per configuration, so its ID token is reused until it expires.
const clients = new WeakMap<VoicePurgeConfig, VoicePurge>();

export function voicePurgeClient(config: VoicePurgeConfig): VoicePurge {
  const known = clients.get(config);
  if (known) return known;
  const doFetch = config.fetch ?? fetch;
  const google = workerTarget(config.url, process.env) === "cloud-run";
  const idToken = metadataIdToken(doFetch, config.url);
  const client: VoicePurge = async (operationId, userId, phase) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.secret}`,
      "content-type": "application/json",
    };
    // One deadline for the whole call, so a slow ID token shortens the
    // request rather than adding to it.
    const deadline = Date.now() + PURGE_TIMEOUT_MS;
    let response: Response;
    try {
      if (google)
        headers["x-serverless-authorization"] = `Bearer ${await idToken()}`;
      response = await doFetch(`${config.url}/internal/voice/purge-user`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        headers,
        body: JSON.stringify({
          operation_id: operationId,
          user_id: userId,
          phase,
        }),
      });
    } catch {
      throw purgeUnavailable();
    }
    // 429 is Cloud Run finding no worker instance free (every one busy with
    // stages and the reap: server/deploy/voice-runtime.json): the worker did
    // nothing, so the phase goes on at the next attempt, not a failure.
    if (response.status === 429 || !response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429) return false;
      throw purgeUnavailable();
    }
    // Finished only on { finished: true }. Any other body read as JSON is not
    // finished, so a worker from before this answer ({ finished: false,
    // more: true } or { remaining: n }) is never taken as done.
    const body: unknown = await response.json().catch(() => {
      throw purgeUnavailable();
    });
    return (
      typeof body === "object" &&
      body !== null &&
      "finished" in body &&
      body.finished === true
    );
  };
  clients.set(config, client);
  return client;
}
