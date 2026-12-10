/** @jsxImportSource hono/jsx */
import type { PageContext, SessionUser } from "./auth-session";
import {
  MEMO_NOTICES,
  memoDetailPage,
  memoNotFoundPage,
  tpsReportPage,
  type MemoDone,
} from "./memo-views";
import { route, type BrowserRouter, type RouteMeta } from "./route";
import { personStoreForCurrentRequest } from "./store";

const MEMO_PATH = /^\/tps\/memo\/([^/]+)$/;
const ID = /^[0-9a-f-]{36}$/;

export const MEMO_ROUTE_META: RouteMeta = {
  back: { href: "/", label: "Back to your TPS report", hideOn: [] },
};

async function memoAccess(ctx: PageContext, signedInUser?: SessionUser) {
  const user = signedInUser ?? (await ctx.signedIn());
  const verified = await ctx.account(user);
  const store = personStoreForCurrentRequest(ctx.config, verified);
  return {
    user,
    store,
    chrome: {
      csrf: ctx.csrfField,
      email: user.email,
      billing: !!ctx.config.billing,
    },
  };
}

/** Renders the signed-in TPS report for GET / and GET /tps-report. */
export async function renderMemoPage(
  ctx: PageContext,
  signedInUser?: SessionUser,
): Promise<Response> {
  const { store, chrome } = await memoAccess(ctx, signedInUser);
  // Two independent reads at once, each on its own pooled connection. Billing
  // information is page chrome, never part of the report or download.
  const [view, trial] = await Promise.all([
    store.read(),
    store.trialStatus?.().catch(() => undefined),
  ]);
  const done = ctx.url.searchParams.get("done");
  const notice =
    done !== null && Object.hasOwn(MEMO_NOTICES, done)
      ? MEMO_NOTICES[done as MemoDone]
      : undefined;
  return tpsReportPage(
    view,
    trial,
    chrome,
    notice ? { [notice[0]]: <p role="status">{notice[1]}</p> } : {},
  );
}

/** Registers the TPS report, download, memo detail and mutation routes. */
export function registerMemoRoutes(app: BrowserRouter) {
  route(
    app,
    "/tps-report",
    { GET: (ctx) => renderMemoPage(ctx) },
    MEMO_ROUTE_META,
  );

  route(
    app,
    "/download",
    {
      GET: async (ctx) => {
        const { store } = await memoAccess(ctx);
        return new Response(await store.exportTps(), {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Disposition": 'attachment; filename="TPS.md"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    },
    MEMO_ROUTE_META,
  );

  // Matches any single path segment; signs in and opens the account store first,
  // then checks the raw pathname segment (never Hono's decoded param) so
  // non-UUID paths keep the signed-in memo-404 page and back-link.
  route(
    app,
    "/tps/memo/:id",
    {
      GET: async (ctx) => {
        const { user, store, chrome } = await memoAccess(ctx);
        const rawId = MEMO_PATH.exec(ctx.url.pathname)?.[1];
        // The memo and the account menu's billing item, read at once; the
        // item is chrome, so its failure shows no item, never a failed page.
        const [found, menuBilling] = await Promise.all([
          rawId && ID.test(rawId) ? store.readMemo(rawId) : undefined,
          ctx.accountBilling(user),
        ]);
        return found
          ? memoDetailPage(
              { ...chrome, menuBilling },
              found,
              ctx.url.searchParams.get("done") === "request-removed" ? (
                <p role="status">Request removed.</p>
              ) : undefined,
            )
          : memoNotFoundPage(
              { ...chrome, menuBilling },
              "This memo is forgotten or does not exist.",
            );
      },
    },
    MEMO_ROUTE_META,
  );

  // The retired tweak and cover sheet routes are gone with their forms: a
  // stale POST to one meets the browser router's not-found answer.
  route(
    app,
    "/tps/forget",
    {
      POST: async (ctx) => {
        const { user, store, chrome } = await memoAccess(ctx);
        const form = await ctx.readForm();
        const value = form.get("memo") ?? "";
        const memo = ID.test(value) ? value : undefined;
        if (!memo || !(await store.forgetMemo(memo)))
          return memoNotFoundPage(
            { ...chrome, menuBilling: await ctx.accountBilling(user) },
            "This memo is already forgotten or does not exist.",
          );
        return Response.redirect(
          `${ctx.config.appOrigin}/?done=forgot#memos`,
          303,
        );
      },
    },
    MEMO_ROUTE_META,
  );

  route(
    app,
    "/tps/request/remove",
    {
      POST: async (ctx) => {
        const { user, store, chrome } = await memoAccess(ctx);
        const form = await ctx.readForm();
        const value = form.get("memo") ?? "";
        const memo = ID.test(value) ? value : undefined;
        if (!memo || !(await store.removeRequest(memo)))
          return memoNotFoundPage(
            { ...chrome, menuBilling: await ctx.accountBilling(user) },
            "This memo is forgotten or does not exist.",
          );
        return Response.redirect(
          `${ctx.config.appOrigin}/tps/memo/${memo}?done=request-removed#memo-asked`,
          303,
        );
      },
    },
    MEMO_ROUTE_META,
  );
}
