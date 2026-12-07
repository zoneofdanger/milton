import { describe, expect, spyOn, test } from "bun:test";
import { validPassword } from "../src/password.ts";
import { authError, readConfig, safeError } from "../src/config.ts";
import { APP_SCHEME_ERROR } from "../src/http.ts";
import { REFUSAL_CODES, refusal, refusalCode } from "../src/refusal.ts";
import {
  allowOutput,
  openOutput,
  ownerOutputDir,
  provisionToOutput,
  type OutputFs,
} from "../scripts/provision.ts";
import { createVerifiedUser } from "../scripts/test-user.ts";
import * as nodeFs from "node:fs";
import type pg from "pg";
import {
  existsSync,
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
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

test("canonical auth HTTP boundary rejects alternate host, missing Origin, and deferred mutations", async () => {
  const { guardRequest } = await import("../src/http.ts");
  expect(
    guardRequest(
      new Request("https://app.meetmilton.com/api/auth/sign-up/email", {
        method: "POST",
      }),
    )?.status,
  ).toBe(421);
  expect(
    guardRequest(
      new Request("https://auth.meetmilton.com/api/auth/sign-up/email", {
        method: "POST",
      }),
    )?.status,
  ).toBe(403);
  // Credentials never ride in a query string, where logs keep them.
  for (const name of [
    "password",
    "newPassword",
    "currentPassword",
    "client_secret",
    "access_token",
    "refresh_token",
    "id_token",
    "id_token_hint",
    "client_assertion",
  ])
    expect(
      guardRequest(
        new Request(
          "https://auth.meetmilton.com/api/auth/sign-in/email?" + name + "=x",
          {
            method: "POST",
            headers: { origin: "https://auth.meetmilton.com" },
          },
        ),
      )?.status,
    ).toBe(400);
  // Native's server-only and deferred endpoints are refused here, before
  // native sees them (handler calls guardRequest first); native has no second
  // list of disabled paths.
  for (const path of [
    "/token",
    "/delete-user",
    "/delete-user/callback",
    "/change-email",
    "/update-user",
    "/update-session",
    "/set-password",
    "/oauth2/update-consent",
    "/oauth2/delete-consent",
  ])
    for (const suffix of ["", "/"])
      for (const method of ["GET", "POST"]) {
        const refused = guardRequest(
          new Request("https://auth.meetmilton.com/api/auth" + path + suffix, {
            method,
            headers: { origin: "https://auth.meetmilton.com" },
          }),
        );
        expect(refused?.status).toBe(403);
        expect(((await refused!.json()) as { error: string }).error).toBe(
          "method_not_available",
        );
      }
  // A body with no length header is refused once it passes 16 KiB, not
  // read to its end first.
  const { boundedBody } = await import("../src/http.ts");
  const streamed = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(16384).fill(97));
      c.enqueue(new Uint8Array(1).fill(97));
      c.close();
    },
  });
  const over = await boundedBody(
    new Request("https://auth.meetmilton.com/api/auth/sign-in/email", {
      method: "POST",
      body: streamed,
      duplex: "half",
    } as RequestInit),
  );
  expect(over).toBeInstanceOf(Response);
  expect([
    (over as Response).status,
    ((await (over as Response).json()) as { error: string }).error,
  ]).toEqual([413, "request_too_large"]);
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

test("rate-limit network is forwardedClient's client, as a valid address", async () => {
  const { loadBalancerClient: client } = await import("../src/http.ts");
  const lb = "34.149.0.10";
  expect(client(`203.0.113.7, ${lb}`)).toBe("203.0.113.7");
  // IPv6 clients share a /64, as Better Auth's own limiter groups them.
  expect(client(`2001:db8:1:2::5, ${lb}`)).toBe("2001:db8:1:2::");
  // No well-formed pair: the caller keeps the socket peer.
  expect(client(null)).toBeUndefined();
});

// A versioned copy of the theme assets in a temporary directory, as the build
// writes them; createApp reads it once, so callers remove it after createApp.
async function versionedAssets() {
  const { mkdtempSync, mkdirSync, cpSync, writeFileSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { versionAssets } = await import("@milton/theme/assets");
  const theme = new URL("../../../packages/theme/public/", import.meta.url)
    .pathname;
  const assets = mkdtempSync(join(tmpdir(), "milton-auth-assets-"));
  mkdirSync(join(assets, "fonts"));
  cpSync(join(theme, "fonts"), join(assets, "fonts"), { recursive: true });
  cpSync(join(theme, "favicon.svg"), join(assets, "favicon.svg"));
  writeFileSync(
    join(assets, "auth.css"),
    '@font-face { font-family: "Geist"; src: url("/fonts/geist-latin-variable.woff2") format("woff2"); }\n'.repeat(
      8,
    ),
  );
  versionAssets(assets, [
    "/auth.css",
    "/favicon.svg",
    "/fonts/geist-latin-variable.woff2",
    "/fonts/jetbrains-mono-latin.woff2",
    "/fonts/jetbrains-mono-regular.woff2",
  ]);
  return assets;
}

test("the security page's session lookup takes each client's own network bucket", async () => {
  const { rmSync } = await import("node:fs");
  const { createProvider } = await import("../src/provider.ts");
  const { createApp } = await import("../src/app.tsx");
  // Each network bucket holds one request; every decision is recorded.
  const taken = new Map<unknown, number>();
  const decisions: boolean[] = [];
  const assets = await versionedAssets();
  const pool = {
    on: () => pool,
    query: async (text: string, values: unknown[] = []) => {
      if (!text.includes("milton_guard.take_rate"))
        throw new Error("fixture_database_refused");
      const count = (taken.get(values[0]) ?? 0) + 1;
      taken.set(values[0], count);
      decisions.push(count <= 1);
      return { rows: [{ allowed: [count <= 1] }] };
    },
    connect: async () => {
      throw new Error("fixture_database_refused");
    },
  };
  const app = createApp(
    createProvider(fixtureConfig(), {
      pool: pool as unknown as import("pg").Pool,
    }),
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  // An admitted lookup then fails on the refused pool and logs; keep it quiet.
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  for (const client of ["203.0.113.7", "203.0.113.7", "198.51.100.9"])
    await app.request("https://auth.meetmilton.com/security", {
      headers: { "x-forwarded-for": `${client}, 34.149.0.10` },
    });
  quiet.mockRestore();
  // Client A's second load is refused; client B's first is still allowed.
  expect(decisions).toEqual([true, false, true]);
});

test("a page or form that fails on Milton's side logs one auth_request line with its route; a client's own mistake and a refused lookup log none", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  let session = 200;
  let databaseCode = "ECONNREFUSED";
  const app = createApp(
    {
      pool: {
        query: async () => {
          throw Object.assign(
            new Error("connect ECONNREFUSED canary-host-3307.invalid:6543"),
            { code: databaseCode },
          );
        },
      },
      handler: async (request: Request) =>
        request.url.endsWith("/oauth2/consent")
          ? Response.json({ url: "javascript:alert(1)" })
          : session === 200
            ? Response.json({
                user: {
                  id: "u",
                  email: "person@example.com",
                  emailVerified: true,
                },
                session: { id: "s", createdAt: new Date().toISOString() },
              })
            : Response.json({ error: "fictional" }, { status: session }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const form = (action: string, body: BodyInit) =>
    app.request("https://auth.meetmilton.com/form/" + action, {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    });
  try {
    const line = (where: string) => [
      "auth_request",
      JSON.stringify({ class: "Error", code: "ECONNREFUSED", where }),
    ];
    expect(
      (await app.request("https://auth.meetmilton.com/security")).status,
    ).toBe(503);
    expect((await form("revoke", "sessionId=fictional")).status).toBe(503);
    expect(logged.mock.calls).toEqual([
      line("/security"),
      line("/form/:action"),
    ]);
    logged.mockClear();
    // The longest code safeError keeps still prints as one physical line
    // (an inspected object would break across lines).
    databaseCode = "E".repeat(40);
    expect((await form("revoke", "sessionId=fictional")).status).toBe(503);
    expect(logged.mock.calls.map((call) => format(...call))).toEqual([
      `auth_request {"class":"Error","code":"${databaseCode}","where":"/form/:action"}`,
    ]);
    logged.mockClear();
    // Not Milton's failure: a body that is not UTF-8, a destination refused as
    // unsafe, and a session lookup auth.handler refused or has already logged.
    expect((await form("signup", new Uint8Array([0xff]))).status).toBe(400);
    expect((await form("signup", "a".repeat(16385))).status).toBe(413);
    expect((await form("consent", "accept=true")).status).toBe(503);
    for (const status of [429, 503]) {
      session = status;
      expect(
        (await app.request("https://auth.meetmilton.com/security")).status,
      ).toBe(503);
    }
    expect(logged.mock.calls).toEqual([]);
  } finally {
    logged.mockRestore();
  }
});

test("a body the client breaks off is the client's: no line on a form or the API; Milton's own failure while reading still logs", async () => {
  const { rmSync } = await import("node:fs");
  const { createProvider } = await import("../src/provider.ts");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  // Reached only by the last request: the others fail reading the body.
  const refused = async () => {
    throw Object.assign(new Error("fixture_database_refused"), {
      code: "E".repeat(40),
    });
  };
  const pool = { on: () => pool, query: refused, connect: refused };
  const app = createApp(
    createProvider(fixtureConfig(), {
      pool: pool as unknown as import("pg").Pool,
    }),
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  // Some bytes, then the stream fails: by default as a reset connection does.
  const brokenOff = (
    error: Error = Object.assign(new Error("aborted"), {
      code: "ECONNRESET",
    }),
  ) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("email=person%40exa"));
        controller.error(error);
      },
    });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [path, type, status] of [
      ["/form/signin", "application/x-www-form-urlencoded", 400],
      ["/api/auth/sign-in/email", "application/json", 400],
    ] as const) {
      const r = await app.request("https://auth.meetmilton.com" + path, {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": type,
        },
        body: brokenOff(),
        duplex: "half",
      } as RequestInit);
      expect(r.status).toBe(status);
    }
    expect(logged.mock.calls).toEqual([]);
    // A failure in the read that is not the client's is Milton's: logged.
    const own = [
      new RangeError("Array buffer allocation failed"),
      Object.assign(new Error("internal"), { code: "ERR_INTERNAL_ASSERTION" }),
      Object.assign(new Error("not enough memory"), { code: "ENOMEM" }),
    ];
    for (const error of own) {
      const r = await app.request("https://auth.meetmilton.com/form/signin", {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: brokenOff(error),
        duplex: "half",
      } as RequestInit);
      expect(r.status).toBe(503);
    }
    expect(logged.mock.calls).toEqual(
      ["UNCLASSIFIED", "ERR_INTERNAL_ASSERTION", "ENOMEM"].map((code) => [
        "auth_request",
        JSON.stringify({ class: "Error", code, where: "/form/:action" }),
      ]),
    );
    logged.mockClear();
    // An API call the database fails, with the longest code safeError
    // keeps: one physical line naming the step.
    const sent = await app.request(
      "https://auth.meetmilton.com/api/auth/sign-in/email",
      {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "person@example.com", password: "x" }),
      },
    );
    expect(sent.status).toBe(503);
    expect(logged.mock.calls.map((call) => format(...call))).toEqual([
      `auth_request {"class":"Error","code":"${"E".repeat(40)}","where":"rate_limit"}`,
    ]);
  } finally {
    logged.mockRestore();
  }
});

test("a refused password form stays on its page, keeping email and reset token, never the password", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  const refusal = (status: number, body: Record<string, string>) =>
    Response.json(body, { status });
  const app = createApp(
    {
      pool: {
        query: async (text: string) => ({
          rows: text.includes("milton_auth.account")
            ? [{ id: "fictional-method", providerId: "credential" }]
            : [],
        }),
      },
      handler: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/auth/get-session")
          return Response.json({
            user: { id: "u", email: "person@example.com", emailVerified: true },
            session: { id: "s", createdAt: new Date().toISOString() },
          });
        const body = (await request.json()) as Record<string, string>;
        if (path === "/api/auth/sign-in/email")
          return refusal(401, { code: "INVALID_EMAIL_OR_PASSWORD" });
        if (path === "/api/auth/change-password")
          return body.newPassword === "short"
            ? refusal(400, { error: "password_policy" })
            : refusal(429, { error: "rate_limited" });
        if (body.token === "fictional-spent")
          return refusal(400, { code: "INVALID_TOKEN" });
        if (body.token === "fictional-unknown")
          return refusal(503, { error: "busy_retry" });
        return refusal(400, { error: "password_policy" });
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const post = async (action: string, fields: Record<string, string>) => {
    const r = await app.request("https://auth.meetmilton.com/form/" + action, {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    return [r.status, await r.text()] as const;
  };
  const secret = "Fictional typed secret";
  const query = "sig=fictional-sig&client_id=fictional-client";
  const cases: {
    action: string;
    fields: Record<string, string>;
    status: number;
    title: string;
    message: string;
  }[] = [
    {
      action: "signup",
      fields: { name: "Fictional", email: "person@example.com" },
      status: 400,
      title: "Create your account",
      message: "Use 8–128 Unicode characters",
    },
    {
      action: "signin",
      fields: { email: "person@example.com", oauth_query: query },
      status: 400,
      title: "Sign in",
      message: "The email or password could not be verified.",
    },
    {
      action: "reset",
      fields: { token: "fictional-reset-token" },
      status: 400,
      title: "Set a new password",
      message: "Use 8–128 Unicode characters",
    },
    {
      action: "change",
      fields: { currentPassword: secret },
      status: 429,
      title: "Account security",
      message: "Too many attempts.",
    },
  ];
  for (const c of cases) {
    const password = c.action === "signup" || c.action === "signin";
    const [status, html] = await post(c.action, {
      ...c.fields,
      [password ? "password" : "newPassword"]: secret,
    });
    expect(status).toBe(c.status);
    expect(html).toContain(`<title>${c.title} · Milton</title>`);
    expect(html).toContain(`<form method="post" action="/form/${c.action}">`);
    expect(html).toMatch(new RegExp(`role="alert"[^>]*>${c.message}`));
    expect(html).not.toContain(secret);
  }
  const [, signup] = await post("signup", {
    name: "Fictional",
    email: "person@example.com",
    password: secret,
  });
  expect(signup).toContain(
    'name="name" type="text" autocomplete="name" value="Fictional"',
  );
  expect(signup).toContain('value="person@example.com"');
  // A refusal about one input describes and invalidates that input only; the
  // others carry neither. Sign-in's is about both and never says which.
  const described = (html: string) => html.match(/aria-describedby="[^"]*"/g);
  // Every id a description names is on the page exactly once.
  const resolved = (html: string) =>
    (described(html) ?? [])
      .flatMap((a) => a.slice(18, -1).split(" "))
      .every((id) => html.split(`id="${id}"`).length - 1 === 1);
  const newPassword =
    'type="password" autocomplete="new-password" required="" minlength="8" maxlength="256" aria-describedby="refusal password-policy" aria-invalid="true"';
  expect(signup).toContain(`name="password" ${newPassword}`);
  expect(described(signup)).toEqual([
    'aria-describedby="refusal password-policy"',
  ]);
  expect(signup.match(/aria-invalid/g)).toHaveLength(1);
  const [, signin] = await post("signin", {
    email: "person@example.com",
    password: secret,
    oauth_query: query,
  });
  expect(signin).toContain(
    'name="oauth_query" value="sig=fictional-sig&amp;client_id=fictional-client"',
  );
  expect(signin).toContain('id="refusal"');
  expect(signin).toContain('maxlength="256" aria-describedby="refusal"/>');
  expect(described(signin)).toEqual([
    'aria-describedby="refusal"',
    'aria-describedby="refusal"',
  ]);
  expect(signin).not.toContain("aria-invalid");
  const [, reset] = await post("reset", {
    token: "fictional-reset-token",
    newPassword: secret,
  });
  expect(reset).toContain('name="token" value="fictional-reset-token"');
  expect(reset).toContain(`name="newPassword" ${newPassword}`);
  expect(described(reset)).toHaveLength(1);
  expect(reset.match(/aria-invalid/g)).toHaveLength(1);
  const [, weak] = await post("change", {
    currentPassword: secret,
    newPassword: "short",
  });
  expect(weak).toContain(`name="newPassword" ${newPassword}`);
  expect(described(weak)).toHaveLength(1);
  expect(weak.match(/aria-invalid/g)).toHaveLength(1);
  // A rate limit is about no input: its alert alone announces it.
  const [, security] = await post("change", {
    currentPassword: secret,
    newPassword: secret,
  });
  expect(described(security)).toEqual(['aria-describedby="password-policy"']);
  expect(security).not.toContain("aria-invalid");
  for (const html of [signup, signin, reset, weak, security])
    expect(resolved(html)).toBe(true);
  // The security page's Milton link returns via /login so the app refreshes its session.
  expect(security).toContain(
    '<a href="https://app.meetmilton.com/login?next=/assistants">Milton</a>',
  );
  // A dead link still points to a new request; 503 keeps its own wording.
  const [spentStatus, spent] = await post("reset", {
    token: "fictional-spent",
    newPassword: secret,
  });
  expect(spentStatus).toBe(400);
  expect(spent).toContain("<title>Please try again · Milton</title>");
  expect(spent).toContain('<p role="alert" class="notice">');
  expect(spent).toContain('<a href="/forgot-password">Try again</a>');
  const [busyStatus, busy] = await post("reset", {
    token: "fictional-unknown",
    newPassword: secret,
  });
  expect(busyStatus).toBe(503);
  expect(busy).toContain("Milton could not confirm the outcome.");
});

test("a dead or tokenless reset link opens on the try-again page, not the form", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  const app = createApp(
    {} as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const get = async (query: string) => {
    const r = await app.request(
      "https://auth.meetmilton.com/reset-password" + query,
    );
    return [r.status, r.headers.get("cache-control"), await r.text()] as const;
  };
  const hostile = '"><script>';
  for (const query of [
    "?error=INVALID_TOKEN",
    "",
    "?error=" + encodeURIComponent(hostile),
    "?token=fictional-reset-token&error=INVALID_TOKEN",
  ]) {
    const [status, cache, html] = await get(query);
    // What a dead token's POST answers: its page, status and links.
    expect(status).toBe(400);
    expect(cache).toBe("no-store");
    expect(html).toContain("<title>Please try again · Milton</title>");
    expect(html).toMatch(
      /role="alert"[^>]*>This request could not be completed\. Check your details or request a new link\.</,
    );
    expect(html).toContain('<a href="/forgot-password">Try again</a>');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("fictional-reset-token");
    expect(html).not.toContain("INVALID_TOKEN");
    expect(html).not.toContain(hostile);
    expect(html).not.toContain("&quot;&gt;&lt;script&gt;");
  }
  const [status, , html] = await get("?token=fictional-reset-token");
  expect(status).toBe(200);
  expect(html).toContain("<title>Set a new password · Milton</title>");
  expect(html).toContain('<form method="post" action="/form/reset">');
  expect(html).toContain('name="token" value="fictional-reset-token"');
  expect(html).not.toContain('role="alert"');
});

// The consent page on a real provider (its database refused), and a query
// signed as native signs one when authorize sends the browser to /consent.
async function consentFixture() {
  const { rmSync } = await import("node:fs");
  const { createProvider } = await import("../src/provider.ts");
  const { createApp } = await import("../src/app.tsx");
  const { makeSignature } = await import("better-auth/crypto");
  const { verifyOAuthQueryParams } =
    await import("@better-auth/oauth-provider");
  const config = fixtureConfig();
  const refused = async () => {
    throw new Error("fixture_database_refused");
  };
  const pool = { on: () => pool, query: refused, connect: refused };
  const assets = await versionedAssets();
  const app = createApp(
    createProvider(config, { pool: pool as unknown as pg.Pool }),
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const sign = async (
    entries: [string, string][],
    {
      secret = config.AUTH_SECRET,
      exp = Math.floor(Date.now() / 1000) + 600,
    } = {},
  ) => {
    const query = new URLSearchParams(entries);
    query.set("exp", String(exp));
    // Native signs every parameter but sig, sorted by name then value.
    const canonical = new URLSearchParams(
      [...query].sort(([a, x], [b, y]) =>
        a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
      ),
    );
    query.set("sig", await makeSignature(canonical.toString(), secret));
    // The fixture signs exactly as the library verifies.
    if (exp * 1000 > Date.now())
      expect(await verifyOAuthQueryParams(query.toString(), secret)).toBe(true);
    return query;
  };
  const page = async (query: URLSearchParams | string, method = "GET") =>
    app.request("https://auth.meetmilton.com/consent?" + query.toString(), {
      method,
    });
  return { sign, page };
}

test("consent preselects Read and write when the AI asks for milton:write, else Read only", async () => {
  const { sign, page } = await consentFixture();
  const consent = async (scope: string) => {
    const r = await page(
      await sign([
        ["client_id", "fictional-ai"],
        ["scope", scope],
      ]),
    );
    expect(r.status).toBe(200);
    return await r.text();
  };
  const write = await consent("openid milton:read milton:write");
  expect(write).toContain(
    '<input type="radio" name="scope" value="openid milton:read"/>',
  );
  expect(write).toContain(
    '<input type="radio" name="scope" value="openid milton:read milton:write" checked=""/>',
  );
  const read = await consent("openid milton:read");
  expect(read).toContain(
    '<input type="radio" name="scope" value="openid milton:read" checked=""/>',
  );
  expect(read).not.toContain("Read and write");
  // No cover sheet: the product keeps memos and their tweaks only.
  for (const page of [write, read]) expect(page).not.toMatch(/cover sheet/i);
  expect(write).toContain("Read your memos as reports for each draft.");
});

test("header links return to Milton on /login and /consent, and refresh the app session from /security", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const { sign, page } = await consentFixture();
  const headerOf = (html: string) =>
    /<header>([\s\S]*?)<\/header>/.exec(html)?.[1] ?? "";
  const assets = await versionedAssets();
  let createdAt = new Date().toISOString();
  const app = createApp(
    {
      pool: {
        query: async (text: string) =>
          text.includes("milton_auth.account")
            ? { rows: [{ id: "a", providerId: "credential" }] }
            : {
                rows: [
                  {
                    id: "s",
                    createdAt,
                    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                    current: true,
                  },
                ],
              },
      },
      handler: async () =>
        Response.json({
          user: {
            id: "u",
            email: "person@example.com",
            emailVerified: true,
          },
          session: { id: "s", createdAt },
        }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const loginRes = await app.request("https://auth.meetmilton.com/login");
  expect(loginRes.status).toBe(200);
  const consentRes = await page(
    await sign([
      ["client_id", "fictional-ai"],
      ["scope", "openid milton:read"],
    ]),
  );
  expect(consentRes.status).toBe(200);
  for (const html of [await loginRes.text(), await consentRes.text()]) {
    const header = headerOf(html);
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/">Milton<span>YOUR WRITING, KEPT.</span></a>',
    );
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/">Back to Milton</a>',
    );
    expect(header).not.toContain('href="/login"');
  }
  for (const fresh of [true, false]) {
    createdAt = fresh
      ? new Date().toISOString()
      : new Date(Date.now() - 10 * 60_000).toISOString();
    const securityRes = await app.request(
      "https://auth.meetmilton.com/security",
    );
    expect(securityRes.status).toBe(200);
    const securityHtml = await securityRes.text();
    const header = headerOf(securityHtml);
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/login">Milton<span>YOUR WRITING, KEPT.</span></a>',
    );
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/login">Back to Milton</a>',
    );
    expect(securityHtml).toContain(
      '<a href="https://app.meetmilton.com/login?next=/assistants">Milton</a>',
    );
    if (!fresh)
      expect(securityHtml).toContain(
        'Sign in again before changing sign-in methods or sessions. <a href="/login">Sign in</a>',
      );
  }
});

test("a mailed verification link shows a page and changes nothing; only its same-origin POST asks native", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const { SECURITY_HEADERS } = await import("../src/http.ts");
  const assets = await versionedAssets();
  const asked: Request[] = [];
  const app = createApp(
    {
      handler: async (request: Request) => {
        asked.push(request);
        // A spent network bucket, and an outage.
        const token = new URL(request.url).searchParams.get("token");
        if (token === "fictional-limited")
          return Response.json({ error: "rate_limited" }, { status: 429 });
        if (token === "fictional-outage")
          return Response.json(
            { error: "retryable_dependency_failure" },
            { status: 503 },
          );
        return new Response(null, {
          status: 302,
          headers: { location: "https://auth.meetmilton.com/security" },
        });
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const origin = "https://auth.meetmilton.com";
  const hostile = `"><script>alert(1)</script><a href='x'>&amp;`;
  const link = (token: string) =>
    origin +
    "/api/auth/verify-email?token=" +
    encodeURIComponent(token) +
    "&callbackURL=" +
    encodeURIComponent("/ACCOUNT-LOCKED-call-555-0100-now");
  // A mail scanner, a previewer and the person's browser, with and without
  // cookies, any number of times: the same page, and native is never asked.
  for (const token of ["fictional.jwt.token", hostile])
    for (const headers of [
      {},
      { "user-agent": "Mozilla/5.0 (compatible; FictionalLinkScanner/1.0)" },
      { cookie: "__Secure-better-auth.session_token=fictional" },
      {
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-mode": "navigate",
      },
    ] as Record<string, string>[])
      for (let n = 0; n < 5; n++) {
        const r = await app.request(link(token), { headers });
        expect(r.status).toBe(200);
        for (const [name, value] of Object.entries(SECURITY_HEADERS))
          expect(r.headers.get(name)).toBe(value);
        expect(r.headers.get("set-cookie")).toBeNull();
        const html = await r.text();
        expect(html).toContain("<title>Verify your email · Milton</title>");
        expect(html).toContain(
          '<form method="post" action="/form/verify-email">',
        );
        expect(html).not.toContain("ACCOUNT-LOCKED");
        // Nothing on the page can press the button for a scanner.
        expect(html).not.toMatch(/<script|\son\w+=|http-equiv="refresh"/i);
        if (token === hostile)
          expect(html).toContain(
            'name="token" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;a href=&#39;x&#39;&gt;&amp;amp;"',
          );
        else expect(html).toContain('name="token" value="fictional.jwt.token"');
      }
  expect(asked).toHaveLength(0);
  // No token, an empty one or two: the refusal page, and native is not asked.
  for (const query of ["", "?token=", "?token=a&token=b"]) {
    const r = await app.request(origin + "/api/auth/verify-email" + query);
    expect(r.status).toBe(400);
    const html = await r.text();
    expect(html).toContain("<title>Please try again · Milton</title>");
    expect(html).not.toContain('name="token"');
  }
  expect(asked).toHaveLength(0);
  const post = (
    headers: Record<string, string>,
    fields: Record<string, string> = {},
  ) =>
    app.request(origin + "/form/verify-email", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "__Secure-better-auth.session_token=fictional",
        ...headers,
      },
      body: new URLSearchParams({
        token: "fictional.jwt.token",
        ...fields,
      }).toString(),
    });
  // Another site, a null or a missing Origin is refused as every form is.
  for (const headers of [
    { origin: "https://evil.example" },
    { origin: "null" },
    {},
  ] as Record<string, string>[]) {
    const r = await post(headers);
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "same_origin_required" });
  }
  expect(asked).toHaveLength(0);
  // The page's own POST asks native's verification once, with the token and
  // the server's destination only (never one the form names), and continues
  // where native sends it.
  const r = await post({ origin }, { callbackURL: "https://evil.example/" });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain(
    '<a href="https://auth.meetmilton.com/security">Continue</a>',
  );
  expect(asked).toHaveLength(1);
  const native = new URL(asked[0]!.url);
  expect(asked[0]!.method).toBe("GET");
  expect(native.pathname).toBe("/api/auth/verify-email");
  expect([...native.searchParams]).toEqual([
    ["token", "fictional.jwt.token"],
    ["callbackURL", origin + "/security"],
  ]);
  expect([...asked[0]!.headers]).toEqual([]);
  // Refused or uncertain, the page's "Try again" goes back to asking for a
  // verification email, not to sign-in, which an unverified address cannot use.
  for (const [token, status] of [
    ["fictional-limited", 429],
    ["fictional-outage", 503],
  ] as const) {
    const refused = await post({ origin }, { token });
    expect(refused.status).toBe(status);
    expect(await refused.text()).toContain('<a href="/verify">Try again</a>');
  }
});

test("consent renders only a request the server signed: an altered, extended, expired or unsigned one shows no form and no client", async () => {
  const { sign, page } = await consentFixture();
  const entries: [string, string][] = [
    ["client_id", "fictional-ai-7Q"],
    ["redirect_uri", "https://assistant.example.invalid/callback"],
    ["scope", "openid milton:read"],
  ];
  const signed = await sign(entries);
  const restart =
    "Expired or interrupted request? Start the connection again from your AI.";
  // Untouched, or with its parameters in another order: the form, as before.
  const reordered = new URLSearchParams([...signed].reverse());
  for (const query of [signed, reordered]) {
    const r = await page(query);
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain('<form method="post" action="/form/consent">');
    expect(body).toContain("fictional-ai-7Q");
  }
  expect((await page(signed, "HEAD")).status).toBe(200);
  // What the page prints stays escaped.
  const markup = await (
    await page(
      await sign([
        ["client_id", "<script>alert(1)</script>"],
        ["scope", "openid milton:read"],
      ]),
    )
  ).text();
  expect(markup).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(markup).not.toContain("<script>alert");
  const changed = (name: string, value: string) => {
    const query = new URLSearchParams(signed);
    query.set(name, value);
    return query;
  };
  const appended = (name: string, value: string) => {
    const query = new URLSearchParams(signed);
    query.append(name, value);
    return query;
  };
  const refused: [string, URLSearchParams | string][] = [
    ["unsigned", new URLSearchParams(entries)],
    ["client_id changed", changed("client_id", "fictional-impostor")],
    ["scope widened", changed("scope", "openid milton:read milton:write")],
    ["client_id twice", appended("client_id", "fictional-impostor")],
    ["unsigned parameter added", appended("login_hint", "fictional-impostor")],
    ["sig twice", appended("sig", signed.get("sig")!)],
    [
      "expired",
      await sign(entries, { exp: Math.floor(Date.now() / 1000) - 1 }),
    ],
    ["another secret", await sign(entries, { secret: "f".repeat(64) })],
    ["empty", ""],
  ];
  for (const [label, query] of refused) {
    const r = await page(query);
    expect(r.status, label).toBe(400);
    const body = await r.text();
    expect(body, label).toContain(restart);
    expect(body, label).not.toContain("<form");
    expect(body, label).not.toContain("fictional-");
    expect(body, label).not.toContain("Allow connection");
  }
  expect((await page(changed("client_id", "x"), "HEAD")).status).toBe(400);
});

describe("OAuth profile refusals before database access", () => {
  // A pool that never connects: it records the rate-limit statement that
  // every admitted request makes first, and refuses it (or, with network,
  // admits the network gate and refuses the per-account bucket).
  const fixture = async ({ network = false } = {}) => {
    const { createProvider } = await import("../src/provider.ts");
    const queries: string[] = [];
    const pool = {
      on: () => pool,
      query: async (text: string) => {
        queries.push(text);
        if (!text.includes("milton_guard.take_rate"))
          throw new Error("fixture_database_refused");
        // The statement's verdicts: the gate, then the next bucket.
        return { rows: [{ allowed: network ? [true, false] : [false] }] };
      },
      connect: async () => {
        throw new Error("fixture_database_refused");
      },
    };
    const { handler } = createProvider(fixtureConfig(), {
      pool: pool as unknown as import("pg").Pool,
    });
    const post = (path: string, init: RequestInit = {}) =>
      handler(
        new Request("https://auth.meetmilton.com/api/auth" + path, {
          method: "POST",
          ...init,
        }),
        "127.0.0.1",
      );
    const json = (body: unknown) => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const form = (body: Record<string, string>, headers = {}) => ({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(body).toString(),
    });
    const refused = async (reply: Promise<Response>) => {
      const r = await reply;
      return [r.status, ((await r.json()) as { error: string }).error];
    };
    const get = (pathAndQuery: string) =>
      handler(
        new Request("https://auth.meetmilton.com/api/auth" + pathAndQuery),
        "127.0.0.1",
      );
    return { post, get, json, form, refused, queries };
  };
  const client = {
    redirect_uris: ["https://client.example/callback"],
    token_endpoint_auth_method: "none",
  };

  test("a body read that fails on Milton's side is its 503 with one line; the client's faults keep their refusals", async () => {
    const { post, refused, queries } = await fixture();
    const headers = {
      "content-type": "application/json",
      origin: "https://auth.meetmilton.com",
    };
    const stream = (error: Error) => ({
      headers,
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"email":'));
          c.error(error);
        },
      }),
      duplex: "half",
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      // The client's: a body broken off, bytes that are not UTF-8, JSON that
      // does not parse, a body past the limit.
      expect(
        await refused(
          post(
            "/sign-in/email",
            stream(Object.assign(new Error("aborted"), { code: "ECONNRESET" })),
          ),
        ),
      ).toEqual([400, "invalid_body"]);
      expect(
        await refused(
          post("/sign-in/email", {
            headers,
            body: new Uint8Array([0x7b, 0xff, 0x7d]),
          }),
        ),
      ).toEqual([400, "invalid_body"]);
      expect(
        await refused(
          post("/sign-in/email", {
            headers,
            body: '{"email":',
          }),
        ),
      ).toEqual([400, "invalid_body"]);
      expect(
        await refused(
          post("/sign-in/email", {
            headers,
            body: new ReadableStream<Uint8Array>({
              start(c) {
                for (let n = 0; n <= 16384; n += 4096)
                  c.enqueue(new Uint8Array(4096));
                c.close();
              },
            }),
            duplex: "half",
          } as RequestInit),
        ),
      ).toEqual([413, "request_too_large"]);
      expect(logged.mock.calls).toEqual([]);
      // Milton's own, or the runtime's, mid-read.
      const internal = [
        new RangeError("Array buffer allocation failed"),
        Object.assign(new Error("fixture internal assertion"), {
          code: "ERR_INTERNAL_ASSERTION",
        }),
        Object.assign(new Error("ENOMEM: not enough memory"), {
          code: "ENOMEM",
        }),
      ];
      for (const error of internal)
        expect([
          String(error),
          ...(await refused(
            post("/sign-in/email", stream(error) as RequestInit),
          )),
        ]).toEqual([String(error), 503, "retryable_dependency_failure"]);
      // One line each, with the class and a safe code only.
      expect(logged.mock.calls).toEqual([
        ["auth_request", { class: "Error", code: "UNCLASSIFIED" }],
        ["auth_request", { class: "Error", code: "ERR_INTERNAL_ASSERTION" }],
        ["auth_request", { class: "Error", code: "ENOMEM" }],
      ]);
      expect(queries).toHaveLength(0);
    } finally {
      logged.mockRestore();
    }
  });

  test("a social start's callback is measured for the provider's address, whatever email the body names", async () => {
    const { post, json, refused, queries } = await fixture();
    const { verificationLinkFits } = await import("../src/mail.ts");
    const origin = "https://auth.meetmilton.com";
    // Fits a short address's link, not the longest one a provider can name.
    const callbackURL = origin + "/security?" + "a".repeat(7000);
    expect(await verificationLinkFits(callbackURL, "a@b.co")).toBe(true);
    expect(await verificationLinkFits(callbackURL)).toBe(false);
    for (const path of ["/sign-in/social", "/link-social"]) {
      const request = json({
        provider: "google",
        email: "a@b.co",
        callbackURL,
      });
      expect([
        path,
        ...(await refused(
          post(path, { ...request, headers: { ...request.headers, origin } }),
        )),
      ]).toEqual([path, 400, "invalid_body"]);
    }
    expect(queries).toHaveLength(0);
  });

  test("registration is public only: an authorized registration is refused", async () => {
    const { post, json, refused, queries } = await fixture();
    expect(
      await refused(
        post("/oauth2/register", {
          ...json(client),
          headers: {
            "content-type": "application/json",
            authorization: "Bearer fictional-initial-access-token",
          },
        }),
      ),
    ).toEqual([403, "public_registration_only"]);
    expect(queries).toEqual([]);
  });

  test("DPoP, client assertions, request objects and JWT client auth are refused", async () => {
    const { post, json, form, refused, queries } = await fixture();
    for (const reply of [
      post(
        "/oauth2/token",
        form({ grant_type: "refresh_token" }, { dpop: "fictional.dpop.proof" }),
      ),
      post(
        "/oauth2/token",
        form({ grant_type: "authorization_code", client_assertion: "x.y.z" }),
      ),
      post("/oauth2/token?request_uri=urn%3Aexample", form({})),
      post(
        "/oauth2/register",
        json({ ...client, token_endpoint_auth_method: "private_key_jwt" }),
      ),
    ])
      expect(await refused(reply)).toEqual([400, "unsupported_oauth_profile"]);
    expect(queries).toEqual([]);
  });

  test("registration cannot claim consent skips, logout channels or key material", async () => {
    const { post, json, refused, queries } = await fixture();
    for (const extra of [
      { skip_consent: true },
      { backchannel_logout_uri: "https://client.example/logout" },
      { jwks_uri: "https://client.example/jwks" },
      { post_logout_redirect_uris: ["https://client.example/"] },
    ])
      expect(
        await refused(post("/oauth2/register", json({ ...client, ...extra }))),
      ).toEqual([400, "client_capability_refused"]);
    expect(queries).toEqual([]);
  });

  test("only the app client may introspect, by form post without header or query credentials", async () => {
    const { post, form, refused, queries } = await fixture();
    const app = { client_id: "fixed-app-fixture", token: "fictional" };
    for (const reply of [
      post("/oauth2/introspect", form({ ...app, client_id: "other-client" })),
      post(
        "/oauth2/introspect",
        form(app, { authorization: "Basic ZmljdGlvbmFsOng=" }),
      ),
      post("/oauth2/introspect", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(app),
      }),
      post("/oauth2/introspect?client_id=fixed-app-fixture", form(app)),
    ])
      expect(await refused(reply)).toEqual([
        403,
        "introspection_caller_refused",
      ]);
    expect(queries).toEqual([]);
    // The app client's own form post passes these checks to the rate limit.
    expect(await refused(post("/oauth2/introspect", form(app)))).toEqual([
      429,
      "rate_limited",
    ]);
    expect(queries).toHaveLength(1);
  });

  test("body guards parse each media type as native does and refuse other types", async () => {
    const { post, refused, queries } = await fixture({ network: true });
    const as = (type: string, body: unknown) => ({
      headers: { origin: "https://auth.meetmilton.com", "content-type": type },
      body: JSON.stringify(body),
    });
    const signIn = {
      email: "fictional@example.com",
      password: "fictional password",
    };
    const keyed = { ...client, jwks_uri: "https://client.example/jwks" };
    // Native lowercases the type, so this is JSON to both: the per-email limit
    // and the registration refusals still apply.
    expect(
      await refused(post("/sign-in/email", as("Application/JSON", signIn))),
    ).toEqual([429, "rate_limited"]);
    expect(
      await refused(
        post("/oauth2/register", as("Application/JSON; Charset=UTF-8", keyed)),
      ),
    ).toEqual([400, "client_capability_refused"]);
    const admitted = queries.length;
    for (const reply of [
      post("/sign-in/email", as("application/merge-patch+json", signIn)),
      post("/oauth2/register", as("application/vnd.api+json", keyed)),
      post("/sign-in/email", as("text/plain", signIn)),
      post("/sign-out", { headers: { origin: "https://auth.meetmilton.com" } }),
    ])
      expect(await refused(reply)).toEqual([415, "unsupported_media_type"]);
    expect(queries).toHaveLength(admitted);
  });

  test("on Node, native parses exactly the body the wrapper inspected", () => {
    // Node's formData() reads the last type in a combined header, Bun's the
    // first, so this runs on Node. A probe stands in for native and records
    // what native's own parsers (formData, and the OAuth provider's re-read
    // with clone().text()) recover from the forwarded request.
    const form = "application/x-www-form-urlencoded";
    const cases = [
      // A combined header: multipart to native's formData(), not to the wrapper.
      [
        "/oauth2/token",
        form + "; charset=UTF-8, multipart/form-data; boundary=abc",
        '--abc\r\nContent-Disposition: form-data; name="client_assertion"\r\n\r\nx.y.z\r\n--abc--\r\n',
      ],
      // Two BOMs: each decode strips one, so a re-decoded copy would find
      // the field name the wrapper saw with a BOM in front.
      [
        "/oauth2/token",
        form,
        "\uFEFF\uFEFFclient_assertion=x.y.z&grant_type=authorization_code",
      ],
      // Legitimate bodies keep order, empty values and Unicode.
      ["/oauth2/token", form, "b=1&a=&c=%C3%A9+%F0%9F%94%92&d=x%26y"],
      // Re-encoding grows this 6,032-byte body past the 16 KiB limit.
      [
        "/oauth2/token",
        form,
        "grant_type=authorization_code&x=" + "!".repeat(6000),
      ],
      [
        "/oauth2/register",
        "application/json",
        '{"redirect_uris":["https://client.example/callback"],"client_name":"Fictional \u00e9 \ud83d\udd12","token_endpoint_auth_method":"none","logo_uri":""}',
      ],
    ];
    const script = `
      const { createProvider } = await import(${JSON.stringify(import.meta.resolve("../src/provider.ts"))});
      const { fixtureConfig } = await import(${JSON.stringify(import.meta.resolve("./fixture-config.ts"))});
      let queries = 0;
      const pool = { on: () => pool, connect: async () => { throw new Error("refused"); },
        query: async (t) => (queries++, { rows: [{ allowed: [t.includes("take_rate")] }] }) };
      const service = createProvider(fixtureConfig(), { pool });
      let seen;
      service.provider.handler = async (r) => {
        const text = await r.clone().text();
        seen = r.headers.get("content-type") === "application/json"
          ? { json: Object.entries(JSON.parse(text)) }
          : { form: [...(await r.formData())], reread: [...new URLSearchParams(text)] };
        seen.stale = ["content-length", "content-encoding", "transfer-encoding", "content-md5", "digest", "content-digest"].filter((h) => r.headers.has(h));
        return new Response(null, { status: 204 });
      };
      const out = [];
      for (const [path, type, body] of ${JSON.stringify(cases)}) {
        seen = null;
        queries = 0;
        const r = await service.handler(new Request("https://auth.meetmilton.com/api/auth" + path,
          { method: "POST", headers: { "content-type": type, "content-length": String(Buffer.byteLength(body)),
            "content-encoding": "identity", "content-md5": "fictional", digest: "sha-256=fictional", "content-digest": "sha-256=:fictional:" }, body }), "127.0.0.1");
        out.push({ status: r.status, error: r.status === 204 ? null : (await r.json()).error, queries, seen });
      }
      console.log(JSON.stringify(out));`;
    const run = Bun.spawnSync(
      [
        "node",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        script,
      ],
      { env: { PATH: process.env.PATH }, stderr: "pipe" },
    );
    expect(run.exitCode).toBe(0);
    const bom = [
      ["\uFEFFclient_assertion", "x.y.z"],
      ["grant_type", "authorization_code"],
    ];
    const entries = [
      ["b", "1"],
      ["a", ""],
      ["c", "é 🔒"],
      ["d", "x&y"],
    ];
    expect(
      JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!),
    ).toEqual([
      { status: 415, error: "unsupported_media_type", queries: 0, seen: null },
      {
        status: 204,
        error: null,
        queries: 1,
        seen: { form: bom, reread: bom, stale: [] },
      },
      {
        status: 204,
        error: null,
        queries: 1,
        seen: { form: entries, reread: entries, stale: [] },
      },
      { status: 413, error: "request_too_large", queries: 0, seen: null },
      {
        status: 204,
        error: null,
        queries: 1,
        seen: {
          stale: [],
          json: [
            ["redirect_uris", ["https://client.example/callback"]],
            ["client_name", "Fictional é 🔒"],
            ["token_endpoint_auth_method", "none"],
            ["logo_uri", ""],
          ],
        },
      },
    ]);
  });

  test("a malformed request is refused before database access: unstorable text, bad bytes, an over-size body, an over-long email or callback", async () => {
    const { post, get, form, refused, queries } = await fixture();
    // Every case is same-origin, as a browser's would be.
    const origin = "https://auth.meetmilton.com";
    const json = (body: unknown) => ({
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    });
    const signUp = {
      name: "Fictional Person",
      email: "person@example.com",
      password: "Fictional password 4417 horse",
    };
    const bytes = (...parts: (string | number[])[]) =>
      new Uint8Array(
        parts.flatMap((p) =>
          typeof p === "string" ? [...new TextEncoder().encode(p)] : p,
        ),
      );
    const basic = (id: string) => ({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization:
          "Basic " + Buffer.from(id + ":secret").toString("base64"),
      },
      body: "grant_type=authorization_code&code=x",
    });
    const chunked = (size: number) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"name":"'));
          for (let n = 0; n < size; n += 4096) c.enqueue(new Uint8Array(4096));
          c.close();
        },
      });
    // A JSON body of exactly `size` bytes, sent in chunks with no length, to
    // a route whose body the wrapper sends on unchanged.
    // Leading spaces, which re-serialising drops, so it is the read that
    // must refuse it, not the check on the rebuilt body.
    const exactly = (size: number, spaces = 0) => {
      const text =
        " ".repeat(spaces) +
        '{"name":"' +
        "a".repeat(size - spaces - 11) +
        '"}';
      expect(new TextEncoder().encode(text).byteLength).toBe(size);
      return new ReadableStream<Uint8Array>({
        start(c) {
          for (let n = 0; n < size; n += 4096)
            c.enqueue(new TextEncoder().encode(text.slice(n, n + 4096)));
          c.close();
        },
      });
    };
    // The longest callback whose mailed link fits the mail step, plus `extra`
    // characters: apostrophes, which the link carries encoded, then letters.
    const { verificationLinkFits } = await import("../src/mail.ts");
    const base = "https://auth.meetmilton.com/security?" + "'".repeat(2600);
    let pad = 0;
    while (await verificationLinkFits(base + "a".repeat(pad + 1), signUp.email))
      pad++;
    const atLimit = (extra: number) => ({
      ...signUp,
      callbackURL: base + "a".repeat(pad + extra),
    });
    const cases: [Promise<Response>, number, string][] = [
      // NUL, which PostgreSQL text cannot hold, in any field, key or depth.
      [
        post("/sign-up/email", json({ ...signUp, name: "a\0b" })),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", json({ ...signUp, ["x\0"]: "v" })),
        400,
        "invalid_body",
      ],
      [
        post(
          "/oauth2/register",
          json({
            client_name: "a\0b",
            redirect_uris: ["https://client.example/callback"],
          }),
        ),
        400,
        "invalid_client_metadata",
      ],
      [
        post(
          "/oauth2/register",
          json({
            client_name: "a",
            redirect_uris: ["https://client.example/\0"],
          }),
        ),
        400,
        "invalid_client_metadata",
      ],
      [
        post(
          "/oauth2/token",
          form({ grant_type: "authorization_code", client_id: "a\0b" }),
        ),
        400,
        "invalid_request",
      ],
      [post("/oauth2/token", basic("a\0b")), 400, "invalid_request"],
      [
        get("/oauth2/authorize?client_id=a%00b&response_type=code"),
        400,
        "invalid_request",
      ],
      [get("/verify-email?token=a%00b"), 400, "invalid_body"],
      // At depth: a NUL in a nested object's value or key.
      [
        post("/sign-up/email", json({ ...signUp, extra: { k: "a\0b" } })),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", json({ ...signUp, extra: { "k\0": 1 } })),
        400,
        "invalid_body",
      ],
      // A key naming a built-in member, with which a value read as text
      // throws, at any depth.
      [
        post(
          "/sign-in/social",
          json({ provider: { toString: "google" }, callbackURL: "/" }),
        ),
        400,
        "invalid_body",
      ],
      [
        post(
          "/oauth2/register",
          json({
            client_name: "a",
            redirect_uris: ["https://client.example/callback"],
            token_endpoint_auth_method: { valueOf: "none" },
          }),
        ),
        400,
        "invalid_client_metadata",
      ],
      [
        post("/sign-up/email", {
          headers: { "content-type": "application/json", origin },
          body: '{"name":"a","__proto__":{"email":"x@example.com"}}',
        }),
        400,
        "invalid_body",
      ],
      // A form escape that is not UTF-8, refused as the same text in JSON is.
      [
        post("/oauth2/token", {
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "grant_type=authorization_code&client_id=a%FFb",
        }),
        400,
        "invalid_request",
      ],
      [
        post("/sign-up/email", {
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin,
          },
          body: "name=%ED%A0%80&email=person%40example.com",
        }),
        400,
        "invalid_body",
      ],
      // An unpaired surrogate, which a driver would store replaced.
      [
        post("/sign-up/email", json({ ...signUp, name: "a\ud800" })),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", json({ ...signUp, name: "\udc00a" })),
        400,
        "invalid_body",
      ],
      // A field native reads as text before checking its type.
      [
        post("/oauth2/consent", json({ accept: true, oauth_query: ["x"] })),
        400,
        "invalid_request",
      ],
      // An email past mail capture's bound, and a callback that would push
      // the verification link past its bound.
      [
        post(
          "/sign-up/email",
          json({ ...signUp, email: "e".repeat(309) + "@example.com" }),
        ),
        400,
        "invalid_email",
      ],
      [
        post(
          "/send-verification-email",
          json({ email: "e".repeat(309) + "@example.com" }),
        ),
        400,
        "invalid_email",
      ],
      // Each apostrophe is one character in the callback and three in the
      // mailed link, which the mail step measures as a URL.
      [
        post(
          "/sign-up/email",
          json({
            ...signUp,
            callbackURL:
              "https://auth.meetmilton.com/security?" + "'".repeat(2700),
          }),
        ),
        400,
        "invalid_body",
      ],
      [
        post(
          "/send-verification-email",
          json({
            email: signUp.email,
            callbackURL:
              "https://auth.meetmilton.com/security?" + "'".repeat(2700),
          }),
        ),
        400,
        "invalid_body",
      ],
      [post("/sign-up/email", json(atLimit(1))), 400, "invalid_body"],
      // Bytes that are not UTF-8, and a chunked body past the 16 KiB bound.
      [
        post("/sign-up/email", {
          headers: { "content-type": "application/json", origin },
          body: bytes('{"name":"', [0xed, 0xa0, 0x80], '"}'),
        }),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", {
          headers: { "content-type": "application/json", origin },
          body: chunked(16384),
        }),
        413,
        "request_too_large",
      ],
      [
        post("/sign-in/email", {
          headers: { "content-type": "application/json", origin },
          body: exactly(16385, 1),
        }),
        413,
        "request_too_large",
      ],
    ];
    for (const [reply, status, error] of cases)
      expect(await refused(reply)).toEqual([status, error]);
    expect(queries).toEqual([]);
    // At the bounds the request goes on to the rate limit.
    for (const reply of [
      post(
        "/sign-up/email",
        json({ ...signUp, email: "e".repeat(308) + "@example.com" }),
      ),
      post(
        "/sign-up/email",
        json({
          ...signUp,
          name: "Fictional é 🔒",
          callbackURL:
            "https://auth.meetmilton.com/security?" + "c".repeat(4000),
        }),
      ),
      post("/oauth2/consent", json({ accept: true, oauth_query: "sig=x" })),
      post("/sign-up/email", json(atLimit(0))),
      // The routes that mail the body's own address measure with it.
      post(
        "/send-verification-email",
        json({ email: signUp.email, callbackURL: atLimit(0).callbackURL }),
      ),
      post(
        "/sign-in/email",
        json({
          email: signUp.email,
          password: signUp.password,
          callbackURL: atLimit(0).callbackURL,
        }),
      ),
      post("/sign-in/email", {
        headers: { "content-type": "application/json", origin },
        body: exactly(16384),
      }),
      post("/sign-up/email", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
        },
        body: "name=Fictional+%C3%A9+%F0%9F%94%92&email=person%40example.com",
      }),
    ])
      expect(await refused(reply)).toEqual([429, "rate_limited"]);
    expect(queries).toHaveLength(8);
  });
});

test("an auth form whose body is not UTF-8, over 16 KiB or holds NUL is refused before database access", async () => {
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  let touched = 0;
  const app = createApp(
    {
      pool: {
        query: async () => {
          touched++;
          throw new Error("fixture_database_refused");
        },
      },
      handler: async () => {
        touched++;
        throw new Error("fixture_native_refused");
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const post = async (action: string, body: BodyInit) => {
    const r = await app.request("https://auth.meetmilton.com/form/" + action, {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    });
    return [r.status, ((await r.json()) as { error: string }).error];
  };
  const over = new ReadableStream<Uint8Array>({
    start(c) {
      for (let n = 0; n <= 16384; n += 4096) c.enqueue(new Uint8Array(4096));
      c.close();
    },
  });
  expect(
    await post(
      "signup",
      new Uint8Array([0x65, 0x6d, 0x61, 0x69, 0x6c, 0x3d, 0xff]),
    ),
  ).toEqual([400, "invalid_body"]);
  expect(await post("signup", over)).toEqual([413, "request_too_large"]);
  // A body that breaks off mid-stream, as a client's abort does: Node reports
  // every reset, early close and bad chunk as ECONNRESET.
  const broken = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("email="));
      c.error(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
    },
  });
  expect(await post("signup", broken)).toEqual([400, "invalid_body"]);
  expect(await post("revoke", "sessionId=a%00b")).toEqual([
    400,
    "invalid_body",
  ]);
  // An escape that is not UTF-8, which URLSearchParams would store replaced,
  // or a bare %, beside which it can keep only each character's low byte.
  expect(await post("signup", "name=%FF&email=person%40example.com")).toEqual([
    400,
    "invalid_body",
  ]);
  expect(
    await post("signup", "name=字典%zz%41&email=person%40example.com"),
  ).toEqual([400, "invalid_body"]);
  expect(touched).toBe(0);
  // Native's post-login page, which no Milton flow reaches.
  const admission = await app.request("https://auth.meetmilton.com/admission");
  expect(admission.status).toBe(400);
  expect(await admission.text()).toContain("Connection needs a retry");
});

test("a failure reading a form body that is not the client's is answered as Milton's, not refused as theirs", async () => {
  const { createApp } = await import("../src/app.tsx");
  const { boundedBody } = await import("../src/http.ts");
  const assets = await versionedAssets();
  const app = createApp(
    {
      pool: { query: async () => ({ rows: [] }) },
      handler: async () => new Response(null, { status: 204 }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  // What Milton's own code or the runtime can throw mid-read, none of it a
  // client's doing.
  const internal = [
    new RangeError("Array buffer allocation failed"),
    new TypeError("Cannot read properties of undefined (reading 'byteLength')"),
    Object.assign(new TypeError("Invalid state: ReadableStream is locked"), {
      code: "ERR_INVALID_STATE",
    }),
    Object.assign(new Error("fixture internal assertion"), {
      code: "ERR_INTERNAL_ASSERTION",
    }),
    Object.assign(new Error("ENOMEM: not enough memory"), { code: "ENOMEM" }),
  ];
  const failing = (error: Error) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("email="));
        c.error(error);
      },
    });
  for (const error of internal) {
    await expect(
      boundedBody(
        new Request("https://x/", {
          method: "POST",
          body: failing(error),
          duplex: "half",
        } as RequestInit),
      ),
    ).rejects.toBe(error);
    const r = await app.request("https://auth.meetmilton.com/form/signup", {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: failing(error),
      duplex: "half",
    } as RequestInit);
    // The catch-all's page, not the client's 400 refusal.
    expect([String(error), r.status, await r.text()]).toEqual([
      String(error),
      503,
      expect.stringContaining("Please try again"),
    ]);
  }
  // The decode step too: only bytes that are not UTF-8 are the client's.
  const decode = spyOn(TextDecoder.prototype, "decode").mockImplementation(
    () => {
      throw new RangeError("fixture decoder failure");
    },
  );
  try {
    await expect(
      boundedBody(new Request("https://x/", { method: "POST", body: "a=b" })),
    ).rejects.toThrow("fixture decoder failure");
  } finally {
    decode.mockRestore();
  }
});

test("the mail step's limits are one check, shared by the request guard", async () => {
  const { mailRecipientFits, mailLinkFits, verificationLinkFits } =
    await import("../src/mail.ts");
  const address = (n: number) => "e".repeat(n - 12) + "@example.com";
  expect(mailRecipientFits("")).toBe(false);
  expect(mailRecipientFits(address(320))).toBe(true);
  expect(mailRecipientFits(address(321))).toBe(false);
  // Native stores the address lowercased, and İ lowercases to two units.
  expect(mailRecipientFits("İ".repeat(200) + "@example.com")).toBe(false);
  // One İ at the limit: 320 units as sent, 321 lowercased.
  expect(mailRecipientFits("İ" + "a".repeat(307) + "@example.com")).toBe(false);
  // Measured as the message carries the link: parsed, so `'` is `%27`.
  const link = (n: number, fill = "a") =>
    "https://auth.meetmilton.com/api/auth/verify-email?token=" + fill.repeat(n);
  const head = link(0).length;
  expect(mailLinkFits(link(8192 - head))).toBe(true);
  expect(mailLinkFits(link(8193 - head))).toBe(false);
  expect(mailLinkFits(link(2712, "'"))).toBe(true);
  expect(mailLinkFits(link(2713, "'"))).toBe(false);
  expect(mailLinkFits("not a url")).toBe(false);
  // A callback is measured inside the link native builds around it, with
  // the token of the address it goes to (the longest address when unknown).
  const callback = (n: number) =>
    "https://auth.meetmilton.com/security?" + "'".repeat(n);
  expect(await verificationLinkFits(callback(2600), "a@example.com")).toBe(
    true,
  );
  expect(await verificationLinkFits(callback(2700), "a@example.com")).toBe(
    false,
  );
  let n = 2600;
  while (await verificationLinkFits(callback(n + 1), "a@example.com")) n++;
  expect(await verificationLinkFits(callback(n))).toBe(false);
  // With no address yet, the longest token any address the mail step takes
  // can give: a callback that fits then fits every such address.
  let m = 1000;
  while (await verificationLinkFits(callback(m + 1))) m++;
  for (const unit of ["e", "é", "字", "😀", "i̇", "\u0001", "\ud800"]) {
    const units = 320 - 12;
    const local = unit.repeat(Math.floor(units / unit.length));
    expect([
      unit,
      await verificationLinkFits(callback(m), local + "@example.com"),
    ]).toEqual([unit, true]);
  }
  // The default itself: the longest token any address the mail step takes.
  expect(await verificationLinkFits(callback(m), "\u0001".repeat(320))).toBe(
    true,
  );
});

test("form fields refuse an escape that is not UTF-8 or a % that starts none", async () => {
  const { formFields, unusableInput } = await import("../src/http.ts");
  expect(formFields("a=%FF")).toBeUndefined();
  expect(formFields("a=%E2%82")).toBeUndefined();
  expect(formFields("%ED%A0%80=b")).toBeUndefined();
  // A browser sends a typed % as %25. A bare one is refused: with a literal
  // non-ASCII character and an escape beside it, Node's URLSearchParams
  // keeps only the low byte of each character ("字典%zz%41" as "Wx%zzA").
  expect(formFields("a=%ZZ")).toBeUndefined();
  expect(formFields("b=100%")).toBeUndefined();
  expect(formFields("a=%g0")).toBeUndefined();
  expect(formFields("a=%0g")).toBeUndefined();
  expect(formFields("name=字典%zz%41")).toBeUndefined();
  expect(formFields("a=100%25&b=%25zz")?.get("b")).toBe("%zz");
  expect(formFields("a=%E2%82%AC+%F0%9F%94%92&b=🔒")?.get("a")).toBe("€ 🔒");
  expect(formFields("a=%25FF")?.get("a")).toBe("%FF");
  // Text and keys at any depth, arrays and objects alike.
  expect(unusableInput({ a: [{ b: "c\0" }] })).toBe(true);
  expect(unusableInput({ a: { b: { c: "\ud800" } } })).toBe(true);
  expect(unusableInput({ a: { constructor: 1 } })).toBe(true);
  expect(unusableInput({ a: [{ b: "c" }], d: "é 🔒" })).toBe(false);
  // Lower-case hex is an escape too, and `+` (a space) opens no sequence.
  expect(formFields("a=%ff")).toBeUndefined();
  expect(formFields("a=%e2%82%ac")?.get("a")).toBe("€");
  expect(formFields("a=x+%FF")).toBeUndefined();
  expect(formFields("a=%E2%82&b=%AC")).toBeUndefined();
  expect(formFields("a=%E2%82a%AC")).toBeUndefined();
  // The decoder's edges: overlong forms, surrogates and past U+10FFFF are
  // refused; the first and last of each length are kept.
  for (const bad of ["%C0%80", "%E0%80%80", "%ED%A0%80", "%F0%80%80%80"])
    expect([bad, formFields("a=" + bad)]).toEqual([bad, undefined]);
  for (const bad of ["%F4%90%80%80", "%F5%80%80%80", "%80", "%C2"])
    expect([bad, formFields("a=" + bad)]).toEqual([bad, undefined]);
  for (const good of [
    "%C2%80",
    "%DF%BF",
    "%E0%A0%80",
    "%ED%9F%BF",
    "%EE%80%80",
    "%EF%BF%BF",
  ])
    expect([good, formFields("a=" + good)?.get("a")]).toEqual([
      good,
      decodeURIComponent(good),
    ]);
  for (const good of ["%F0%90%80%80", "%F4%8F%BF%BF", "%7F"])
    expect([good, formFields("a=" + good)?.get("a")]).toEqual([
      good,
      decodeURIComponent(good),
    ]);
  // Every member a plain object inherits, at any depth. `prototype` is not
  // one: a plain object has none, and nothing reads it when the object is
  // turned into text; `constructor`, its only way in, is refused.
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, name, { value: 1, enumerable: true });
    expect([name, unusableInput({ a: [nested] })]).toEqual([name, true]);
  }
  expect(unusableInput({ a: { prototype: 1 } })).toBe(false);
});

test("form escapes are checked in one pass, each character visited once", async () => {
  const { escapesDecode } = await import("../src/http.ts");
  // The shapes that cost most before: a `%` that is not an escape, escapes
  // that keep a sequence open, and astral characters, at 16 KiB and 1 MiB.
  for (const unit of [
    "%",
    "a%",
    "%zz",
    "😀%",
    "%41",
    "%F0%9F%98%80",
    "k%41=v&",
  ])
    for (const size of [16384, 1048576]) {
      const raw = unit.repeat(Math.ceil(size / unit.length));
      const count = { steps: 0 };
      escapesDecode(raw, count);
      expect(count.steps).toBeLessThanOrEqual(raw.length);
    }
});

test("the mail step itself refuses a recipient or link past its limits", async () => {
  const { stashMail } = await import("../src/mail.ts");
  const { createEmailVerificationToken } = await import("better-auth/api");
  const attempt = async (email: string, linkLength: number) => {
    const user = {
      id: "fictional-user",
      email,
      miltonIdentityIncarnation: "f:1",
      miltonSecurityGeneration: "f:1",
    };
    const s = {
      users: new Map([[user.id, user]]),
    } as unknown as import("../src/adapter.ts").RequestState;
    const token = await createEmailVerificationToken(
      "fictional-secret",
      email,
      undefined,
      3600,
      { userId: user.id },
    );
    const head = `https://auth.meetmilton.com/api/auth/verify-email?token=${token}&callbackURL=`;
    stashMail(s, {
      user,
      url: head + "a".repeat(linkLength - head.length),
      token,
      kind: "verify",
    });
    return s.mail ? "mailed" : s.mailFault ? "refused" : "none";
  };
  const address = (n: number) => "e".repeat(n - 12) + "@example.com";
  expect(await attempt(address(320), 8192)).toBe("mailed");
  expect(await attempt(address(321), 8192)).toBe("refused");
  expect(await attempt(address(320), 8193)).toBe("refused");
});

test("static assets cache by content version and keep the other security headers", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const { SECURITY_HEADERS } = await import("../src/http.ts");
  const assets = await versionedAssets();
  const app = createApp(
    {
      handler: async () => Response.json({ ok: true }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const call = (path: string, headers: Record<string, string> = {}) =>
    app.request("https://auth.meetmilton.com" + path, { headers });
  const login = await call("/login");
  const html = await login.text();
  // Without a doctype the browser renders in quirks mode.
  expect(html).toStartWith('<!doctype html><html lang="en">');
  const css = html.match(/href="(\/auth\.css\?v=[\w-]{16})"/)?.[1];
  // Only the Latin JetBrains Mono is preloaded; the master loads on demand.
  expect(html).not.toContain("jetbrains-mono-regular");
  const fonts = ["geist-latin-variable", "jetbrains-mono-latin"].map(
    (font) =>
      html.match(
        new RegExp(
          `<link rel="preload" href="(/fonts/${font}\\.woff2\\?v=[\\w-]{16})" as="font" type="font/woff2" crossorigin="anonymous"`,
        ),
      )?.[1],
  );
  expect(html).toMatch(/href="\/favicon\.svg\?v=[\w-]{16}"/);
  expect(css).toBeDefined();
  expect(await (await call(css!)).text()).toContain(`url("${fonts[0]}")`);
  const immutable = "public, max-age=31536000, immutable";
  const others = Object.entries(SECURITY_HEADERS).filter(
    ([name]) => name !== "cache-control",
  );
  const compressed = await call(css!, { "accept-encoding": "br, gzip" });
  expect(compressed.headers.get("content-encoding")).toBe("br");
  expect(compressed.headers.get("vary")).toBe("Accept-Encoding");
  for (const r of [
    compressed,
    ...(await Promise.all(fonts.map((f) => call(f!)))),
  ]) {
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe(immutable);
    for (const [name, value] of others) expect(r.headers.get(name)).toBe(value);
  }
  // Legacy URLs revalidate; pages, API, health and refusals stay no-store.
  for (const path of ["/auth.css", "/fonts/geist-latin-variable.woff2"]) {
    const r = await call(path);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    for (const [name, value] of others) expect(r.headers.get(name)).toBe(value);
  }
  const ok = await call("/api/auth/ok");
  expect(await ok.json()).toEqual({ ok: true });
  for (const r of [
    login,
    ok,
    await call("/health"),
    await call("/missing"),
    await call("/fonts/missing.woff2"),
    await app.request("https://auth.meetmilton.com/auth.css", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    }),
  ])
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      expect(r.headers.get(name)).toBe(value);
});

test("built dist/public serves only manifest fonts and never unmanifested files under /fonts/", async () => {
  const { createApp } = await import("../src/app.tsx");
  const assets = fileURLToPath(new URL("../dist/public", import.meta.url));
  if (!existsSync(join(assets, "assets.json"))) {
    const built = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        fileURLToPath(new URL("../scripts/build.ts", import.meta.url)),
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(built.exitCode).toBe(0);
  }
  expect(existsSync(join(assets, "fonts/geist-OFL.txt"))).toBe(true);
  const app = createApp(
    {
      handler: async () => Response.json({ ok: true }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  const license = await app.request(
    "https://auth.meetmilton.com/fonts/geist-OFL.txt",
  );
  expect(license.status).toBe(404);
  const css = readFileSync(join(assets, "auth.css"), "utf8");
  const fontPaths = [...new Set(css.match(/\/fonts\/[^)"'?#]+/g) ?? [])];
  expect(fontPaths.length).toBeGreaterThanOrEqual(3);
  const versionedFonts = [...new Set(css.match(/\/fonts\/[^)"'#]+/g) ?? [])];
  expect(versionedFonts.length).toBe(fontPaths.length);
  for (const url of versionedFonts) {
    const r = await app.request("https://auth.meetmilton.com" + url);
    expect([url, r.status]).toEqual([url, 200]);
    expect(r.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(r.headers.get("cache-control")).not.toBe("no-store");
  }
  for (const path of fontPaths) {
    const r = await app.request("https://auth.meetmilton.com" + path);
    expect([path, r.status]).toEqual([path, 200]);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.headers.get("cache-control")).not.toBe("no-store");
  }
});

describe("auth mail queueing", () => {
  type State = import("../src/adapter.ts").RequestState;
  // A pool that records each statement; take_rate admits three per key.
  const queue = () => {
    const calls: { text: string; values: unknown[] }[] = [];
    const hits = new Map<unknown, number>();
    const pool = {
      query: async (text: string, values: unknown[] = []) => {
        calls.push({ text, values });
        if (!text.includes("take_rate")) return { rows: [] };
        hits.set(values[0], (hits.get(values[0]) ?? 0) + 1);
        return { rows: [{ allowed: hits.get(values[0])! <= 3 }] };
      },
    } as unknown as import("pg").Pool;
    // Per accept_mail call: whether it queued a message (a payload).
    const queued = () =>
      calls
        .filter((c) => c.text.includes("accept_mail"))
        .map((c) => c.values[6] !== null);
    return { pool, calls, queued };
  };
  const state = (to?: string, kind: "verify" | "reset" = "reset"): State => ({
    path: "/request-password-reset",
    cleanupPath: false,
    revokePath: false,
    users: new Map(),
    credentials: new Map(),
    admissions: new Map(),
    ...(to
      ? {
          mail: {
            kind,
            to,
            url: "https://auth.meetmilton.com/api/auth/reset-password/fictional",
            user: "fictional-user",
            incarnation: "fictional-incarnation",
            generation: "fictional-generation",
            proofExpiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        }
      : {}),
  });

  test("mail domain lookup: MX, null MX, A/AAAA fallback, and fail open", async () => {
    const { mailDomain } = await import("../src/mail-domain.ts");
    type Resolver = import("../src/mail-domain.ts").MailResolver;
    // A string answer is the resolver error code it throws.
    const answer = (v: unknown) => async () => {
      if (typeof v === "string") throw Object.assign(new Error(v), { code: v });
      return v;
    };
    const resolver = (mx: unknown, a: unknown = "ENODATA", aaaa = a) =>
      ({
        resolveMx: answer(mx),
        resolve4: answer(a),
        resolve6: answer(aaaa),
        cancel: () => {},
      }) as unknown as Resolver;
    const mx = (exchange: string) => [{ exchange, priority: 0 }];
    const cases: [Resolver, import("../src/mail-domain.ts").MailDomain][] = [
      [resolver(mx("mx.example.com")), "deliverable"],
      [resolver(mx("")), "undeliverable"],
      [resolver(mx(".")), "undeliverable"],
      [resolver("ENOTFOUND"), "undeliverable"],
      [resolver("ENODATA", ["192.0.2.1"], "ENODATA"), "deliverable"],
      [resolver("ENODATA", "ENODATA", ["2001:db8::1"]), "deliverable"],
      [resolver("ENODATA"), "undeliverable"],
      [resolver("ESERVFAIL"), "unknown"],
      [resolver("ETIMEOUT"), "unknown"],
      [resolver("ECONNREFUSED"), "unknown"],
      [resolver("ENODATA", "ESERVFAIL", "ENODATA"), "unknown"],
    ];
    for (const [r, expected] of cases)
      expect(await mailDomain("example.com", r)).toBe(expected);
    // A lookup that never answers is cancelled at the deadline and sends.
    let cancelled = false;
    const hang = {
      resolveMx: () => new Promise(() => {}),
      cancel: () => {
        cancelled = true;
      },
    } as unknown as Resolver;
    expect(await mailDomain("example.com", hang, 20)).toBe("unknown");
    expect(cancelled).toBe(true);
    expect(await mailDomain("", resolver(mx("")))).toBe("unknown");
  });

  test("mail to an undeliverable domain commits the no-op receipt, logging only a domain digest", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const { domainDigest } = await import("../src/mail-domain.ts");
    const config = fixtureConfig();
    const { pool, queued } = queue();
    const looked: string[] = [];
    const domain = async (d: string) => {
      looked.push(d);
      return d === "no-mail.example"
        ? ("undeliverable" as const)
        : d === "dns-down.example"
          ? ("unknown" as const)
          : ("deliverable" as const);
    };
    const logs: unknown[][] = [];
    const log = spyOn(console, "log").mockImplementation((...a) => {
      logs.push(a);
    });
    try {
      await acceptMail(pool, config, state("person@No-Mail.example."), {
        domain,
      });
      // An unknown address still looks its domain up, so both take as long.
      await acceptMail(pool, config, state(), {
        domain,
        requested: "nobody@no-mail.example",
      });
      await acceptMail(pool, config, state("person@example.com"), { domain });
      // DNS failing answers "unknown": the message is sent.
      await acceptMail(pool, config, state("person@dns-down.example"), {
        domain,
      });
      await acceptMail(pool, config, state("e2e@milton-test.invalid"), {
        domain,
      });
    } finally {
      log.mockRestore();
    }
    expect(queued()).toEqual([false, false, true, true, false]);
    expect(looked).toEqual([
      "no-mail.example",
      "no-mail.example",
      "example.com",
      "dns-down.example",
    ]);
    expect(logs.map((l) => JSON.parse(String(l[0])))).toEqual([
      {
        message: "auth_mail_skipped",
        reason: "undeliverable_domain",
        kind: "reset",
        domain: domainDigest("no-mail.example"),
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain("no-mail");
  });

  test("each address gets at most 3 messages of a kind an hour; the fourth commits the no-op receipt", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const config = fixtureConfig();
    const { pool, calls, queued } = queue();
    const domain = async () => "deliverable" as const;
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    try {
      for (const to of [
        "person@example.com",
        "Person@Example.com",
        "person@example.com",
        "person@example.com",
      ])
        await acceptMail(pool, config, state(to), { domain });
      await acceptMail(pool, config, state("person@example.com", "verify"), {
        domain,
      });
    } finally {
      log.mockRestore();
    }
    // The verify message has its own bucket.
    expect(queued()).toEqual([true, true, true, false, true]);
    const takes = calls.filter((c) => c.text.includes("take_rate"));
    expect(takes.map((c) => c.values.slice(1))).toEqual(
      Array(5).fill([3600, 3]),
    );
    const keys = takes.map((c) => c.values[0]);
    expect(new Set(keys.slice(0, 4)).size).toBe(1);
    expect(keys[4]).not.toBe(keys[0]);
    expect(String(keys[0])).toMatch(/^[0-9a-f]{64}$/);
    expect(logs.map((l) => JSON.parse(l))).toEqual([
      { message: "auth_mail_skipped", reason: "account_cap", kind: "reset" },
    ]);
    expect(logs.join()).not.toContain("person");
  });

  test("requests that send nothing never spend an address's bucket", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const config = fixtureConfig();
    const { pool, calls, queued } = queue();
    const domain = async () => "deliverable" as const;
    // Before the account exists: verification asks native sends nothing for.
    for (let n = 0; n < 5; n++)
      await acceptMail(pool, config, state(), {
        domain,
        kind: "verify",
        requested: "new@example.com",
      });
    // Its first real message still goes out.
    await acceptMail(pool, config, state("new@example.com", "verify"), {
      domain,
    });
    expect(queued()).toEqual([false, false, false, false, false, true]);
    const keys = calls
      .filter((c) => c.text.includes("take_rate"))
      .map((c) => c.values[0]);
    // The no-mail takes share one key that is not the address's own.
    expect(new Set(keys.slice(0, 5)).size).toBe(1);
    expect(keys[5]).not.toBe(keys[0]);
  });

  test("every generic outcome runs the same acceptance statements", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const config = fixtureConfig();
    const domain = async (d: string) =>
      d === "no-mail.example"
        ? ("undeliverable" as const)
        : ("deliverable" as const);
    const sequence = async (
      run: (pool: import("pg").Pool) => Promise<void>,
    ) => {
      const { pool, calls } = queue();
      await run(pool);
      return calls.map((c) => c.text);
    };
    const quiet = spyOn(console, "log").mockImplementation(() => {});
    const outcomes: Record<string, string[]> = {};
    try {
      const reset = { domain, kind: "reset" as const };
      outcomes.sent = await sequence((pool) =>
        acceptMail(pool, config, state("person@example.com"), reset),
      );
      outcomes.capped = await sequence(async (pool) => {
        for (let n = 0; n < 4; n++)
          await acceptMail(pool, config, state("person@example.com"), reset);
      }).then((all) => all.slice(-2));
      // No account, or one native sends nothing for (verified, social-only).
      outcomes.unknown = await sequence((pool) =>
        acceptMail(pool, config, state(), {
          ...reset,
          requested: "nobody@example.com",
        }),
      );
      outcomes.undeliverable = await sequence((pool) =>
        acceptMail(pool, config, state("person@no-mail.example"), reset),
      );
      outcomes.reserved = await sequence((pool) =>
        acceptMail(pool, config, state("e2e@milton-test.invalid"), reset),
      );
    } finally {
      quiet.mockRestore();
    }
    for (const statements of Object.values(outcomes))
      expect(statements).toEqual(outcomes.sent!);
    expect(
      outcomes.sent!.map((t) => t.match(/milton_guard\.\w+/)?.[0]),
    ).toEqual(["milton_guard.take_rate", "milton_guard.accept_mail"]);
  });

  test("at most four requests hold a native slot, and a slow domain lookup holds none", async () => {
    const { createProvider } = await import("../src/provider.ts");
    const pool = {
      on: () => pool,
      query: async (text: string) =>
        text.includes("with g as")
          ? { rows: [{ allowed: [true, true] }] }
          : { rows: [] },
    } as unknown as import("pg").Pool;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let lookups = 0;
    const service = createProvider(fixtureConfig(), {
      pool,
      boundaries: {
        mailDomain: async () => (lookups++, await held, "deliverable"),
      },
    });
    // Native answers at once; each reset then waits on its lookup.
    service.provider.handler = async () => Response.json({ status: true });
    const call = (path: string, method = "POST") =>
      service.handler(
        new Request("https://auth.meetmilton.com/api/auth" + path, {
          method,
          headers: {
            origin: "https://auth.meetmilton.com",
            ...(method === "POST"
              ? { "content-type": "application/json" }
              : {}),
          },
          ...(method === "POST"
            ? { body: JSON.stringify({ email: "person@slow.example" }) }
            : {}),
        }),
        "127.0.0.1",
      );
    // Five resets in turn, each started once the one before is in its lookup.
    const waiting: Promise<Response>[] = [];
    for (let n = 1; n <= 5; n++) {
      waiting.push(call("/request-password-reset"));
      while (lookups < n) await new Promise((r) => setTimeout(r, 1));
    }
    expect((await call("/ok", "GET")).status).toBe(200);
    release();
    for (const r of await Promise.all(waiting)) expect(r.status).toBe(200);
    // Four requests inside native hold every slot: a fifth is refused at
    // once, or, without the cap, reaches native.
    let entered = 0;
    let free = () => {};
    const busy = new Promise<void>((r) => (free = r));
    let fourIn = () => {};
    const four = new Promise<void>((r) => (fourIn = r));
    let fifthIn = (_: string) => {};
    const fifthInNative = new Promise<string>((r) => (fifthIn = r));
    service.provider.handler = async () => {
      entered++;
      if (entered === 4) fourIn();
      if (entered === 5) fifthIn("reached native");
      await busy;
      return Response.json({ status: true });
    };
    const inside = [1, 2, 3, 4].map(() => call("/ok", "GET"));
    await four;
    const fifth = await Promise.race([
      call("/ok", "GET").then(
        async (r) => r.status + " " + (await r.json()).error,
      ),
      fifthInNative,
    ]);
    free();
    expect(fifth).toBe("429 busy_retry");
    for (const r of await Promise.all(inside)) expect(r.status).toBe(200);
  });

  test("delivery logs one line per failed or throttled send, none for a sent one", async () => {
    const { acceptMail, deliverMail } = await import("../src/mail.ts");
    const { pauseLine, problemLine } = await import("../src/mail-log.ts");
    const config = fixtureConfig();
    const accepted = queue();
    await acceptMail(accepted.pool, config, state("person@example.com"), {
      domain: async () => "deliverable",
    });
    const [id, kind, user, incarnation, generation, proof, payload] =
      accepted.calls.find((c) => c.text.includes("accept_mail"))!
        .values as string[];
    const job = {
      state: "pending",
      id,
      lease: "fictional-lease",
      kind,
      origin_user: user,
      incarnation,
      generation,
      proof_expires_at: new Date(proof!),
      expires_at: new Date(Date.now() + 900000),
    };
    // Claims hand out each job once; an unreadable payload fails to open.
    const jobs = [
      { ...job, payload },
      { ...job, payload: "$ba$1$unreadable" },
      { ...job, payload },
    ];
    const pool = {
      query: async (text: string) =>
        text.includes("claim_mail")
          ? { rows: jobs.length ? [jobs.shift()] : [] }
          : { rows: [{ done: true }] },
    } as unknown as import("pg").Pool;
    const statuses = [200, 429];
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    try {
      // The 429 asks for an hour's pause.
      const counts = await deliverMail(pool, config, async () => {
        const status = statuses.shift()!;
        return new Response(null, {
          status,
          headers: status === 429 ? { "retry-after": "3600" } : {},
        });
      });
      expect(counts).toEqual({
        claimed: 3,
        sent: 1,
        retry: 0,
        failed: 1,
        throttled: 1,
      });
    } finally {
      log.mockRestore();
    }
    expect(logs).toEqual([
      problemLine("failed"),
      problemLine("throttled"),
      pauseLine(3600),
    ]);
  });

  test("auth mail replies to the support address; the text is unchanged", async () => {
    const { acceptMail, openMail } = await import("../src/mail.ts");
    const env = Object.fromEntries(
      Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
    );
    delete env.AUTH_MAIL_REPLY_TO;
    expect(readConfig(env).AUTH_MAIL_REPLY_TO).toBe("support@meetmilton.com");
    expect(
      readConfig({ ...env, AUTH_MAIL_REPLY_TO: "help@meetmilton.com" })
        .AUTH_MAIL_REPLY_TO,
    ).toBe("help@meetmilton.com");
    for (const bad of ["", "support", "support@meetmilton.com, x@evil.example"])
      expect(() => readConfig({ ...env, AUTH_MAIL_REPLY_TO: bad })).toThrow(
        "invalid_auth_configuration",
      );
    const config = fixtureConfig();
    const { pool, calls } = queue();
    const s = state("person@example.com");
    await acceptMail(pool, config, s, { domain: async () => "deliverable" });
    const [id, kind, user, incarnation, generation, proof, payload] =
      calls.find((c) => c.text.includes("accept_mail"))!.values as string[];
    const message = await openMail(config.AUTH_SECRET, {
      state: "pending",
      id: id!,
      lease: "fictional-lease",
      kind: kind as "reset",
      origin_user: user!,
      incarnation: incarnation!,
      generation: generation!,
      proof_expires_at: new Date(proof!),
      expires_at: new Date(Date.now() + 900000),
      payload: payload!,
    });
    expect(message).toEqual({
      from: "Milton <auth@notifications.meetmilton.com>",
      to: ["person@example.com"],
      reply_to: "support@meetmilton.com",
      subject: "Reset your Milton password",
      text: `Set a new password: ${s.mail!.url}\n\nIf you did not request this, ignore this message.`,
    });
  });
});

describe("Turnstile on sign-up", () => {
  const keys = {
    AUTH_TURNSTILE_SITE_KEY: "0x4AAAAAAAfictional",
    AUTH_TURNSTILE_SECRET_KEY: "fictional-turnstile-secret",
  };
  const SITEVERIFY =
    "https://challenges.cloudflare.com/turnstile/v0/siteverify";

  test("is off unless both keys are set, and the site key is a plain token", () => {
    const env = Object.fromEntries(
      Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
    );
    expect(readConfig(env).AUTH_TURNSTILE_SITE_KEY).toBeUndefined();
    expect(readConfig({ ...env, ...keys }).AUTH_TURNSTILE_SITE_KEY).toBe(
      keys.AUTH_TURNSTILE_SITE_KEY,
    );
    for (const partial of [
      { AUTH_TURNSTILE_SITE_KEY: keys.AUTH_TURNSTILE_SITE_KEY },
      { AUTH_TURNSTILE_SECRET_KEY: keys.AUTH_TURNSTILE_SECRET_KEY },
      { ...keys, AUTH_TURNSTILE_SITE_KEY: 'x" onload="y' },
      { ...keys, AUTH_TURNSTILE_SECRET_KEY: "" },
    ])
      expect(() => readConfig({ ...env, ...partial })).toThrow(
        "invalid_auth_configuration",
      );
  });

  test("the server verifies the token with siteverify and fails closed", async () => {
    const { createProvider } = await import("../src/provider.ts");
    // Rate statements admit; any other query is native's sign-up work,
    // reached only once the captcha passes, and is refused.
    let nativeWork = 0;
    const pool = {
      on: () => pool,
      query: async (text: string) => {
        if (text.includes("with g as"))
          return { rows: [{ allowed: [true, true] }] };
        if (text.includes("milton_guard.take_rate"))
          return { rows: [{ allowed: true }] };
        nativeWork++;
        throw new Error("fixture_database_refused");
      },
      connect: async () => {
        nativeWork++;
        throw new Error("fixture_database_refused");
      },
    } as unknown as import("pg").Pool;
    // Siteverify's answer for each fictional token: [status, body], or a
    // thrown network failure.
    const answers: Record<string, [number, unknown] | "network"> = {
      "fictional-pass": [
        200,
        { success: true, hostname: "auth.meetmilton.com", action: "signup" },
      ],
      "fictional-invalid": [
        200,
        { success: false, "error-codes": ["invalid-input-response"] },
      ],
      "fictional-reused": [
        200,
        { success: false, "error-codes": ["timeout-or-duplicate"] },
      ],
      "fictional-elsewhere": [
        200,
        { success: true, hostname: "evil.example", action: "signup" },
      ],
      "fictional-other-action": [
        200,
        { success: true, hostname: "auth.meetmilton.com", action: "login" },
      ],
      "fictional-internal": [
        200,
        { success: false, "error-codes": ["internal-error"] },
      ],
      "fictional-bad-secret": [
        200,
        { success: false, "error-codes": ["invalid-input-secret"] },
      ],
      "fictional-no-codes": [200, { success: false }],
      "fictional-5xx": [502, {}],
      "fictional-network": "network",
      // Malformed answers: a 503, never read as a refusal.
      "fictional-no-success": [
        200,
        { "error-codes": ["invalid-input-response"] },
      ],
      "fictional-success-string": [
        200,
        { success: "true", hostname: "auth.meetmilton.com", action: "signup" },
      ],
      "fictional-mixed-codes": [
        200,
        { success: false, "error-codes": ["invalid-input-response", 7] },
      ],
      "fictional-codes-string": [
        200,
        { success: false, "error-codes": "invalid-input-response" },
      ],
      "fictional-array": [200, []],
      "fictional-reflected": [
        200,
        { success: false, "error-codes": ["fictional-reflected-token"] },
      ],
    };
    const verified: { body: Record<string, unknown>; init: RequestInit }[] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(SITEVERIFY);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      verified.push({ body, init: init! });
      const answer = answers[String(body.response)]!;
      if (answer === "network") throw new TypeError("fetch failed");
      return Response.json(answer[1], { status: answer[0] });
    };
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const signUp = async (
      service: ReturnType<typeof createProvider>,
      token?: string,
    ) => {
      nativeWork = 0;
      const r = await service.handler(
        new Request("https://auth.meetmilton.com/api/auth/sign-up/email", {
          method: "POST",
          headers: {
            origin: "https://auth.meetmilton.com",
            "content-type": "application/json",
            ...(token ? { "x-captcha-response": token } : {}),
          },
          body: JSON.stringify({
            email: "person@example.com",
            password: "Fictional sign-up password",
            name: "Fictional",
          }),
        }),
        "127.0.0.1",
      );
      const body = (await r.json()) as { code?: string; error?: string };
      return [r.status, body.code ?? body.error, nativeWork > 0];
    };
    try {
      const guarded = createProvider(fixtureConfig(keys), {
        pool,
        boundaries: { fetch },
      });
      expect(await signUp(guarded)).toEqual([400, "captcha_required", false]);
      expect(await signUp(guarded, "x".repeat(2049))).toEqual([
        403,
        "captcha_refused",
        false,
      ]);
      // A bad token, or a good one for another host or action: refused.
      for (const token of [
        "fictional-invalid",
        "fictional-reused",
        "fictional-elsewhere",
        "fictional-other-action",
      ])
        expect(await signUp(guarded, token)).toEqual([
          403,
          "captcha_refused",
          false,
        ]);
      // Cloudflare failing, or misconfigured: a retry, never let through.
      for (const token of [
        "fictional-internal",
        "fictional-bad-secret",
        "fictional-no-codes",
        "fictional-5xx",
        "fictional-network",
        "fictional-no-success",
        "fictional-success-string",
        "fictional-mixed-codes",
        "fictional-codes-string",
        "fictional-array",
        "fictional-reflected",
      ])
        expect(await signUp(guarded, token)).toEqual([
          503,
          "captcha_unavailable",
          false,
        ]);
      // Logs carry only Cloudflare's documented code names or fixed labels.
      const logged = quiet.mock.calls.filter((c) => c[0] === "auth_turnstile");
      expect(logged.map((c) => c[1])).toEqual([
        { codes: ["internal-error"] },
        { codes: ["invalid-input-secret"] },
        { codes: ["malformed"] },
        { codes: ["http_error"] },
        { codes: ["network"] },
        { codes: ["malformed"] },
        { codes: ["malformed"] },
        { codes: ["malformed"] },
        { codes: ["malformed"] },
        { codes: ["malformed"] },
        { codes: ["other"] },
      ]);
      // A passing token reaches native's sign-up (here, a refused database).
      expect((await signUp(guarded, "fictional-pass"))[2]).toBe(true);
      // Only the secret and token: no remoteip, and a bounded wait.
      const last = verified.at(-1)!;
      expect(last.body).toEqual({
        secret: keys.AUTH_TURNSTILE_SECRET_KEY,
        response: "fictional-pass",
      });
      expect(last.init.signal).toBeInstanceOf(AbortSignal);
      expect(last.init.redirect).toBe("error");
      // Without the keys, sign-up needs no token and siteverify is never called.
      const calls = verified.length;
      expect(
        (
          await signUp(
            createProvider(fixtureConfig(), { pool, boundaries: { fetch } }),
          )
        )[2],
      ).toBe(true);
      expect(verified.length).toBe(calls);
    } finally {
      quiet.mockRestore();
    }
  });

  test("siteverify is reached only with a well-formed email and inside a 3-per-10-s network bucket", async () => {
    const { createProvider } = await import("../src/provider.ts");
    // The gate statement's verdicts; a test sets the network sign-up
    // bucket's (the last) to false.
    let signupAllowed = true;
    const statements: { text: string; values: unknown[] }[] = [];
    const pool = {
      on: () => pool,
      query: async (text: string, values: unknown[] = []) => {
        statements.push({ text, values });
        if (text.includes("with g as"))
          return { rows: [{ allowed: [true, true, signupAllowed] }] };
        return { rows: [{ allowed: true }] };
      },
    } as unknown as import("pg").Pool;
    let verifications = 0;
    const service = createProvider(fixtureConfig(keys), {
      pool,
      boundaries: {
        fetch: async () => {
          verifications++;
          return Response.json({
            success: false,
            "error-codes": ["invalid-input-response"],
          });
        },
      },
    });
    const signUp = async (body: unknown) => {
      const r = await service.handler(
        new Request("https://auth.meetmilton.com/api/auth/sign-up/email", {
          method: "POST",
          headers: {
            origin: "https://auth.meetmilton.com",
            "content-type": "application/json",
            "x-captcha-response": "fictional-token",
          },
          body: JSON.stringify(body),
        }),
        "203.0.113.7",
      );
      return [r.status, ((await r.json()) as { error?: string }).error];
    };
    // No well-formed email: refused before the database and Cloudflare.
    for (const body of [
      {},
      { email: 7 },
      { email: "not-an-address" },
      { email: "x".repeat(320) + "@example.com" },
    ])
      expect(await signUp(body)).toEqual([400, "invalid_email"]);
    expect([statements.length, verifications]).toEqual([0, 0]);
    // The gate takes the network's sign-up bucket: 3 in 10 s.
    expect(await signUp({ email: "person@example.com" })).toEqual([
      403,
      "captcha_refused",
    ]);
    const values = statements[0]!.values;
    const at = values.findIndex(
      (v, i) => values[i + 1] === 10 && values[i + 2] === 3,
    );
    expect(String(values[at])).toMatch(/^[0-9a-f]{64}$/);
    signupAllowed = false;
    expect(await signUp({ email: "person@example.com" })).toEqual([
      429,
      "rate_limited",
    ]);
    expect(verifications).toBe(1);
  });

  test("with Turnstile on, the wrapper's bucket is the only sign-up limit; off, native's stays", async () => {
    const { createProvider } = await import("../src/provider.ts");
    // Native's own rate statement is the plain take_rate call; record its
    // window and max.
    const nativeRules: unknown[][] = [];
    const pool = {
      on: () => pool,
      query: async (text: string, values: unknown[] = []) => {
        if (text.includes("with g as"))
          return { rows: [{ allowed: [true, true, true] }] };
        if (text.startsWith("select milton_guard.take_rate($1,$2,$3)")) {
          nativeRules.push(values.slice(1));
          return { rows: [{ allowed: true }] };
        }
        throw new Error("fixture_database_refused");
      },
      connect: async () => {
        throw new Error("fixture_database_refused");
      },
    } as unknown as import("pg").Pool;
    const fetch = async () =>
      Response.json({
        success: true,
        hostname: "auth.meetmilton.com",
        action: "signup",
      });
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const signUp = (service: ReturnType<typeof createProvider>) =>
      service.handler(
        new Request("https://auth.meetmilton.com/api/auth/sign-up/email", {
          method: "POST",
          headers: {
            origin: "https://auth.meetmilton.com",
            "content-type": "application/json",
            "x-captcha-response": "fictional-pass",
          },
          body: JSON.stringify({
            email: "person@example.com",
            password: "Fictional sign-up password",
            name: "Fictional",
          }),
        }),
        "127.0.0.1",
      );
    try {
      await signUp(
        createProvider(fixtureConfig(keys), { pool, boundaries: { fetch } }),
      );
      expect(nativeRules).toEqual([]);
      await signUp(createProvider(fixtureConfig(), { pool }));
      expect(nativeRules).toEqual([[10, 3]]);
    } finally {
      quiet.mockRestore();
    }
  });

  test("a siteverify call that never answers is abandoned at 5 s", async () => {
    const { createProvider } = await import("../src/provider.ts");
    const pool = {
      on: () => pool,
      query: async (text: string) =>
        text.includes("with g as")
          ? { rows: [{ allowed: [true, true, true] }] }
          : { rows: [{ allowed: true }] },
    } as unknown as import("pg").Pool;
    // An injected clock: each deadline fires after 1/100 of its length, and
    // the length asked for is recorded.
    const deadlines: number[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(
      (ms: number) => {
        deadlines.push(ms);
        const c = new AbortController();
        setTimeout(
          () => c.abort(new DOMException("deadline", "TimeoutError")),
          ms / 100,
        );
        return c.signal;
      },
    );
    let aborted = false;
    const service = createProvider(fixtureConfig(keys), {
      pool,
      boundaries: {
        // Never answers; rejects only when its signal aborts.
        fetch: (_input, init) =>
          new Promise<Response>((_resolve, reject) =>
            init!.signal!.addEventListener("abort", () => {
              aborted = true;
              reject(init!.signal!.reason);
            }),
          ),
      },
    });
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      const started = Date.now();
      const r = await service.handler(
        new Request("https://auth.meetmilton.com/api/auth/sign-up/email", {
          method: "POST",
          headers: {
            origin: "https://auth.meetmilton.com",
            "content-type": "application/json",
            "x-captcha-response": "fictional-token",
          },
          body: JSON.stringify({ email: "person@example.com" }),
        }),
        "127.0.0.1",
      );
      expect([r.status, ((await r.json()) as { error: string }).error]).toEqual(
        [503, "captcha_unavailable"],
      );
      expect(deadlines).toEqual([5000]);
      expect(aborted).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(
        quiet.mock.calls.filter((c) => c[0] === "auth_turnstile")[0]![1],
      ).toEqual({ codes: ["timeout"] });
    } finally {
      timeout.mockRestore();
      quiet.mockRestore();
    }
  });

  test("siteverify waits hold no native slot and have their own bound of four", async () => {
    const { createProvider } = await import("../src/provider.ts");
    const pool = {
      on: () => pool,
      query: async (text: string) =>
        text.includes("with g as")
          ? { rows: [{ allowed: [true, true] }] }
          : { rows: [{ allowed: true }] },
    } as unknown as import("pg").Pool;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let waiting = 0;
    const service = createProvider(fixtureConfig(keys), {
      pool,
      boundaries: {
        fetch: async () => {
          waiting++;
          await held;
          return Response.json({
            success: false,
            "error-codes": ["internal-error"],
          });
        },
      },
    });
    service.provider.handler = async () => Response.json({ ok: true });
    const call = (path: string, init: RequestInit = {}) =>
      service.handler(
        new Request("https://auth.meetmilton.com/api/auth" + path, {
          ...init,
          headers: {
            origin: "https://auth.meetmilton.com",
            "content-type": "application/json",
            "x-captcha-response": "fictional-held",
          },
        }),
        "127.0.0.1",
      );
    const signUp = () =>
      call("/sign-up/email", {
        method: "POST",
        body: JSON.stringify({ email: "person@example.com" }),
      });
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      const held4: Promise<Response>[] = [];
      for (let n = 1; n <= 4; n++) {
        held4.push(signUp());
        while (waiting < n) await new Promise((r) => setTimeout(r, 1));
      }
      // A fifth verification waits for none; sign-in and the rest still work.
      const fifth = await signUp();
      expect([fifth.status, (await fifth.json()).error]).toEqual([
        429,
        "busy_retry",
      ]);
      expect(waiting).toBe(4);
      for (let n = 0; n < 5; n++) expect((await call("/ok")).status).toBe(200);
      release();
      for (const r of await Promise.all(held4)) expect(r.status).toBe(503);
    } finally {
      quiet.mockRestore();
    }
  });

  test("the widget and its CSP are on the sign-up page only, and the form passes its token", async () => {
    const { rmSync } = await import("node:fs");
    const { createApp } = await import("../src/app.tsx");
    const { SECURITY_HEADERS } = await import("../src/http.ts");
    const assets = await versionedAssets();
    const seen: Request[] = [];
    const app = (turnstileSiteKey?: string) =>
      createApp(
        {
          turnstileSiteKey,
          handler: async (request: Request) => {
            seen.push(request);
            return request.headers.get("x-captcha-response") ===
              "fictional-down"
              ? Response.json({ error: "captcha_unavailable" }, { status: 503 })
              : Response.json({ ok: true });
          },
        } as unknown as import("../src/provider.ts").AuthService,
        assets,
      );
    const on = app(keys.AUTH_TURNSTILE_SITE_KEY),
      off = app();
    rmSync(assets, { recursive: true, force: true });
    const page = async (a: typeof on, path: string) => {
      const r = await a.request("https://auth.meetmilton.com" + path);
      return [await r.text(), r.headers.get("content-security-policy")!];
    };
    const base = SECURITY_HEADERS["content-security-policy"];
    const [signup, csp] = await page(on, "/signup");
    expect(signup).toContain(
      '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async="" defer=""></script>',
    );
    expect(signup).toContain(
      `<div class="cf-turnstile" data-sitekey="${keys.AUTH_TURNSTILE_SITE_KEY}" data-action="signup"></div>`,
    );
    expect(csp).toBe(
      base.replace(
        "script-src 'self';",
        "script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com;",
      ),
    );
    for (const [html, policy] of [
      await page(on, "/login"),
      await page(off, "/signup"),
    ]) {
      expect(html).not.toContain("challenges.cloudflare.com");
      expect(html).not.toContain("cf-turnstile");
      expect(policy).toBe(base);
    }
    const r = await on.request("https://auth.meetmilton.com/form/signup", {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
        "x-captcha-response": "fictional-forged",
      },
      body: new URLSearchParams({
        name: "Fictional",
        email: "person@example.com",
        password: "Fictional sign-up password",
        "cf-turnstile-response": "fictional-widget-token",
      }).toString(),
    });
    expect(r.status).toBe(303);
    const forwarded = seen.at(-1)!;
    expect(forwarded.headers.get("x-captcha-response")).toBe(
      "fictional-widget-token",
    );
    expect(Object.keys(await forwarded.json())).not.toContain(
      "cf-turnstile-response",
    );
    // Turnstile unreachable: the form says so, not "could not confirm the outcome".
    const down = await on.request("https://auth.meetmilton.com/form/signup", {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        email: "person@example.com",
        "cf-turnstile-response": "fictional-down",
      }).toString(),
    });
    expect(down.status).toBe(503);
    expect(await down.text()).toContain(
      "could not run its check that you are a person. Nothing was created.",
    );
  });
});

describe("owner script refusals", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const codeOf = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return safeError(error).code;
    }
    throw new Error("expected a refusal");
  };
  test("every code prints through safeError and is documented", async () => {
    const docs = readFileSync(join(root, "docs/accounts.md"), "utf8");
    for (const code of REFUSAL_CODES)
      expect(safeError(refusal(code, "fixed")).code).toBe(code);
    expect(
      REFUSAL_CODES.filter((code) => !docs.includes("| `" + code + "`")),
    ).toEqual([]);
  });
  test("refusalCode names only refusals, as test-account reports them", () => {
    expect(refusalCode(refusal("TEST_EMAIL_EXISTS", "fixed"))).toBe(
      "TEST_EMAIL_EXISTS",
    );
    expect(refusalCode(new Error("plain"))).toBeUndefined();
    expect(
      refusalCode(Object.assign(new Error("x"), { code: "ECONNREFUSED" })),
    ).toBeUndefined();
    expect(refusalCode({ code: "TEST_EMAIL_EXISTS" })).toBeUndefined();
  });
  test("configuration refusals carry their codes", () => {
    const env = Object.fromEntries(
      Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
    );
    expect(codeOf(() => readConfig({}))).toBe("AUTH_CONFIG_INVALID");
    expect(
      codeOf(() => readConfig({ ...env, AUTH_RATE_SECRET: env.AUTH_SECRET })),
    ).toBe("AUTH_SECRETS_NOT_DISTINCT");
    expect(
      codeOf(() =>
        readConfig({
          ...env,
          AUTH_DATABASE_URL: "postgresql://fixture.invalid/x?sslmode=disable",
        }),
      ),
    ).toBe("DATABASE_TLS_REQUIRED");
  });
  test("test-user refusals carry their codes", async () => {
    // Answers only the role query; every case refuses before any other.
    const pool = (role: string) =>
      ({
        query: async () => ({ rows: [{ current_user: role }] }),
      }) as unknown as pg.Pool;
    const refused = (run: Promise<unknown>) =>
      run.then(
        () => "accepted",
        (error: unknown) => safeError(error).code,
      );
    const owner = pool("milton_auth_owner");
    const id = "a".repeat(32);
    const password = "fictional-correct-staple-41";
    expect(validPassword(password)).toBe(true);
    expect(
      await refused(
        createVerifiedUser(owner, "person@example.com", password, id),
      ),
    ).toBe("TEST_EMAIL_NOT_INVALID");
    expect(
      await refused(createVerifiedUser(owner, "e2e@x.invalid", "short", id)),
    ).toBe("TEST_PASSWORD_POLICY");
    expect(
      await refused(
        createVerifiedUser(pool("milton_auth"), "e2e@x.invalid", password, id),
      ),
    ).toBe("OWNER_ROLE_REQUIRED");
    expect(
      await refused(
        createVerifiedUser(owner, "e2e@x.invalid", password, "not-an-id"),
      ),
    ).toBe("TEST_USER_ID_INVALID");
  });
  test("each script prints its refusal code before any database work", () => {
    const outDir = mkdtempSync(join(tmpdir(), "milton-owner-out-"));
    const run = (script: string, args: string[], url?: string) => {
      const r = Bun.spawnSync(
        [
          "node",
          "--experimental-strip-types",
          join(root, "apps/auth/scripts", script),
          ...args,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            MILTON_OWNER_OUTPUT_DIR: outDir,
            ...(url ? { AUTH_OWNER_DATABASE_URL: url } : {}),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return { exit: r.exitCode, stderr: r.stderr.toString() };
    };
    const url = "postgresql://fixture.invalid/fixture";
    const label = (script: string) =>
      script === "provision.ts"
        ? "auth_provision"
        : script === "maintain.ts"
          ? "auth_maintenance"
          : script === "deliver.ts"
            ? "auth_mail_pass"
            : "auth_migration";
    try {
      for (const [script, args] of [
        ["provision.ts", ["--apply", join(outDir, "app.json")]],
        ["maintain.ts", ["--apply"]],
        ["migrate.ts", ["up", "--apply"]],
      ] as const) {
        // Arguments without the owner URL, then the URL without the arguments.
        for (const r of [run(script, [...args]), run(script, [], url)]) {
          expect(r.exit).toBe(1);
          expect(r.stderr).toMatch(
            new RegExp(label(script) + ".*APPLY_ARGS_REQUIRED"),
          );
        }
        const tls = run(script, [...args], url + "?sslmode=disable");
        expect(tls.exit).toBe(1);
        expect(tls.stderr).toMatch(
          new RegExp(label(script) + ".*DATABASE_TLS_REQUIRED"),
        );
        expect(tls.stderr).not.toContain("fixture.invalid");
      }
      // An argument after the explicit ones is refused too. A run past the
      // check fails with another code (the URL names a closed loopback port),
      // or for the mail job (deliver.ts) is a dry run that exits 0.
      for (const [script, args] of [
        ["migrate.ts", ["up", "--apply", "--dry-run"]],
        ["maintain.ts", ["--apply", "--dry-run"]],
        ["provision.ts", ["--apply", join(outDir, "app.json"), "--dry-run"]],
        ["deliver.ts", ["--apply", "--dry-run"]],
      ] as const) {
        const extra = run(script, [...args], "postgresql://o@127.0.0.1:9/x");
        expect([extra.exit, extra.stderr]).toEqual([
          1,
          expect.stringMatching(
            new RegExp(label(script) + ".*APPLY_ARGS_REQUIRED"),
          ),
        ]);
      }
      // Checks that need no database or file refuse before the output exists.
      const config = run(
        "provision.ts",
        ["--apply", join(outDir, "app.json")],
        url,
      );
      expect(config.exit).toBe(1);
      expect(config.stderr).toMatch(/auth_provision.*AUTH_CONFIG_INVALID/);
      expect(readdirSync(outDir)).toEqual([]);
      const inside = run(
        "provision.ts",
        ["--apply", join(root, "milton-unused.json")],
        url,
      );
      expect(inside.exit).toBe(1);
      expect(inside.stderr).toMatch(/auth_provision.*OUTPUT_PATH_NOT_ALLOWED/);
      expect(existsSync(join(root, "milton-unused.json"))).toBe(false);
      // test-account (server/scripts) refuses an argument outside its usage
      // with exit 2. The output exists and both URLs name a closed loopback
      // port, so a run past the usage stops at its own refusals with exit 1.
      writeFileSync(join(outDir, "account.env"), "");
      const account = Bun.spawnSync(
        [
          "bun",
          "--no-env-file",
          join(root, "server/scripts/test-account.ts"),
          "--apply",
          "--dry-run",
          join(outDir, "account.env"),
        ],
        {
          env: {
            PATH: process.env.PATH,
            AUTH_OWNER_DATABASE_URL: "postgresql://owner@127.0.0.1:9/milton",
            MILTON_OWNER_DATABASE_URL: "postgresql://owner@127.0.0.1:9/milton",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect([account.exitCode, account.stderr.toString()]).toEqual([
        2,
        expect.stringMatching(/^Usage:\n/),
      ]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
    // About 20 script runs, each a fresh Node or Bun process: 4.1 s on one CI
    // run and over the 5 s default on the next, with the same test.
  }, 30000);
  test("the secret goes only to a new file directly in the private output directory", () => {
    const base = realpathSync.native(
      mkdtempSync(join(tmpdir(), "milton-owner-")),
    );
    const codeOf = (run: () => unknown) => {
      try {
        run();
        return "allowed";
      } catch (error) {
        return safeError(error).code;
      }
    };
    const reserve = (given: string, dir: string) =>
      closeSync(openOutput(allowOutput(given, dir)));
    try {
      const dir = join(base, "Keys");
      mkdirSync(dir, { mode: 0o700 });
      expect(ownerOutputDir({ MILTON_OWNER_OUTPUT_DIR: dir })).toBe(dir);
      expect(ownerOutputDir({ HOME: "/fixture" })).toMatch(/\/keys$/);
      // The reservation is a new, empty 0600 file.
      reserve(join(dir, "app.json"), dir);
      const made = statSync(join(dir, "app.json"));
      expect([made.size, made.mode & 0o777]).toEqual([0, 0o600]);
      // Refused: the name exists, as a file or a symlink.
      symlinkSync(join(base, "elsewhere.json"), join(dir, "link.json"));
      expect(codeOf(() => reserve(join(dir, "app.json"), dir))).toBe(
        "OUTPUT_EXISTS",
      );
      expect(codeOf(() => reserve(join(dir, "link.json"), dir))).toBe(
        "OUTPUT_EXISTS",
      );
      expect(existsSync(join(base, "elsewhere.json"))).toBe(false);
      // Refused before any file exists: not directly inside the directory.
      mkdirSync(join(dir, "sub"), { mode: 0o700 });
      for (const path of [
        join(dir, "sub", "app.json"),
        join(base, "app.json"),
        join(dir, "missing", "app.json"),
        dir,
      ])
        expect(codeOf(() => allowOutput(path, dir))).toBe(
          "OUTPUT_PATH_NOT_ALLOWED",
        );
      // A case alias names the directory itself where the file system folds
      // case (macOS); elsewhere it is another, missing directory.
      expect(
        codeOf(() => {
          const allowed = allowOutput(join(base, "KEYS", "case.json"), dir);
          expect(allowed.path).toBe(join(dir, "case.json"));
        }),
      ).toBe(
        existsSync(join(base, "KEYS")) ? "allowed" : "OUTPUT_PATH_NOT_ALLOWED",
      );
      // A symlinked parent reaches the real directory.
      symlinkSync(dir, join(base, "via"));
      expect(allowOutput(join(base, "via", "via.json"), dir).path).toBe(
        join(dir, "via.json"),
      );
      // Refused: the directory is a symlink, missing, open to others, not
      // owned by this user, or not a directory.
      writeFileSync(join(dir, "taken.json"), "");
      for (const [given, at] of [
        [join(base, "via", "x.json"), join(base, "via")],
        [join(base, "none", "x.json"), join(base, "none")],
        [join(dir, "taken.json", "x.json"), join(dir, "taken.json")],
      ])
        expect(codeOf(() => allowOutput(given!, at!))).toBe(
          "OUTPUT_DIR_UNSAFE",
        );
      for (const mode of [0o750, 0o701, 0o710, 0o755]) {
        chmodSync(dir, mode);
        expect(codeOf(() => allowOutput(join(dir, "x.json"), dir))).toBe(
          "OUTPUT_DIR_UNSAFE",
        );
      }
      chmodSync(dir, 0o700);
      // Another owner cannot be made without root; the check compares the
      // directory's owner with the uid it is given.
      expect(
        codeOf(() =>
          allowOutput(join(dir, "x.json"), dir, process.getuid!() + 1),
        ),
      ).toBe("OUTPUT_DIR_UNSAFE");
      expect(readdirSync(dir).sort()).toEqual([
        "app.json",
        "link.json",
        "sub",
        "taken.json",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  test("a failed check after the open closes the file and leaves it, with no database work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "milton-owner-"));
    try {
      const output = allowOutput(join(dir, "app.json"), dir);
      const closed: number[] = [];
      for (const [call, code] of [
        ["fstatSync", "EIO"],
        ["lstatSync", "EIO"],
      ] as const) {
        const fd = openOutput({ ...output, path: join(dir, `${call}.json`) });
        const fs: OutputFs = {
          ...nodeFs,
          [call]: () => {
            throw Object.assign(new Error("injected"), { code });
          },
          closeSync: (n: number) => {
            closed.push(n);
            nodeFs.closeSync(n);
          },
        };
        const pool = new Proxy({} as pg.Pool, {
          get: () => {
            throw new Error("no database work expected");
          },
        });
        const result = await provisionToOutput(
          { ...output, path: join(dir, `${call}.json`) },
          fd,
          pool,
          fixtureConfig(),
          fs,
        );
        expect(result).toMatchObject({
          ok: false,
          left: "OUTPUT_RESERVATION_LEFT",
        });
        expect(safeError((result as { error: unknown }).error).code).toBe(code);
        expect(closed.at(-1)).toBe(fd);
        expect(statSync(join(dir, `${call}.json`)).size).toBe(0);
      }
      // A changed reservation (here a second link to it) is refused the same way.
      const fd = openOutput({ ...output, path: join(dir, "linked.json") });
      linkSync(join(dir, "linked.json"), join(dir, "second.json"));
      const result = await provisionToOutput(
        { ...output, path: join(dir, "linked.json") },
        fd,
        {} as pg.Pool,
        fixtureConfig(),
      );
      expect(result).toMatchObject({
        ok: false,
        left: "OUTPUT_RESERVATION_LEFT",
      });
      expect(safeError((result as { error: unknown }).error).code).toBe(
        "OUTPUT_RESERVATION_CHANGED",
      );
      expect(readdirSync(dir).sort()).toEqual([
        "fstatSync.json",
        "linked.json",
        "lstatSync.json",
        "second.json",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("provision has no call that removes or truncates a file", () => {
    const source = readFileSync(
      join(root, "apps/auth/scripts/provision.ts"),
      "utf8",
    );
    expect(source).not.toMatch(
      /\b(unlink|rm|rmdir|truncate|ftruncate|rename)(Sync)?\s*\(|O_TRUNC|flag:\s*"w/,
    );
  });
});
