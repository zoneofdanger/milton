/** The Cloud Run job milton-finish, every 15 minutes: finishes the account
 * deletions and assistant disconnects that stopped part-way and that nobody
 * retried (docs/deletion.md, "Finishing what stalled"). It reads this issuer's
 * operations past `pending` and not complete that began more than 10 minutes
 * ago, at most 16 a run, and advances each with the step code a person's retry
 * runs, starting none after BUDGET_MS. It is the voice purge's one caller: a
 * deletion that needs the purge goes past Stripe's step only here. Runs take turns through the operations,
 * oldest first, so ones that keep failing cannot hold the rest back. It runs
 * with the admission service's settings: the app's database login and Stripe's
 * API key.
 *
 * Prints one line per run, with no identity in it:
 * `{"message":"lifecycle_finish","found":n,"finished":n,"failed":n,"oldest_minutes":m}`,
 * then, when any operation older than 24 hours is still incomplete after the
 * pass, `{"severity":"ERROR","message":"lifecycle_stalled","count":n}`. A step
 * that fails unexpectedly also logs its class and code, as the retry page does.
 * Exits 0 when single operations fail (a Stripe outage fails them for a while),
 * 1 when it cannot start or cannot read the operations. */
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  advanceOperation,
  type AdvanceConfig,
  type FinishPurge,
} from "../src/auth-lifecycle";
import { admitRuntimeConfig, type VoicePurgeConfig } from "../src/config";
import { loadEnvironment } from "../src/environment";
import { logUnexpected } from "../src/error-log";
import { database, StoreError } from "../src/store";
import { voicePurgeClient } from "../src/voice/purge-client";
import { closeDatabasePools, validateDatabaseUrl } from "../src/store/database";

/** Leaves alone an operation a request may still be advancing. */
export const MIN_AGE_MINUTES = 10;
/** Operations per run: 16 at a few seconds each fit the budget. */
export const BATCH = 16;
/** Stripe's step of one operation: a few calls of at most 5 s. */
export const STRIPE_STEP_MS = 20_000;
/** The erase: two Stripe calls of 5 s, the account lock's 10 s wait and the
 * delete's 20 s statement timeout. */
export const ERASE_MS = 40_000;
/** The job's task timeout, as server/deploy/voice-runtime.json's finishJob
 * declares: 10 minutes, so an operation a run starts first gets Stripe's
 * step, a whole pre-erase call, the erase and a whole post-erase call
 * (PURGE_TIMEOUT_MS each) by RUN_DEADLINE_MS, and the run ends 5 minutes
 * before the next (TURN_MS). voice-runtime.test.ts checks both. */
export const TASK_TIMEOUT_MS = 600_000;
/** No voice purge call starts that could end after this (finishPurge). The
 * 60 s left of the task timeout hold what an operation does after its last
 * purge call: the erase (ERASE_MS) or the post-erase's record, and native
 * cleanup. */
export const RUN_DEADLINE_MS = TASK_TIMEOUT_MS - 60_000;
/** No operation starts after this: one started by then finishes Stripe's
 * step by RUN_DEADLINE_MS. */
export const BUDGET_MS = RUN_DEADLINE_MS - STRIPE_STEP_MS;
/** Incomplete past this, an operation pages (milton-finish). */
export const STALLED_HOURS = 24;
/** The schedule's period (voice-runtime.json's finishJob). Each period is
 * one turn, and each turn starts 16 operations further along. */
export const TURN_MS = 900_000;

/** The admission settings this job reads: the issuer, the database,
 * Stripe's API key and the voice purge's. */
export type FinishConfig = AdvanceConfig & {
  issuer: string;
  voicePurge?: VoicePurgeConfig;
};
export type FinishResult = {
  found: number;
  finished: number;
  failed: number;
  oldest_minutes: number;
  stalled: number;
};

const rowSchema = z.object({
  operation_id: z.uuid(),
  requester_hash: z.string(),
  oldest_minutes: z.coerce.number(),
});

/** The operations this run continues: this issuer's, past `pending`, not
 * complete, begun more than 10 minutes ago, at most 16. They are taken oldest
 * first, starting 16 further along each turn and wrapping round, so when more
 * than 16 wait, every one gets a run however many ahead of it keep failing.
 * `oldest_minutes` is the age of the oldest of them all, on every row. */
export const stalledOperations = (issuer: string, turn = 0) =>
  sql`WITH waiting AS (SELECT operation_id,requester_hash,floor(extract(epoch FROM now()-created_at)/60)::int AS age_minutes,row_number() OVER (ORDER BY created_at,operation_id)-1 AS place,count(*) OVER () AS total FROM milton_app.lifecycle WHERE issuer=${issuer} AND progress IN ('refused','stripe-ended','writing-erased') AND created_at<now()-make_interval(mins=>${MIN_AGE_MINUTES})) SELECT operation_id,requester_hash,max(age_minutes) OVER () AS oldest_minutes FROM waiting ORDER BY (place-(${turn}::bigint*${BATCH})%total+total)%total LIMIT ${BATCH}`;

/** The purge this job passes advanceOperation: the worker's client with the
 * run's deadline, or "unconfigured" without VOICE_WORKER_URL and
 * VOICE_PURGE_SECRET, which fails closed a deletion that needs the purge. */
export const finishPurge = (
  config: VoicePurgeConfig | undefined,
  until: number,
): FinishPurge =>
  config ? { call: voicePurgeClient(config), until } : "unconfigured";

/** One pass. Throws only when the operations cannot be read; a failed step
 * counts in `failed`, and one that ends incomplete without failing (more native
 * rows than one call cleans, or a voice purge not yet finished) counts in
 * neither, logs nothing and continues next run; if it never finishes, the
 * stalled line reports it at STALLED_HOURS. */
export async function finishStalled(
  config: FinishConfig,
  { clock = () => Date.now() }: { clock?: () => number } = {},
): Promise<FinishResult> {
  // The purge's deadline is on the real clock, as purgePhase reads it, from
  // the run's start.
  const until = Date.now() + RUN_DEADLINE_MS;
  const started = clock();
  const db = database(config);
  const rows = z
    .array(rowSchema)
    .max(BATCH)
    .parse(
      await db.query(
        stalledOperations(config.issuer, Math.floor(started / TURN_MS)),
      ),
    );
  const purge = finishPurge(config.voicePurge, until);
  let finished = 0;
  let failed = 0;
  for (const row of rows) {
    if (clock() - started >= BUDGET_MS) break;
    try {
      const op = await advanceOperation(config, row, undefined, purge);
      if (op.progress === "complete") finished++;
    } catch (error) {
      failed++;
      if (!(error instanceof StoreError && error.code === "store_unavailable"))
        logUnexpected("lifecycle_finish", error);
    }
  }
  const [stalled] = await db.query<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM milton_app.lifecycle WHERE issuer=${config.issuer} AND progress<>'complete' AND created_at<now()-make_interval(hours=>${STALLED_HOURS})`,
  );
  return {
    found: rows.length,
    finished,
    failed,
    oldest_minutes: rows[0]?.oldest_minutes ?? 0,
    stalled: stalled?.count ?? 0,
  };
}

/** The line a run prints when operations older than 24 hours are still
 * incomplete; the log metric milton-finish-stalled counts it. */
export const stalledLine = (count: number) =>
  JSON.stringify({ severity: "ERROR", message: "lifecycle_stalled", count });

/** The job's whole run: its lines on stdout, its exit code returned. */
export async function runFinish(
  env: NodeJS.ProcessEnv,
  print: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  let stage = "configuration";
  try {
    const config = admitRuntimeConfig(loadEnvironment(env));
    stage = "database_url";
    validateDatabaseUrl(config.DATABASE_URL ?? "");
    stage = "pass";
    const { stalled, ...counts } = await finishStalled(config);
    print(JSON.stringify({ message: "lifecycle_finish", ...counts }));
    if (stalled > 0) print(stalledLine(stalled));
    return 0;
  } catch (error) {
    logUnexpected("lifecycle_finish", error, stage);
    return 1;
  } finally {
    await closeDatabasePools();
  }
}

if (import.meta.main) process.exit(await runFinish(process.env));
