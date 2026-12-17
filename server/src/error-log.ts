// One line per unexpected error: where it surfaced, its class name and its code,
// and optionally a fixed, non-PII `reason` (a startup refusal or an attached
// diagnostic tag).
// Error messages, URLs, bodies, tokens and identifiers never reach the log.
const safe = /^[A-Za-z0-9_.$-]{1,64}$/;
const ERROR_REASON = Symbol("errorReason");

/** Attaches a fixed, non-PII diagnostic reason to an error object; unexpectedLine
 * reads it automatically when no explicit `reason` argument is passed. */
export function attachErrorReason<T extends object>(
  error: T,
  reason: string,
): T {
  (error as Record<symbol, unknown>)[ERROR_REASON] = reason;
  return error;
}

/** The reason attachErrorReason gave `error`, if any. */
export function errorReason(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const reason = (error as Record<symbol, unknown>)[ERROR_REASON];
  return typeof reason === "string" ? reason : undefined;
}

export function logUnexpected(where: string, error: unknown, reason?: string) {
  console.error(unexpectedLine(where, error, reason));
}

/** The line logUnexpected prints, for a caller that must know it was written. */
export function unexpectedLine(where: string, error: unknown, reason?: string) {
  const effective = reason ?? errorReason(error);
  const name: unknown =
    typeof error === "object" && error !== null
      ? error.constructor?.name
      : typeof error;
  const code: unknown =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return JSON.stringify({
    event: "unexpected_error",
    where,
    ...(effective !== undefined && safe.test(effective)
      ? { reason: effective }
      : {}),
    class: typeof name === "string" && safe.test(name) ? name : "unknown",
    ...((typeof code === "string" || typeof code === "number") &&
    safe.test(String(code))
      ? { code: String(code) }
      : {}),
  });
}
