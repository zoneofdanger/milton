/** @jsxImportSource hono/jsx */
import { navigation, page } from "./pages";
import { cookieValue, type PageContext } from "./auth-session";
import {
  beginLogin,
  cookieName,
  endSessionUrl,
  finishLogin,
  removeSession,
  switchAccountState,
} from "./auth-oidc";
import { keyAttemptSource, KeyAttemptsLimited, keyLookupGate } from "./handler";
import { MEMO_ROUTE_META, renderMemoPage } from "./memo-pages";
import { route, type BrowserRouter } from "./route";

/** Auth refuses a network's 31st authorize request in a minute
 * (apps/auth/src/provider.ts, rateLimit.customRules "/oauth2/authorize":
 * window 60, max 30), and every sign-in start leads to at least one, so
 * starting more than that from one network buys nothing. */
const LOGIN_STARTS_PER_MINUTE = 30;
/** Each GET /login writes (beginLogin: two bounded sweeps and a flow insert, in
 * one transaction on the shared pool), so this bounds those writes per network
 * before any database work, using the connection-key gate (handler.ts). It is
 * per process and in memory: the app runs at most 3 instances, so a network
 * can start up to 3 times this. That is enough to bound write load, which is
 * the point; it is not an exact quota. */
export const loginStartGate = () =>
  keyLookupGate(
    // No cap on starts at once, overall or per network: each is one short
    // transaction, and the rate below is the bound.
    Infinity,
    // Networks remembered, least recently used evicted. A bucket idle for a
    // minute has refilled, so evicting it forgets nothing unless more than
    // this many networks start sign-ins within a minute.
    10_000,
    // A burst of 30, refilled at 30 a minute.
    LOGIN_STARTS_PER_MINUTE,
    LOGIN_STARTS_PER_MINUTE,
    // A start costs its whole token, whatever its outcome.
    1,
    Infinity,
  );

const withRecovery =
  (fn: (ctx: PageContext) => Response | Promise<Response>) =>
  (ctx: PageContext) => {
    ctx.loginRecovery = "/login";
    return fn(ctx);
  };

/** Native auth hosts login, consent, passwords and security management. The app
 * handles only its own exact OIDC callback and separate host-only cookie. */
export function registerLoginRoutes(
  app: BrowserRouter,
  loginStarts: ReturnType<typeof loginStartGate>,
) {
  route(
    app,
    "/",
    {
      GET: withRecovery(async (ctx) => {
        const user = await ctx.session();
        if (!user)
          return page(
            "Make your agents write like you.",
            <>
              <p>
                Keep writing examples you approve, ready for connected AIs to
                use in your next email or message.
              </p>
              <p>
                <a class="button" href="/login">
                  Sign in to Milton
                </a>
              </p>
              <p>
                New to Milton? Try it free for 30 days. No credit card required.
                Then $5.01 USD/month if you add a card.
              </p>
              <p>
                <a href="https://www.meetmilton.com/pricing">Pricing</a>
                {" · "}
                <a href="https://www.meetmilton.com/privacy">Privacy</a>
                {" · "}
                <a href="https://www.meetmilton.com/terms">Terms</a>
              </p>
            </>,
          );
        return renderMemoPage(ctx, user);
      }),
    },
    MEMO_ROUTE_META,
  );

  route(app, "/login", {
    GET: withRecovery(async (ctx) => {
      const { config, request, url, writeCookie } = ctx;
      const destination = url.searchParams.get("next");
      const next =
        destination === "/account/delete" || destination === "/assistants"
          ? destination
          : "/";
      let result: Awaited<ReturnType<typeof beginLogin>>;
      try {
        result = (await loginStarts(keyAttemptSource(request), async () => ({
          ok: true as const,
          value: await beginLogin(
            config,
            next,
            url.searchParams.get("fresh") === "1",
          ),
        })))!;
      } catch (error) {
        if (!(error instanceof KeyAttemptsLimited)) throw error;
        // The auth service's own words for its rate limits (apps/auth/src/app.tsx).
        const refused = page(
          "Unable to continue",
          <p>Too many attempts. Wait a minute and try again.</p>,
          429,
        );
        refused.headers.set("Retry-After", String(error.retryAfter));
        return refused;
      }
      writeCookie(cookieName(config, "login"), result.browser, 600);
      return Response.redirect(result.url, 303);
    }),
  });

  route(app, "/logout", {
    POST: withRecovery(async (ctx) => {
      const { config, request, readForm, writeCookie } = ctx;
      const switching = (await readForm()).get("next") === "login";
      // Local authority is removed before the outbound logout request. Fixed
      // client/callback/state only: no ID token, secret or untrusted metadata in
      // its URL.
      await removeSession(
        config,
        cookieValue(request, cookieName(config, "session")),
      );
      writeCookie(cookieName(config, "session"), "", 0);
      writeCookie(ctx.csrfName, "", 0);
      writeCookie(cookieName(config, "login"), "", 0);
      return navigation((await endSessionUrl(config, switching)).href);
    }),
  });

  route(app, "/auth/callback", {
    GET: withRecovery(async (ctx) => {
      const { config, request, url, writeCookie, rotateCsrf } = ctx;
      const result = await finishLogin(
        config,
        url,
        cookieValue(request, cookieName(config, "login")),
      );
      await removeSession(
        config,
        cookieValue(request, cookieName(config, "session")),
      );
      writeCookie(cookieName(config, "login"), "", 0);
      writeCookie(cookieName(config, "session"), result.token, result.maxAge);
      rotateCsrf();
      return Response.redirect(config.appOrigin + result.destination, 303);
    }),
  });

  route(app, "/auth/logged-out", {
    GET: withRecovery(async (ctx) => {
      const { config, url, session } = ctx;
      // Local authority ended on the CSRF-protected POST. A delayed or foreign
      // GET callback must never sign out a newer app session.
      if (await session())
        return Response.redirect(config.appOrigin + "/", 303);
      // "Switch account": only the exact fixed logout state, never a URL, leads
      // on to Milton's own sign-in, which always asks the auth service to show it.
      const state = url.searchParams.getAll("state");
      if (state.length === 1 && state[0] === switchAccountState)
        return Response.redirect(config.appOrigin + "/login?fresh=1", 303);
      return page(
        "Signed out",
        <>
          <p>
            This browser is signed out of Milton. Your connected AIs stay
            connected.
          </p>
          <p>
            <a href="/login">Sign in</a>
          </p>
        </>,
      );
    }),
  });

  route(app, "/account/security", {
    GET: withRecovery(async (ctx) => {
      await ctx.signedIn();
      return Response.redirect(new URL("/security", ctx.config.issuer), 303);
    }),
  });
}
