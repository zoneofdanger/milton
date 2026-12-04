import { refusal } from "../src/refusal.ts";

// Expired auth rows, removed only by the owner maintenance job (maintain.ts).
// milton_guard.cleanup_expired(n) (native 004, extended by 006) makes one
// bounded pass of ten steps, each taking at most n rows. Nine delete them
// (sessions, access tokens, refresh tokens, consents, verification, both rate
// tables and bindings more than a day past expiry; mail receipts 24 hours
// after they were created). One closes pending mail past expiry or fenced: it
// moves the job to a terminal state and clears its payload, and the row goes
// later as a receipt. It returns the sum of rows deleted and jobs closed, not
// a count per table. It returns 0 for the native steps at once when another
// transaction holds its advisory lock, so each pass takes that lock first and
// a run that finds it held stops and reports overlapped.

/** Rows per step per pass: the function's maximum (it refuses above 64). */
export const CLEANUP_BATCH = 64;
/** Time after which a run starts no further pass. Bounded by:
 * - the schedule: a run starts every 15 minutes (900 s), and Cloud Run starts
 *   a new execution on each trigger even while the last one runs, so a run
 *   must end well inside 900 s or runs overlap;
 * - the task timeout: milton-auth-maint's is not recorded in this repository;
 *   Cloud Run's default is 600 s with 3 retries, and a task past it fails
 *   (paging after two) and restarts from the beginning, so the whole run must
 *   end inside 600 s;
 * - what follows the budget: the pass in flight (at most its 10 s statement
 *   limit) and the usage prune (at most 20 batches × 10 s = 200 s), plus a 3 s
 *   connect. 240 + 10 + 200 + 3 = 453 s, which leaves 147 s under 600 s.
 * Measured on a local PostgreSQL 18 (see apps/auth/README.md), 240 s removes
 * far more than the worst inflow of one run, so a backlog drains over runs. */
export const CLEANUP_BUDGET_MS = 240_000;
/** Each pass's statement limit, set on the server: Neon drops the one the
 * job's pool passes at connect, and the owner roles have none of their own
 * (docs/database.md). A pass takes milliseconds; 10 s (the pool's value and
 * the usage prune's) stops one that waits on a locked user row from holding
 * its own locks, and fails the run so it alerts. */
export const CLEANUP_STATEMENT_TIMEOUT = "10s";

type Query = (
  text: string,
  values: unknown[],
) => Promise<{ rows: Record<string, unknown>[] }>;

export type CleanupRun = {
  /** The function's sums: rows deleted plus pending mail jobs closed. */
  removed: number;
  passes: number;
  elapsed_ms: number;
  budget_exhausted: boolean;
  /** Another run held the cleanup's lock, so this one stopped without
   * knowing whether rows are left. */
  overlapped: boolean;
};

/** One pass in its own transaction, so its row locks (the rows it deletes and
 * up to 64 user rows per token step) last only that pass and nothing is held
 * between passes. SET LOCAL holds its limit for exactly this pass, even
 * through a transaction pooler, and it is read back before the pass runs. */
async function cleanupPass(query: Query): Promise<number | null> {
  await query("begin", []);
  try {
    await query(
      `set local statement_timeout = '${CLEANUP_STATEMENT_TIMEOUT}'`,
      [],
    );
    const limit = (
      await query(
        "select current_setting('statement_timeout') as statement",
        [],
      )
    ).rows[0];
    if (limit?.statement !== CLEANUP_STATEMENT_TIMEOUT)
      throw refusal("CLEANUP_TIMEOUT_UNSET", "expiry_cleanup_timeout_unset");
    // The function's own lock (native 004), taken first: held by another
    // transaction, the function would return 0 for its native steps, which
    // reads as caught up. Re-taking it inside the function succeeds.
    const free = (
      await query(
        "select pg_try_advisory_xact_lock(hashtext('milton_auth_expiry')) as free",
        [],
      )
    ).rows[0];
    if (free?.free !== true) {
      await query("rollback", []);
      return null;
    }
    const removed = (
      await query("select milton_guard.cleanup_expired($1) as removed", [
        CLEANUP_BATCH,
      ])
    ).rows[0]!.removed as number;
    await query("commit", []);
    return removed;
  } catch (error) {
    await query("rollback", []).catch(() => {});
    throw error;
  }
}

/** Passes until one removes fewer than CLEANUP_BATCH rows, the budget is
 * spent or another run holds the lock. A sum below the batch means no step
 * reached its bound, so every step removed all it found eligible: caught up.
 * A sum at or above it may be several partial steps, which costs one more
 * pass. A spent budget is not a failure: the next run continues, and
 * budget_exhausted says it happened. Nor is an overlap: the other run
 * continues, and overlapped says so. A failed pass throws, so the job fails
 * and alerts. `query` must run on one connection. */
export async function cleanupExpired(
  query: Query,
  budgetMs = CLEANUP_BUDGET_MS,
): Promise<CleanupRun> {
  const start = performance.now();
  let removed = 0;
  let passes = 0;
  for (;;) {
    const n = await cleanupPass(query);
    removed += n ?? 0;
    passes++;
    const elapsed = performance.now() - start;
    const caughtUp = n !== null && n < CLEANUP_BATCH;
    if (n === null || caughtUp || elapsed >= budgetMs)
      return {
        removed,
        passes,
        elapsed_ms: Math.round(elapsed),
        budget_exhausted: n !== null && !caughtUp,
        overlapped: n === null,
      };
  }
}
