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

/** Purge calls wait at most this long. A post-erase first waits out up to
 * 30 s (ACCOUNT_SETTLE_SECONDS) for stage writes. The worker ends tracked uploads, then
 * deletes up to 10,000 objects a prefix, 16 at once (DELETE_CONCURRENCY):
 * about 30 s a full prefix at a typical 50 ms a delete, by arithmetic, not
 * measured. A larger account can outrun it; the deletes done stand, and the
 * retry (the person's or milton-finish's) continues from what is left. */
export const PURGE_TIMEOUT_MS = 120_000;

const unavailable = () =>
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
    let response: Response;
    try {
      if (google)
        headers["x-serverless-authorization"] = `Bearer ${await idToken()}`;
      response = await doFetch(`${config.url}/internal/voice/purge-user`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(PURGE_TIMEOUT_MS),
        headers,
        body: JSON.stringify({
          operation_id: operationId,
          user_id: userId,
          phase,
        }),
      });
    } catch {
      throw unavailable();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const parsed = answer.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw unavailable();
    return parsed.data;
  };
  clients.set(config, client);
  return client;
}
