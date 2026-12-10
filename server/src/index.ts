import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import type { AdmitConfig, RuntimeConfig } from "./config";
import {
  allowedHosts,
  createMiltonHandler,
  MCP_SCOPES,
  withMcpCors,
  type McpConfig,
} from "./handler";
import { mcpUnavailable } from "./handler";
import { browserApp } from "./auth";
import { stripeWebhook } from "./billing";
import {
  boundRequest,
  emptyUnavailable,
  loggedFront,
  rebuildRequest,
} from "./http";
import { logUnexpected } from "./error-log";
import { unavailablePage } from "./pages";
import { Hono } from "hono";
import { ADMISSION_PATHS, authAdmission } from "./auth-admission";

export function createMiltonApp(config: RuntimeConfig, browserOnly = false) {
  return createHttpApp(
    config,
    browserApp(config),
    browserOnly,
    stripeWebhook(config),
  );
}

/** The admission service (MILTON_SERVICE=admit, Cloud Run `milton-admit`):
 * auth's two calls and nothing else. It is not behind the load balancer, and
 * Cloud Run's invoker check admits only auth's service account; the bearer is
 * the second check. */
export function createAdmitApp(config: AdmitConfig) {
  const admission = authAdmission(config);
  return loggedFront(async (received) => {
    const request = rebuildRequest(received);
    if (request instanceof Response) return request;
    if (!ADMISSION_PATHS.includes(new URL(request.url).pathname))
      return new Response(null, {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    return await admission(request);
  }, emptyUnavailable);
}

export function createMcpApp(config: McpConfig) {
  const app = createHttpApp(config);
  return loggedFront(async (request) => {
    // The load balancer preserves the canonical Host; run.app and app hosts
    // must not provide an alternate authenticated MCP endpoint.
    const refusal = hostHeaderValidationResponse(request, [
      new URL(config.resource).hostname,
    ]);
    if (refusal) return refusal;
    const rebuilt = rebuildRequest(request);
    return rebuilt instanceof Response ? rebuilt : app(rebuilt);
  }, mcpUnavailable);
}

/** The app's 503 for an error of Milton's own: the page for a browser asking
 * for one, JSON otherwise. It never throws: if it cannot be built (it reads the
 * request that failed), the error is already logged and the 503 is empty. */
export function serverUnavailable(request: Request) {
  try {
    if (isPageRequest(request)) return unavailablePage();
    return Response.json(
      {
        error: "server_unavailable",
        message: "Milton is unavailable. Try again.",
      },
      {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      },
    );
  } catch {
    return emptyUnavailable();
  }
}

// A browser asking for a page: GET or HEAD, Accept lists text/html, and not
// the MCP endpoint, the health check or resource discovery (all JSON). The
// Stripe webhook is POST only, so its errors are always JSON.
function isPageRequest(request: Request) {
  const path = new URL(request.url).pathname;
  return (
    (request.method === "GET" || request.method === "HEAD") &&
    path !== "/mcp" &&
    path !== "/health" &&
    !path.startsWith("/.well-known/") &&
    (request.headers.get("Accept") ?? "")
      .split(",")
      .some((type) => type.split(";")[0]!.trim().toLowerCase() === "text/html")
  );
}

/** OpenAI's domain-verification token for Milton's plugin: public by design,
 * since it is served at a public URL. */
const OPENAI_APPS_CHALLENGE = "I0S5BDJiPLbRZTHDcSCv4xsU0e28KKUdO7NZ2v-hEBo";

/** Muse's domain-verification token for Milton's connector: public by design,
 * since it is served at a public URL. */
const MUSE_CHALLENGE =
  "5574745c69dfe4258a427b9fa5e49adebbe622929b1890a32051067af500554a";

function createHttpApp(
  config: McpConfig,
  pages?: ReturnType<typeof browserApp>,
  browserOnly = false,
  webhook?: ReturnType<typeof stripeWebhook>,
) {
  const mcp = createMiltonHandler(config);
  const app = new Hono();
  app.onError((error, context) => {
    logUnexpected("http", error);
    return serverUnavailable(context.req.raw);
  });
  // MCP owns its protocol, body bounds and bearer authentication.
  app.all("/mcp", (context) =>
    browserOnly ? new Response(null, { status: 404 }) : mcp(context.req.raw),
  );
  app.use("*", async (context, next) => {
    const hostRefusal = hostHeaderValidationResponse(
      context.req.raw,
      allowedHosts(config),
    );
    if (hostRefusal) return hostRefusal;
    await next();
  });
  app.all("/health", (context) =>
    context.req.raw.method === "GET"
      ? Response.json(
          { status: "ok" },
          { headers: { "Cache-Control": "no-store" } },
        )
      : new Response(null, { status: 405 }),
  );
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ])
    app.all(path, (context) => {
      const request = context.req.raw;
      if (request.method === "OPTIONS")
        return withMcpCors(new Response(null, { status: 200 }), "GET, OPTIONS");
      if (request.method !== "GET")
        return withMcpCors(new Response(null, { status: 405 }), "GET, OPTIONS");
      return withMcpCors(
        Response.json({
          resource: config.resource,
          authorization_servers: [config.issuer],
          bearer_methods_supported: ["header"],
          scopes_supported: MCP_SCOPES,
        }),
        "GET, OPTIONS",
      );
    });
  // OpenAI's plugin directory proves we control the MCP domain by fetching
  // this path for the bare token (docs/hosting.md). Hono runs HEAD as GET
  // and drops the body.
  app.all("/.well-known/openai-apps-challenge", (context) =>
    ["GET", "HEAD"].includes(context.req.raw.method)
      ? new Response(OPENAI_APPS_CHALLENGE, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        })
      : new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } }),
  );
  // Muse's connector directory does the same at a path naming the token, for
  // the bare "muse-challenge=<token>" line. Only this exact path answers.
  app.all(`/.well-known/muse-challenge/${MUSE_CHALLENGE}`, (context) =>
    ["GET", "HEAD"].includes(context.req.raw.method)
      ? new Response(`muse-challenge=${MUSE_CHALLENGE}`, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        })
      : new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } }),
  );
  // Stripe's webhook owns its body bound and signature check. It is routed
  // before the browser pages, so no session, cookie or CSRF check reaches it.
  if (webhook)
    app.all("/billing/webhook", (context) => webhook(context.req.raw));
  // Admission is the separate milton-admit service; neither public service has
  // an internal route, on its own host or through the MCP host's redirect.
  app.all("/internal/*", () => new Response(null, { status: 404 }));
  app.all("*", async (context) => {
    const request = context.req.raw;
    const resourceHost = new URL(config.resource).host;
    const url = new URL(request.url);
    // A trailing slash is not the MCP endpoint, whose one URL is the resource;
    // an MCP POST is never sent on to the app host.
    if (url.host === resourceHost && url.pathname === "/mcp/")
      return new Response(null, { status: 404 });
    // The MCP host serves assistants only; people use the app host.
    if (
      url.host === resourceHost &&
      new URL(config.appOrigin).host !== resourceHost
    )
      return Response.redirect(
        config.appOrigin + url.pathname + url.search,
        308,
      );
    if (!pages) return new Response(null, { status: 404 });
    const bounded = await boundRequest(request);
    return bounded instanceof Response ? bounded : pages(bounded);
  });
  return async (request: Request): Promise<Response> => app.fetch(request);
}
