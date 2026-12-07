import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerType } from "@hono/node-server";
import { loadEncryptedEnvironment } from "./src/environment.ts";
import { verifiedDatabaseOptions } from "./src/database-url.ts";
import {
  HTTP1_HEADERS_TIMEOUT_MS,
  HTTP1_KEEP_ALIVE_TIMEOUT_MS,
  HTTP1_MAX_HEADERS_COUNT,
  refuseStartup,
  serveCloudRun,
} from "./src/cloud-run.ts";

describe("verifiedDatabaseOptions", () => {
  const invalid = () => {
    throw Object.assign(new Error("invalid_db_url"), { code: "INVALID_DB" });
  };

  test("preserves URL verbatim when sslmode is omitted, including %20 encoding and sslrootcert", () => {
    const withOptions =
      "postgresql://owner:pass@db.example.invalid/milton?options=-c%20role=milton_auth_owner";
    expect(
      verifiedDatabaseOptions(withOptions, {
        requiredDatabase: "/milton",
        onInvalid: invalid,
      }),
    ).toEqual({
      connectionString: withOptions,
      ssl: { rejectUnauthorized: true },
    });

    const withRootCert =
      "postgresql://owner:pass@db.example.invalid/milton?sslrootcert=/etc/ssl/ca.pem";
    expect(
      verifiedDatabaseOptions(withRootCert, {
        requiredDatabase: "/milton",
        onInvalid: invalid,
      }),
    ).toEqual({
      connectionString: withRootCert,
      ssl: { rejectUnauthorized: true },
    });

    const plain = "postgres://owner@db.example.invalid:5432/milton";
    expect(
      verifiedDatabaseOptions(plain, {
        requiredDatabase: "/milton",
        onInvalid: invalid,
      }),
    ).toEqual({
      connectionString: plain,
      ssl: { rejectUnauthorized: true },
    });
  });

  test("strips sslmode without sslrootcert and upgrades sslmode to verify-full with sslrootcert", () => {
    for (const mode of ["require", "verify-full"]) {
      expect(
        verifiedDatabaseOptions(
          `postgresql://u:p@db.example.invalid/milton?sslmode=${mode}`,
          { requiredDatabase: "/milton", onInvalid: invalid },
        ),
      ).toEqual({
        connectionString: "postgresql://u:p@db.example.invalid/milton",
        ssl: { rejectUnauthorized: true },
      });

      const withCert = verifiedDatabaseOptions(
        `postgresql://u:p@db.example.invalid/milton?sslmode=${mode}&sslrootcert=/ca.pem`,
        { requiredDatabase: "/milton", onInvalid: invalid },
      );
      const parsed = new URL(withCert.connectionString);
      expect(parsed.searchParams.get("sslmode")).toBe("verify-full");
      expect(parsed.searchParams.get("sslrootcert")).toBe("/ca.pem");
      expect(withCert.ssl).toEqual({ rejectUnauthorized: true });
    }
  });

  test("rejects verify-ca, weaker modes, duplicates, ssl/uselibpqcompat overrides, control chars, and wrong database", () => {
    const badUrls = [
      "",
      "not-a-url",
      "http://db.example.invalid/milton",
      "postgresql:///milton",
      "postgresql://db.example.invalid/milton\n",
      "postgresql://db.example.invalid/milton\r",
      "postgresql://db.example.invalid/milton\0",
      "postgresql://db.example.invalid/%ZZ",
      "postgresql://db.example.invalid/milton?sslmode=verify-ca",
      "postgresql://db.example.invalid/milton?sslmode=disable",
      "postgresql://db.example.invalid/milton?sslmode=prefer",
      "postgresql://db.example.invalid/milton?sslmode=allow",
      "postgresql://db.example.invalid/milton?sslmode=no-verify",
      "postgresql://db.example.invalid/milton?sslmode=",
      "postgresql://db.example.invalid/milton?ssl=true",
      "postgresql://db.example.invalid/milton?ssl=false",
      "postgresql://db.example.invalid/milton?SSL=true",
      "postgresql://db.example.invalid/milton?SSLMODE=verify-full",
      "postgresql://db.example.invalid/milton?SSLROOTCERT=/ca.pem",
      "postgresql://db.example.invalid/milton?sslcert=/client.pem",
      "postgresql://db.example.invalid/milton?sslkey=/client.key",
      "postgresql://db.example.invalid/milton?uselibpqcompat=true",
      "postgresql://db.example.invalid/milton?USELIBPQCOMPAT=true",
      "postgresql://db.example.invalid/milton?sslmode=require&sslmode=verify-full",
      "postgresql://db.example.invalid/milton?sslmode=verify-full&sslmode=disable",
      "postgresql://db.example.invalid/milton?sslrootcert=/a.pem&sslrootcert=/b.pem",
      "postgresql://db.example.invalid/milton?options=a&options=b",
    ];
    for (const bad of badUrls) {
      let calls = 0;
      expect(() =>
        verifiedDatabaseOptions(bad, {
          onInvalid: () => {
            calls++;
            return invalid();
          },
        }),
      ).toThrow("invalid_db_url");
      expect(calls).toBe(1);
    }

    // requiredDatabase enforcement
    expect(() =>
      verifiedDatabaseOptions("postgresql://db.example.invalid/other", {
        requiredDatabase: "/milton",
        onInvalid: invalid,
      }),
    ).toThrow("invalid_db_url");
    expect(
      verifiedDatabaseOptions("postgresql://db.example.invalid/other", {
        onInvalid: invalid,
      }).connectionString,
    ).toBe("postgresql://db.example.invalid/other");
  });
});

describe("loadEncryptedEnvironment", () => {
  test("passes through when envFileVar is unset and preserves service-specific error codes", () => {
    const base = { EXISTING: "keep" };
    expect(
      loadEncryptedEnvironment({
        envFileVar: "TEST_ENV_FILE",
        unreadableCode: "env_file_unreadable",
        decryptCode: "env_decrypt_failed",
        message: "secrets unavailable",
        env: base,
      }),
    ).toBe(base);

    const dir = mkdtempSync(join(tmpdir(), "milton-runtime-env-"));
    try {
      let caught: unknown;
      try {
        loadEncryptedEnvironment({
          envFileVar: "TEST_ENV_FILE",
          unreadableCode: "ENV_FILE_UNREADABLE",
          decryptCode: "ENV_DECRYPT_FAILED",
          message: "auth_runtime_secrets_unavailable",
          env: { TEST_ENV_FILE: join(dir, "missing.env") },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({
        message: "auth_runtime_secrets_unavailable",
        code: "ENV_FILE_UNREADABLE",
      });

      const badEncrypted = join(dir, "bad.env");
      writeFileSync(badEncrypted, 'FICTIONAL_EXTRA="encrypted:BAAA"\n');
      caught = undefined;
      try {
        loadEncryptedEnvironment({
          envFileVar: "TEST_ENV_FILE",
          unreadableCode: "env_file_unreadable",
          decryptCode: "env_decrypt_failed",
          message: "Milton runtime secrets are unavailable.",
          env: {
            TEST_ENV_FILE: badEncrypted,
            DOTENV_PRIVATE_KEY: "1".repeat(64),
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({
        message: "Milton runtime secrets are unavailable.",
        code: "env_decrypt_failed",
      });

      // Plain entries load without overriding existing platform env values.
      const plain = join(dir, "plain.env");
      writeFileSync(plain, "EXISTING=from-file\nADDED=from-file\n");
      const resolved = loadEncryptedEnvironment({
        envFileVar: "TEST_ENV_FILE",
        unreadableCode: "env_file_unreadable",
        decryptCode: "env_decrypt_failed",
        message: "Milton runtime secrets are unavailable.",
        env: { TEST_ENV_FILE: plain, EXISTING: "from-platform" },
      });
      expect(resolved.EXISTING).toBe("from-platform");
      expect(resolved.ADDED).toBe("from-file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("serveCloudRun and refuseStartup", () => {
  const noopFetch = () => new Response("ok");

  test("applies HTTP/1 timeouts (30 s server vs 15 s auth) and refuses non-HTTP/1 servers", () => {
    for (const requestTimeoutMs of [30_000, 15_000]) {
      const server = createServer();
      const signals = new EventEmitter() as unknown as Pick<
        NodeJS.Process,
        "on"
      >;
      const returned = serveCloudRun({
        fetch: noopFetch,
        port: 0,
        requestTimeoutMs,
        refusalTimeoutMs: 2000,
        formatListenError: () => "listen",
        onListeningError: () => {},
        serveImpl: () => server,
        signals,
      });
      expect(returned).toBe(server);
      expect(server.requestTimeout).toBe(requestTimeoutMs);
      expect(server.headersTimeout).toBe(HTTP1_HEADERS_TIMEOUT_MS);
      expect(server.keepAliveTimeout).toBe(HTTP1_KEEP_ALIVE_TIMEOUT_MS);
      expect(server.maxHeadersCount).toBe(HTTP1_MAX_HEADERS_COUNT);
    }

    let closed = false;
    let caught: unknown;
    try {
      serveCloudRun({
        fetch: noopFetch,
        port: 0,
        requestTimeoutMs: 15_000,
        refusalTimeoutMs: 3000,
        formatListenError: () => "listen",
        onListeningError: () => {},
        serveImpl: () =>
          ({
            close: () => {
              closed = true;
            },
          }) as unknown as ServerType,
        signals: new EventEmitter() as unknown as Pick<NodeJS.Process, "on">,
      });
    } catch (error) {
      caught = error;
    }
    expect(closed).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({
      message: "http1_runtime_required",
      code: "HTTP1_RUNTIME_REQUIRED",
    });
  });

  test("routes drain-time errors after server.close() to onListeningError, not startup listen", async () => {
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const signals = new EventEmitter();
    const listeningErrors: unknown[] = [];
    const listenFormatCalls: unknown[] = [];
    const written: string[] = [];
    const exits: Array<number | undefined> = [];
    let closeCalls = 0;

    serveCloudRun({
      fetch: noopFetch,
      port: 0,
      requestTimeoutMs: 30_000,
      refusalTimeoutMs: 2000,
      formatListenError: (error) => {
        listenFormatCalls.push(error);
        return "listen_refusal";
      },
      onListeningError: (error) => {
        listeningErrors.push(error);
      },
      onClose: () => {
        closeCalls++;
      },
      serveImpl: () => server,
      signals: signals as unknown as Pick<NodeJS.Process, "on">,
      stderr: {
        write: ((chunk: string, cb?: () => void) => {
          written.push(chunk);
          cb?.();
          return true;
        }) as Pick<NodeJS.WriteStream, "write">["write"],
      },
      exit: (code) => {
        exits.push(code);
      },
      setExitCode: () => {},
    });

    // Trigger SIGTERM: server.close() flips server.listening to false at once.
    signals.emit("SIGTERM");
    // Duplicate SIGTERM and SIGINT during drain must remain attached and ignored.
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(1);
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    expect(server.listening).toBe(false);

    // Emit an error while draining (server.listening is false, but listened is true).
    const drainError = Object.assign(new Error("drain_emfile"), {
      code: "EMFILE",
    });
    server.emit("error", drainError);

    await Bun.sleep(20);
    expect(listeningErrors).toEqual([drainError]);
    expect(listenFormatCalls).toEqual([]);
    expect(written).toEqual([]);
    expect(closeCalls).toBe(1);
    expect(exits).toEqual([undefined]);
  });

  test("guards refusing against duplicate errors and concurrent SIGTERM", async () => {
    const server = createServer();
    const signals = new EventEmitter();
    const written: string[] = [];
    const exitCodes: number[] = [];
    const exits: Array<number | undefined> = [];
    let cleanupCalls = 0;
    let onCloseCalls = 0;
    let flushWrite!: () => void;

    serveCloudRun({
      fetch: noopFetch,
      port: 0,
      requestTimeoutMs: 15_000,
      refusalTimeoutMs: 3000,
      formatListenError: () => '{"where":"startup","reason":"listen"}',
      onListeningError: () => {
        throw new Error("should_not_route_pre_listen_error");
      },
      onRefusalCleanup: () => {
        cleanupCalls++;
      },
      onClose: () => {
        onCloseCalls++;
      },
      serveImpl: () => server,
      signals: signals as unknown as Pick<NodeJS.Process, "on">,
      stderr: {
        write: ((chunk: string, cb?: () => void) => {
          written.push(chunk);
          flushWrite = () => cb?.();
          return true;
        }) as Pick<NodeJS.WriteStream, "write">["write"],
      },
      exit: (code) => {
        exits.push(code);
      },
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });

    // Pre-listen error starts refusal; write is still pending.
    server.emit(
      "error",
      Object.assign(new Error("in use"), { code: "EADDRINUSE" }),
    );
    // Duplicate error and repeated concurrent SIGTERMs must all be ignored while refusing.
    server.emit(
      "error",
      Object.assign(new Error("second"), { code: "EADDRINUSE" }),
    );
    signals.emit("SIGTERM");
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    signals.emit("SIGTERM");
    expect(written).toEqual(['{"where":"startup","reason":"listen"}\n']);
    expect(exitCodes).toEqual([1]);
    expect(exits).toEqual([]);
    expect(onCloseCalls).toBe(0);

    flushWrite();
    await Bun.sleep(10);
    expect(cleanupCalls).toBe(1);
    expect(onCloseCalls).toBe(0);
    expect(exits).toEqual([1]);
  });

  test("refuseStartup exits 1 at timeoutMs when stderr write never finishes", async () => {
    const exits: Array<number | undefined> = [];
    const exitCodes: number[] = [];
    void refuseStartup({
      line: '{"where":"startup"}',
      timeoutMs: 40,
      stderr: {
        write: (() => false) as Pick<NodeJS.WriteStream, "write">["write"],
      },
      exit: (code) => {
        exits.push(code);
      },
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });
    await Bun.sleep(80);
    expect(exitCodes).toEqual([1]);
    expect(exits).toEqual([1]);
  });

  test("shutdown enforces shutdownTimeoutMs when server.close stalls and yields to drain-time refusal", async () => {
    // Stalled server.close hits the shutdown force-exit deadline.
    const stalled = createServer();
    stalled.close = (() => stalled) as typeof stalled.close;
    const stalledSignals = new EventEmitter();
    const stalledExits: Array<number | undefined> = [];
    serveCloudRun({
      fetch: noopFetch,
      port: 0,
      requestTimeoutMs: 15_000,
      refusalTimeoutMs: 2000,
      shutdownTimeoutMs: 40,
      formatListenError: () => "listen",
      onListeningError: () => {},
      serveImpl: () => stalled,
      signals: stalledSignals as unknown as Pick<NodeJS.Process, "on">,
      exit: (code) => {
        stalledExits.push(code);
      },
      setExitCode: () => {},
    });
    stalledSignals.emit("SIGTERM");
    await Bun.sleep(80);
    expect(stalledExits).toEqual([undefined]);

    // A server-style drain-time listener refusal completes its stderr flush and exits 1
    // without shutdown's close callback exiting early.
    const draining = createServer();
    await new Promise<void>((resolve) =>
      draining.listen(0, "127.0.0.1", resolve),
    );
    const drainSignals = new EventEmitter();
    const drainExits: Array<number | undefined> = [];
    const drainCodes: number[] = [];
    let finishClose!: () => void;
    let finishWrite!: () => void;
    const realClose = draining.close.bind(draining);
    draining.close = ((cb?: (err?: Error) => void) => {
      realClose();
      finishClose = () => cb?.();
      return draining;
    }) as typeof draining.close;
    serveCloudRun({
      fetch: noopFetch,
      port: 0,
      requestTimeoutMs: 30_000,
      refusalTimeoutMs: 2000,
      formatListenError: () => "listen",
      onListeningError: (_error, refuse) => {
        void refuse('{"where":"listener"}');
      },
      serveImpl: () => draining,
      signals: drainSignals as unknown as Pick<NodeJS.Process, "on">,
      stderr: {
        write: ((_chunk: string, cb?: () => void) => {
          finishWrite = () => cb?.();
          return true;
        }) as Pick<NodeJS.WriteStream, "write">["write"],
      },
      exit: (code) => {
        drainExits.push(code);
      },
      setExitCode: (code) => {
        drainCodes.push(code);
      },
    });
    drainSignals.emit("SIGTERM");
    draining.emit(
      "error",
      Object.assign(new Error("drain"), { code: "EMFILE" }),
    );
    finishClose();
    await Bun.sleep(10);
    expect(drainCodes).toEqual([1]);
    expect(drainExits).toEqual([]);
    finishWrite();
    await Bun.sleep(10);
    expect(drainExits).toEqual([1]);
  });

  test("preserves non-zero process.exitCode across SIGTERM drain and ignores duplicate SIGTERM on real Node 26", async () => {
    const authCwd = fileURLToPath(new URL("../../apps/auth", import.meta.url));
    const spawnNode = (script: string) =>
      Bun.spawn(
        [
          "node",
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          script,
        ],
        {
          cwd: authCwd,
          stdout: "pipe",
          stderr: "pipe",
        },
      );

    // Case 1: graceful SIGTERM drain preserves non-zero process.exitCode and ignores a second SIGTERM.
    {
      const child = spawnNode(`
        import { serveCloudRun } from "@milton/runtime/cloud-run";
        const server = serveCloudRun({
          fetch: () => new Response("ok"),
          port: 0,
          hostname: "127.0.0.1",
          requestTimeoutMs: 15_000,
          refusalTimeoutMs: 2_000,
          formatListenError: () => "listen",
          onListeningError: () => {},
          onClose: async () => {
            await new Promise((r) => setTimeout(r, 80));
            process.stdout.write("closed\\n");
          },
        });
        server.once("listening", () => {
          process.exitCode = 7;
          process.stdout.write("ready\\n");
        });
      `);
      let stdout = "";
      let stderr = "";
      const readOut = (async () => {
        for await (const chunk of child.stdout)
          stdout += Buffer.from(chunk).toString();
      })();
      const readErr = (async () => {
        for await (const chunk of child.stderr)
          stderr += Buffer.from(chunk).toString();
      })();
      const stop = setTimeout(() => child.kill("SIGKILL"), 10_000);
      while (!stdout.includes("ready\n")) await Bun.sleep(10);
      child.kill("SIGTERM");
      await Bun.sleep(20);
      child.kill("SIGTERM");
      const exitCode = await child.exited;
      clearTimeout(stop);
      await Promise.all([readOut, readErr]);
      expect(stderr).toBe("");
      expect(stdout).toBe("ready\nclosed\n");
      expect(child.signalCode).toBeNull();
      expect(exitCode).toBe(7);
    }

    // Case 2: duplicate SIGTERM while a startup refusal is running does not terminate before cleanup/exit 1.
    {
      const holder = createServer();
      await new Promise<void>((resolve) =>
        holder.listen(0, "127.0.0.1", resolve),
      );
      const { port } = holder.address() as import("node:net").AddressInfo;
      try {
        const child = spawnNode(`
          import { serveCloudRun } from "@milton/runtime/cloud-run";
          serveCloudRun({
            fetch: () => new Response("ok"),
            port: ${port},
            hostname: "127.0.0.1",
            requestTimeoutMs: 15_000,
            refusalTimeoutMs: 2_000,
            formatListenError: () => "refusal_line",
            onListeningError: () => {},
            onRefusalCleanup: async () => {
              process.stdout.write("refusing\\n");
              await new Promise((r) => setTimeout(r, 80));
              process.stdout.write("cleaned\\n");
            },
          });
        `);
        let stdout = "";
        let stderr = "";
        const readOut = (async () => {
          for await (const chunk of child.stdout)
            stdout += Buffer.from(chunk).toString();
        })();
        const readErr = (async () => {
          for await (const chunk of child.stderr)
            stderr += Buffer.from(chunk).toString();
        })();
        const stop = setTimeout(() => child.kill("SIGKILL"), 10_000);
        while (!stdout.includes("refusing\n")) await Bun.sleep(10);
        child.kill("SIGTERM");
        await Bun.sleep(15);
        child.kill("SIGTERM");
        const exitCode = await child.exited;
        clearTimeout(stop);
        await Promise.all([readOut, readErr]);
        expect(stderr).toBe("refusal_line\n");
        expect(stdout).toBe("refusing\ncleaned\n");
        expect(child.signalCode).toBeNull();
        expect(exitCode).toBe(1);
      } finally {
        await new Promise((resolve) => holder.close(resolve));
      }
    }
  }, 15_000);
});

describe("@milton/runtime hygiene", () => {
  test("runtime sources have zero raw uncoded throw new Error(...) calls and load under Node 26 strip-types", () => {
    const srcDir = fileURLToPath(new URL("./src", import.meta.url));
    const files = readdirSync(srcDir)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(srcDir, name));
    expect(files.length).toBe(3);
    for (const file of files) {
      const js = new Bun.Transpiler({ loader: "ts" }).transformSync(
        readFileSync(file, "utf8"),
      );
      expect([
        file,
        [...js.matchAll(/\bthrow\s+new\s+Error\s*\(\s*[^)\s]/g)].length,
      ]).toEqual([file, 0]);
    }
    const run = Bun.spawnSync(
      [
        "node",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        [
          'import { loadEncryptedEnvironment } from "@milton/runtime/environment";',
          'import { verifiedDatabaseOptions } from "@milton/runtime/database-url";',
          'import { refuseStartup, serveCloudRun } from "@milton/runtime/cloud-run";',
          'if (typeof loadEncryptedEnvironment !== "function" || typeof verifiedDatabaseOptions !== "function" || typeof refuseStartup !== "function" || typeof serveCloudRun !== "function") process.exit(2);',
        ].join(" "),
      ],
      {
        cwd: fileURLToPath(new URL("../../apps/auth", import.meta.url)),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
  });
});
