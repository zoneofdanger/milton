import { isIP } from "node:net";
import { APIError } from "better-auth/api";
import { isBrowserFetchRequest } from "@better-auth/core/utils/fetch-metadata";
import { isCimdClientIdUrlCandidate } from "@better-auth/cimd";
import { z } from "zod";
import {
  AUTH_ORIGIN,
  MCP_RESOURCE,
  MCP_SCOPES,
  authError,
  safeError,
  type Config,
} from "./config.ts";
import { mailRecipientFits, verificationLinkFits } from "./mail.ts";
import {
  APP_SCHEME_ERROR,
  boundedBody,
  formFields,
  guardRequest,
  hasDuplicateFormKeys,
  json,
  unusableInput,
} from "./http.ts";

/** Any https client metadata URL on a DNS name. The plugin also refuses
 * private hosts, and fetchClientMetadataResource pins public addresses. */
export function metadataDocumentUrlAllowed(clientIdUrl: string): boolean {
  if (!URL.canParse(clientIdUrl)) return false;
  const url = new URL(clientIdUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !clientIdUrl.includes("#") &&
    isIP(host) === 0 &&
    host !== "localhost" &&
    !host.endsWith(".localhost")
  );
}

/** The authorization error a destination would carry to an app's own scheme:
 * its `error` (query or fragment) when the destination is not https and not
 * http on a loopback name (the only http a client may register), and
 * "unparsable" for one no parser reads. Undefined for a web destination or
 * one without an error. */
export function appSchemeError(destination: string): string | undefined {
  if (!URL.canParse(destination, AUTH_ORIGIN)) return "unparsable";
  const url = new URL(destination, AUTH_ORIGIN);
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    return undefined;
  return (
    url.searchParams.get("error") ??
    new URLSearchParams(url.hash.slice(1)).get("error") ??
    undefined
  );
}

export const invalid = () =>
  new APIError("BAD_REQUEST", { error: "invalid_grant" });

// Final, not a retry: the app answered an admission 410, the account's
// deletion having begun. Whichever path admits, the person reads this.
export const ACCOUNT_DELETING = {
  error: "account_deleting",
  message: "This Milton account is being deleted.",
};

export const accountDeleting = () =>
  new APIError("FORBIDDEN", ACCOUNT_DELETING);

// What a Turnstile-guarded sign-up must carry. The length ceiling is the
// wrapper's own, not native's (Better Auth's z.email() sets none): mail
// capture's bound on a recipient.
const signUpEmail = z.email().refine(mailRecipientFits);

// The field native builds a destination from, and the page it leads to, for
// each request that can mail a link or start a social callback.
const DESTINATIONS = new Map<string, [string, string]>([
  ["/request-password-reset", ["redirectTo", "/reset-password"]],
  ["/sign-up/email", ["callbackURL", "/security"]],
  ["/send-verification-email", ["callbackURL", "/security"]],
  ["/sign-in/social", ["callbackURL", "/security"]],
  ["/link-social", ["callbackURL", "/security"]],
]);

const UNSENDABLE_REDIRECT_URI = /[^\x20-\x7e]/;

const SENSITIVE_JSON_KEYS = new Set([
  "token",
  "password",
  "accessToken",
  "refreshToken",
  "idToken",
]);

export type PreparedNativeRequest = {
  path: string;
  body: Record<string, unknown>;
  source: string;
  target: string;
  mediaType: string;
  turnstileOn: boolean;
  malformed: () => Response;
};

/** Inspect, validate, and normalize an incoming `/api/auth/*` request before
 * database work. Step order is pinned:
 * 1. `guardRequest`, media type check, `boundedBody` read, JSON/form parse.
 * 2. Input, recipient, verification-link, OAuth profile/capability, CIMD
 *    end-session, redirect URI, and introspect checks on the UN-REWRITTEN body.
 * 3. `DESTINATIONS` rewrite, followed-link rewrite, MCP authorize
 *    `offline_access` rewrite, post-rewrite 16 KiB size check, and Turnstile
 *    email check. */
export async function prepareNativeRequest(
  request: Request,
  config: Pick<Config, "AUTH_APP_CLIENT_ID" | "AUTH_TURNSTILE_SECRET_KEY">,
): Promise<Response | PreparedNativeRequest> {
  const denied = guardRequest(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const path = url.pathname.slice(9);
  let source = "";
  let body: Record<string, unknown> = {};
  let badEscape = false;
  // Native lowercases the type and parses by it, so every body guard below
  // reads this one value, and native is sent only this value. Any other POST
  // type is refused before native, as is a combined (comma-joined) header,
  // whose later types some runtimes' formData() honours.
  const contentType = request.headers.get("content-type") ?? "";
  const mediaType = contentType.split(";")[0]!.trim().toLowerCase();
  if (
    request.method === "POST" &&
    (contentType.includes(",") ||
      (mediaType !== "application/json" &&
        mediaType !== "application/x-www-form-urlencoded"))
  )
    return json({ error: "unsupported_media_type" }, 415);
  try {
    const read = await boundedBody(request);
    if (read instanceof Response) return read;
    source = read;
    // Native is sent the body re-serialised from what the guards read, so
    // no later decode (a BOM strip, another parser) can find a field the
    // guards did not see.
    if (source && mediaType === "application/json") {
      body = JSON.parse(source);
      source = JSON.stringify(body);
    } else if (source) {
      const fields = formFields(source);
      if (!fields) badEscape = true;
      else {
        body = Object.fromEntries(fields);
        source = fields.toString();
      }
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return json({ error: "invalid_body" }, 400);
  } catch (error) {
    // JSON that does not parse is the client's; the read has already
    // answered the client's other faults. Anything else is Milton's own,
    // answered as the failures below are: one line, then 503.
    if (error instanceof SyntaxError)
      return json({ error: "invalid_body" }, 400);
    console.error("auth_request", safeError(error));
    return json({ error: "retryable_dependency_failure" }, 503);
  }
  // A request a client made wrong is refused before any database work, so a
  // 5xx stays for Milton's own failures. Its answer is the invalid-request
  // code of its kind: OAuth's own on OAuth paths (RFC 7591 §3.2.2 for
  // registration, RFC 6749 §5.2 otherwise), the wrapper's elsewhere.
  const malformed = () =>
    json(
      {
        error:
          path === "/oauth2/register"
            ? "invalid_client_metadata"
            : path.startsWith("/oauth2/")
              ? "invalid_request"
              : "invalid_body",
      },
      400,
    );
  if (
    badEscape ||
    unusableInput(body) ||
    unusableInput([...url.searchParams]) ||
    // Native's OAuth hook reads it as text before any type check.
    (body.oauth_query !== undefined && typeof body.oauth_query !== "string")
  )
    return malformed();
  // Mail capture refuses a recipient or link it cannot send only once native
  // has created the account, which then can never be verified. So both are
  // held here, before native, to mail capture's own checks (mail.ts).
  if (typeof body.email === "string" && !mailRecipientFits(body.email))
    return json({ error: "invalid_email" }, 400);
  // The link goes to the body's `email` only where native mails that
  // address; a social start or link ignores the field and mails the
  // provider's, so its callback is measured for the longest one.
  const mailedTo =
    typeof body.email === "string" &&
    ["/sign-up/email", "/sign-in/email", "/send-verification-email"].includes(
      path,
    )
      ? body.email
      : undefined;
  if (
    typeof body.callbackURL === "string" &&
    !(await verificationLinkFits(body.callbackURL, mailedTo))
  )
    return malformed();
  if (path === "/oauth2/register" && request.headers.has("authorization"))
    return json({ error: "public_registration_only" }, 403);
  if (
    path.startsWith("/oauth2/") &&
    (body.client_assertion ||
      request.headers.has("dpop") ||
      ["dpop_jkt", "claims", "request", "request_uri"].some((key) =>
        url.searchParams.has(key),
      ) ||
      body.dpop_jkt ||
      body.claims ||
      (body.token_endpoint_auth_method &&
        (typeof body.token_endpoint_auth_method !== "string" ||
          !["none", "client_secret_post", "client_secret_basic"].includes(
            body.token_endpoint_auth_method,
          ))))
  )
    return json({ error: "unsupported_oauth_profile" }, 400);
  if (
    path.startsWith("/oauth2/") &&
    Object.keys(body).some(
      (key) =>
        key.startsWith("backchannel_") ||
        [
          "enable_end_session",
          "skip_consent",
          "require_pkce",
          "client_credentials_scopes",
          "metadata",
          "cnf",
          "dpop_jkt",
          "token_binding",
          "dpop_bound_access_tokens",
          "jwks",
          "jwks_uri",
          "subject_type",
          "post_logout_redirect_uris",
        ].includes(key),
    )
  )
    return json({ error: "client_capability_refused" }, 400);
  // A document client (an https client ID) can never end a session: the
  // plugin refuses a document holding enable_end_session, and a refresh
  // never sets it. So end-session gives native's own refusal of an unknown
  // logout client before native would fetch the document: to a browser
  // navigation, as native decides one, native's logout error page. A
  // repeated client_id is left to native, which refuses it before any
  // fetch.
  if (
    path === "/oauth2/end-session" &&
    url.searchParams.getAll("client_id").length === 1 &&
    isCimdClientIdUrlCandidate(url.searchParams.get("client_id")!)
  ) {
    const unknown = "The logout client does not exist";
    const accept = request.headers.get("accept") ?? "";
    if (
      !isBrowserFetchRequest(request.headers) &&
      (request.headers.get("sec-fetch-mode") === "navigate" ||
        accept.includes("text/html") ||
        accept.includes("application/xhtml+xml"))
    )
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Logout error</title></head><body><main><h1>Logout error</h1><p data-oidc-logout-state="error">${unknown}</p></main></body></html>`,
        {
          status: 400,
          headers: {
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
            "content-type": "text/html; charset=utf-8",
            pragma: "no-cache",
            "x-content-type-options": "nosniff",
          },
        },
      );
    const refused = json(
      { error: "invalid_client", error_description: unknown },
      400,
    );
    refused.headers.set("pragma", "no-cache");
    return refused;
  }
  // A redirect URI whose query already has an `error` key would read as an
  // error even when it carries a code (so its app would get the error page
  // after Allow). One with a character outside printable ASCII (a control
  // character, or any non-ASCII) cannot be sent as written in a Location
  // header: native answers its error redirect with a 5xx. So registration
  // refuses both, and an authorize naming such a URI (a client registered
  // before this rule, or a document client, which skips registration) gets
  // the error page before native runs.
  if (
    path === "/oauth2/register" &&
    Array.isArray(body.redirect_uris) &&
    body.redirect_uris.some(
      (uri) =>
        typeof uri === "string" &&
        (UNSENDABLE_REDIRECT_URI.test(uri) ||
          (URL.canParse(uri) && new URL(uri).searchParams.has("error"))),
    )
  )
    return json({ error: "invalid_redirect_uri" }, 400);
  if (
    path === "/oauth2/authorize" &&
    url.searchParams
      .getAll("redirect_uri")
      .some((uri) => UNSENDABLE_REDIRECT_URI.test(uri))
  )
    throw authError(APP_SCHEME_ERROR);
  if (
    path === "/oauth2/introspect" &&
    (request.method !== "POST" ||
      request.headers.has("authorization") ||
      body.client_id !== config.AUTH_APP_CLIENT_ID ||
      mediaType !== "application/x-www-form-urlencoded" ||
      [
        "client_id",
        "client_secret",
        "client_assertion",
        "client_assertion_type",
      ].some((key) => url.searchParams.has(key)) ||
      body.client_assertion)
  )
    return json({ error: "introspection_caller_refused" }, 403);
  if (source && mediaType === "application/x-www-form-urlencoded") {
    const fields = new URLSearchParams(source);
    if (hasDuplicateFormKeys(fields))
      return json({ error: "ambiguous_form" }, 400);
  }
  // The server chooses where a mailed link leads, whatever the request
  // carried: a reset link to the reset form, a verification link (sign-up,
  // resend, or a social registration whose email is unverified) to account
  // security, the destinations the app's own forms send. A social sign-in or
  // link start names no other destination: native sends whoever follows its
  // callback with a foreign state to the start's error destination.
  const destination = DESTINATIONS.get(path);
  if (destination) {
    delete body.errorCallbackURL;
    delete body.newUserCallbackURL;
    body[destination[0]] = AUTH_ORIGIN + destination[1];
    source =
      mediaType === "application/json"
        ? JSON.stringify(body)
        : new URLSearchParams(body as Record<string, string>).toString();
  }
  // A refresh that names its scope gets a new refresh token holding only
  // that scope, so one without offline_access would be the family's last.
  // offline_access is added as on authorize (below): every refresh token
  // native issues for an MCP approval holds it, so the scope check still
  // passes. A missing scope is native's, and keeps the stored scopes.
  if (
    path === "/oauth2/token" &&
    body.grant_type === "refresh_token" &&
    typeof body.scope === "string" &&
    !body.scope.split(" ").includes("offline_access")
  ) {
    body.scope += " offline_access";
    source =
      mediaType === "application/json"
        ? JSON.stringify(body)
        : new URLSearchParams(body as Record<string, string>).toString();
  }
  // So is where a followed link leads, whatever destination it names, live
  // token or dead: native sends a dead token to the link's own callback.
  let target = request.url;
  const followed =
    path === "/verify-email"
      ? "/security"
      : /^\/reset-password\/[^/]+$/.test(path)
        ? "/reset-password"
        : undefined;
  if (followed) {
    const rewritten = new URL(request.url);
    rewritten.searchParams.set("callbackURL", AUTH_ORIGIN + followed);
    target = rewritten.href;
  }
  // Every authorization for the MCP resource carries offline_access, so it
  // gets a refresh token whether or not the AI asked (Peter, 2026-12-08): the
  // MCP spec leaves refresh issuance to the server and keeps offline_access
  // out of challenges, so an AI asks for only milton:read milton:write. Native
  // parses and signs this rewritten query, so the consent screen, the code and
  // every token carry it. A repeated or missing scope or resource is native's.
  // One naming no scope at all gets the MCP scopes by name: native would ask
  // for every scope the client registered, and a client registered since
  // milton:voice exists holds it too, which only a voice sign-in may ask for
  // (provider-oauth.ts). Clients registered before it held exactly these six.
  const scopes = url.searchParams.getAll("scope");
  const resources = url.searchParams.getAll("resource");
  if (
    path === "/oauth2/authorize" &&
    request.method === "GET" &&
    resources.length === 1 &&
    resources[0] === MCP_RESOURCE &&
    scopes.length <= 1 &&
    !scopes[0]?.split(" ").includes("offline_access")
  ) {
    const rewritten = new URL(request.url);
    rewritten.searchParams.set(
      "scope",
      scopes.length ? scopes[0] + " offline_access" : MCP_SCOPES.join(" "),
    );
    target = rewritten.href;
  }
  // Re-encoding can grow the body, so the rebuilt body meets the incoming
  // limit too, before any database work.
  if (Buffer.byteLength(source) > 16384)
    return json({ error: "request_too_large" }, 413);
  // With Turnstile on, a sign-up reaches siteverify only with an email the
  // per-email bucket keys, so an empty body cannot skip that bucket.
  const turnstileOn =
    path === "/sign-up/email" && !!config.AUTH_TURNSTILE_SECRET_KEY;
  if (turnstileOn && !signUpEmail.safeParse(body.email).success)
    return json({ error: "invalid_email" }, 400);

  return {
    path,
    body,
    source,
    target,
    mediaType,
    turnstileOn,
    malformed,
  };
}

/** Build the sanitized Request forwarded to Better Auth with rewritten target,
 * sanitized transport/body headers, and post-rewrite serialized body. */
export function buildNativeRequest(
  request: Request,
  prepared: Pick<
    PreparedNativeRequest,
    "path" | "source" | "target" | "mediaType"
  >,
  ip: string,
): Request {
  const headers = new Headers(request.headers);
  for (const key of [
    "forwarded",
    "x-forwarded-for",
    "x-real-ip",
    "x-client-ip",
    "x-milton-transport-ip",
    "x-captcha-response",
  ])
    headers.delete(key);
  headers.set("x-milton-transport-ip", ip);
  if (request.method === "POST")
    headers.set("content-type", prepared.mediaType);
  if (prepared.path === "/oauth2/register") headers.delete("cookie");
  // The rebuilt body has its own length, and no client header may
  // describe the original bytes.
  for (const key of [
    "content-length",
    "content-encoding",
    "transfer-encoding",
    "content-md5",
    "digest",
    "content-digest",
  ])
    headers.delete(key);
  return new Request(prepared.target, {
    method: request.method,
    headers,
    ...(request.method === "POST" ? { body: prepared.source } : {}),
    signal: request.signal,
  });
}

/** Project Better Auth's `.well-known` discovery document to the OAuth/OIDC
 * profile Milton actually supports. */
export function projectWellKnownMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const projected: Record<string, unknown> = { ...metadata };
  projected.token_endpoint_auth_methods_supported = [
    "none",
    "client_secret_basic",
    "client_secret_post",
  ];
  projected.introspection_endpoint_auth_methods_supported = [
    "client_secret_post",
  ];
  // A public client revokes its own token with its client ID alone.
  projected.revocation_endpoint_auth_methods_supported = [
    "none",
    "client_secret_basic",
    "client_secret_post",
  ];
  // The wrapper refuses the claims parameter above. Native refuses
  // prompt=select_account (no account chooser), and sends
  // prompt=create to sign-in, not account creation.
  projected.claims_parameter_supported = false;
  projected.prompt_values_supported = ["login", "consent", "none"];
  delete projected.dpop_signing_alg_values_supported;
  delete projected.token_endpoint_auth_signing_alg_values_supported;
  delete projected.introspection_endpoint_auth_signing_alg_values_supported;
  delete projected.revocation_endpoint_auth_signing_alg_values_supported;
  projected.backchannel_logout_supported = false;
  projected.backchannel_logout_session_supported = false;
  return projected;
}

/** Recursively strip sensitive credential/token fields from native JSON responses. */
export function scrubSensitiveJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubSensitiveJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SENSITIVE_JSON_KEYS.has(key))
        .map(([key, item]) => [key, scrubSensitiveJson(item)]),
    );
  }
  return value;
}

// RFC 6750 §3: a refused bearer gets its challenge; a request with no
// credentials gets a bare one. Every UserInfo 401 is this one answer,
// whether the binding check or native refused the token.
export function refusedTokenResponse(bearer: string | undefined): Response {
  const refused = json({ error: "invalid_token" }, 401);
  refused.headers.set(
    "www-authenticate",
    bearer ? 'Bearer error="invalid_token"' : "Bearer",
  );
  return refused;
}
