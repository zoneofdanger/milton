import { Server } from "node:http";
import { serve } from "@hono/node-server";
import { authError, logLine, readConfig, safeError } from "./config.ts";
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
const refuse = async (reason: typeof check | "listen", error: unknown) => {
  process.exitCode = 1;
  // At most 3 s in all: a write that never completes (stderr a full pipe
  // nobody reads) must not keep a refused start alive.
  setTimeout(() => process.exit(1), 3000).unref();
  await new Promise((written) =>
    process.stderr.write(
      JSON.stringify({
        event: "unexpected_error",
        where: "startup",
        reason,
        ...safeError(error),
      }) + "\n",
      written,
    ),
  );
  // Then close the pool the role check opened (at most 1 s) and exit. The
  // exit is explicit: a connection pg abandons mid-handshake (SCRAM with no
  // password) keeps its socket open outside the pool, and with it the process.
  await Promise.race([
    auth?.pool.end().catch(() => {}),
    new Promise((closed) => setTimeout(closed, 1000)),
  ]);
  process.exit(1);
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
  const server = serve({ fetch, port: config.PORT, hostname: "0.0.0.0" });
  if (!(server instanceof Server)) throw authError("http1_runtime_required");
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  // A port in use fails after serve returns, as an 'error' event: before this
  // it was logged and the process lived on without listening. Once listening,
  // a server error is logged and serving goes on, as before.
  server.on("error", (error) => {
    if (server.listening) logLine("auth_listener", safeError(error));
    else void refuse("listen", error);
  });
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => {
      server.close(() => {
        void auth!.pool.end();
      });
    });
} catch (error) {
  await refuse(check, error);
}
