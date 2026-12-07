/** @jsxImportSource hono/jsx */
import { Hono } from "hono";
import type { RuntimeConfig } from "./config";
import { isLoopback } from "./config";
import { StoreError } from "./store";
import { AuthError } from "./token";
import { notFoundPage, page } from "./pages";
import { pageContext } from "./auth-session";
import { registerAssistantsRoutes } from "./auth-assistants";
import { registerKeyRoutes } from "./auth-keys";
import { registerAccountRoutes } from "./auth-account";
import { loginStartGate, registerLoginRoutes } from "./auth-login";
import { logUnexpected } from "./error-log";
import { registerBillingRoutes } from "./billing";
import { registerMemoRoutes } from "./memo-pages";
import { finalizeBrowserResponse, type BrowserEnv } from "./route";

export function browserApp(config: RuntimeConfig) {
  const secure = !isLoopback(new URL(config.appOrigin).hostname);
  const csrfName = secure ? "__Host-milton-csrf" : "milton-csrf";
  const loginStarts = loginStartGate();
  const app = new Hono<BrowserEnv>();

  app.use("*", async (c, next) => {
    const ctx = pageContext(config, c.req.raw, secure, csrfName);
    c.set("page", ctx);
    await next();
    c.res = finalizeBrowserResponse(c.res, ctx.cookies);
  });

  registerMemoRoutes(app);
  registerAssistantsRoutes(app);
  registerKeyRoutes(app);
  registerAccountRoutes(app);
  registerBillingRoutes(app);
  registerLoginRoutes(app, loginStarts);

  app.onError((error, c) => {
    const known = error instanceof AuthError || error instanceof StoreError;
    if (!known) logUnexpected("page", error);
    else if (error instanceof AuthError && error.code === "billing_unavailable")
      logUnexpected("billing", error);
    const failure = known
      ? error
      : new AuthError(
          "auth_unavailable",
          "Sign-in is unavailable. Try again.",
          503,
        );
    const ctx = c.get("page");
    const meta = c.get("routeMeta");
    const next = meta?.loginNext;
    const back =
      meta?.back && !meta.back.hideOn?.includes(failure.code)
        ? meta.back
        : undefined;
    const response = page(
      "Unable to continue",
      <>
        <p>{failure.message}</p>
        {failure.code === "session_required" ? (
          <p>
            <a class="button" href={next ? `/login?next=${next}` : "/login"}>
              Sign in to Milton
            </a>
          </p>
        ) : failure.code === "fresh_sign_in_required" ? (
          <p>
            <a
              class="button"
              href={`/login?fresh=1&next=${next ?? "/account/delete"}`}
            >
              Sign in again
            </a>
          </p>
        ) : failure.code === "auth_unavailable" && ctx?.loginRecovery ? (
          <p>
            <a class="button" href={ctx.loginRecovery}>
              Back to sign-in
            </a>
            {ctx.loginRecovery === "/login" && (
              <>
                {" "}
                <a href="/">Milton home</a>
              </>
            )}
          </p>
        ) : failure.code === "reconnect_incomplete" ? (
          <p>
            <a href="/assistants">Connected AIs</a>
          </p>
        ) : (
          back && (
            <p>
              <a href={back.href}>{back.label}</a>
            </p>
          )
        )}
      </>,
      failure.status,
    );
    return finalizeBrowserResponse(response, ctx?.cookies ?? []);
  });

  app.notFound((c) => {
    const ctx = c.get("page");
    return finalizeBrowserResponse(notFoundPage(), ctx?.cookies ?? []);
  });

  return async (request: Request): Promise<Response> => app.fetch(request);
}
