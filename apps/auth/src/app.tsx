/** @jsxImportSource hono/jsx */
import { Hono, type Context } from "hono";
import { raw } from "hono/html";
import type { HttpBindings } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { staticAssets } from "@milton/theme/assets";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { AuthService } from "./provider.ts";
import {
  APP_ORIGIN,
  AUTH_ORIGIN,
  ISSUER,
  authError,
  logLine,
  safeError,
} from "./config.ts";
import {
  APP_SCHEME_ERROR,
  boundedBody,
  guardRequest,
  json,
  loadBalancerClient,
  SECURITY_HEADERS,
  TURNSTILE_CSP,
  TURNSTILE_SCRIPT,
  formFields,
  unusableInput,
} from "./http.ts";
import {
  Page as Shell,
  SignIn,
  EmailForm,
  ResetForm,
  VerifyEmail,
  Consent,
  ConsentRestart,
  Security,
  type MethodSummary,
  type Refused,
  type SessionSummary,
} from "./screens.tsx";

export function createApp(
  auth: AuthService,
  assets = new URL("../public/", import.meta.url).pathname,
) {
  const statics = staticAssets(assets);
  // Every HTML response renders through here; the doctype keeps each page in
  // standards mode, as the app's pages are.
  const Page = (props: Omit<Parameters<typeof Shell>[0], "assets">) => (
    <>
      {raw("<!doctype html>")}
      {Shell({ ...props, assets: statics })}
    </>
  );
  const app = new Hono<{
    Bindings: HttpBindings;
    Variables: { staticAsset: boolean; turnstile: boolean };
  }>();
  app.use("*", async (c, next) => {
    const denied = guardRequest(c.req.raw);
    if (denied) c.res = denied;
    else await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS))
      // A served static asset keeps its own Cache-Control (immutable when the
      // URL's version matches, otherwise no-cache); all else stays no-store.
      // Only the page rendering the Turnstile widget widens the CSP.
      if (k === "content-security-policy" && c.get("turnstile"))
        c.header(k, TURNSTILE_CSP);
      else if (k !== "cache-control" || !c.get("staticAsset")) c.header(k, v);
  });
  const peer = (c: Parameters<typeof getConnInfo>[0]) => {
    const client = loadBalancerClient(c.req.header("x-forwarded-for") ?? null);
    if (client) return client;
    try {
      return getConnInfo(c).remote.address ?? "127.0.0.1";
    } catch {
      return "127.0.0.1";
    }
  };
  app.get("/health", (c) => c.json({ service: "milton-auth", status: "ok" }));
  app.get("*", async (c, next) => {
    const asset = statics.respond(c.req.raw);
    if (!asset) return next();
    c.set("staticAsset", true);
    return asset;
  });
  app.use("/fonts/*", serveStatic({ root: assets }));
  const navigate = (c: Context, response: Response, target: string) => {
    const url = new URL(target, AUTH_ORIGIN);
    if (
      url.username ||
      url.password ||
      /[\r\n]/.test(target) ||
      ["javascript:", "data:", "vbscript:", "file:", "blob:"].includes(
        url.protocol,
      ) ||
      (url.protocol === "http:" &&
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
      throw authError("unsafe_native_destination");
    // End the form submission with a new document, even for same-origin
    // authorize URLs whose later hop leaves form-action 'self'.
    return c.html(
      <Page title="Continue" refresh={url.href}>
        <p>Taking you to the next page.</p>
        <p>
          <a href={url.href}>Continue</a>
        </p>
      </Page>,
      200,
      { "set-cookie": response.headers.getSetCookie() },
    );
  };
  // The mailed verification link opens a page and changes nothing: mail
  // scanners and link previews fetch every link in a message, so the token is
  // neither checked nor logged here, and only the page's own POST (below)
  // asks native to verify. Any token gets the same page.
  app.get("/api/auth/verify-email", (c) => {
    const tokens = c.req.queries("token") ?? [];
    if (tokens.length !== 1 || !tokens[0])
      return tryAgain(c, refused, "/verify", 400);
    return c.html(
      <Page title="Verify your email">
        <VerifyEmail token={tokens[0]} />
      </Page>,
    );
  });
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const response = await auth.handler(c.req.raw, peer(c));
    const accept = c.req.header("accept") ?? "";
    const mode = c.req.header("sec-fetch-mode");
    const destination = response.headers.get("location");
    // Native validates and executes first. Only an HTML form navigation needs
    // a new document; fetch/JSON, machine POSTs and every GET keep native output.
    if (
      c.req.method === "POST" &&
      c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
        "application/x-www-form-urlencoded" &&
      mode !== "cors" &&
      !accept.includes("application/json") &&
      (mode === "navigate" || accept.includes("text/html")) &&
      response.status >= 300 &&
      response.status < 400 &&
      destination
    )
      return navigate(c, response, destination);
    return response;
  });
  // RFC 8414 §3.1: an issuer with a path also has its metadata where the
  // well-known prefix goes before that path, the first URLs MCP clients try.
  // Each is the issuer-relative document itself, through the same handler,
  // so its bytes, headers and request rules are that document's.
  for (const name of ["oauth-authorization-server", "openid-configuration"])
    app.all(`/.well-known/${name}/api/auth`, (c) =>
      auth.handler(
        new Request(
          `${ISSUER}/.well-known/${name}${new URL(c.req.url).search}`,
          {
            method: c.req.method,
            headers: c.req.raw.headers,
            signal: c.req.raw.signal,
          },
        ),
        peer(c),
      ),
    );
  const oauthQuery = (q: URLSearchParams) =>
    q.has("sig") && q.has("client_id") ? q.toString() : "";
  const notice = (value: string | undefined) =>
    value === "done"
      ? "Your request was accepted. Check your email, or sign in again to continue."
      : value === "retry"
        ? "This request could not be completed. Check your details and try again. Expired links require a new request."
        : undefined;
  app.get("/", (c) => c.redirect("/login", 303));
  // The pages a password form's refusal re-renders, with its alert and status,
  // and the inputs the alert is about when it is about what was typed.
  type Refusal = { alert?: string; status?: 400 | 429; refused?: Refused };
  const signIn = (
    c: Context,
    query: URLSearchParams,
    { alert, status, refused }: Refusal = {},
    email?: string,
  ) =>
    c.html(
      <Page
        title="Sign in"
        notice={alert ? undefined : notice(c.req.query("notice"))}
        alert={alert}
      >
        <SignIn query={oauthQuery(query)} email={email} refused={refused} />
      </Page>,
      status ?? 200,
    );
  const signUp = (
    c: Context,
    query: URLSearchParams,
    { alert, status, refused }: Refusal = {},
    typed: { name?: string; email?: string } = {},
  ) => {
    const siteKey = auth.turnstileSiteKey;
    if (siteKey) c.set("turnstile", true);
    return c.html(
      <Page
        title="Create your account"
        script={siteKey ? TURNSTILE_SCRIPT : undefined}
        alert={alert}
      >
        <SignIn
          signup
          query={oauthQuery(query)}
          turnstile={siteKey}
          {...typed}
          refused={refused}
        />
      </Page>,
      status ?? 200,
    );
  };
  const resetPassword = (
    c: Context,
    token: string,
    { alert, status, refused }: Refusal = {},
  ) =>
    c.html(
      <Page title="Set a new password" alert={alert}>
        <ResetForm token={token} refused={refused} />
      </Page>,
      status ?? 200,
    );
  // A refusal that cannot stay on its form; a dead reset link opens on it too.
  const refused =
    "This request could not be completed. Check your details or request a new link.";
  const tryAgain = (
    c: Context,
    message: string,
    retry: string,
    status: 400 | 429 | 503,
  ) =>
    c.html(
      <Page title="Please try again">
        <p role="alert" class="notice">
          {message}
        </p>
        <a href={retry}>Try again</a>
        <p>
          <a href="/verify">Resend verification</a> ·{" "}
          <a href="/forgot-password">Reset password</a>
        </p>
      </Page>,
      status,
    );
  app.get("/login", (c) => signIn(c, new URL(c.req.url).searchParams));
  app.get("/signup", (c) => signUp(c, new URL(c.req.url).searchParams));
  app.get("/verify", (c) =>
    c.html(
      <Page title="Verify your email" notice={notice(c.req.query("notice"))}>
        <EmailForm />
      </Page>,
    ),
  );
  app.get("/forgot-password", (c) =>
    c.html(
      <Page title="Set a password" notice={notice(c.req.query("notice"))}>
        <EmailForm reset />
      </Page>,
    ),
  );
  // Native sends a used, expired or unknown link here with `error` and no
  // token: answer as a dead token's submission would, without the form.
  app.get("/reset-password", (c) => {
    const token = c.req.query("token");
    return token && c.req.query("error") === undefined
      ? resetPassword(c, token)
      : tryAgain(c, refused, "/forgot-password", 400);
  });
  // The page shows only a request native signed, checked as native checks it
  // on Allow or Deny: the signature covers every parameter, so the page reads
  // nothing it did not sign. A changed, extended or expired query gets no form.
  app.get("/consent", async (c) => {
    const query = new URL(c.req.url).searchParams;
    const { secret } = await auth.provider.$context;
    if (!(await verifyOAuthQueryParams(query.toString(), secret)))
      return c.html(
        <Page title="Connect an AI">
          <ConsentRestart />
        </Page>,
        400,
      );
    return c.html(
      <Page title="Connect an AI">
        <Consent query={query} />
      </Page>,
    );
  });
  // Native's post-login page, reached only when shouldRedirect is true, and
  // Milton's is never: no flow leads here, so a visit is a client's mistake.
  app.get("/admission", (c) =>
    c.html(
      <Page title="Connection needs a retry">
        <p>
          Milton could not finish checking this account. Start the connection
          again from your AI.
        </p>
        <a href="/login">Sign in</a>
      </Page>,
      400,
    ),
  );
  async function current(c: Context) {
    const r = await auth.handler(
      new Request(AUTH_ORIGIN + "/api/auth/get-session", {
        headers: c.req.raw.headers,
      }),
      peer(c),
    );
    if (!r.ok) throw authError("native_session_unavailable");
    return (await r.json()) as {
      user: { id: string; email: string; emailVerified: boolean };
      session: { id: string; createdAt: string };
    } | null;
  }
  const security = async (
    c: Context,
    { alert, status, refused }: Refusal = {},
  ) => {
    const s = await current(c);
    if (!s) return c.redirect("/login", 303);
    const methods = await auth.pool.query<MethodSummary>(
      'select id,"providerId" from milton_auth.account where "userId"=$1 order by id limit 8',
      [s.user.id],
    );
    const sessions = await auth.pool.query<SessionSummary>(
      'select id,"createdAt","expiresAt",id=$2 as current from milton_auth.session where "userId"=$1 and "expiresAt">now() order by "createdAt" desc limit 64',
      [s.user.id, s.session.id],
    );
    return c.html(
      <Page
        title="Account security"
        notice={alert ? undefined : notice(c.req.query("notice"))}
        alert={alert}
        homeHref={APP_ORIGIN + "/login"}
      >
        <Security
          email={s.user.email}
          fresh={
            s.user.emailVerified &&
            Date.now() - new Date(s.session.createdAt).getTime() < 300000
          }
          methods={methods.rows}
          sessions={sessions.rows}
          refused={refused}
        />
      </Page>,
      status ?? 200,
    );
  };
  app.get("/security", (c) => security(c));
  app.post("/form/:action", async (c) => {
    if (c.req.header("origin") !== AUTH_ORIGIN)
      return json({ error: "same_origin_required" }, 403);
    const raw = await boundedBody(c.req.raw);
    if (raw instanceof Response) return raw;
    const f = formFields(raw);
    if (!f) return json({ error: "invalid_body" }, 400);
    if ([...new Set(f.keys())].some((k) => f.getAll(k).length > 1))
      return json({ error: "ambiguous_form" }, 400);
    // Some actions read the database here, before native's own guards.
    if (unusableInput([...f])) return json({ error: "invalid_body" }, 400);
    const action = c.req.param("action");
    const mapping: Record<string, string> = {
      signin: "/sign-in/email",
      signup: "/sign-up/email",
      social: "/sign-in/social",
      forgot: "/request-password-reset",
      verify: "/send-verification-email",
      "verify-email": "/verify-email",
      reset: "/reset-password",
      change: "/change-password",
      link: "/link-social",
      unlink: "/unlink-account",
      revoke: "/revoke-session",
      "revoke-others": "/revoke-other-sessions",
      signout: "/sign-out",
      consent: "/oauth2/consent",
    };
    const path = mapping[action];
    if (!path) return json({ error: "unknown_action" }, 404);
    const body: Record<string, unknown> = Object.fromEntries(f);
    if (body.oauth_query === "") delete body.oauth_query;
    if (action === "consent") body.accept = f.get("accept") === "true";
    else if (["social", "link", "signin", "signup", "verify"].includes(action))
      body.callbackURL = AUTH_ORIGIN + "/security";
    if (action === "change") body.revokeOtherSessions = true;
    if (action === "revoke") {
      const s = await current(c);
      if (!s || Date.now() - new Date(s.session.createdAt).getTime() > 300000)
        return c.redirect("/login", 303);
      const target = await auth.pool.query<{ token: string }>(
        'select token from milton_auth.session where "userId"=$1 and id=$2',
        [s.user.id, f.get("sessionId")],
      );
      if (!target.rows[0]) return json({ error: "session_missing" }, 400);
      body.token = target.rows[0].token;
      delete body.sessionId;
    }
    const headers = new Headers(c.req.raw.headers);
    headers.set("content-type", "application/json");
    headers.delete("content-length");
    // The Turnstile widget's form field becomes the header the wrapper's
    // siteverify check reads; a header the browser sent is never forwarded.
    const captchaToken = f.get("cf-turnstile-response");
    delete body["cf-turnstile-response"];
    headers.delete("x-captcha-response");
    if (action === "signup" && captchaToken)
      headers.set("x-captcha-response", captchaToken);
    // Native's verification is a GET; the verification page's POST asks it
    // with the token alone and the server's destination, and no browser
    // header, so it lands where a followed link always did.
    const response = await auth.handler(
      action === "verify-email"
        ? new Request(
            AUTH_ORIGIN +
              "/api/auth/verify-email?" +
              new URLSearchParams({
                token: f.get("token") ?? "",
                callbackURL: AUTH_ORIGIN + "/security",
              }).toString(),
          )
        : new Request(AUTH_ORIGIN + "/api/auth" + path, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
      peer(c),
    );
    const redirectHeaders = new Headers({ "cache-control": "no-store" });
    for (const cookie of response.headers.getSetCookie())
      redirectHeaders.append("set-cookie", cookie);
    let data: Record<string, unknown> = {};
    try {
      data = (await response.clone().json()) as Record<string, unknown>;
    } catch {
      /* Native redirect responses need no JSON body. */
    }
    if (response.status >= 300 && response.status < 400) {
      const destination = response.headers.get("location");
      return destination ? navigate(c, response, destination) : response;
    }
    if (response.ok && typeof data.url === "string")
      return navigate(c, response, data.url);
    if (!response.ok) {
      const key = String(data.error ?? data.code ?? "");
      const messages: Record<string, string> = {
        password_policy:
          "Use 8–128 Unicode characters and avoid common passwords. Spaces are preserved.",
        EMAIL_NOT_VERIFIED:
          "Verify your email before signing in. You can request a new verification email.",
        INVALID_EMAIL_OR_PASSWORD:
          "The email or password could not be verified. Try again or request a password reset.",
        fresh_signin_required:
          "Sign in again before changing your account security.",
        SESSION_NOT_FRESH:
          "Sign in again before changing your account security.",
        FAILED_TO_UNLINK_LAST_ACCOUNT:
          "Keep at least one working sign-in method.",
        rate_limited: "Too many attempts. Wait a minute and try again.",
        captcha_required:
          "Milton could not confirm you are a person. Try again; the check runs on the sign-up page.",
        captcha_refused:
          "Milton could not confirm you are a person. Try again; the check runs on the sign-up page.",
        captcha_unavailable:
          "Milton could not run its check that you are a person. Nothing was created. Try again shortly, or continue with Google or GitHub.",
        busy_retry: "Milton is busy. Try again shortly.",
      };
      const alert =
        messages[key] ??
        (response.status === 429
          ? "Too many attempts. Wait a minute and try again."
          : refused);
      // A password form's refusal shows on that same form, with what was typed
      // except the password. Not a 5xx (its outcome is uncertain), nor a dead
      // reset link, which needs a new email.
      if (
        response.status >= 400 &&
        response.status < 500 &&
        !(action === "reset" && key === "INVALID_TOKEN")
      ) {
        const refusal: Refusal = {
          alert,
          status: response.status === 429 ? 429 : 400,
          // The inputs it is about, when it is about what was typed: the new
          // password for the policy, and both of sign-in's for a wrong pair.
          // Any other refusal (a rate limit, the person check, a stale sign-in,
          // an unverified email) is about no input; its alert announces it once.
          refused:
            key === "password_policy"
              ? { field: action === "signup" ? "password" : "newPassword" }
              : key === "INVALID_EMAIL_OR_PASSWORD"
                ? {}
                : undefined,
        };
        const query = new URLSearchParams(f.get("oauth_query") ?? "");
        const email = f.get("email") ?? undefined;
        if (action === "signin") return signIn(c, query, refusal, email);
        if (action === "signup")
          return signUp(c, query, refusal, {
            name: f.get("name") ?? undefined,
            email,
          });
        if (action === "reset")
          return resetPassword(c, f.get("token") ?? "", refusal);
        if (action === "change") return security(c, refusal);
      }
      const retry =
        action === "signup"
          ? "/signup"
          : action === "signin"
            ? "/login"
            : action === "reset"
              ? "/forgot-password"
              : action === "verify-email"
                ? "/verify"
                : "/security";
      return tryAgain(
        c,
        key === "captcha_unavailable"
          ? alert
          : response.status === 503
            ? "Milton could not confirm the outcome. Try signing in or request a new link before repeating a security change."
            : alert,
        retry,
        response.status === 503 ? 503 : response.status === 429 ? 429 : 400,
      );
    }
    const destination = ["signin", "social", "signout", "reset"].includes(
      action,
    )
      ? "/login"
      : ["signup", "verify"].includes(action)
        ? "/verify"
        : action === "forgot"
          ? "/forgot-password"
          : "/security";
    redirectHeaders.set(
      "location",
      destination + "?notice=" + (response.ok ? "done" : "retry"),
    );
    return new Response(null, { status: 303, headers: redirectHeaders });
  });
  app.onError((error, c) => {
    // One line for a failure of Milton's dependencies (the database, native),
    // with the route's pattern from the table above, never the URL. None for
    // a failure reading the request (the client's), a destination refused as
    // unsafe, or a session lookup auth.handler refused or has already logged.
    const notMilton = [
      "client_request",
      "unsafe_native_destination",
      "native_session_unavailable",
      APP_SCHEME_ERROR,
    ].includes(error.message);
    if (!notMilton)
      logLine("auth_request", {
        ...safeError(error),
        where: c.req.routePath,
      });
    return c.html(
      <Page title="Please try again">
        <p>
          Milton could not complete this request. Start a new sign-in or request
          a fresh email link.
        </p>
        <a href="/login">Sign in</a>
      </Page>,
      // An authorization error kept from an app's own scheme is the request's
      // fault, not an outage: anyone can send that link, so it must not count
      // toward auth's 5xx page.
      error.message === APP_SCHEME_ERROR ? 400 : 503,
    );
  });
  app.notFound((c) =>
    c.html(
      <Page title="Page not found">
        <a href="/login">Back to sign-in</a>
      </Page>,
      404,
    ),
  );
  return app;
}
