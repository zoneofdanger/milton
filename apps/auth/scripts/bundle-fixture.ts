import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { createServer } from "node:net";
import type pg from "pg";
import type { Config } from "../src/config.ts";
export async function bundleFixture(
  config: Config,
  database: pg.PoolConfig,
  caPath: string,
) {
  const port = 19912;
  await new Promise<void>((resolve, reject) => {
    const s = createServer();
    s.once("error", () => reject(new Error("bundle_port_in_use")));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve()));
  });
  const dsn = new URL(
    "postgresql://127.0.0.1:" + database.port + "/" + database.database,
  );
  dsn.username = database.user!;
  dsn.password = String(database.password);
  // Production refuses a loopback admission origin. Nothing here admits, so this
  // run.app origin is never fetched.
  const admission = "https://milton-admit-419545871671.us-east4.run.app";
  const workerEnv = {
    PATH: process.env.PATH,
    LC_ALL: "C",
    NODE_ENV: "production",
    NODE_EXTRA_CA_CERTS: caPath,
    ...Object.fromEntries(
      Object.entries(config).map(([k, v]) => [k, String(v)]),
    ),
    AUTH_DATABASE_URL: dsn.href,
    AUTH_ADMISSION_URL: admission,
  };
  for (const args of [[], ["--apply"]]) {
    const delivery = spawnSync(
      process.execPath,
      args.length
        ? [
            "--input-type=module",
            "-e",
            `globalThis.fetch=async()=>{throw new Error("fixture_external_network_refused")}; process.argv=[process.execPath,${JSON.stringify(new URL("../dist/deliver.js", import.meta.url).pathname)},"--apply"]; await import(${JSON.stringify(new URL("../dist/deliver.js", import.meta.url).href)});`,
          ]
        : [new URL("../dist/deliver.js", import.meta.url).pathname],
      {
        env: args.length ? workerEnv : { PATH: process.env.PATH, LC_ALL: "C" },
        encoding: "utf8",
        timeout: 12000,
      },
    );
    assert.equal(delivery.status, 0, "compiled delivery closure must run");
    // The compiled job's pass line, one JSON object (src/mail-log.ts).
    assert(
      args.length
        ? delivery.stdout.includes(
            '{"message":"auth_mail_pass","claimed":0,"sent":0,"retry":0,"failed":0,"throttled":0}\n',
          )
        : delivery.stdout.includes("Dry run:"),
    );
  }
  const startEnv = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    NODE_EXTRA_CA_CERTS: caPath,
    ...Object.fromEntries(
      Object.entries(config).map(([k, v]) => [k, String(v)]),
    ),
    AUTH_DATABASE_URL: dsn.href,
    AUTH_ADMISSION_URL: admission,
    PORT: String(port),
  };
  const child = spawn(
    process.execPath,
    [new URL("../dist/cloud-run.js", import.meta.url).pathname],
    { env: startEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  // Another start of the bundle, which must refuse with one startup line
  // (src/cloud-run.ts) and exit 1, printing no role, password, host or port.
  const refused = async (
    env: Record<string, string>,
    reason: string,
    planted: string[] = [],
  ) => {
    const again = spawn(
      process.execPath,
      [new URL("../dist/cloud-run.js", import.meta.url).pathname],
      { env: { ...startEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    const started = Date.now();
    let printed = "";
    again.stdout.on("data", (part) => (printed += String(part)));
    again.stderr.on("data", (part) => (printed += String(part)));
    const exit = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        again.kill("SIGKILL");
        reject(new Error("bundle_refusal_timeout"));
      }, 10000);
      again.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exit, 1, reason);
    // Exits promptly: nothing the refused start opened keeps it alive.
    assert(Date.now() - started < 5000, `${reason}: exit took over 5 s`);
    let line: Record<string, unknown> = {};
    try {
      line = JSON.parse(printed.trim()) as Record<string, unknown>;
    } catch {
      // Not printed: a dump may hold the disposable login.
      assert.fail(`${reason}: not one JSON line`);
    }
    assert.deepEqual(
      { ...line, code: undefined },
      {
        event: "unexpected_error",
        where: "startup",
        reason,
        class: "Error",
        code: undefined,
      },
      printed,
    );
    for (const value of [
      database.user!,
      String(database.password),
      "127.0.0.1",
      String(database.port),
      String(port),
      ...planted,
    ])
      assert(!printed.includes(value), reason);
    return line.code as string;
  };
  let output = "";
  child.stdout.on("data", (part) => {
    output += String(part);
  });
  child.stderr.on("data", (part) => {
    output += String(part);
  });
  try {
    const status = () =>
      new Promise<number>((resolve, reject) => {
        const r = request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/health",
            headers: {
              host: "auth.meetmilton.com",
              "x-forwarded-host": "attacker.invalid",
              "x-forwarded-proto": "http",
            },
          },
          (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode ?? 0));
          },
        );
        r.once("error", reject);
        r.setTimeout(1000, () => r.destroy(new Error("bundle_probe_timeout")));
        r.end();
      });
    let ready = false;
    for (let n = 0; n < 40; n++) {
      if (child.exitCode !== null) throw new Error("bundle_startup_failure");
      try {
        if ((await status()) === 200) {
          ready = true;
          break;
        }
      } catch {
        /* The owned listener is starting. */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert(ready, "compiled bundle must start and serve canonical health");
    // A method the Fetch standard forbids reaches the app from Node's server
    // (TRACE; Node itself refuses TRACK and takes CONNECT as a tunnel) and is
    // refused like any method auth does not serve, never a 500.
    for (const path of ["/login", "/api/auth/ok"]) {
      const [code, text] = await new Promise<[number, string]>(
        (resolve, reject) => {
          const r = request(
            {
              hostname: "127.0.0.1",
              port,
              path,
              method: "TRACE",
              headers: { host: "auth.meetmilton.com" },
            },
            (res) => {
              let text = "";
              res.on("data", (part) => (text += String(part)));
              res.once("end", () => resolve([res.statusCode ?? 0, text]));
            },
          );
          r.once("error", reject);
          r.setTimeout(1000, () =>
            r.destroy(new Error("bundle_probe_timeout")),
          );
          r.end();
        },
      );
      assert.equal(code, 403, `TRACE ${path}`);
      assert.deepEqual(JSON.parse(text), { error: "method_not_available" });
    }
    assert(!output.includes("SERVER_ERROR"));
    assert(!output.includes("ZodLazy"));
    // A wrong password is refused by PostgreSQL (28P01) and not retried.
    const wrong = new URL(dsn.href);
    wrong.password = "fictional-wrong-password";
    assert.equal(
      await refused({ AUTH_DATABASE_URL: wrong.href }, "runtime_role", [
        wrong.password,
      ]),
      "28P01",
    );
    // No password: SCRAM fails in the driver mid-handshake, which leaves that
    // connection's socket open; the refusal still exits.
    const nopassword = new URL(dsn.href);
    nopassword.password = "";
    assert.equal(
      await refused({ AUTH_DATABASE_URL: nopassword.href }, "runtime_role"),
      "UNCLASSIFIED",
    );
    // The port the first bundle holds: refused once listening fails.
    assert.equal(await refused({}, "listen"), "EADDRINUSE");
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("owned_bundle_shutdown_timeout"));
        }, 5000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
  }
}
