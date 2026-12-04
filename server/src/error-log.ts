// One line per unexpected error: where it surfaced, its class name and its code,
// and for a startup refusal the check that refused (`reason`, a fixed name).
// Error messages, URLs, bodies, tokens and identifiers never reach the log.
const safe = /^[A-Za-z0-9_.$-]{1,64}$/;

export function logUnexpected(where: string, error: unknown, reason?: string) {
  console.error(unexpectedLine(where, error, reason));
}

/** The line logUnexpected prints, for a caller that must know it was written. */
export function unexpectedLine(where: string, error: unknown, reason?: string) {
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
    ...(reason !== undefined && safe.test(reason) ? { reason } : {}),
    class: typeof name === "string" && safe.test(name) ? name : "unknown",
    ...((typeof code === "string" || typeof code === "number") &&
    safe.test(String(code))
      ? { code: String(code) }
      : {}),
  });
}
