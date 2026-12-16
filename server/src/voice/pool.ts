// A bounded pool shared by the worker's window calls and storage deletes.

/** Runs `work` for 0..count-1, at most `limit` at once, in order of index.
 * The first failure stops new work and aborts the rest through their signal;
 * it is thrown once everything started has settled (and cleaned up). */
export async function inPool<T>(
  count: number,
  limit: number,
  work: (n: number, signal: AbortSignal) => Promise<T>,
  outer?: AbortSignal,
): Promise<T[]> {
  const stop = new AbortController();
  const signal = outer ? AbortSignal.any([outer, stop.signal]) : stop.signal;
  const out: T[] = new Array(count);
  let next = 0;
  let failed = false;
  let failure: unknown;
  const runner = async () => {
    while (!failed && next < count) {
      const n = next++;
      try {
        out[n] = await work(n, signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
          stop.abort();
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, count)) }, runner),
  );
  if (failed) throw failure;
  return out;
}
