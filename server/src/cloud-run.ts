import { serve } from "@hono/node-server";
import { loadEnvironment } from "./environment";
import { admitRuntimeConfig, mcpRuntimeConfig, runtimeConfig } from "./config";
import { createAdmitApp, createMcpApp } from "./index";
import { createCloudApp } from "./cloud-app";
import { logUnexpected } from "./error-log";
import { closeDatabasePools, validateDatabaseUrl } from "./store/database";

// The startup check under way, logged as the refusal's reason: a fixed name,
// never the value it refused.
let check:
  "environment" | "port" | "service" | "configuration" | "database_url" =
  "environment";
// Every role reads the database: a missing or malformed URL refuses startup
// rather than answer 503 to each request that needs it. Syntax only; startup
// still makes no connection.
const withDatabase = <T extends { DATABASE_URL?: string }>(config: T) => {
  check = "database_url";
  validateDatabaseUrl(config.DATABASE_URL ?? "");
  check = "configuration";
  return config;
};
try {
  const env = loadEnvironment();
  check = "port";
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  check = "service";
  if (!["app", "mcp", "admit"].includes(env.MILTON_SERVICE ?? ""))
    throw new Error();
  check = "configuration";
  const fetch =
    env.MILTON_SERVICE === "app"
      ? createCloudApp(withDatabase(runtimeConfig(env)))
      : env.MILTON_SERVICE === "admit"
        ? createAdmitApp(withDatabase(admitRuntimeConfig(env)))
        : createMcpApp(withDatabase(mcpRuntimeConfig(env)));
  const server = serve({ fetch, port, hostname: "0.0.0.0" });
  // A port in use fails after serve returns, as an 'error' event: a startup
  // refusal like the checks above. A server error once listening still ends
  // the process, as it did unhandled, with the same kind of line.
  server.on("error", (error) => {
    if (server.listening) {
      logUnexpected("listener", error);
      process.exit(1);
    }
    logUnexpected("startup", error, "listen");
    process.exitCode = 1;
  });
  const shutdown = () => {
    // In-flight requests finish first, then pooled connections close.
    server.close(() => void closeDatabasePools().then(() => process.exit(0)));
    // Cloud Run grants ten seconds. An interrupted save commits whole or not
    // at all; replay then reports the outcome.
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} catch (error) {
  // Runtime configuration unavailable or invalid; never log its values.
  logUnexpected("startup", error, check);
  process.exitCode = 1;
}
