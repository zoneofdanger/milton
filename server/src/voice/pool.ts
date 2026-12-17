// A bounded pool shared by the worker's window calls and storage deletes.

/** Runs `work` for 0..count-1, at most `limit` at once, in order of index.
 * The first failure starts nothing new but lets every call already running
 * finish, so a provider call already paid for is kept and a delete already
 * sent is done; the failure is thrown once they have settled. `canStart`,
 * when given, is asked before each start; once it says no nothing more
 * starts, and `complete` is false. The pool aborts nothing: only the
 * caller's own signal, inside `work`, can stop a call in flight. */
export async function inPool<T>(
  count: number,
  limit: number,
  work: (n: number) => Promise<T>,
  { canStart }: { canStart?: (n: number) => boolean } = {},
): Promise<{ out: (T | undefined)[]; complete: boolean }> {
  const out: (T | undefined)[] = new Array(count);
  let next = 0;
  let stopped = false;
  let failed = false;
  let failure: unknown;
  const runner = async () => {
    while (!failed && !stopped && next < count) {
      if (canStart && !canStart(next)) {
        stopped = true;
        break;
      }
      const n = next++;
      try {
        out[n] = await work(n);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, count)) }, runner),
  );
  if (failed) throw failure;
  return { out, complete: !stopped };
}
