import { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";

export const HTTP1_HEADERS_TIMEOUT_MS = 10_000;
export const HTTP1_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const HTTP1_MAX_HEADERS_COUNT = 64;
export const CLOUD_RUN_SHUTDOWN_TIMEOUT_MS = 8_000;

export type ServeFetch = Parameters<typeof serve>[0]["fetch"];

export interface RefuseStartupOptions {
  line: string;
  timeoutMs: number;
  onCleanup?: () => Promise<void> | void;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  exit?: (code?: number) => void;
  setExitCode?: (code: number) => void;
}

const defaultExit = (code?: number) => {
  if (code === undefined) process.exit();
  else process.exit(code);
};

/**
 * Every refusal writes its line, runs optional cleanup, then exits 1 once the
 * write completes (a write to a pipe can finish after process.exit would have
 * ended it). A write or cleanup that never completes exits 1 at timeoutMs.
 * Callers with multiple refusal paths should serialize calls (or use
 * `serveCloudRun`, which guards re-entrancy via its internal `refusing` flag).
 */
export async function refuseStartup({
  line,
  timeoutMs,
  onCleanup,
  stderr = process.stderr,
  exit = defaultExit,
  setExitCode = (code: number) => {
    process.exitCode = code;
  },
}: RefuseStartupOptions): Promise<void> {
  setExitCode(1);
  const deadline = setTimeout(() => exit(1), timeoutMs);
  deadline.unref?.();
  await new Promise<void>((written) => {
    stderr.write(line + "\n", () => written());
  });
  try {
    await onCleanup?.();
  } catch {
    // Cleanup failures during a refusal must not suppress exit(1).
  }
  clearTimeout(deadline);
  exit(1);
}

export interface ServeCloudRunOptions {
  fetch: ServeFetch;
  port: number;
  hostname?: string;
  requestTimeoutMs: number;
  refusalTimeoutMs: number;
  formatListenError: (error: unknown) => string;
  onListeningError: (
    error: unknown,
    refuse: (line: string) => Promise<void>,
  ) => void;
  onClose?: () => Promise<void> | void;
  onRefusalCleanup?: () => Promise<void> | void;
  shutdownTimeoutMs?: number;
  serveImpl?: (options: {
    fetch: ServeFetch;
    port: number;
    hostname: string;
  }) => ServerType;
  signals?: Pick<NodeJS.Process, "on">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  exit?: (code?: number) => void;
  setExitCode?: (code: number) => void;
}

export function serveCloudRun({
  fetch,
  port,
  hostname = "0.0.0.0",
  requestTimeoutMs,
  refusalTimeoutMs,
  formatListenError,
  onListeningError,
  onClose,
  onRefusalCleanup,
  shutdownTimeoutMs = CLOUD_RUN_SHUTDOWN_TIMEOUT_MS,
  serveImpl = serve,
  signals = process,
  stderr = process.stderr,
  exit = defaultExit,
  setExitCode = (code: number) => {
    process.exitCode = code;
  },
}: ServeCloudRunOptions): Server {
  const server = serveImpl({ fetch, port, hostname });
  if (!(server instanceof Server)) {
    try {
      server.close();
    } catch {
      // Ignore close errors on an unsupported runtime server.
    }
    throw Object.assign(new Error("http1_runtime_required"), {
      code: "HTTP1_RUNTIME_REQUIRED",
    });
  }
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = HTTP1_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = HTTP1_KEEP_ALIVE_TIMEOUT_MS;
  server.maxHeadersCount = HTTP1_MAX_HEADERS_COUNT;

  let listened = server.listening;
  let refusing = false;
  let shuttingDown = false;

  if (!listened)
    server.once("listening", () => {
      listened = true;
    });

  const refuse = (line: string): Promise<void> => {
    if (refusing) return Promise.resolve();
    refusing = true;
    return refuseStartup({
      line,
      timeoutMs: refusalTimeoutMs,
      onCleanup: onRefusalCleanup,
      stderr,
      exit,
      setExitCode,
    });
  };

  // A port in use fails after serve returns, as an 'error' event: a startup
  // refusal. Once the server has listened (including during drain after
  // server.close() clears server.listening), route errors to onListeningError.
  server.on("error", (error) => {
    if (listened || server.listening) onListeningError(error, refuse);
    else void refuse(formatListenError(error));
  });

  const shutdown = () => {
    if (shuttingDown || refusing) return;
    shuttingDown = true;
    // Cloud Run grants ten seconds. Keep process.exitCode (0 normally).
    const deadline = setTimeout(() => {
      if (!refusing) exit();
    }, shutdownTimeoutMs);
    deadline.unref?.();
    server.close(() => {
      void Promise.resolve()
        .then(() => onClose?.())
        .catch(() => {})
        .finally(() => {
          clearTimeout(deadline);
          if (!refusing) exit();
        });
    });
  };

  signals.on("SIGTERM", shutdown);
  signals.on("SIGINT", shutdown);

  return server;
}
