import { describe, expect, spyOn, test } from "bun:test";
import { validPassword } from "../src/password.ts";
import { authError, readConfig, safeError } from "../src/config.ts";
import { APP_SCHEME_ERROR } from "../src/http.ts";
import {
  closeSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureConfig } from "./fixture-config.ts";

describe("auth product boundaries", () => {
  test("native NFKC policy has predictable Unicode bounds without trimming", () => {
    expect(validPassword(" password with spaces ")).toBe(true);
    expect(validPassword("Kx9 mQ2v")).toBe(true);
    expect(validPassword("Kx9 mQ2")).toBe(false);
    expect(validPassword("🔒🌲🔒🌲🔒🌲🔒")).toBe(false);
    expect(validPassword("aaaaaaaa")).toBe(false);
    for (const common of [
      "password",
      "Password1",
      "12345678",
      "iloveyou",
      "sunshine",
      "football",
      "welcome1",
      "password123",
      "Aaaaaaaa",
    ])
      expect(validPassword(common)).toBe(false);
    const list = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../src/common-passwords.json", import.meta.url)),
        "utf8",
      ),
    ) as string[];
    expect(list).toHaveLength(3377);
    expect(new Set(list).size).toBe(list.length);
    expect(list).toEqual([...list].sort());
    expect(list.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
    // Retains 15–128 code-point entries from lines 10,001..100,000 of the pinned list.
    expect(list).toContain(
      "5ffed2e1bd56b37e3a974a269a1c26a9af87f6854ca60448473a729256ee040f",
    );
    expect(validPassword("ｐａｓｓｗｏｒｄ")).toBe(false);
    expect(validPassword("a".repeat(129))).toBe(false);
    expect(validPassword("𝔄".repeat(128))).toBe(false);
    expect(validPassword("🔒🌲".repeat(64))).toBe(true);
    expect(validPassword("ｐａｓｓｗｏｒｄ123456789")).toBe(false);
    expect(validPassword("㍿".repeat(40))).toBe(false);
  });
  test("internal authError calls use static safeError-compatible codes", () => {
    expect(safeError(authError("stale_native_session"))).toEqual({
      class: "Error",
      code: "STALE_NATIVE_SESSION",
    });
    expect(safeError(new Error("unclassified_raw_detail"))).toEqual({
      class: "Error",
      code: "UNCLASSIFIED",
    });
    const authRoot = fileURLToPath(new URL("..", import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return /\.[cm]?tsx?$/.test(entry.name) ? [full] : [];
      });
    const files = [
      ...walk(join(authRoot, "src")),
      join(authRoot, "scripts/deliver.ts"),
      join(authRoot, "scripts/maintain.ts"),
      join(authRoot, "scripts/cleanup-expired.ts"),
      join(authRoot, "scripts/prune-usage.ts"),
    ];
    expect(files.some((f) => f.endsWith("/build.ts"))).toBe(false);
    const knownConstants: Record<string, string> = {
      APP_SCHEME_ERROR,
    };
    const extractAuthErrorArgs = (js: string): string[] => {
      const args: string[] = [];
      for (const match of js.matchAll(/\bauthError\s*\(/g)) {
        const start = match.index! + match[0].length;
        let depth = 1;
        let i = start;
        let quote: string | null = null;
        while (i < js.length && depth > 0) {
          const c = js[i]!;
          if (quote) {
            if (c === "\\") i++;
            else if (c === quote) quote = null;
          } else if (c === '"' || c === "'" || c === "`") {
            quote = c;
          } else if (c === "(") {
            depth++;
          } else if (c === ")") {
            depth--;
          }
          i++;
        }
        expect(depth).toBe(0);
        args.push(js.slice(start, i - 1).trim());
      }
      return args;
    };
    const resolveStaticArg = (raw: string): string | null => {
      const trimmed = raw.replace(/,\s*$/, "").trim();
      const lit = trimmed.match(/^(?:"([^"\\]+)"|'([^'\\]+)')$/);
      if (lit) return lit[1] ?? lit[2]!;
      if (Object.hasOwn(knownConstants, trimmed))
        return knownConstants[trimmed]!;
      return null;
    };
    for (const bad of [
      "name",
      "`prefix_${x}`",
      '"a" + x',
      'fn("a")',
      '"a", "b"',
    ])
      expect(resolveStaticArg(bad)).toBeNull();
    let totalCalls = 0;
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const js = new Bun.Transpiler({
        loader: file.endsWith(".tsx") ? "tsx" : "ts",
      }).transformSync(source);
      expect([
        file,
        [...js.matchAll(/\bthrow\s+new\s+Error\s*\(\s*[^)\s]/g)].length,
      ]).toEqual([file, 0]);
      for (const rawArg of extractAuthErrorArgs(js)) {
        totalCalls++;
        const resolved = resolveStaticArg(rawArg);
        expect([file, rawArg, resolved !== null]).toEqual([file, rawArg, true]);
        const built = authError(resolved!);
        expect([file, rawArg, built.message]).toEqual([
          file,
          rawArg,
          resolved!,
        ]);
        expect([file, rawArg, /^[A-Z0-9_]{1,40}$/.test(built.code)]).toEqual([
          file,
          rawArg,
          true,
        ]);
        expect(safeError(built)).toEqual({
          class: "Error",
          code: built.code,
        });
      }
    }
    expect(totalCalls).toBeGreaterThanOrEqual(55);
  });
  test("missing production capabilities fail startup without secret output", () => {
    expect(() => readConfig({})).toThrow("invalid_auth_configuration");
  });
  test("a failed start prints one line naming its check, never the driver's dump, and exits 1", () => {
    // Planted values that must never reach the output; `$DIR` is a fresh
    // directory holding `payload.env`.
    const planted =
      "canary_role_5821:canary-pass-9147@canary-host-3307.invalid";
    const dir = mkdtempSync(join(tmpdir(), "milton-auth-startup-"));
    writeFileSync(
      join(dir, "payload.env"),
      'FICTIONAL_EXTRA="encrypted:BAAA"\n',
    );
    const start = (env: Record<string, string | undefined>) => {
      const run = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          fileURLToPath(new URL("../src/cloud-run.ts", import.meta.url)),
        ],
        {
          cwd: dir,
          env: Object.fromEntries(
            Object.entries({
              ...Object.fromEntries(
                Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
              ),
              PATH: process.env.PATH,
              ...env,
            }).flatMap(([k, v]) =>
              v === undefined ? [] : [[k, v.replace("$DIR", dir)]],
            ),
          ),
          stdout: "pipe",
          stderr: "pipe",
          // Each refuses in about 1 s, but a Bun start on a loaded machine
          // has taken over 4 s; a hung refusal still reaches this bound.
          timeout: 15000,
        },
      );
      const output = run.stdout.toString() + run.stderr.toString();
      for (const value of ["canary", "5821", "9147", "3307", "6543", dir])
        expect(output).not.toContain(value);
      return { exit: run.exitCode, lines: output.trim().split("\n") };
    };
    const line = (reason: string, code: string) =>
      JSON.stringify({
        event: "unexpected_error",
        where: "startup",
        reason,
        class: "Error",
        code,
      });
    try {
      for (const [env, expected] of [
        [
          { AUTH_ENCRYPTED_ENV_FILE: "$DIR/canary-missing.env" },
          line("environment", "ENV_FILE_UNREADABLE"),
        ],
        [
          {
            AUTH_ENCRYPTED_ENV_FILE: "$DIR/payload.env",
            DOTENV_PRIVATE_KEY: "1".repeat(64),
          },
          line("environment", "ENV_DECRYPT_FAILED"),
        ],
        [
          { AUTH_SECRET: undefined },
          line("configuration", "AUTH_CONFIG_INVALID"),
        ],
        [
          // The driver reads the CA file before it connects: not retried.
          {
            AUTH_DATABASE_URL: `postgresql://${planted}:6543/fixture?sslrootcert=$DIR/canary-ca.pem`,
          },
          line("runtime_role", "ENOENT"),
        ],
      ] as const)
        expect(start(env)).toEqual({ exit: 1, lines: [expected] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70000);
  test("a refused start exits 1 when stderr is a full pipe nobody reads, writes its whole line when it drains late, and closes its pool within 1 s", async () => {
    const { constants, openSync, readSync, writeSync } =
      await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "milton-auth-startup-"));
    // Marked on stdout: the refusal starting its write, and every Pool.end
    // with its time; with `HANG_END` set, Pool.end never settles.
    writeFileSync(
      join(dir, "pool.ts"),
      `import { writeSync } from "node:fs";
import pg from ${JSON.stringify(import.meta.resolve("pg"))};
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (...args) => (writeSync(1, "writing\\n"), write(...args));
const end = pg.Pool.prototype.end;
pg.Pool.prototype.end = function (...args) {
  writeSync(1, "pool_end " + Date.now() + "\\n");
  return process.env.HANG_END ? new Promise(() => {}) : end.apply(this, args);
};`,
    );
    // stderr a FIFO already full. The reader has its own open, so the child
    // cannot make it blocking; `drain` returns what arrived, without the fill.
    const fullPipe = (path: string) => {
      Bun.spawnSync(["mkfifo", path]);
      const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      const writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
      const fill = Buffer.alloc(1024);
      for (const size of [1024, 1])
        for (;;)
          try {
            writeSync(writer, fill, 0, size);
          } catch {
            break;
          }
      const chunk = Buffer.alloc(65536);
      let text = "";
      const drain = () => {
        for (;;) {
          let n = 0;
          try {
            n = readSync(reader, chunk);
          } catch {
            break;
          }
          if (n <= 0) break;
          text += chunk.subarray(0, n).toString();
        }
        return text.replaceAll("\0", "");
      };
      return { writer, drain, close: () => [writer, reader].map(closeSync) };
    };
    let runs = 0;
    const start = async (
      env: Record<string, string | undefined>,
      after?: number,
    ) => {
      const pipe = fullPipe(join(dir, `stderr-${runs++}`));
      try {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            "--preload",
            join(dir, "pool.ts"),
            fileURLToPath(new URL("../src/cloud-run.ts", import.meta.url)),
          ],
          {
            cwd: dir,
            env: Object.fromEntries(
              Object.entries({
                ...Object.fromEntries(
                  Object.entries(fixtureConfig()).map(([k, v]) => [
                    k,
                    String(v),
                  ]),
                ),
                PATH: process.env.PATH,
                ...env,
              }).flatMap(([k, v]) =>
                v === undefined ? [] : [[k, v.replace("$DIR", dir)]],
              ),
            ),
            stdout: "pipe",
            stderr: pipe.writer,
          },
        );
        const stop = setTimeout(() => child.kill("SIGKILL"), 15000);
        let exited = false;
        void child.exited.then(() => (exited = true));
        let marks = "";
        const marked = (async () => {
          for await (const part of child.stdout)
            marks += Buffer.from(part).toString();
        })();
        if (after !== undefined) {
          // Reading starts `after` ms once the write has met the full pipe.
          while (!exited && !marks.includes("writing")) await Bun.sleep(5);
          await Bun.sleep(after);
          while (!exited) {
            pipe.drain();
            await Bun.sleep(10);
          }
        }
        const exit = await child.exited;
        const at = Date.now();
        clearTimeout(stop);
        await marked;
        const ended = /pool_end (\d+)/.exec(marks);
        return {
          exit,
          // From Pool.end to exit, when the pool was closed.
          afterEnd: ended ? at - Number(ended[1]) : undefined,
          written: pipe.drain(),
        };
      } finally {
        pipe.close();
      }
    };
    const line = (reason: string, code: string) =>
      JSON.stringify({
        event: "unexpected_error",
        where: "startup",
        reason,
        class: "Error",
        code,
      }) + "\n";
    // The driver reads the CA file before it connects: refused at once.
    const caMissing = {
      AUTH_DATABASE_URL:
        "postgresql://fixture:fixture@127.0.0.1:9/fixture?sslrootcert=$DIR/missing-ca.pem",
    };
    try {
      // Never read: the line cannot be written, and the refusal exits 1
      // after its 3 s bound (with room for a loaded machine).
      for (const env of [{ AUTH_SECRET: undefined }, caMissing]) {
        const started = Date.now();
        expect((await start(env)).exit).toBe(1);
        expect(Date.now() - started).toBeLessThan(10000);
      }
      // Read from 500 ms after the write: the exit waits for it, so the whole
      // line arrives; an exit right after the write would lose it.
      expect(await start({ AUTH_SECRET: undefined }, 500)).toMatchObject({
        exit: 1,
        written: line("configuration", "AUTH_CONFIG_INVALID"),
      });
      // The pool the role check opened is closed after the line, then exit.
      const closed = await start(caMissing, 0);
      expect(closed).toMatchObject({
        exit: 1,
        written: line("runtime_role", "ENOENT"),
      });
      expect(closed.afterEnd).toBeLessThan(1000);
      // A close that never settles is waited on for 1 s, not until the 3 s
      // bound.
      const hung = await start({ ...caMissing, HANG_END: "1" }, 0);
      expect(hung.exit).toBe(1);
      expect(hung.afterEnd).toBeGreaterThanOrEqual(900);
      expect(hung.afterEnd).toBeLessThan(2000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);
  test("admission goes only to a run.app origin in production, or loopback elsewhere", () => {
    const env = Object.fromEntries(
      Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
    );
    const run = "https://milton-admit-419545871671.us-east4.run.app";
    const at = (url: string, NODE_ENV = "production") =>
      readConfig({ ...env, AUTH_ADMISSION_URL: url, NODE_ENV })
        .AUTH_ADMISSION_URL;
    expect(at(run)).toBe(run);
    expect(at("http://127.0.0.1:19912", "test")).toBe("http://127.0.0.1:19912");
    for (const url of [
      "http://127.0.0.1:19912",
      "https://app.meetmilton.com",
      run + "/",
      run + "/internal/auth/admit",
      "http://milton-admit-419545871671.us-east4.run.app",
      "https://milton-admit.us-east4.run.app:8443",
      "https://run.app.example",
      "https://user@milton-admit.us-east4.run.app",
    ])
      expect(() => at(url)).toThrow("invalid_auth_configuration");
  });
  test("admission sends a cached Google ID token on run.app, none on loopback, and fails closed without one", async () => {
    const { admissionClient } = await import("../src/admission.ts");
    const run = "https://milton-admit-419545871671.us-east4.run.app";
    const jwt = (exp: number) =>
      [{ alg: "RS256" }, { aud: run, exp }, "signature"]
        .map((p) =>
          Buffer.from(typeof p === "string" ? p : JSON.stringify(p)).toString(
            "base64url",
          ),
        )
        .join(".");
    let clock = 1_000_000_000_000;
    let identity: () => Response = () => new Response(jwt(clock / 1000 + 3600));
    const calls: { url: string; headers: Headers; body?: string }[] = [];
    const networkFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: init?.body ? String(init.body) : undefined,
      });
      if (url.startsWith("http://metadata.google.internal/")) return identity();
      return new Response(null, { status: 204 });
    };
    const secret = "s".repeat(32);
    const google = admissionClient(
      { AUTH_ADMISSION_URL: run, AUTH_ADMISSION_SECRET: secret },
      networkFetch,
      () => clock,
    );
    expect(await google("/internal/auth/admit", { a: 1 })).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=" +
        encodeURIComponent(run),
      run + "/internal/auth/admit",
    ]);
    expect(calls[0]!.headers.get("metadata-flavor")).toBe("Google");
    expect(calls[1]!.headers.get("authorization")).toBe(`Bearer ${secret}`);
    const token = calls[1]!.headers.get("x-serverless-authorization");
    expect(token).toBe(`Bearer ${jwt(clock / 1000 + 3600)}`);
    expect(calls[1]!.body).toBe('{"a":1}');
    // Cached until five minutes before expiry, then fetched again.
    clock += 54 * 60_000;
    expect(await google("/internal/auth/preserve-eligibility", {})).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers.get("x-serverless-authorization")).toBe(token);
    clock += 2 * 60_000;
    expect(await google("/internal/auth/admit", {})).toBe(true);
    expect(calls).toHaveLength(5);
    expect(calls[4]!.headers.get("x-serverless-authorization")).not.toBe(token);
    // No token, no call: a refused or malformed identity answers false.
    clock += 60 * 60_000;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const refused of [
        () => new Response("nope", { status: 404 }),
        () => new Response("not-a-jwt"),
        () => {
          throw new TypeError("fetch failed");
        },
      ]) {
        identity = refused;
        const before = calls.length;
        expect(await google("/internal/auth/admit", {})).toBe(false);
        expect(calls.slice(before).map((c) => c.url)).toHaveLength(1);
      }
      expect(logged.mock.calls).toEqual([
        [
          "auth_admission_identity",
          { class: "Error", code: "ADMISSION_IDENTITY_UNAVAILABLE" },
        ],
        [
          "auth_admission_identity",
          { class: "Error", code: "ADMISSION_IDENTITY_UNAVAILABLE" },
        ],
        [
          "auth_admission_identity",
          { class: "TypeError", code: "UNCLASSIFIED" },
        ],
      ]);
      expect(JSON.stringify(logged.mock.calls)).not.toContain(secret);
    } finally {
      logged.mockRestore();
    }
    calls.length = 0;
    const loopback = admissionClient(
      {
        AUTH_ADMISSION_URL: "http://127.0.0.1:19912",
        AUTH_ADMISSION_SECRET: secret,
      },
      networkFetch,
    );
    expect(await loopback("/internal/auth/admit", {})).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:19912/internal/auth/admit",
    ]);
    expect(calls[0]!.headers.has("x-serverless-authorization")).toBe(false);
    // A 410 says the account's deletion has begun; any other refusal is false.
    for (const [status, answer] of [
      [410, "deleting"],
      [409, false],
      [503, false],
    ] as const) {
      const refusing = admissionClient(
        {
          AUTH_ADMISSION_URL: "http://127.0.0.1:19912",
          AUTH_ADMISSION_SECRET: secret,
        },
        async () => new Response(null, { status }),
      );
      expect([status, await refusing("/internal/auth/admit", {})]).toEqual([
        status,
        answer,
      ]);
    }
  });
  test("client metadata URLs need an https DNS host without credentials", async () => {
    const { metadataDocumentUrlAllowed: allowed } =
      await import("../src/provider.ts");
    expect(allowed("https://claude.ai/oauth/claude-code-client-metadata")).toBe(
      true,
    );
    expect(allowed("https://platform.muse.ai/oauth/client-metadata.json")).toBe(
      true,
    );
    for (const url of [
      "http://claude.ai/oauth/claude-code-client-metadata",
      "https://user:pass@claude.ai/oauth/claude-code-client-metadata",
      "https://claude.ai/oauth/claude-code-client-metadata#x",
      "https://8.8.8.8/oauth/client-metadata.json",
      "https://[2606:4700::1]/oauth/client-metadata.json",
      "https://localhost/oauth/client-metadata.json",
      "https://app.localhost./oauth/client-metadata.json",
      "not a url",
    ])
      expect(allowed(url)).toBe(false);
  });
  test("an authorization error is never sent to an app's own scheme, in any letter case", async () => {
    const { appSchemeError } = await import("../src/provider.ts");
    // Each scheme in every mix of letter case (up to six letters), with an
    // error in the query or the fragment, a code, or nothing.
    const cased = (s: string, mask: number) =>
      [...s].map((c, i) => ((mask >> i) & 1 ? c.toUpperCase() : c)).join("");
    for (let mask = 0; mask < 64; mask++)
      for (const [target, app] of [
        ["https://assistant.example.invalid/callback", false],
        ["http://127.0.0.1:33418/callback", false],
        ["http://localhost:33418/callback", false],
        ["http://[::1]:33418/callback", false],
        ["ms-msdt://host/x", true],
        ["search-ms://host/x", true],
        ["itms-services://host/x", true],
        ["cursor://anysphere.cursor-mcp/oauth/callback", true],
        ["tel://x/y", true],
        ["com.example.app:/callback", true],
        ["http://192.0.2.1/callback", true],
        ["http://127.0.0.2/callback", true],
        ["http://127.0.0.1.evil.example/callback", true],
        ["http://localhost.evil.example/callback", true],
      ] as const) {
        const scheme = target.slice(0, target.indexOf(":"));
        const url = cased(scheme, mask) + target.slice(scheme.length);
        for (const [suffix, error] of [
          ["?error=login_required&state=s", "login_required"],
          [
            "#error=unsupported_response_type&state=s",
            "unsupported_response_type",
          ],
          ["?code=fictional&state=s", undefined],
          ["", undefined],
        ] as const)
          expect(appSchemeError(url + suffix)).toBe(app ? error : undefined);
      }
    // Milton's own pages are relative: on the auth origin, so on the web.
    expect(appSchemeError("/consent?error=x")).toBeUndefined();
    // A destination no parser reads is refused, not let through.
    expect(appSchemeError("ms-msdt://[bad/x?error=a")).toBeDefined();
  });
});

test("startup role check retries connection failures only, within its budget", async () => {
  const { retryStartupCheck } = await import("../src/roles.ts");
  let clock = 0;
  const sleeps: number[] = [];
  const logged: unknown[] = [];
  const options = {
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (fields: unknown) => logged.push(fields),
  };
  const timeout = new Error("Connection terminated due to connection timeout", {
    cause: new Error("Connection terminated unexpectedly"),
  });
  const failures: Error[] = [
    timeout,
    Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    Object.assign(new Error("the database system is starting up"), {
      code: "57P03",
    }),
  ];
  let calls = 0;
  const ok = async () => {
    calls++;
    const failure = failures.shift();
    if (failure) throw failure;
    return "checked";
  };
  expect(await retryStartupCheck(ok, options)).toBe("checked");
  expect(calls).toBe(4);
  expect(sleeps).toEqual([500, 1000, 2000]);
  expect(logged).toEqual([
    { attempt: 1, delayMs: 500, class: "Error", code: "UNCLASSIFIED" },
    { attempt: 2, delayMs: 1000, class: "Error", code: "ECONNRESET" },
    { attempt: 3, delayMs: 2000, class: "Error", code: "57P03" },
  ]);

  for (const refusal of [
    authError("unsafe_runtime_role"),
    Object.assign(new Error("permission denied"), { code: "42501" }),
  ]) {
    calls = 0;
    sleeps.length = 0;
    const refuse = async () => {
      calls++;
      throw refusal;
    };
    await expect(retryStartupCheck(refuse, options)).rejects.toBe(refusal);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  }

  clock = 0;
  sleeps.length = 0;
  const down = Object.assign(new Error("connect ECONNREFUSED"), {
    code: "ECONNREFUSED",
  });
  await expect(
    retryStartupCheck(async () => {
      throw down;
    }, options),
  ).rejects.toBe(down);
  expect(sleeps).toEqual([500, 1000, 2000, 4000, 4000]);
});
