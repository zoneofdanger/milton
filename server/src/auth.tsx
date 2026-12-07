/** @jsxImportSource hono/jsx */
import type { RuntimeConfig } from "./config";
import { isLoopback } from "./config";
import { StoreError } from "./store";
import { isMemoRoute, memoMethod } from "./memo-pages";
import { AuthError } from "./token";
import { page } from "./pages";
import { pageContext } from "./auth-session";
import { assistants } from "./auth-assistants";
import { connectionKeyRoutes, isKeyRoute } from "./auth-keys";
import {
  accountDeletion,
  isMemoSettingsRoute,
  memoSettings,
} from "./auth-account";
import { loginStartGate, signInRoutes } from "./auth-login";
import { logUnexpected } from "./error-log";
import { billingRoutes } from "./billing";

const loginNext = (
  pathname: string,
): "/assistants" | "/account/delete" | undefined =>
  pathname === "/assistants" || pathname.startsWith("/assistants/")
    ? "/assistants"
    : pathname === "/account/delete"
      ? "/account/delete"
      : undefined;

export function browserPages(config: RuntimeConfig) {
  const secure = !isLoopback(new URL(config.appOrigin).hostname);
  const csrfName = secure ? "__Host-milton-csrf" : "milton-csrf";
  const loginStarts = loginStartGate();
  return async (request: Request): Promise<Response> => {
    const ctx = pageContext(config, request, secure, csrfName);
    const { url, cookies, renderMemos } = ctx;
    const perform = async (): Promise<Response> => {
      const memo = memoMethod(url.pathname);
      if (memo && url.pathname !== "/") {
        if (request.method !== memo)
          return page(
            "Method not allowed",
            <p>Use the page's controls to continue.</p>,
            405,
          );
        return renderMemos();
      }
      if (
        url.pathname === "/assistants" ||
        url.pathname === "/assistants/disconnect"
      )
        return assistants(ctx);
      if (isKeyRoute(url.pathname)) return connectionKeyRoutes(ctx);
      if (url.pathname === "/account/delete") return accountDeletion(ctx);
      if (isMemoSettingsRoute(url.pathname)) return memoSettings(ctx);
      if (
        url.pathname === "/billing/checkout" ||
        url.pathname === "/billing/portal"
      )
        return billingRoutes(ctx);
      if (
        ![
          "/",
          "/login",
          "/logout",
          "/auth/callback",
          "/auth/logged-out",
          "/account/security",
        ].includes(url.pathname)
      )
        return page("Not found", <p>This page does not exist.</p>, 404);
      if (
        !["GET", "POST"].includes(request.method) ||
        (url.pathname === "/logout" && request.method !== "POST") ||
        (url.pathname !== "/logout" && request.method !== "GET")
      )
        return page(
          "Method not allowed",
          <p>Use the page's controls to continue.</p>,
          405,
        );
      return signInRoutes(ctx, loginStarts);
    };
    let response: Response;
    try {
      response = await perform();
    } catch (error) {
      const known = error instanceof AuthError || error instanceof StoreError;
      if (!known) logUnexpected("page", error);
      const failure = known
        ? error
        : new AuthError(
            "auth_unavailable",
            "Sign-in is unavailable. Try again.",
            503,
          );
      const next = loginNext(url.pathname);
      response = page(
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
          ) : failure.code === "auth_unavailable" && ctx.loginRecovery ? (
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
          ) : url.pathname.startsWith("/assistants") ||
            failure.code === "reconnect_incomplete" ? (
            <p>
              <a href="/assistants">Connected AIs</a>
            </p>
          ) : url.pathname === "/account/delete" &&
            failure.code !== "account_unavailable" ? (
            <p>
              <a href="/account/delete">Back to account deletion</a>
            </p>
          ) : isMemoSettingsRoute(url.pathname) &&
            failure.code !== "account_unavailable" ? (
            <p>
              <a href="/account/memos">Back to Memo settings</a>
            </p>
          ) : (url.pathname === "/billing/checkout" ||
              url.pathname === "/billing/portal") &&
            failure.code !== "account_unavailable" &&
            failure.code !== "account_deleting" ? (
            <p>
              <a href="/">Back to your TPS report</a>
            </p>
          ) : (
            isMemoRoute(url.pathname) && (
              <p>
                <a href="/">Back to your TPS report</a>
              </p>
            )
          )}
        </>,
        failure.status,
      );
    }
    const headers = new Headers(response.headers);
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    headers.set("Cache-Control", "no-store");
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(response.body, { status: response.status, headers });
  };
}
