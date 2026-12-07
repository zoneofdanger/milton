import { refuseStartup, serveCloudRun } from "@milton/runtime/cloud-run";
import { logLine, readConfig, safeError } from "./config.ts";
import { createProvider } from "./provider.ts";
import { createCloudApp } from "./cloud-app.ts";
import { loadEnvironment } from "./environment.ts";
import { checkRuntimeRole, retryStartupCheck } from "./roles.ts";

// The startup check under way. A refusal prints one line in the server's
// shape (server/src/error-log.ts, which this image does not carry), with
// safeError's class and code and this check's fixed name: never a message, so
// never a role, host, port, file path or the driver's fields.
let check: "environment" | "configuration" | "runtime_role" | "server" =
  "environment";
let auth: ReturnType<typeof createProvider> | undefined;
const startupLine = (reason: typeof check | "listen", error: unknown) =>
  JSON.stringify({
    event: "unexpected_error",
    where: "startup",
    reason,
    ...safeError(error),
  });
// Close the pool the role check opened (at most 1 s). A connection pg abandons
// mid-handshake (SCRAM with no password) keeps its socket open outside the
// pool, so refuseStartup follows cleanup with an explicit exit(1).
const closeAuthPool = async () => {
  if (!auth) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      auth.pool.end().catch(() => {}),
      new Promise<void>((closed) => {
        timer = setTimeout(closed, 1000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
try {
  const env = loadEnvironment();
  check = "configuration";
  const config = readConfig(env);
  auth = createProvider(config);
  check = "runtime_role";
  await retryStartupCheck(() =>
    checkRuntimeRole(auth!.pool, "milton_auth_runtime"),
  );
  check = "server";
  const fetch = createCloudApp(
    auth,
    new URL("./public/", import.meta.url).pathname,
  );
  serveCloudRun({
    fetch,
    port: config.PORT,
    requestTimeoutMs: 15_000,
    refusalTimeoutMs: 3_000,
    formatListenError: (error) => startupLine("listen", error),
    // Once listening, a server error is logged and serving goes on.
    onListeningError: (error) => {
      logLine("auth_listener", safeError(error));
    },
    onRefusalCleanup: closeAuthPool,
    onClose: () => auth!.pool.end(),
  });
} catch (error) {
  await refuseStartup({
    line: startupLine(check, error),
    timeoutMs: 3_000,
    onCleanup: closeAuthPool,
  });
}
