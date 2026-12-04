import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import type { RuntimeConfig } from "./config";
import { createMiltonApp, serverUnavailable } from "./index";
import { loadAssets, localAsset } from "./assets";
import { loggedFront, rebuildRequest } from "./http";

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
  return loggedFront(async (request) => {
    const refusal = hostHeaderValidationResponse(request, [
      new URL(config.appOrigin).hostname,
    ]);
    if (refusal) return refusal;
    // TLS ends at Google's front end, so Node sees http:. Once the Host is
    // canonical, the request URL is the configured origin, never a proxy header.
    const canonical = rebuildRequest(request, config.appOrigin);
    if (canonical instanceof Response) return canonical;
    return localAsset(canonical) ?? app(canonical);
  }, serverUnavailable);
}
