import type { Context, Hono } from "hono";
import type { PageContext } from "./auth-session";
import { methodNotAllowedPage } from "./pages";

export interface RouteMeta {
  loginNext?: "/assistants" | "/account/delete";
  back?: { href: string; label: string; hideOn?: ReadonlyArray<string> };
}

export type BrowserEnv = {
  Variables: {
    page: PageContext;
    routeMeta?: RouteMeta;
  };
};

export type BrowserRouter = Hono<BrowserEnv>;

export type RouteHandler = (
  ctx: PageContext,
  c: Context<BrowserEnv>,
) => Response | Promise<Response>;

export type RouteHandlers =
  | { GET: RouteHandler; POST?: RouteHandler }
  | { GET?: RouteHandler; POST: RouteHandler };

const registered = new WeakMap<BrowserRouter, Set<string>>();

/** Registers one browser path with explicit GET/POST handlers, checking
 * `c.req.raw.method` directly so Hono's HEAD->GET rewrite and prototype keys
 * both answer 405 with an exact Allow header. Throws at wiring time on
 * duplicate `(app, path)`. */
export function route(
  app: BrowserRouter,
  path: string,
  handlers: RouteHandlers,
  meta?: RouteMeta,
) {
  let paths = registered.get(app);
  if (!paths) {
    paths = new Set<string>();
    registered.set(app, paths);
  }
  if (paths.has(path))
    throw new Error(`Duplicate browser route registration: ${path}`);
  paths.add(path);
  const allow = (["GET", "POST"] as const)
    .filter((method) => handlers[method] !== undefined)
    .join(", ");
  app.all(path, (c) => {
    c.set("routeMeta", meta);
    const method = c.req.raw.method;
    const handler =
      (method === "GET" || method === "POST") && Object.hasOwn(handlers, method)
        ? handlers[method]
        : undefined;
    if (!handler) return methodNotAllowedPage(allow);
    return handler(c.get("page"), c);
  });
}

/** Clones headers (safe on Node 26 immutable Response.redirect headers), drains
 * accumulated Set-Cookie values once so onError + middleware cannot duplicate
 * them, and stamps no-store / no-referrer on every browser response. */
export function finalizeBrowserResponse(
  response: Response,
  cookies: string[],
): Response {
  const headers = new Headers(response.headers);
  for (const cookie of cookies.splice(0)) headers.append("Set-Cookie", cookie);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, { status: response.status, headers });
}
