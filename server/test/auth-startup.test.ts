import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  plantedDatabaseUrl,
  refusal,
  refusedOnFullPipe,
  startup,
} from "./auth-fixtures";

test("each startup refusal names the check that refused, never its value, and exits 1", () => {
  for (const [env, line] of [
    [{ MILTON_SERVICE: "canary-service" }, refusal("service")],
    [{ PORT: "65536" }, refusal("port")],
    [
      { MILTON_ENCRYPTED_ENV_FILE: "$DIR/canary-missing.env" },
      refusal("environment", { code: "env_file_unreadable" }),
    ],
    [
      {
        MILTON_ENCRYPTED_ENV_FILE: "$DIR/payload.env",
        DOTENV_PRIVATE_KEY: "1".repeat(64),
      },
      refusal("environment", { code: "env_decrypt_failed" }),
    ],
    [
      { APP_ORIGIN: "ftp://canary-host-3307.invalid" },
      refusal("configuration", { class: "StoreError", code: "configuration" }),
    ],
  ] as const)
    expect(startup(env)).toEqual({ exit: 1, lines: [line] });
}, 30000);

test("a missing or malformed DATABASE_URL refuses startup, without its value", () => {
  const malformed = plantedDatabaseUrl + "?sslmode=disable";
  const verifyCa = plantedDatabaseUrl + "?sslmode=verify-ca";
  for (const service of ["app", "mcp", "admit"])
    for (const DATABASE_URL of ["", malformed, verifyCa, "canary not a url"])
      expect(startup({ MILTON_SERVICE: service, DATABASE_URL })).toEqual({
        exit: 1,
        lines: [
          refusal("database_url", {
            class: "StoreError",
            code: "configuration",
          }),
        ],
      });
}, 30000);

test("a listen failure is a startup refusal, without the address or port, and exits 1", async () => {
  const { createServer } = await import("node:net");
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "0.0.0.0", resolve));
  const { port } = holder.address() as import("node:net").AddressInfo;
  try {
    const started = startup({ PORT: String(port) });
    expect(started).toEqual({
      exit: 1,
      lines: [refusal("listen", { code: "EADDRINUSE" })],
    });
    expect(started.lines.join("\n")).not.toContain(String(port));
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
}, 30000);

test("a server error once listening logs one listener line, without its address, and exits 1", () => {
  // The seam: the server listens on a port the system picks (so no other
  // process can hold it), then emits an accept failure as libuv would, with
  // planted values in its message and fields.
  const preload = `import net from "node:net";
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (typeof args[0] === "number") args[0] = 0;
  else if (args[0] && typeof args[0] === "object") args[0] = { ...args[0], port: 0 };
  this.once("listening", () => setTimeout(() => this.emit("error", Object.assign(
    new Error("accept EMFILE canary-host-3307.invalid:6543"),
    { code: "EMFILE", syscall: "accept", address: "canary-host-3307.invalid", port: 6543 },
  )), 50));
  return listen.apply(this, args);
};`;
  expect(startup({}, { preload, nodeOnly: true })).toEqual({
    exit: 1,
    lines: [
      JSON.stringify({
        event: "unexpected_error",
        where: "listener",
        class: "Error",
        code: "EMFILE",
      }),
    ],
  });
}, 30000);

test("a refusal exits 1 when stderr is a full pipe nobody reads, and writes its whole line when the pipe drains late", async () => {
  const { createServer } = await import("node:net");
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "0.0.0.0", resolve));
  const { port } = holder.address() as import("node:net").AddressInfo;
  try {
    for (const [env, line] of [
      [{ PORT: "abc" }, refusal("port")],
      [{ PORT: String(port) }, refusal("listen", { code: "EADDRINUSE" })],
    ] as const) {
      // Never read: the write never completes, and the refusal exits 1
      // after its 2 s bound (with room for a loaded machine).
      const never = await refusedOnFullPipe(env);
      expect(never.exit).toBe(1);
      expect(never.ms).toBeLessThan(8000);
      // Read from 500 ms after the write: the exit waits for it, so the whole
      // line arrives; an exit right after the write would lose it.
      expect(await refusedOnFullPipe(env, { after: 500 })).toMatchObject({
        exit: 1,
        written: line + "\n",
      });
    }
    // SIGTERM while a refusal waits on its write keeps exit 1.
    expect(
      await refusedOnFullPipe({ PORT: String(port) }, { signal: "SIGTERM" }),
    ).toMatchObject({ exit: 1 });
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
}, 60000);
