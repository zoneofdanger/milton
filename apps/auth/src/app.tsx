/** @jsxImportSource hono/jsx */
import { Hono, type Context } from "hono";
import { raw } from "hono/html";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { HttpBindings } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { staticAssets } from "@milton/theme/assets";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { AuthService } from "./provider.ts";
import {
  APP_ORIGIN,
  AUTH_ORIGIN,
  FRESH_SESSION_MS,
  ISSUER,
  authError,
  logLine,
  safeError,
} from "./config.ts";
import {
  APP_SCHEME_ERROR,
  guardRequest,
  json,
  loadBalancerClient,
  SECURITY_HEADERS,
  TURNSTILE_CSP,
  TURNSTILE_SCRIPT,
} from "./http.ts";
import {
  EXPIRED_REQUEST_MESSAGES,
  FORM_REFUSED_MESSAGE,
  buildFormNativeRequest,
  classifyFormRefusal,
  formSuccessDestination,
  parseFormSubmission,
  type FormRefusal,
} from "./app-forms.ts";
import {
  Page as Shell,
  SignIn,
  EmailForm,
  ResetForm,
  VerifyEmail,
  EmailVerified,
  VerificationFailed,
  Consent,
  ConsentRestart,
  consentTitle,
  redirectAddress,
  Security,
  SignOutConfirm,
  SignedOut,
  SignOutError,
  type MethodSummary,
  type SessionSummary,
} from "./screens.tsx";

const END_SESSION_PATHS = [
  "/api/auth/oauth2/end-session",
  "/api/auth/oauth2/end-session/confirm",
];
/** The entities native's escapeHtml writes, and the characters they stand for. */
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
};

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
    Variables: {
      staticAsset: boolean;
      turnstile: boolean;
      sessionCookies: string[];
    };
  }>();
  app.use("*", async (c, next) => {
    const denied = guardRequest(c.req.raw);
    if (denied) c.res = denied;
    else await next();
    // The cookies native's session lookup set (a renewal, or the clearing of
    // an ended session) reach the browser with whatever answers it, before
    // the answer's own, so a later native answer about the session wins.
    const lookup = c.get("sessionCookies");
    if (lookup?.length) {
      const own = c.res.headers.getSetCookie();
      c.header("set-cookie", undefined);
      for (const cookie of [...lookup, ...own])
        c.header("set-cookie", cookie, { append: true });
    }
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
  // Native's RP-logout pages (confirm, signed out, error) in Milton's shell,
  // keeping native's status, cookies and confirmation form. Only their text
  // is read, decoded once from native's escaping and escaped again by JSX; a
  // page of any other shape is left as native wrote it.
  const signOutPage = async (c: Context, response: Response) => {
    const html = await response.clone().text();
    const text = (state: string) => {
      const found = new RegExp(
        `<p data-oidc-logout-state="${state}">([^<]*)</p>`,
      ).exec(html)?.[1];
      return found?.replace(
        /&(amp|lt|gt|quot|#39);/g,
        (_, name: string) => HTML_ENTITIES[name]!,
      );
    };
    const signedOut = text("logged-out");
    const error = text("error");
    const page = html.includes("data-oidc-logout-confirmation") ? (
      <Page title="Sign out">
        <SignOutConfirm
          action={`${AUTH_ORIGIN}/api/auth/oauth2/end-session/confirm`}
        />
      </Page>
    ) : signedOut !== undefined ? (
      <Page title="Signed out">
        <SignedOut message={signedOut} />
      </Page>
    ) : error !== undefined ? (
      <Page title="Sign-out error">
        <SignOutError message={error} />
      </Page>
    ) : undefined;
    if (!page) return undefined;
    return c.html(page, response.status as ContentfulStatusCode, {
      "set-cookie": response.headers.getSetCookie(),
    });
  };
  // The mailed verification link opens a page and changes nothing: mail
  // scanners and link previews fetch every link in a message, so the token is
  // neither checked nor logged here, and only the page's own POST (below)
  // asks native to verify. Any token gets the same page.
  app.get("/api/auth/verify-email", (c) => {
    const tokens = c.req.queries("token") ?? [];
    if (tokens.length !== 1 || !tokens[0])
      return tryAgain(c, FORM_REFUSED_MESSAGE, "/verify", 400);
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
    // An authorize native cannot answer at the client's redirect URI (no
    // client ID, an unknown one, a redirect URI never registered) goes to
    // native's error page, which leads only to a bare sign-in. The person
    // gets consent's restart page instead, and nothing from the query.
    if (
      c.req.path === "/api/auth/oauth2/authorize" &&
      destination &&
      new URL(destination, AUTH_ORIGIN).href.startsWith(ISSUER + "/error?")
    ) {
      await response.body?.cancel();
      const page = await consentRestart(c);
      for (const cookie of response.headers.getSetCookie())
        page.headers.append("set-cookie", cookie);
      return page;
    }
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
    if (
      END_SESSION_PATHS.includes(c.req.path) &&
      response.headers.get("content-type")?.startsWith("text/html")
    )
      return (await signOutPage(c, response)) ?? response;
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
  // A connection request native signed and has not expired, checked as
  // native's own hook checks a posted one.
  const liveRequest = async (query: string) =>
    verifyOAuthQueryParams(query, (await auth.provider.$context).secret);
  const notice = (value: string | undefined) =>
    value === "done"
      ? "Your request was accepted. Check your email, or sign in again to continue."
      : value === "retry"
        ? "This request could not be completed. Check your details and try again. Expired links require a new request."
        : undefined;
  app.get("/", (c) => c.redirect("/login", 303));
  // The pages a password form's refusal re-renders, with its alert and status,
  // and the inputs the alert is about when it is about what was typed.
  const signIn = (
    c: Context,
    query: URLSearchParams,
    { alert, status, refused }: FormRefusal = {},
    email?: string,
    shown = notice(c.req.query("notice")),
  ) =>
    c.html(
      <Page title="Sign in" notice={alert ? undefined : shown} alert={alert}>
        <SignIn query={oauthQuery(query)} email={email} refused={refused} />
      </Page>,
      status ?? 200,
    );
  const signUp = (
    c: Context,
    query: URLSearchParams,
    { alert, status, refused }: FormRefusal = {},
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
    { alert, status, refused }: FormRefusal = {},
  ) =>
    c.html(
      <Page title="Set a new password" alert={alert}>
        <ResetForm token={token} refused={refused} />
      </Page>,
      status ?? 200,
    );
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
  const consentRestart = (c: Context) =>
    c.html(
      <Page title="Connect an AI">
        <ConsentRestart />
      </Page>,
      400,
    );
  app.get("/login", (c) => signIn(c, new URL(c.req.url).searchParams));
  app.get("/signup", (c) => signUp(c, new URL(c.req.url).searchParams));
  // Where an email sign-up that carried a connection request lands: the
  // sign-in page for that same request. The notice comes from this path, as
  // the signature covers every parameter of the query.
  app.get("/login/check-email", async (c) => {
    const query = new URL(c.req.url).searchParams;
    const signed = oauthQuery(query);
    if (!signed) return c.redirect("/login", 303);
    if (!(await liveRequest(signed)))
      return signIn(c, new URLSearchParams(), {
        alert: EXPIRED_REQUEST_MESSAGES.signin,
        status: 400,
      });
    return signIn(
      c,
      query,
      {},
      undefined,
      "Check your email for a verification link. After you verify, come back to this tab and sign in to finish connecting your AI.",
    );
  });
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
      : tryAgain(c, FORM_REFUSED_MESSAGE, "/forgot-password", 400);
  });
  // The page shows only a request native signed, checked as native checks it
  // on Allow or Deny: the signature covers every parameter, so the page reads
  // nothing it did not sign. A changed, extended or expired query gets no form.
  app.get("/consent", async (c) => {
    const query = new URL(c.req.url).searchParams;
    const { secret } = await auth.provider.$context;
    // A signed request whose redirect_uri the screen cannot describe gets the
    // same refusal (docs/accounts.md).
    const address = (await verifyOAuthQueryParams(query.toString(), secret))
      ? redirectAddress(query)
      : null;
    if (!address) return consentRestart(c);
    return c.html(
      <Page title={consentTitle(query)}>
        <Consent query={query} address={address} />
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
    c.set("sessionCookies", [
      ...(c.get("sessionCookies") ?? []),
      ...r.headers.getSetCookie(),
    ]);
    if (!r.ok) throw authError("native_session_unavailable");
    return (await r.json()) as {
      user: { id: string; email: string; emailVerified: boolean };
      session: { id: string; createdAt: string };
    } | null;
  }
  const security = async (
    c: Context,
    { alert, status, refused }: FormRefusal = {},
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
            Date.now() - new Date(s.session.createdAt).getTime() <
              FRESH_SESSION_MS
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
    const parsed = await parseFormSubmission(c.req.raw, c.req.param("action"));
    if (parsed instanceof Response) return parsed;
    // A connection request is checked here first, as native's own hook checks
    // it, so a dead one (expired or altered) spends nothing: no rate count, no
    // Turnstile token, no password check. Its form comes back without it.
    const request = parsed.fields.get("oauth_query");
    const carriesRequest =
      !!request &&
      ["signin", "signup", "social", "consent"].includes(parsed.action);
    const expiredRequest = () =>
      parsed.action === "consent"
        ? consentRestart(c)
        : parsed.action === "signup"
          ? signUp(
              c,
              new URLSearchParams(),
              { alert: EXPIRED_REQUEST_MESSAGES.signup, status: 400 },
              {
                name: parsed.fields.get("name") ?? undefined,
                email: parsed.fields.get("email") ?? undefined,
              },
            )
          : signIn(
              c,
              new URLSearchParams(),
              { alert: EXPIRED_REQUEST_MESSAGES.signin, status: 400 },
              parsed.fields.get("email") ?? undefined,
            );
    if (carriesRequest && !(await liveRequest(request)))
      return expiredRequest();
    if (parsed.action === "revoke") {
      const s = await current(c);
      if (
        !s ||
        Date.now() - new Date(s.session.createdAt).getTime() > FRESH_SESSION_MS
      )
        return c.redirect("/login", 303);
      const target = await auth.pool.query<{ token: string }>(
        'select token from milton_auth.session where "userId"=$1 and id=$2',
        [s.user.id, parsed.fields.get("sessionId")],
      );
      if (!target.rows[0]) return json({ error: "session_missing" }, 400);
      parsed.body.token = target.rows[0].token;
      delete parsed.body.sessionId;
    }
    const response = await auth.handler(
      buildFormNativeRequest(parsed, c.req.raw.headers),
      peer(c),
    );
    let data: Record<string, unknown> = {};
    try {
      const body: unknown = await response.clone().json();
      if (body && typeof body === "object" && !Array.isArray(body))
        data = body as Record<string, unknown>;
    } catch {
      /* Native redirect responses need no JSON body. */
    }
    if (response.status >= 300 && response.status < 400) {
      const destination = response.headers.get("location");
      // Native's verification redirect says how it went, and is not followed:
      // the button's answer is a page, and no cookie (verifying signs no one
      // in). Only native's own success shows "Email verified".
      if (parsed.action === "verify-email" && destination)
        return new URL(destination, AUTH_ORIGIN).searchParams.has("error")
          ? c.html(
              <Page title="Verification link didn’t work">
                <VerificationFailed />
              </Page>,
              400,
            )
          : c.html(
              <Page title="Email verified">
                <EmailVerified />
              </Page>,
            );
      return destination ? navigate(c, response, destination) : response;
    }
    if (response.ok && typeof data.url === "string")
      return navigate(c, response, data.url);
    if (!response.ok) {
      // A request live at the check above can expire on the way to native,
      // whose hook then refuses it with a 400: the same page, whatever was
      // spent. Any other status keeps its own handling (a 5xx is uncertain).
      if (
        carriesRequest &&
        response.status === 400 &&
        data.error === "invalid_signature"
      )
        return expiredRequest();
      const outcome = classifyFormRefusal(
        parsed.action,
        response.status,
        data,
        parsed.fields,
      );
      if (outcome.kind === "form") {
        if (outcome.action === "signin")
          return signIn(c, outcome.query, outcome.refusal, outcome.email);
        if (outcome.action === "signup")
          return signUp(c, outcome.query, outcome.refusal, outcome.typed);
        if (outcome.action === "reset")
          return resetPassword(c, outcome.token, outcome.refusal);
        // Native's refusal can carry the session cookie its lookup renewed;
        // the page that replaces it sends that cookie too.
        c.set("sessionCookies", [
          ...(c.get("sessionCookies") ?? []),
          ...response.headers.getSetCookie(),
        ]);
        return security(c, outcome.refusal);
      }
      return tryAgain(c, outcome.alert, outcome.retry, outcome.status);
    }
    // Sign out and a new password answer with the sign-in page and their own
    // notice, from native's success alone: no address shows either notice.
    if (parsed.action === "signout" || parsed.action === "reset") {
      const page = await signIn(
        c,
        new URLSearchParams(),
        {},
        undefined,
        parsed.action === "signout"
          ? "You’re signed out."
          : "Your password is set. Sign in to continue.",
      );
      for (const cookie of response.headers.getSetCookie())
        page.headers.append("set-cookie", cookie);
      return page;
    }
    const redirectHeaders = new Headers({ "cache-control": "no-store" });
    for (const cookie of response.headers.getSetCookie())
      redirectHeaders.append("set-cookie", cookie);
    // A sign-up begun from an AI keeps its request: the person signs in here
    // after verifying.
    redirectHeaders.set(
      "location",
      parsed.action === "signup" && request
        ? "/login/check-email?" + new URLSearchParams(request).toString()
        : formSuccessDestination(parsed.action),
    );
    return new Response(null, { status: 303, headers: redirectHeaders });
  });
  app.onError((error, c) => {
    // One line for a failure of Milton's dependencies (the database, native),
    // with the route's pattern from the table above, never the URL. None for
    // a destination refused as unsafe, a session lookup auth.handler refused
    // or has already logged, or an authorization error kept from an app's
    // own scheme.
    const notMilton = [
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
