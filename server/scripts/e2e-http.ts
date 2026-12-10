/** What the end-to-end check and the test-account provisioning share: production's
 * origins, bounded requests, fixed error codes, and a browser-like client that
 * signs in with email and password. No database or auth-library imports, so the
 * check bundles into the runtime image. */
export const PRODUCTION = {
  app: "https://app.meetmilton.com",
  auth: "https://auth.meetmilton.com",
  mcp: "https://mcp.meetmilton.com/mcp",
};
export type Origins = typeof PRODUCTION;
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
/** Every request gives up after this long; one slow hop fails its step. */
export const REQUEST_MS = 15_000;
export const KEY_PATTERN = /mk_([A-Za-z0-9_-]{22})_[A-Za-z0-9_-]{43}/;

/** A refusal with a fixed code, the only error text either script prints. */
export class CheckError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
export function fail(code: string): never {
  throw new CheckError(code);
}

const entities: Record<string, string> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
  "&lt;": "<",
  "&gt;": ">",
};
/** An HTML attribute value as escaped by Hono JSX, unescaped. */
export const unescape = (value: string) =>
  value.replace(/&(amp|quot|#39|#x27|lt|gt);/g, (e) => entities[e]!);

/** The URL of native's JSON redirect, `{"redirect": true, "url": "..."}`. */
function jsonRedirect(response: Response, body: string) {
  if (!/^application\/json\b/i.test(response.headers.get("Content-Type") ?? ""))
    return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "redirect" in parsed &&
      parsed.redirect === true &&
      "url" in parsed &&
      typeof parsed.url === "string"
    )
      return parsed.url;
  } catch {}
  return undefined;
}

/** A cookie's default path (RFC 6265 5.1.4): the request path up to its last
 * slash, or "/". */
const defaultPath = (path: string) =>
  path.lastIndexOf("/") > 0 ? path.slice(0, path.lastIndexOf("/")) : "/";
/** Whether a request path is under a cookie's path (RFC 6265 5.1.4). */
const underPath = (path: string, cookiePath: string) =>
  path === cookiePath ||
  (path.startsWith(cookiePath) &&
    (cookiePath.endsWith("/") || path[cookiePath.length] === "/"));
/** `expires` is epoch milliseconds; a session cookie has none. */
type Cookie = { name: string; value: string; path: string; expires?: number };

/** A cookie jar per host and manual redirects, as a browser keeps host-only
 * Secure cookies: a cookie goes only to paths under its Path, and a `__Host-`
 * or `__Secure-` cookie a browser would reject (`__Secure-` without Secure;
 * `__Host-` without Secure, with a Path other than `/` or with a Domain that
 * is not empty) fails the request with `cookie_rejected`, since a browser
 * would sign the person out. A cookie past its Max-Age, or its Expires when
 * it has no Max-Age, is dropped and never sent. Only the given origins are
 * ever requested. */
export function browser(origins: Origins, fetcher: Fetch = fetch) {
  const allowed = new Set([origins.app, origins.auth]);
  // Per host, keyed by name and path, as a browser keys them.
  const jars = new Map<string, Map<string, Cookie>>();
  async function go(url: string, form?: Record<string, string>) {
    const u = new URL(url);
    if (!allowed.has(u.origin)) fail("unexpected_origin");
    const jar = jars.get(u.host) ?? new Map<string, Cookie>();
    jars.set(u.host, jar);
    const headers = new Headers({
      Accept: "text/html",
      "Sec-Fetch-Mode": "navigate",
    });
    for (const [key, c] of jar)
      if (c.expires !== undefined && c.expires <= Date.now()) jar.delete(key);
    // Longer paths first, as browsers order them.
    const sent = [...jar.values()]
      .filter((c) => underPath(u.pathname, c.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (sent.length)
      headers.set("Cookie", sent.map((c) => `${c.name}=${c.value}`).join("; "));
    if (form) {
      headers.set("Content-Type", "application/x-www-form-urlencoded");
      headers.set("Origin", u.origin);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    const response = await fetcher(u.href, {
      method: form ? "POST" : "GET",
      headers,
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = "", ...rest] = cookie.split(";");
      const i = pair.indexOf("=");
      if (i < 1) continue;
      const name = pair.slice(0, i).trim(),
        value = pair.slice(i + 1).trim();
      // The last of a repeated attribute wins, as in a browser.
      const attributes = new Map(
        rest.map((a) => {
          const j = a.indexOf("=");
          return j < 0
            ? [a.trim().toLowerCase(), ""]
            : [a.slice(0, j).trim().toLowerCase(), a.slice(j + 1).trim()];
        }),
      );
      const path = attributes.get("path");
      if (
        (/^__(secure|host)-/i.test(name) && !attributes.has("secure")) ||
        // An empty Domain is ignored, so the cookie stays host-only.
        (/^__host-/i.test(name) && (path !== "/" || !!attributes.get("domain")))
      )
        fail("cookie_rejected");
      // A well-formed Max-Age wins over Expires; neither is a session cookie.
      const maxAge = attributes.get("max-age") ?? "";
      const until = Date.parse(attributes.get("expires") ?? "");
      const expires = /^-?\d+$/.test(maxAge)
        ? Date.now() + Number(maxAge) * 1000
        : Number.isNaN(until)
          ? undefined
          : until;
      const stored: Cookie = {
        name,
        value,
        path: path?.startsWith("/") ? path : defaultPath(u.pathname),
        ...(expires === undefined ? {} : { expires }),
      };
      const key = `${name};${stored.path}`;
      if (expires !== undefined && expires <= Date.now()) jar.delete(key);
      else jar.set(key, stored);
    }
    return response;
  }
  /** Follows redirects, native's Continue pages (meta refresh) and native's
   * JSON redirects to a page. Node's fetch sends `Sec-Fetch-Mode: cors` whatever
   * go() sets (Bun keeps `navigate`), and native then answers a redirect as
   * 200 `{"redirect": true, "url": ...}` instead of a 302. Every hop still goes
   * through go(), so only the given origins are requested. */
  async function follow(url: string, form?: Record<string, string>) {
    let current = url;
    let response = await go(current, form);
    for (let hop = 0; hop < 12; hop++) {
      const location = response.headers.get("Location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        current = new URL(location, current).href;
        response = await go(current);
        continue;
      }
      const html = await response.text();
      const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)"/.exec(
        html,
      );
      if (response.status === 200 && refresh) {
        current = new URL(unescape(refresh[1]!), current).href;
        response = await go(current);
        continue;
      }
      const redirect = response.status === 200 && jsonRedirect(response, html);
      if (redirect) {
        current = new URL(redirect, current).href;
        response = await go(current);
        continue;
      }
      return { status: response.status, url: new URL(current), html };
    }
    return fail("too_many_redirects");
  }
  return { go, follow };
}
export type Browser = ReturnType<typeof browser>;

/** Signs in with email and password exactly as a browser does: app /login, the
 * native sign-in page, its form, then the app's code flow back to the report.
 * Returns the signed-in page, which must name this account. */
export async function signIn(
  b: Browser,
  origins: Origins,
  email: string,
  password: string,
) {
  const login = await b.follow(origins.app + "/login");
  if (
    login.status !== 200 ||
    login.url.origin !== origins.auth ||
    login.url.pathname !== "/login"
  )
    fail("sign_in_page_unavailable");
  const at = login.html.indexOf('action="/form/signin"');
  const query = /name="oauth_query" value="([^"]*)"/.exec(
    login.html.slice(Math.max(at, 0)),
  );
  if (at < 0 || !query) fail("sign_in_form_unavailable");
  const home = await b.follow(origins.auth + "/form/signin", {
    oauth_query: unescape(query[1]!),
    email,
    password,
  });
  if (
    home.status !== 200 ||
    home.url.origin !== origins.app ||
    home.url.pathname !== "/"
  )
    fail("sign_in_refused");
  if (!home.html.includes(`Signed in as <strong>${email}</strong>`))
    fail("signed_in_account_mismatch");
  return home;
}
