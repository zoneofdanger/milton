// Account deletion's calls to the private voice worker (docs/deletion.md):
// pre-erase before the account's rows are erased, post-erase after. For a
// run.app worker each call carries a Google-signed ID token for its origin in
// X-Serverless-Authorization, which Cloud Run's invoker check reads; the
// purge secret (VOICE_PURGE_SECRET, never the task secret) in Authorization is
// the worker's own second check, as auth's calls to milton-admit do
// (apps/auth/src/admission.ts). The worker also checks the deletion the
// operation id names before it touches anything.
import { z } from "zod";
import { workerTarget, type VoicePurgeConfig } from "../config";
import { StoreError } from "../store/errors";
import { metadataIdToken } from "./google";

export type PurgePhase = "pre-erase" | "post-erase";
/** finished: false is an expected answer, not a failure: the phase goes on
 * at the deletion's next attempt. `more`: the worker stopped with work left
 * (its budget spent after it deleted something, or objects remaining), so
 * another call now would go on with it; absent while writes settle, when the
 * call ran out having deleted nothing, and when Cloud Run had no instance
 * free (429), so a caller never calls again at once on any of those. */
export type VoicePurge = (
  operationId: string,
  userId: string,
  phase: PurgePhase,
) => Promise<{ finished: boolean; more?: boolean }>;

/** Purge calls, the ID token's fetch included, end within this: the worker
 * does everything a call does within PURGE_BUDGET_MS (20 s, worker.ts), and
 * the other 10 s cover
 * the statement running when that ends, the ID token and the reply. Sized
 * from the shortest caller, milton-app's 60 s request, which may make two
 * (advanceOperation starts one only when it can end inside the caller's
 * deadline). An account too large for one call, or with writes still
 * landing, answers "not finished"; the deletes done stand, and the retry
 * (the person's or milton-finish's) continues from what is left. */
export const PURGE_TIMEOUT_MS = 30_000;

/** A purge call that failed (no answer, an error status, a body it cannot
 * read): something is wrong, and the deletion stops until it is retried. */
export const purgeUnavailable = () =>
  new StoreError(
    "voice_purge_unavailable",
    "Voice storage could not be cleared yet. Try again.",
  );
/** The worker's two answers, both 200: `{ finished: false }`, the call did
 * what it could and the phase goes on (`more: true` when its budget ran out
 * after it deleted something; without it, a write may still land or the call
 * got nowhere); or `{ remaining }`,
 * the objects of the account its sweep left, where 0 means the phase is
 * done. An app revision before `finished` existed cannot read the first, so
 * it stops the deletion rather than go on (docs/deploy/releases.md); one
 * before `more` ignores it and calls again at the next attempt. */
const answer = z.union([
  z.object({ finished: z.literal(false), more: z.literal(true).optional() }),
  z.object({ remaining: z.number().int().min(0) }),
]);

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
    // nothing, so the phase goes on at the next attempt, as a "not finished"
    // answer does, not a failure.
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      return { finished: false };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw purgeUnavailable();
    }
    const parsed = answer.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw purgeUnavailable();
    if ("remaining" in parsed.data)
      return parsed.data.remaining === 0
        ? { finished: true }
        : { finished: false, more: true };
    return parsed.data.more
      ? { finished: false, more: true }
      : { finished: false };
  };
  clients.set(config, client);
  return client;
}
