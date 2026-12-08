import { AUTH_ORIGIN } from "./config.ts";
import { json } from "./http.ts";

export const TURNSTILE_SITEVERIFY =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// How long one siteverify call may take, connection and body included.
export const TURNSTILE_TIMEOUT_MS = 5000;
// Cloudflare's siteverify codes that mean the token itself is bad.
export const TOKEN_ERRORS = new Set([
  "missing-input-response",
  "invalid-input-response",
  "timeout-or-duplicate",
]);
// Every code Cloudflare documents for siteverify; only these are logged.
export const CLOUDFLARE_CODES = new Set([
  ...TOKEN_ERRORS,
  "missing-input-secret",
  "invalid-input-secret",
  "bad-request",
  "internal-error",
]);

type NetworkFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

// Cloudflare Turnstile on email sign-up, verified here rather than by
// Better Auth's captcha plugin, which waits up to 10 s inside a native slot,
// answers every success:false (Cloudflare's internal-error too) as a bad
// token, and sends a /64 for IPv6. At most four verifications wait at once
// per provider instance, each at most 5 s. Only Cloudflare's token codes
// refuse (403); anything else (another code, a malformed answer, a non-2xx,
// a network failure or timeout) is a retryable 503: fail closed. No remoteip
// is sent: this process knows only an IPv6 client's /64, and it is optional.
export function createTurnstileVerifier(networkFetch: NetworkFetch) {
  let verifying = 0;

  return async function verifyTurnstile(
    secret: string,
    token: string | null,
  ): Promise<Response | undefined> {
    if (!token) return json({ error: "captcha_required" }, 400);
    // Cloudflare's own bound on a token.
    if (token.length > 2048) return json({ error: "captcha_refused" }, 403);
    if (verifying >= 4) return json({ error: "busy_retry" }, 429);
    verifying++;
    // What is logged: Cloudflare's documented code names, "other" for any
    // other code, or one fixed label. Never the token, the secret or text
    // the response chose.
    let codes: string[];
    try {
      const response = await networkFetch(TURNSTILE_SITEVERIFY, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, response: token }),
      });
      if (!response.ok) {
        codes = ["http_error"];
        await response.body?.cancel();
      } else {
        // The documented shape, strictly: success a boolean; on failure,
        // error-codes an array of strings. Anything else is malformed.
        const raw: unknown = await response.json().catch(() => null);
        const payload =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const reported = payload["error-codes"];
        if (payload.success === true)
          return payload.hostname === new URL(AUTH_ORIGIN).hostname &&
            payload.action === "signup"
            ? undefined
            : json({ error: "captcha_refused" }, 403);
        if (
          payload.success !== false ||
          !Array.isArray(reported) ||
          !reported.every((code) => typeof code === "string")
        )
          codes = ["malformed"];
        else if (
          reported.length &&
          reported.every((code) => TOKEN_ERRORS.has(code as string))
        )
          return json({ error: "captcha_refused" }, 403);
        else
          codes = (reported as string[]).map((code) =>
            CLOUDFLARE_CODES.has(code) ? code : "other",
          );
      }
    } catch (error) {
      codes = [
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network",
      ];
    } finally {
      verifying--;
    }
    console.error("auth_turnstile", { codes: [...new Set(codes)].slice(0, 7) });
    return json({ error: "captcha_unavailable" }, 503);
  };
}
