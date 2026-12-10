/** The Cloud Run job milton-finish, every 15 minutes: finishes the account
 * deletions and assistant disconnects that stopped part-way and that nobody
 * retried (docs/deletion.md, "Finishing what stalled"). It reads this issuer's
 * operations past `pending` and not complete that began more than 10 minutes
 * ago, oldest first, at most 16, and advances each with the step code a
 * person's retry runs, starting none after 240 s. It runs with the admission
 * service's settings: the app's database login and Stripe's API key.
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
import { advanceOperation, type AdvanceConfig } from "../src/auth-lifecycle";
import { admitRuntimeConfig } from "../src/config";
import { loadEnvironment } from "../src/environment";
import { logUnexpected } from "../src/error-log";
import { database, StoreError } from "../src/store";
import { closeDatabasePools, validateDatabaseUrl } from "../src/store/database";

/** Leaves alone an operation a request may still be advancing. */
export const MIN_AGE_MINUTES = 10;
/** Operations per run: 16 at a few seconds each fit the budget. */
export const BATCH = 16;
/** No operation starts after this, inside the job's 300 s task timeout. */
export const BUDGET_MS = 240_000;
/** Incomplete past this, an operation pages (milton-finish). */
export const STALLED_HOURS = 24;

/** The admission settings this job reads: the issuer, the database and
 * Stripe's API key. */
export type FinishConfig = AdvanceConfig & { issuer: string };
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
  age_minutes: z.coerce.number(),
});

/** The operations this run continues: this issuer's, past `pending`, not
 * complete, begun more than 10 minutes ago, oldest first, at most 16. */
export const stalledOperations = (issuer: string) =>
  sql`SELECT operation_id,requester_hash,floor(extract(epoch FROM now()-created_at)/60)::int AS age_minutes FROM milton_app.lifecycle WHERE issuer=${issuer} AND progress IN ('refused','stripe-ended','writing-erased') AND created_at<now()-make_interval(mins=>${MIN_AGE_MINUTES}) ORDER BY created_at,operation_id LIMIT ${BATCH}`;

/** One pass. Throws only when the operations cannot be read; a failed step
 * counts in `failed`, and one that ends incomplete without failing (more native
 * rows than one call cleans) counts in neither and continues next run. */
export async function finishStalled(
  config: FinishConfig,
  { clock = () => Date.now() }: { clock?: () => number } = {},
): Promise<FinishResult> {
  const started = clock();
  const db = database(config);
  const rows = z
    .array(rowSchema)
    .max(BATCH)
    .parse(await db.query(stalledOperations(config.issuer)));
  let finished = 0;
  let failed = 0;
  for (const row of rows) {
    if (clock() - started >= BUDGET_MS) break;
    try {
      const op = await advanceOperation(config, row);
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
    oldest_minutes: rows[0]?.age_minutes ?? 0,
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
