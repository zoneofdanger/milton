import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import type { RuntimeConfig } from "./config";
import { createMiltonApp } from "./index";
import { loadAssets, localAsset } from "./assets";

export function createCloudApp(config: RuntimeConfig) {
  const app = createMiltonApp(config, true);
  loadAssets();
  return cloudRequests(config, app);
}

/** The app service's request handling in front of the browser app: the
 * canonical Host, then the configured origin, then the public assets. */
export function cloudRequests(
  config: RuntimeConfig,
  app: (request: Request) => Promise<Response>,
) {
  return async (request: Request): Promise<Response> => {
    const refusal = hostHeaderValidationResponse(request, [
      new URL(config.appOrigin).hostname,
    ]);
    if (refusal) return refusal;
    // Node's Request cannot carry TRACE (CONNECT and TRACK never get here), so
    // it gets the 405 a static asset gives a method it does not serve.
    if (request.method === "TRACE")
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD, POST, OPTIONS" },
      });
    // TLS ends at Google's front end, so Node sees http:. Once the Host is
    // canonical, the request URL is the configured origin, never a proxy header.
    const url = new URL(request.url);
    // Node requires duplex for a streamed body; the DOM RequestInit type omits it.
    const init: RequestInit & { duplex: "half" } = {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      duplex: "half",
    };
    const canonical = new Request(
      config.appOrigin + url.pathname + url.search,
      init,
    );
    return localAsset(canonical) ?? app(canonical);
  };
}
