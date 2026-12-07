import { refuseStartup, serveCloudRun } from "@milton/runtime/cloud-run";
import { loadEnvironment } from "./environment";
import { admitRuntimeConfig, mcpRuntimeConfig, runtimeConfig } from "./config";
import { createAdmitApp, createMcpApp } from "./index";
import { createCloudApp } from "./cloud-app";
import { unexpectedLine } from "./error-log";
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
  serveCloudRun({
    fetch,
    port,
    // Strictly above the 20 s database statement_timeout/query_timeout.
    requestTimeoutMs: 30_000,
    refusalTimeoutMs: 2_000,
    formatListenError: (error) => unexpectedLine("startup", error, "listen"),
    // Once listening, a server error still ends the process with the same kind
    // of line.
    onListeningError: (error, refuse) => {
      void refuse(unexpectedLine("listener", error));
    },
    // In-flight requests finish first, then pooled connections close.
    onClose: () => closeDatabasePools(),
  });
} catch (error) {
  // Runtime configuration unavailable or invalid; never log its values.
  await refuseStartup({
    line: unexpectedLine("startup", error, check),
    timeoutMs: 2_000,
  });
}
