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
export type VoicePurge = (
  operationId: string,
  userId: string,
  phase: PurgePhase,
) => Promise<{ remaining: number }>;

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

/** The refusal of a purge that did not finish: the deletion goes on later. */
export const purgeUnavailable = () =>
  new StoreError(
    "voice_purge_unavailable",
    "Voice storage could not be cleared yet. Try again.",
  );
const answer = z.object({ remaining: z.number().int().min(0) });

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
    if (!response.ok) {
      await response.body?.cancel();
      throw purgeUnavailable();
    }
    const parsed = answer.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw purgeUnavailable();
    return parsed.data;
  };
  clients.set(config, client);
  return client;
}
