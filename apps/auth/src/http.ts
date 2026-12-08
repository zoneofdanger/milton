import { forwardedClient } from "@milton/forwarded-client";
import { AUTH_ORIGIN } from "./config.ts";
const browserPosts = new Set([
  "/sign-up/email",
  "/sign-in/email",
  "/sign-in/social",
  "/sign-out",
  "/send-verification-email",
  "/request-password-reset",
  "/reset-password",
  "/change-password",
  "/link-social",
  "/unlink-account",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/oauth2/consent",
  "/oauth2/continue",
  "/oauth2/end-session/confirm",
]);
const nativeGets = new Set([
  "/get-session",
  "/list-sessions",
  "/list-accounts",
  "/verify-email",
  "/reset-password/:token",
  "/jwks",
  "/ok",
  "/error",
  "/.well-known/openid-configuration",
  "/.well-known/oauth-authorization-server",
  "/oauth2/authorize",
  "/oauth2/userinfo",
  "/oauth2/end-session",
]);
const nativePosts = new Set([
  ...browserPosts,
  "/oauth2/token",
  "/oauth2/revoke",
  "/oauth2/introspect",
  "/oauth2/register",
]);
export function nativeEndpointEnabled(path: string) {
  return (
    nativeGets.has(path) ||
    nativePosts.has(path) ||
    path === "/callback/:id" ||
    /^\/callback\/(google|github)$/.test(path)
  );
}
/** What the wrapper throws for an authorization error native would send to an
 * app's own scheme, or for an authorize naming a redirect URI no Location
 * header can carry as written; the app answers it
 * with its error page, status 400. A
 * message, not a class: the app bundle and the wrapper may load separately. */
export const APP_SCHEME_ERROR = "authorization_error_to_app_scheme";
export function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "referrer-policy": "strict-origin",
    },
  });
}
export function guardRequest(request: Request): Response | undefined {
  const u = new URL(request.url);
  if (
    u.origin !== AUTH_ORIGIN ||
    (request.headers.has("host") && request.headers.get("host") !== u.host)
  )
    return json({ error: "canonical_auth_host_required" }, 421);
  if (
    request.headers.get("origin") &&
    request.headers.get("origin") !== AUTH_ORIGIN
  )
    return json({ error: "same_origin_required" }, 403);
  if (
    u.search.length > 8192 ||
    [...request.headers].reduce((n, [a, b]) => n + a.length + b.length, 0) >
      16384
  )
    return json({ error: "request_too_large" }, 413);
  if (
    request.headers.has("transfer-encoding") &&
    request.headers.has("content-length")
  )
    return json({ error: "ambiguous_body" }, 400);
  if (Number(request.headers.get("content-length") ?? 0) > 16384)
    return json({ error: "request_too_large" }, 413);
  if (
    [
      "password",
      "newPassword",
      "currentPassword",
      "client_secret",
      "access_token",
      "refresh_token",
      "id_token",
      "id_token_hint",
      "client_assertion",
    ].some((k) => u.searchParams.has(k))
  )
    return json({ error: "credential_query_refused" }, 400);
  if (
    u.searchParams.has("token") &&
    !["/api/auth/verify-email", "/reset-password"].includes(u.pathname)
  )
    return json({ error: "credential_query_refused" }, 400);
  const path = u.pathname.startsWith("/api/auth/") ? u.pathname.slice(9) : "";
  if (!path) return;
  const callback = /^\/callback\/(google|github)$/.test(path);
  const resetGet = /^\/reset-password\/[^/]+$/.test(path);
  if (
    (request.method === "GET" &&
      !nativeGets.has(path) &&
      !callback &&
      !resetGet) ||
    (request.method === "POST" && !nativePosts.has(path) && !callback) ||
    !["GET", "POST"].includes(request.method)
  )
    return json({ error: "method_not_available" }, 403);
  if (
    request.method === "POST" &&
    browserPosts.has(path) &&
    request.headers.get("origin") !== AUTH_ORIGIN
  )
    return json({ error: "same_origin_required" }, 403);
  if (path === "/reset-password" && request.method === "GET")
    return json({ error: "use_reset_form" }, 405);
}
/** Whether a failure reading a body is the client's: Node reports every
 * reset, early close, bad chunk or stalled body as ECONNRESET, and bytes that
 * are not UTF-8 as ERR_ENCODING_INVALID_ENCODED_DATA. Anything else (a
 * RangeError, an internal assertion, ENOMEM, a locked stream) is Milton's own
 * or the runtime's. */
const clientReadFault = (error: unknown) =>
  error instanceof Error &&
  ["ECONNRESET", "ERR_ENCODING_INVALID_ENCODED_DATA"].includes(
    String((error as { code?: unknown }).code),
  );
/** The body as text, read within the 16 KiB bound and decoded strictly as
 * UTF-8, or the refusal a client's malformed body gets: 413 past the bound
 * (as a declared length is), 400 for bytes that are not UTF-8 or a body the
 * client breaks off. Any other failure is thrown, as Milton's own. */
export async function boundedBody(
  request: Request,
): Promise<string | Response> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const r = await reader.read();
      if (r.done) break;
      size += r.value.byteLength;
      if (size > 16384) return json({ error: "request_too_large" }, 413);
      chunks.push(r.value);
    }
  } catch (error) {
    if (clientReadFault(error)) return json({ error: "invalid_body" }, 400);
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (clientReadFault(error)) return json({ error: "invalid_body" }, 400);
    throw error;
  }
}
/** A form body's fields, or undefined when a percent-escape does not decode
 * as UTF-8 (URLSearchParams would put U+FFFD in its place, where a JSON body
 * with the same text is refused) or a `%` starts no escape. A browser sends a
 * typed `%` as `%25`; a bare one beside a literal non-ASCII character and an
 * escape makes Node's URLSearchParams keep only each character's low byte. */
export function formFields(raw: string): URLSearchParams | undefined {
  return escapesDecode(raw) ? new URLSearchParams(raw) : undefined;
}
/** Whether a parsed form body repeats any field name, checked in one pass. */
export function hasDuplicateFormKeys(fields: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const key of fields.keys()) {
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}
const hexValue = (c: number) =>
  c >= 48 && c <= 57
    ? c - 48
    : c >= 65 && c <= 70
      ? c - 55
      : c >= 97 && c <= 102
        ? c - 87
        : -1;
/** Whether every `%` starts an escape and every field's escapes decode as
 * UTF-8, read in one pass: each character is visited once, and escaped bytes
 * go through the UTF-8 decoder's own states (Unicode table 3-7: no overlong form, no surrogate,
 * nothing past U+10FFFF). A literal character, a field's end or the body's
 * end in the middle of an escaped sequence fails it. `count`, for tests,
 * counts the characters visited. */
export function escapesDecode(raw: string, count?: { steps: number }) {
  let need = 0,
    lower = 0x80,
    upper = 0xbf;
  for (let i = 0; i < raw.length; i++) {
    if (count) count.steps++;
    const c = raw.charCodeAt(i);
    const high = c === 37 ? hexValue(raw.charCodeAt(i + 1)) : -1;
    const low = high < 0 ? -1 : hexValue(raw.charCodeAt(i + 2));
    if (low < 0) {
      // A literal character, `&` and `=` included: no sequence may be open,
      // and it may not be a `%`.
      if (need || c === 37) return false;
      continue;
    }
    i += 2;
    const byte = high * 16 + low;
    if (need) {
      if (byte < lower || byte > upper) return false;
      need--;
      lower = 0x80;
      upper = 0xbf;
    } else if (byte >= 0xc2 && byte <= 0xdf) need = 1;
    else if (byte >= 0xe0 && byte <= 0xef) {
      need = 2;
      if (byte === 0xe0) lower = 0xa0;
      if (byte === 0xed) upper = 0x9f;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      need = 3;
      if (byte === 0xf0) lower = 0x90;
      if (byte === 0xf4) upper = 0x8f;
    } else if (byte > 0x7f) return false;
  }
  return need === 0;
}
/** Whether a client's value holds what neither PostgreSQL nor the code that
 * reads it can take as sent: text with a NUL, which no text value holds (the
 * write fails), or an unpaired surrogate, which the driver would store
 * replaced; or an object key naming a built-in member (`toString`,
 * `valueOf`, `__proto__`), with which a value read as text throws. Every
 * string and key is checked, at any depth. */
export function unusableInput(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const v = pending.pop();
    if (typeof v === "string") {
      if (v.includes("\0") || !v.isWellFormed()) return true;
    } else if (Array.isArray(v)) pending.push(...v);
    else if (v && typeof v === "object")
      for (const [k, item] of Object.entries(v)) {
        if (k in Object.prototype) return true;
        pending.push(k, item);
      }
  }
  return false;
}
export const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "strict-origin",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "strict-transport-security": "max-age=31536000",
};
/** Cloudflare Turnstile's script and challenge frame. */
export const TURNSTILE_SCRIPT =
  "https://challenges.cloudflare.com/turnstile/v0/api.js";
/** The sign-up page's policy when Turnstile is on: the base policy plus
 * Turnstile's origin for scripts and frames, the two its CSP reference asks. */
export const TURNSTILE_CSP = SECURITY_HEADERS[
  "content-security-policy"
].replace(
  "script-src 'self';",
  "script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com;",
);
/**
 * The client address Google's external Application Load Balancer saw, used
 * for the network rate limits: forwardedClient's rules, shared with the MCP
 * server's keyAttemptSource. This holds only while auth ingress is
 * internal-and-cloud-load-balancing. An IPv6 client's /64 is returned as a
 * valid address ("a:b:c:d::") for Better Auth's IP header. Without a
 * well-formed pair, undefined: the caller keeps the socket peer (local runs
 * and tests).
 */
export function loadBalancerClient(forwarded: string | null) {
  const client = forwardedClient(forwarded);
  return client && ("ipv4" in client ? client.ipv4 : `${client.ipv6Prefix}::`);
}
