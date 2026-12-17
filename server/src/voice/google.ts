// Google credentials from the Cloud Run metadata server, for the voice
// services' calls to Cloud Storage, Cloud Tasks, Vertex AI and the voice
// worker. Nothing here reads a key file: the service's own account signs
// in through the metadata server, as apps/auth/src/admission.ts does.
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const ACCOUNT =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";
// Both tokens last about an hour; refresh five minutes before they expire.
const REFRESH_MS = 5 * 60_000;

export class GoogleError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  /** True when the same call may succeed later: no status, 408 (the request
   * timed out at the server), 429 (a rate limit) or 5xx (an outage). */
  readonly retryable: boolean;
  constructor(code: string, status?: number) {
    super(`${code}${status ? `_${status}` : ""}`);
    this.name = "GoogleError";
    this.code = code;
    this.status = status;
    this.retryable =
      status === undefined || status === 408 || status === 429 || status >= 500;
  }
}

/** Codes a connection that dropped, was refused or timed out below HTTP
 * carries: Node's sockets and undici (ECONNRESET, UND_ERR_SOCKET, ...) and
 * Bun's fetch (ConnectionRefused, ...). The same call may succeed later. */
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
]);

/** Whether a call failed at the network, under any HTTP status: a dropped,
 * reset or refused connection or a name lookup that failed, from Vertex AI,
 * Cloud Storage, Cloud Tasks or the metadata server. undici throws
 * `TypeError: fetch failed` (or `terminated` when a body stops streaming)
 * with the socket's error as its cause, so a few causes are walked. An
 * abort or deadline is not one: it keeps its own name. */
export function networkFailure(error: unknown): boolean {
  let at = error;
  for (let depth = 0; depth < 4; depth++) {
    if (typeof at !== "object" || at === null) return false;
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
    if (
      at instanceof TypeError &&
      (at.message === "fetch failed" || at.message === "terminated")
    )
      return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/** An OAuth access token for the service's account, cached until shortly
 * before it expires. */
export function metadataAccessToken(fetch: Fetch, now = Date.now) {
  let cached: { token: string; refreshAt: number } | undefined;
  return async (): Promise<string> => {
    if (cached && now() < cached.refreshAt) return cached.token;
    const response = await fetch(`${ACCOUNT}/token`, {
      headers: { "metadata-flavor": "Google" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GoogleError("metadata_token_unavailable", response.status);
    }
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (
      typeof body.access_token !== "string" ||
      typeof body.expires_in !== "number"
    )
      throw new GoogleError("metadata_token_unavailable");
    cached = {
      token: body.access_token,
      refreshAt: now() + body.expires_in * 1000 - REFRESH_MS,
    };
    return cached.token;
  };
}

/** Seconds since the epoch at which a JWT expires, or null if it is not one. */
export function jwtExpiry(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    return null;
  try {
    const exp: unknown = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}

/** A Google-signed ID token for `audience` (a run.app origin), cached until
 * shortly before it expires, for Cloud Run's invoker check. */
export function metadataIdToken(
  fetch: Fetch,
  audience: string,
  now = Date.now,
) {
  let cached: { token: string; refreshAt: number } | undefined;
  return async (): Promise<string> => {
    if (cached && now() < cached.refreshAt) return cached.token;
    const response = await fetch(
      `${ACCOUNT}/identity?audience=${encodeURIComponent(audience)}`,
      {
        headers: { "metadata-flavor": "Google" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      },
    );
    const token = response.ok ? (await response.text()).trim() : "";
    if (!response.ok) await response.body?.cancel();
    const exp = jwtExpiry(token);
    if (exp === null || exp * 1000 <= now())
      throw new GoogleError("identity_unavailable");
    cached = { token, refreshAt: exp * 1000 - REFRESH_MS };
    return token;
  };
}
