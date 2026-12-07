import { expect, setSystemTime, test, spyOn } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { sql } from "drizzle-orm";
import { createMiltonApp } from "../src/index";
import { navigation, page } from "../src/pages";
import {
  applyStripeEvent,
  resolveIdentityAccount,
  lookupIdentityAccount,
  personStoreForCurrentRequest,
  StoreError,
} from "../src/store";
import { localAsset } from "../src/assets";
import {
  fixtureStore,
  memoSave,
  seedLegacy,
  vendorIntent,
} from "./store-fixtures";
import { localStore, openTransactions } from "./local-store";

import {
  appOrigin,
  issuer,
  resource,
  clientSettings,
  pageFixture,
  protocolFixture,
} from "./auth-fixtures";
import { authAdmission, trialFingerprints } from "../src/auth-admission";
import { lifecycle } from "../src/auth-lifecycle";
import { beginLogin } from "../src/auth-oidc";
import { accessSummary } from "../src/auth-assistants";
import { ensureSubscription } from "../src/billing";
import { trialStatus } from "../src/store/trials";
import { backfillSubscriptions } from "../scripts/backfill-subscriptions";

const appFor = (env: Partial<Parameters<typeof createMiltonApp>[0]>) =>
  createMiltonApp({ issuer, resource, appOrigin, ...clientSettings, ...env });
function browser(
  app: ReturnType<typeof createMiltonApp>,
  jar = new Map<string, string>(),
) {
  return async (
    path: string,
    fields?: Record<string, string> | URLSearchParams | FormData,
    headers: Record<string, string> = {},
  ) => {
    if (fields instanceof FormData && !fields.has("csrf"))
      fields.set("csrf", jar.get("milton-csrf") ?? "");
    const body =
      fields instanceof URLSearchParams || fields instanceof FormData
        ? fields
        : fields &&
          new URLSearchParams({
            csrf: jar.get("milton-csrf") ?? "",
            ...fields,
          });
    const response = await app(
      new Request(appOrigin + path, {
        method: body ? "POST" : "GET",
        headers: {
          Host: "localhost:3001",
          Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; "),
          ...(body ? { Origin: appOrigin } : {}),
          // A multipart body sets its own Content-Type with the boundary.
          ...(body && !(body instanceof FormData)
            ? { "Content-Type": "application/x-www-form-urlencoded" }
            : {}),
          ...headers,
        },
        body,
      }),
    );
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";")[0]!;
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };
}

async function accountFixture(
  extra: Partial<Parameters<typeof createMiltonApp>[0]> = {},
) {
  const local = await pageFixture("account", extra);
  await resolveIdentityAccount(local.env, {
    provider: issuer,
    subject: "account",
  });
  const jar = new Map([["milton-session", local.token]]);
  return {
    local,
    jar,
    state: { email: "fixture@example.invalid" as string | undefined },
    send: browser(appFor(local.config), jar),
    dispose: local.dispose,
  };
}
async function memoPageFixture() {
  const local = await pageFixture();
  await resolveIdentityAccount(local.env, {
    provider: issuer,
    subject: "page-fixes",
  });
  const account = await lookupIdentityAccount(local.env, {
    provider: issuer,
    subject: "page-fixes",
  });
  const store = await personStoreForCurrentRequest(local.env, account);
  // An AI connected through a client whose id names its host.
  const author = fixtureStore(
    local.db,
    account.userId,
    "https://ai.example/client",
  );
  const app = appFor(local.config);
  return {
    app,
    userId: account.userId,
    store,
    author,
    db: local.db,
    pg: local.pg,
    send: browser(app, new Map([["milton-session", local.token]])),
    dispose: local.dispose,
  };
}
const tryAgain =
  "Milton could not start your subscription. Nothing was charged. Try again.";
const stripeSubscription = (status: string, created?: number) => {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: "sub_fixture",
    status,
    created: created ?? now,
    trial_end: now + 30 * 86400,
    items: {
      data: [
        { current_period_start: now, current_period_end: now + 30 * 86400 },
      ],
    },
  };
};

// Answers Stripe's API with fixture objects; each call is recorded.
function fakeStripe() {
  const stripe = {
    // A path or "METHOD path" answers 500; true fails every call.
    down: false as boolean | string,
    deleteStatus: 200,
    // What a read of the customer answers after a DELETE 404.
    customer: { status: 404, body: {} as Record<string, unknown> },
    subscriptions: [] as Record<string, unknown>[],
    // Runs as Stripe creates or updates a customer, before it answers.
    onCustomer: async () => {},
    // The ids the next customer creates answer, in order; then cus_fixture.
    customerIds: [] as string[],
    // Runs as Stripe creates a Checkout session, before it answers.
    onSession: async () => {},
    calls: [] as Record<string, unknown>[],
    // Every call made while a database transaction was open.
    inTransaction: [] as string[],
    onDelete: async () => {},
    onList: async () => {},
    sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_fixture",
  };
  const billing = {
    secretKey: "rk_test_fixtureNotAKey",
    webhookSecret: "whsec_fixtureNotASecret",
    priceId: "price_fixture",
    fetch: async (url: string, init: RequestInit) => {
      const { pathname: path, search } = new URL(url);
      const headers = new Headers(init.headers);
      const method = init.method!;
      stripe.calls.push({
        call: `${method} ${path}${search}`,
        idempotency: headers.get("Idempotency-Key"),
        bearer:
          headers.get("Authorization") === "Bearer rk_test_fixtureNotAKey",
        version: headers.get("Stripe-Version"),
        ...(init.body
          ? Object.fromEntries(new URLSearchParams(String(init.body)))
          : {}),
      });
      if (openTransactions() > 0)
        stripe.inTransaction.push(`${method} ${path}`);
      if (stripe.down === true || stripe.down === `${method} ${path}`)
        return Response.json({}, { status: 500 });
      if (method === "DELETE") {
        await stripe.onDelete();
        return Response.json({}, { status: stripe.deleteStatus });
      }
      if (path === "/v1/customers") {
        await stripe.onCustomer();
        return Response.json({
          id: stripe.customerIds.shift() ?? "cus_fixture",
        });
      }
      if (path === "/v1/customers/cus_fixture" && method === "POST") {
        await stripe.onCustomer();
        return Response.json({ id: "cus_fixture" });
      }
      if (path === "/v1/customers/cus_fixture")
        return Response.json(stripe.customer.body, {
          status: stripe.customer.status,
        });
      if (path === "/v1/subscriptions" && method === "GET") {
        // What Stripe held when the read began.
        const data = stripe.subscriptions;
        await stripe.onList();
        return Response.json({ data });
      }
      if (path === "/v1/subscriptions") {
        const created = stripeSubscription("trialing");
        stripe.subscriptions = [created];
        return Response.json(created);
      }
      if (path === "/v1/checkout/sessions") {
        await stripe.onSession();
        return Response.json({
          id: "cs_test_fixture",
          url: stripe.sessionUrl,
        });
      }
      if (path === "/v1/checkout/sessions/cs_test_fixture/expire")
        return Response.json({ id: "cs_test_fixture", status: "expired" });
      if (path === "/v1/billing_portal/sessions")
        return Response.json({
          url: "https://billing.stripe.com/p/session/test_fixture",
        });
      throw new Error("Unexpected Stripe endpoint");
    },
  };
  return { stripe, billing };
}
const stripeCall = (call: string, fields: Record<string, unknown> = {}) => ({
  call,
  idempotency: null,
  bearer: true,
  version: "2026-10-28.endive",
  ...fields,
});

test("Cloud Run app serves only canonical browser routes and public assets", async () => {
  const { createCloudApp } = await import("../src/cloud-app");
  const app = createCloudApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin: "https://app.example",
    ...clientSettings,
  });
  const request = (path: string, host = "app.example", method = "GET") =>
    app(
      new Request(`https://${host}${path}`, {
        method,
        headers: { Host: host },
      }),
    );
  expect((await request("/health")).status).toBe(200);
  expect((await request("/mcp")).status).toBe(404);
  for (const [path, type] of [
    ["/milton.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "image/svg+xml"],
    ["/favicon.ico", "image/x-icon"],
    ["/fonts/jetbrains-mono-regular.woff2", "font/woff2"],
    ["/fonts/geist-latin-variable.woff2", "font/woff2"],
  ] as const) {
    const asset = await request(path);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("Content-Type")).toBe(type);
    expect(asset.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect((await request(path, "app.example", "POST")).status).toBe(405);
    expect(await (await request(path, "app.example", "HEAD")).text()).toBe("");
    expect((await request(path, "revision.run.app")).status).toBe(403);
  }
  for (const path of ["/.env", "/src/config.ts", "/fonts/%2e%2e/.env"])
    expect((await request(path)).status).toBe(404);
  expect((await request("/health", "mcp.example")).status).toBe(403);
  // Admission is the separate milton-admit service, never the public app.
  for (const path of [
    "/internal/auth/admit",
    "/internal/auth/preserve-eligibility",
  ])
    expect((await request(path, "app.example", "POST")).status).toBe(404);
});

test("the admission role serves auth's two calls and nothing else", async () => {
  const { createAdmitApp } = await import("../src/index");
  const { admitRuntimeConfig } = await import("../src/config");
  const env = {
    NODE_ENV: "production",
    AUTH_ISSUER: issuer,
    AUTH_ADMISSION_SECRET: clientSettings.admissionSecret,
    MILTON_TRIAL_FINGERPRINT_KEY: clientSettings.trialFingerprintKey,
  };
  // It needs no browser, OIDC client or MCP setting, and refuses without its own.
  const app = createAdmitApp(admitRuntimeConfig(env));
  for (const missing of ["AUTH_ADMISSION_SECRET", "AUTH_ISSUER"])
    expect(() => admitRuntimeConfig({ ...env, [missing]: undefined })).toThrow(
      StoreError,
    );
  // Stripe for trials, but never the webhook secret; key and price come together.
  const stripe = {
    STRIPE_SECRET_KEY: "rk_test_fixtureNotAKey",
    STRIPE_PRICE_ID: "price_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixtureNotASecret",
  };
  expect(admitRuntimeConfig({ ...env, ...stripe }).billing).toEqual({
    secretKey: stripe.STRIPE_SECRET_KEY,
    priceId: stripe.STRIPE_PRICE_ID,
  });
  expect(() =>
    admitRuntimeConfig({ ...env, STRIPE_SECRET_KEY: stripe.STRIPE_SECRET_KEY }),
  ).toThrow(StoreError);
  const request = (path: string, method = "POST") =>
    app(new Request(`https://milton-admit.example.run.app${path}`, { method }));
  for (const path of [
    "/internal/auth/admit",
    "/internal/auth/preserve-eligibility",
  ]) {
    // Routed to admission, which refuses a missing bearer before anything else.
    expect((await request(path)).status).toBe(401);
    expect((await request(path, "GET")).status).toBe(405);
  }
  for (const path of [
    "/",
    "/health",
    "/mcp",
    "/login",
    "/billing/webhook",
    "/internal/auth",
    "/internal/auth/admit/",
    "/milton.css",
  ]) {
    expect((await request(path)).status).toBe(404);
    expect((await request(path, "GET")).status).toBe(404);
  }
});

// The Cloud Run entry point, run as its own process with only the variables
// given and planted values that must never reach its output: the source under
// Bun, then the bundle check-types builds (server/dist) under Node, as
// production runs it; both must print the same. `$DIR` in a value is a fresh
// directory holding `payload.env`; `preload` is a module Node imports first.
// A start that does not refuse is stopped after 15 s: on a loaded machine a
// Bun start alone has taken over 4 s.
const plantedDatabaseUrl =
  "postgresql://canary_role_5821:canary-pass-9147@canary-host-3307.invalid:6543/milton";
const bundle = new URL("../dist/cloud-run.js", import.meta.url).pathname;
const startupEnv = (env: Record<string, string>, dir: string) =>
  Object.fromEntries(
    Object.entries({
      PATH: process.env.PATH!,
      MILTON_SERVICE: "app",
      PORT: "18440",
      APP_ORIGIN: appOrigin,
      AUTH_ISSUER: issuer,
      MCP_RESOURCE: resource,
      AUTH_APP_CLIENT_ID: "fictional-app-client",
      AUTH_APP_CLIENT_SECRET: "fictional-app-secret-".repeat(2),
      MILTON_TRIAL_FINGERPRINT_KEY: "fictional-fingerprint-key-".repeat(2),
      AUTH_ADMISSION_SECRET: "fictional-admission-secret-".repeat(2),
      DATABASE_URL: plantedDatabaseUrl,
      ...env,
    })
      .filter(([, v]) => v !== "")
      .map(([k, v]) => [k, v.replace("$DIR", dir)]),
  );
// Like the server's other tests that read server/dist, these need the build
// that `bun run check-types` makes (CI runs it first).
const needBundle = () => {
  if (!existsSync(bundle))
    throw new Error(
      "server/dist/cloud-run.js is missing: run `bun run check-types` first",
    );
};
function startup(
  env: Record<string, string>,
  { preload, nodeOnly = false }: { preload?: string; nodeOnly?: boolean } = {},
) {
  needBundle();
  const dir = mkdtempSync(`${tmpdir()}/milton-startup-`);
  try {
    // A value under a key nothing else sets, so decryption is not skipped.
    writeFileSync(`${dir}/payload.env`, 'FICTIONAL_EXTRA="encrypted:BAAA"\n');
    if (preload) writeFileSync(`${dir}/preload.mjs`, preload);
    const runs = [
      ...(nodeOnly
        ? []
        : [
            [
              process.execPath,
              "--no-env-file",
              new URL("../src/cloud-run.ts", import.meta.url).pathname,
            ],
          ]),
      ["node", ...(preload ? ["--import", `${dir}/preload.mjs`] : []), bundle],
    ].map((command) => {
      const started = Date.now();
      const run = Bun.spawnSync(command, {
        cwd: dir,
        env: startupEnv(env, dir),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15000,
      });
      const output = run.stdout.toString() + run.stderr.toString();
      for (const planted of ["canary", "5821", "9147", "3307", "6543", dir])
        expect(output).not.toContain(planted);
      // A refusal exits promptly; nothing it opened keeps it alive.
      if (run.exitCode === 1) expect(Date.now() - started).toBeLessThan(8000);
      return { exit: run.exitCode, lines: output.trim().split("\n") };
    });
    if (runs.length === 2) expect(runs[0]).toEqual(runs[1]!);
    return runs.at(-1)!;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const refusal = (
  reason: string,
  fields: { class?: string; code?: string } = {},
) =>
  JSON.stringify({
    event: "unexpected_error",
    where: "startup",
    reason,
    class: fields.class ?? "Error",
    ...(fields.code ? { code: fields.code } : {}),
  });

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

// A FIFO already full, as a child's stderr: `writer` is the child's end and
// `drain` returns what has reached it so far, without the fill. The reader
// has its own open, so the child cannot make it blocking.
function fullPipe(path: string) {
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
  return {
    writer,
    drain() {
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
    },
    close() {
      closeSync(writer);
      closeSync(reader);
    },
  };
}
// The bundle under Node with stderr a full pipe: never read (`after`
// undefined), or read from `after` ms after the refusal starts its write
// (which a preload marks on stdout). `signal` is sent at that mark.
async function refusedOnFullPipe(
  env: Record<string, string>,
  { after, signal }: { after?: number; signal?: "SIGTERM" } = {},
) {
  needBundle();
  const dir = mkdtempSync(`${tmpdir()}/milton-startup-`);
  const pipe = fullPipe(`${dir}/stderr`);
  writeFileSync(
    `${dir}/mark.mjs`,
    `import { writeSync } from "node:fs";
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (...args) => (writeSync(1, "writing\\n"), write(...args));`,
  );
  try {
    const started = Date.now();
    const child = Bun.spawn(["node", "--import", `${dir}/mark.mjs`, bundle], {
      cwd: dir,
      env: startupEnv(env, dir),
      stdout: "pipe",
      stderr: pipe.writer,
    });
    const stop = setTimeout(() => child.kill("SIGKILL"), 15000);
    let exited = false;
    void child.exited.then(() => (exited = true));
    let marks = "";
    void (async () => {
      for await (const part of child.stdout)
        marks += Buffer.from(part).toString();
    })();
    while (!exited && !marks.includes("writing")) await Bun.sleep(5);
    if (signal) child.kill(signal);
    if (after !== undefined) {
      // Reading starts `after` ms once the write has met the full pipe.
      await Bun.sleep(after);
      while (!exited) {
        pipe.drain();
        await Bun.sleep(10);
      }
    }
    const exit = await child.exited;
    clearTimeout(stop);
    return { exit, ms: Date.now() - started, written: pipe.drain() };
  } finally {
    pipe.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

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

test("page fonts and favicons are local while other browser restrictions stay closed", async () => {
  const response = page("Example", "<p>Example</p>");
  expect(response.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  );
  const html = await response.text();
  expect(html).toMatch(/href="\/favicon\.svg\?v=[\w-]{16}"/);
  expect(html).toMatch(/href="\/favicon\.ico\?v=[\w-]{16}"/);
  const { localAsset } = await import("../src/assets");
  for (const path of [
    "/fonts/unknown.woff2",
    "/fonts/../secret",
    "/fonts/%2e%2e/secret",
    "/src/pages.ts",
  ])
    expect(localAsset(new Request(appOrigin + path))).toBeNull();
});

test("pages link content-versioned assets that cache for a year; legacy URLs revalidate", async () => {
  const response = page("Example", "<p>Example</p>");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const html = await response.text();
  const linked = (pattern: RegExp) => html.match(pattern)?.[1] ?? "missing";
  const css = linked(
    /<link rel="stylesheet" href="(\/milton\.css\?v=[\w-]{16})"/,
  );
  const svg = linked(/href="(\/favicon\.svg\?v=[\w-]{16})"/);
  const fonts = ["geist-latin-variable", "jetbrains-mono-latin"].map((font) =>
    linked(
      new RegExp(
        `<link rel="preload" href="(/fonts/${font}\\.woff2\\?v=[\\w-]{16})" as="font" type="font/woff2" crossorigin="anonymous"`,
      ),
    ),
  );
  expect(html).not.toContain("jetbrains-mono-regular");
  const get = (path: string, headers: Record<string, string> = {}) =>
    localAsset(new Request(appOrigin + path, { headers }))!;
  const immutable = "public, max-age=31536000, immutable";
  const stylesheet = await get(css).text();
  for (const font of fonts) expect(stylesheet).toContain(`url(${font})`);
  // JetBrains Mono is the README's Latin subset plus the master for the rest
  // of Unicode, so Latin-only text never fetches the master. They share only
  // the combining marks, so a non-Latin letter and its mark render together.
  const ranges = (list: string) =>
    [...list.matchAll(/U\+([\dA-F?]+)(?:-([\dA-F]+))?/gi)].map(([, lo, hi]) =>
      [lo!.replaceAll("?", "0"), hi ?? lo!.replaceAll("?", "F")].map((n) =>
        parseInt(n, 16),
      ),
    );
  const [latin, master] = ["latin", "regular"].map((file) => {
    const rule = [...stylesheet.matchAll(/@font-face\s*\{([^}]*)\}/g)].find(
      ([face]) => face.includes(`/fonts/jetbrains-mono-${file}.woff2?v=`),
    )![1]!;
    return {
      url: /url\(([^)]*)\)/.exec(rule)![1]!,
      ranges: ranges(/unicode-range:([^;]*)/.exec(rule)![1]!),
    };
  });
  const readme = await Bun.file(
    new URL("../../packages/theme/README.md", import.meta.url),
  ).text();
  expect(latin!.url).toBe(fonts[1]!);
  expect(latin!.ranges).toEqual(
    ranges(/--unicodes="([^"]*)"/.exec(readme)![1]!),
  );
  const covers = (list: number[][], c: number) =>
    list.some(([lo, hi]) => lo! <= c && c <= hi!);
  const wrong: number[] = [];
  for (let c = 0; c < 0x110000; c++) {
    const [l, m] = [latin!, master!].map((face) => covers(face.ranges, c));
    if (!(l || m) || (l && m) !== (c >= 0x300 && c <= 0x36f)) wrong.push(c);
  }
  expect(wrong).toEqual([]);
  fonts.push(master!.url);
  for (const [path, type] of [
    [css, "text/css; charset=utf-8"],
    [svg, "image/svg+xml"],
  ] as const) {
    const plain = get(path);
    expect(plain.headers.get("Content-Encoding")).toBeNull();
    const bytes = Buffer.from(await plain.arrayBuffer());
    for (const [accept, coding, decode] of [
      ["br, gzip", "br", brotliDecompressSync],
      ["gzip", "gzip", gunzipSync],
    ] as const) {
      const r = get(path, { "Accept-Encoding": accept });
      expect(r.headers.get("Content-Type")).toBe(type);
      expect(r.headers.get("Cache-Control")).toBe(immutable);
      expect(r.headers.get("Content-Encoding")).toBe(coding);
      expect(r.headers.get("Vary")).toBe("Accept-Encoding");
      const encoded = Buffer.from(await r.arrayBuffer());
      expect(encoded.byteLength).toBeLessThan(bytes.byteLength);
      expect(decode(encoded).equals(bytes)).toBe(true);
    }
  }
  for (const font of fonts) {
    const r = get(font, { "Accept-Encoding": "br, gzip" });
    expect(r.headers.get("Content-Type")).toBe("font/woff2");
    expect(r.headers.get("Cache-Control")).toBe(immutable);
    expect(r.headers.get("Content-Encoding")).toBeNull();
  }
  for (const path of [
    "/milton.css",
    "/favicon.ico",
    "/fonts/geist-latin-variable.woff2",
    css.replace(/v=.*/, "v=stale"),
  ]) {
    const r = get(path);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-cache");
    const again = get(path, { "If-None-Match": r.headers.get("ETag")! });
    expect(again.status).toBe(304);
    expect(again.headers.get("Cache-Control")).toBe("no-cache");
    expect(await again.text()).toBe("");
  }
});

test("navigation accepts native Allow/Deny callbacks while rejecting unsafe destinations", async () => {
  for (const result of ["code=fixture-code", "error=access_denied"]) {
    const response = navigation(
      "cursor://anysphere.cursor-mcp/oauth/callback?" +
        result +
        "&state=fixture",
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      'href="cursor://anysphere.cursor-mcp/oauth/callback?' +
        result +
        '&amp;state=fixture"',
    );
    expect(html).toContain('http-equiv="refresh"');
  }
  for (const target of [
    "native+app:/oauth/callback",
    "com.example.app:/oauth/callback",
    "https://client.example/callback",
    "http://localhost:9999/callback",
    "http://127.0.0.1:9999/callback",
    "http://[::1]:9999/callback",
  ])
    expect(navigation(target).status).toBe(200);
  for (const target of [
    "javascript:alert(1)",
    "data:text/html,fixture",
    "vbscript:msgbox(1)",
    "file:///tmp/fixture",
    "blob:https://client.example/fixture",
    "http://client.example/callback",
    "https://user:pass@client.example/callback",
    "cursor://user:pass@anysphere.cursor-mcp/oauth/callback",
    "https://client.example/callback\r\nfixture",
    "cursor://anysphere.cursor-mcp/oauth/callback\nfixture",
  ])
    expect(() => navigation(target)).toThrow(
      "The sign-in destination is unavailable.",
    );
});

test("resource discovery is public and browser mutations reject foreign origins", async () => {
  const app = createMiltonApp({
    issuer,
    resource,
    appOrigin,
    ...clientSettings,
  });
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const reply = await app(
      new Request(appOrigin + path, { headers: { Host: "localhost:3001" } }),
    );
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["milton:read", "milton:write"],
    });
  }
  const denied = await app(
    new Request(appOrigin + "/logout", {
      method: "POST",
      headers: {
        Host: "localhost:3001",
        Origin: "https://evil.example",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "csrf=bad&provider=google",
    }),
  );
  expect(denied.status).toBe(403);
  expect(
    (
      await app(
        new Request(appOrigin + "/api/auth/admin/list-users", {
          headers: { Host: "localhost:3001" },
        }),
      )
    ).status,
  ).toBe(404);
});

test("behind Cloud Run, a same-origin Origin: null form post passes on the canonical host only", async () => {
  const { createCloudApp } = await import("../src/cloud-app");
  const app = createCloudApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin: "https://app.example",
    ...clientSettings,
  });
  const csrf = "a".repeat(43);
  // TLS ends at Google's front end, so Node sees http: and the Host header.
  const post = (
    headers: Record<string, string>,
    body = new URLSearchParams({ csrf }),
  ) =>
    app(
      new Request("http://app.example/assistants/disconnect", {
        method: "POST",
        headers: {
          Host: "app.example",
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
          Cookie: "__Host-milton-csrf=" + csrf,
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body,
      }),
    );
  try {
    // Past the CSRF check, a signed-out browser is asked to sign in.
    const passed = await post({});
    expect(passed.status).toBe(403);
    expect(await passed.text()).toContain(
      "Sign in to Milton before continuing.",
    );
    const offHost = await post({ Host: "revision.run.app" });
    expect(offHost.status).toBe(403);
    expect(await offHost.text()).toContain("Invalid Host");
    // Refused too: a null Origin from another site, a body not sent as a
    // form, and a field sent twice.
    for (const [headers, body] of [
      [{ Origin: "https://evil.example" }],
      [{ "Sec-Fetch-Site": "cross-site" }],
      [{ "Content-Type": "text/plain" }],
      [
        {},
        new URLSearchParams([
          ["csrf", csrf],
          ["csrf", csrf],
        ]),
      ],
    ] as [Record<string, string>, URLSearchParams?][]) {
      const refused = await post(headers, body);
      expect([headers, refused.status]).toEqual([headers, 403]);
      expect(await refused.text()).toContain(
        "Reload the page before submitting this form.",
      );
    }
  } finally {
  }
});

test("billing checkout and portal: 503 without config; signed-in CSRF forms; the status picks the portal or Checkout; a healed sign-up keeps its trial", async () => {
  const off = await accountFixture();
  try {
    await off.send("/");
    const refused = await off.send("/billing/checkout", {});
    expect(refused.status).toBe(503);
    expect(await refused.text()).toBe(
      '{"error":"billing_unavailable","message":"Billing is not available yet."}',
    );
    expect((await off.send("/billing/portal", {})).status).toBe(503);
  } finally {
    await off.dispose();
  }
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { send, local } = fixture;
  const clock = async () =>
    (
      await local.db.query<{ customer: string | null; status: string | null }>(
        sql`SELECT stripe_customer_id AS customer,subscription_status AS status FROM trial_accounts`,
      )
    )[0];
  const portalUrl = "https://billing.stripe.com/p/session/test_fixture";
  const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_fixture";
  // form-action 'self' blocks an external Location after a form, so the answer
  // is a page that navigates, as sign-in's is.
  const leavesFor = async (response: Response, target: string) => {
    expect(response.status).toBe(200);
    expect(response.headers.get("Location")).toBeNull();
    const html = await response.text();
    expect(html).toContain(`http-equiv="refresh" content="0;url=${target}"`);
    expect(html).not.toContain("sign-in");
  };
  const portalCall = stripeCall("POST /v1/billing_portal/sessions", {
    customer: "cus_fixture",
    return_url: appOrigin + "/",
  });
  const emailCall = stripeCall("POST /v1/customers/cus_fixture", {
    email: "fixture@example.invalid",
  });
  const sessionCall = stripeCall("POST /v1/checkout/sessions", {
    mode: "subscription",
    customer: "cus_fixture",
    payment_method_collection: "always",
    "line_items[0][price]": "price_fixture",
    "line_items[0][quantity]": "1",
    success_url: appOrigin + "/",
    cancel_url: appOrigin + "/",
    expires_at: expect.any(String),
  });
  try {
    await send("/");
    // Without a trial clock there is no subscription to start or manage.
    expect((await send("/billing/checkout", {})).status).toBe(409);
    const nothing = await send("/billing/portal", {});
    expect(nothing.status).toBe(409);
    expect(await nothing.text()).toContain(
      "There is no Milton subscription to manage yet.",
    );
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at) SELECT id,clock_timestamp() FROM users`,
    );
    // A test account gets no Checkout, whatever its row.
    await local.db.query(sql`UPDATE users SET test_account=true`);
    expect((await send("/billing/checkout", {})).status).toBe(409);
    expect(stripe.calls).toEqual([]);
    await local.db.query(sql`UPDATE users SET test_account=false`);
    // Forms only: GET, a foreign origin or a missing CSRF token start nothing.
    expect((await send("/billing/checkout")).status).toBe(405);
    expect(
      (await send("/billing/checkout", {}, { Origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await send("/billing/checkout", { csrf: "x".repeat(43) })).status,
    ).toBe(403);
    expect(stripe.calls).toEqual([]);
    // Waiting on a healed sign-up: paying now would lose the 30 days, so it
    // takes the trial and the portal, and answers 503 if the trial did not start.
    stripe.down = "POST /v1/subscriptions";
    const down = await send("/billing/checkout", {});
    expect(down.status).toBe(503);
    expect(await down.text()).toContain(tryAgain);
    expect(await clock()).toEqual({ customer: "cus_fixture", status: null });
    expect(stripe.calls.map((call) => call.call)).not.toContain(
      "POST /v1/checkout/sessions",
    );
    stripe.down = false;
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/checkout", {}), portalUrl);
    expect(await clock()).toEqual({
      customer: "cus_fixture",
      status: "trialing",
    });
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "POST /v1/subscriptions",
      "POST /v1/customers/cus_fixture",
      "POST /v1/billing_portal/sessions",
    ]);
    // Any subscription Stripe counts as existing, plus a trial, is managed in
    // the portal; anything else subscribes, no trial. Stripe is asked first
    // whatever the stored status, and agrees with it here.
    const listCall = stripeCall(
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    );
    for (const [status, location, calls] of [
      ["trialing", portalUrl, [listCall, emailCall, portalCall]],
      ["active", portalUrl, [listCall, emailCall, portalCall]],
      ["past_due", portalUrl, [listCall, emailCall, portalCall]],
      ["unpaid", portalUrl, [listCall, emailCall, portalCall]],
      ["paused", portalUrl, [listCall, emailCall, portalCall]],
      ["canceled", checkoutUrl, [listCall, emailCall, sessionCall]],
      ["incomplete_expired", checkoutUrl, [listCall, emailCall, sessionCall]],
    ] as const) {
      await local.db.query(
        sql`UPDATE trial_accounts SET subscription_status=${status}`,
      );
      stripe.subscriptions = [stripeSubscription(status)];
      stripe.calls.length = 0;
      const now = Math.floor(Date.now() / 1000);
      await leavesFor(await send("/billing/checkout", {}), location);
      expect([status, stripe.calls]).toEqual([status, [...calls]]);
      expect((await clock())?.status).toBe(status);
      // An abandoned tab stops being payable soon after Stripe's 30-minute
      // minimum, with headroom so Stripe's later creation time never undercuts it.
      for (const { call, expires_at } of stripe.calls)
        if (call === "POST /v1/checkout/sessions")
          expect(Number(expires_at) - now).toBeWithin(1830, 1921);
    }
    // A webhook that has not landed: the stored copy says canceled, Stripe has a
    // live one. No second subscription, and the row catches up.
    for (const status of [
      "active",
      "trialing",
      "past_due",
      "unpaid",
      "paused",
    ]) {
      await local.db.query(
        sql`UPDATE trial_accounts SET subscription_status='canceled'`,
      );
      stripe.subscriptions = [
        stripeSubscription("canceled", 2_000_000_000),
        stripeSubscription(status, 1_900_000_000),
      ];
      stripe.calls.length = 0;
      await leavesFor(await send("/billing/checkout", {}), portalUrl);
      expect([status, stripe.calls]).toEqual([
        status,
        [listCall, emailCall, portalCall],
      ]);
      expect((await clock())?.status).toBe(status);
    }
    // A failed read is not "nothing to find": no session is created.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    stripe.down = "GET /v1/subscriptions";
    stripe.calls.length = 0;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    expect((await send("/billing/checkout", {})).status).toBe(503);
    expect(stripe.calls).toEqual([listCall]);
    stripe.down = "POST /v1/billing_portal/sessions";
    expect((await send("/billing/portal", {})).status).toBe(503);
    // Logged as a sign-in failure is: where, fixed non-PII reason, class and
    // code, never Stripe's message or request values.
    expect(logged.mock.calls.map(([line]) => String(line))).toEqual(
      Array(2).fill(
        '{"event":"unexpected_error","where":"billing","reason":"stripe_http_500","class":"AuthError","code":"billing_unavailable"}',
      ),
    );
    logged.mockRestore();
    stripe.down = false;
    stripe.subscriptions = [];
    // A Checkout URL off Stripe's host is never sent to the browser.
    stripe.sessionUrl = "https://checkout.stripe.com.evil.example/c/pay/cs_x";
    const offHost = spyOn(console, "error").mockImplementation(() => {});
    expect((await send("/billing/checkout", {})).status).toBe(503);
    offHost.mockRestore();
    stripe.sessionUrl = checkoutUrl;
    // A returning deleted identity has no customer yet.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/checkout", {}), checkoutUrl);
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "POST /v1/customers",
      "POST /v1/checkout/sessions",
    ]);
    expect(await clock()).toEqual({
      customer: "cus_fixture",
      status: "canceled",
    });
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/portal", {}), portalUrl);
    expect(stripe.calls).toEqual([emailCall, portalCall]);
    // A failed email copy never stops someone paying, on either route, and its
    // log names no address or key. An unknown email makes no call.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    stripe.down = "POST /v1/customers/cus_fixture";
    const failing = spyOn(console, "error").mockImplementation(() => {});
    await leavesFor(await send("/billing/portal", {}), portalUrl);
    await leavesFor(await send("/billing/checkout", {}), checkoutUrl);
    expect(failing.mock.calls.map(([line]) => String(line))).toEqual(
      Array(2).fill(
        '{"event":"unexpected_error","where":"billing","reason":"stripe_http_500","class":"AuthError","code":"billing_unavailable"}',
      ),
    );
    failing.mockRestore();
    stripe.down = false;
    await local.db.query(sql`UPDATE milton_app.session SET email=NULL`);
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/portal", {}), portalUrl);
    expect(stripe.calls).toEqual([portalCall]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("the account menu offers the way to pay on every signed-in page, and the note shows only near the end or when paused", async () => {
  const { billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { local, send } = fixture;
  const set = (status: string, left = "11 days 12 hours", renewed = "1 day") =>
    local.db.query(sql`UPDATE trial_accounts SET subscription_status=${status},
      trial_end=clock_timestamp()+${left}::interval,
      current_period_start=clock_timestamp()-${renewed}::interval`);
  // The two places billing can appear on a page, cut out of its HTML.
  const read = async (path = "/") => {
    const html = await (await send(path)).text();
    const panel = html.slice(
      html.indexOf('<div class="menu-panel"'),
      html.indexOf("</header>"),
    );
    const start = html.indexOf('aria-label="Milton subscription"');
    return {
      menu: /<form method="post" action="\/billing\/(\w+)">.*?<button class="menu-item">([^<]+)</
        .exec(panel)
        ?.slice(1),
      csrf: /action="\/billing\/\w+"><input type="hidden" name="csrf"/.test(
        panel,
      ),
      note:
        start < 0 ? null : html.slice(start, html.indexOf("</aside>", start)),
    };
  };
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    // Early access: nothing anywhere, even with billing on.
    expect(await read()).toMatchObject({ menu: undefined, note: null });
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at) SELECT id,created_at FROM users`,
    );
    // Every signed-in page carries the menu item, with its own CSRF field.
    await set("trialing");
    for (const path of ["/", "/tps-report", "/assistants", "/account/delete"])
      expect([path, await read(path)]).toEqual([
        path,
        { menu: ["checkout", "Add a card"], csrf: true, note: null },
      ]);
    // Seven days or fewer: the note joins the menu, with its button.
    await set("trialing", "6 days 12 hours");
    const ending = await read();
    expect(ending.menu).toEqual(["checkout", "Add a card"]);
    expect(ending.note).toContain("7 days left in your Milton trial");
    expect(ending.note).toContain("Unless you’ve already added a card");
    expect(ending.note).toContain('action="/billing/checkout"');
    expect(ending.note).toContain(">Add a card</button>");
    await set("trialing", "2 hours");
    expect((await read()).note).toContain("1 day left in your Milton trial");
    // Eight days rounds up past the line: nothing above the report.
    await set("trialing", "7 days 1 hour");
    expect((await read()).note).toBeNull();
    for (const status of ["canceled", "unpaid"]) {
      await set(status);
      const paused = await read();
      expect(paused.menu).toEqual(["checkout", "Subscribe"]);
      expect(paused.note).toContain(
        "paused until you subscribe for $5.01/month",
      );
      expect(paused.note).toContain(">Subscribe</button>");
      expect(paused.note).not.toContain("trial has ended");
    }
    // Past grace reads as expired, inside it as paid.
    await set("past_due", "1 day", "4 days");
    expect((await read()).menu).toEqual(["checkout", "Subscribe"]);
    for (const status of ["active", "past_due"]) {
      await set(status);
      expect(await read()).toEqual({
        menu: ["portal", "Manage billing"],
        csrf: true,
        note: null,
      });
    }
    // A failed status read costs the item, never the page.
    await local.db.query(
      sql`ALTER TABLE trial_accounts RENAME COLUMN current_period_start TO hidden_clock`,
    );
    for (const path of ["/", "/assistants", "/account/delete"]) {
      const response = await send(path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(await response.text()).not.toContain('action="/billing');
    }
    await local.db.query(
      sql`ALTER TABLE trial_accounts RENAME COLUMN hidden_clock TO current_period_start`,
    );
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("connection keys: create shows the key once, the list never shows secrets, revoke confirms first, and forms need CSRF and a fresh sign-in", async () => {
  const fixture = await accountFixture();
  const { local, send, jar } = fixture;
  const count = async () =>
    (await local.db.query(sql`SELECT 1 FROM connection_keys`)).length;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const empty = await (await send("/assistants")).text();
    expect(empty).toContain("Connection keys");
    expect(empty).toContain("No connection keys.");
    expect(empty).toMatch(
      /<form method="post" action="\/assistants\/keys" class="key-form"><input type="hidden" name="csrf"/,
    );
    expect(empty).toContain('value="read" checked=""');
    expect(empty).toContain('value="90" checked=""');
    // CSRF and Origin are enforced; nothing is created.
    for (const headers of [{ Origin: "https://evil.example" }, {}] as Record<
      string,
      string
    >[]) {
      const refused = await send(
        "/assistants/keys",
        new URLSearchParams({
          csrf: Object.keys(headers).length
            ? jar.get("milton-csrf")!
            : "x".repeat(43),
          name: "Refused",
          scope: "read",
          expiry: "90",
        }),
        headers,
      );
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("Reload the page");
    }
    expect(await count()).toBe(0);
    // Creating a key needs a recent sign-in, and returns to this page after it.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const staleListing = await send("/assistants");
    expect(staleListing.status).toBe(200);
    const staleHtml = await staleListing.text();
    expect(staleHtml).not.toContain('action="/assistants/keys"');
    expect(staleHtml).toContain(
      "Creating a connection key needs a sign-in from the last 5 minutes.",
    );
    expect(staleHtml).toContain(
      '<a class="button" href="/login?fresh=1&amp;next=/assistants">Sign in again</a>',
    );
    const stale = await send("/assistants/keys", {
      name: "Stale",
      scope: "read",
      expiry: "90",
    });
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain(
      'href="/login?fresh=1&amp;next=/assistants"',
    );
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true`,
    );
    const created = await send("/assistants/keys", {
      name: "Nightly <job>",
      scope: "read",
      expiry: "90",
    });
    expect(created.status).toBe(200);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const html = await created.text();
    const key = /mk_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}/.exec(html)![0];
    expect(html).toContain("You won’t see it again");
    expect(html).toContain(
      `claude mcp add --transport http milton ${resource} --header &quot;Authorization: Bearer ${key}&quot;`,
    );
    expect(html).toContain("Nightly &lt;job&gt;");
    const never = await send("/assistants/keys", {
      name: "CI",
      scope: "read_write",
      expiry: "never",
    });
    expect(never.status).toBe(200);
    const neverKey = /mk_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}/.exec(
      await never.text(),
    )![0];
    for (const bad of [
      { name: "", scope: "read", expiry: "90" },
      { name: "Two\nlines", scope: "read", expiry: "90" },
      { name: "Odd", scope: "admin", expiry: "90" },
      { name: "Odd", scope: "read", expiry: "7" },
    ])
      expect((await send("/assistants/keys", bad)).status).toBe(400);
    // A refused name comes back on the form, escaped, with the other choices
    // kept, so it can be corrected and sent again.
    for (const name of ["   ", "Family 👨‍👩‍👧", '"><script>alert(1)</script>‮']) {
      const refused = await send("/assistants/keys", {
        name,
        scope: "read_write",
        expiry: "never",
      });
      expect(refused.status).toBe(400);
      const page = await refused.text();
      expect(page).toContain("Name the key in 1 to 60 characters on one line");
      expect(page).toMatch(
        /<form method="post" action="\/assistants\/keys" class="key-form"><input type="hidden" name="csrf"/,
      );
      const echoed = name
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
      expect(page).toContain(`value="${echoed}"`);
      expect(page).not.toContain("<script>alert");
      expect(page).toContain('value="read_write" checked=""');
      expect(page).toContain('value="never" checked=""');
      expect(page).not.toContain('value="read" checked=""');
      expect(page).toContain('href="/assistants#connection-keys"');
    }
    // The list shows each key's details, never a secret or hash.
    const listed = await (await send("/assistants")).text();
    const hashes = await local.db.query<{ secret_hash: string }>(
      sql`SELECT secret_hash FROM connection_keys`,
    );
    expect(hashes).toHaveLength(2);
    for (const secret of [
      key.slice(26),
      neverKey.slice(26),
      ...hashes.map((row) => row.secret_hash),
    ])
      expect(listed).not.toContain(secret);
    expect(listed).toContain(
      "<p><strong><bdi>Nightly &lt;job&gt;</bdi></strong></p>",
    );
    expect(listed).toContain("Read only · Created");
    expect(listed).toContain("Read and write · Created");
    expect(listed).toContain("Never used");
    expect(listed).toContain("<strong>Never expires</strong>");
    expect(listed).toMatch(/Expires <time datetime="/);
    // When stale, existing keys and Revoke links stay visible while creation asks to sign in again.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const staleWithKeys = await (await send("/assistants")).text();
    expect(staleWithKeys).toContain(
      "<p><strong><bdi>Nightly &lt;job&gt;</bdi></strong></p>",
    );
    expect(staleWithKeys).toContain(
      `href="/assistants/keys/revoke?key=${key.slice(3, 25)}"`,
    );
    expect(staleWithKeys).not.toContain('action="/assistants/keys"');
    expect(staleWithKeys).toContain(
      '<a class="button" href="/login?fresh=1&amp;next=/assistants">Sign in again</a>',
    );
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true`,
    );
    // Expired keys move to their own bounded history, and a key bound to an
    // earlier native generation is marked as stopped.
    const id = key.slice(3, 25);
    await local.db.query(
      sql`UPDATE connection_keys SET generation='f:0' WHERE name='CI'`,
    );
    await local.db.query(
      sql`UPDATE connection_keys SET created_at=now()-interval '91 days',expires_at=now()-interval '1 day' WHERE id=${id}`,
    );
    const history = await (await send("/assistants")).text();
    expect(history).toContain("<h3>Expired keys</h3>");
    expect(history.indexOf("Nightly &lt;job&gt;")).toBeGreaterThan(
      history.indexOf("<h3>Expired keys</h3>"),
    );
    expect(history).toContain("<strong>Stopped working.</strong>");
    // Revoking asks first, with a plain form, then refuses the key.
    const confirm = await send(`/assistants/keys/revoke?key=${id}`);
    expect(confirm.status).toBe(200);
    const confirmHtml = await confirm.text();
    expect(confirmHtml).toContain("Revoke this key?");
    expect(confirmHtml).toMatch(
      /<form method="post" action="\/assistants\/keys\/revoke"><input type="hidden" name="csrf"/,
    );
    expect(await count()).toBe(2);
    expect(
      (
        await send(
          "/assistants/keys/revoke",
          new URLSearchParams({ csrf: "x".repeat(43), key: id }),
        )
      ).status,
    ).toBe(403);
    const revoked = await send("/assistants/keys/revoke", { key: id });
    expect(revoked.status).toBe(303);
    expect(revoked.headers.get("Location")).toBe(
      appOrigin + "/assistants#connection-keys",
    );
    expect(
      (
        await local.db.query<{ revoked: boolean }>(
          sql`SELECT revoked_at IS NOT NULL AS revoked FROM connection_keys WHERE id=${id}`,
        )
      )[0]!.revoked,
    ).toBe(true);
    expect(await (await send("/assistants")).text()).not.toContain(
      "Nightly &lt;job&gt;",
    );
    expect((await send(`/assistants/keys/revoke?key=${id}`)).status).toBe(404);
    // Another account's 20 keys are its own: never found here, and never
    // counted toward this account's cap.
    const other = await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "other-keys",
    });
    await local.db
      .query(sql`INSERT INTO connection_keys(id,user_id,issuer,subject,incarnation,generation,secret_hash,name,scope)
      SELECT 'other-key-'||lpad(n::text,12,'0'),${other.miltonUserId},${issuer},'other-keys','f:1','f:2',repeat('0',64),'Other job '||n,'read'
      FROM generate_series(1,20) n`);
    const foreign = await send(
      "/assistants/keys/revoke?key=other-key-000000000001",
    );
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).not.toContain("Other job");
    expect(
      (
        await send("/assistants/keys", {
          name: "After",
          scope: "read",
          expiry: "90",
        })
      ).status,
    ).toBe(200);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("connection keys: sending the same create form again, as a reload does, makes no second key", async () => {
  const fixture = await accountFixture();
  const { local, send, jar } = fixture;
  const count = async () =>
    (await local.db.query(sql`SELECT 1 FROM connection_keys`)).length;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await send("/assistants");
    const form = new URLSearchParams({
      csrf: jar.get("milton-csrf")!,
      name: "Nightly summary job",
      scope: "read",
      expiry: "90",
    });
    const created = await send("/assistants/keys", form);
    expect(created.status).toBe(200);
    // The created page's own forms, Sign out among them, carry the new token.
    const tokens = [
      ...(await created.text()).matchAll(/name="csrf" value="([^"]*)"/g),
    ].map((match) => match[1]);
    expect(jar.get("milton-csrf")).not.toBe(form.get("csrf"));
    expect(tokens.length).toBeGreaterThan(0);
    expect(new Set(tokens)).toEqual(new Set([jar.get("milton-csrf")]));
    const resent = await send("/assistants/keys", form);
    expect(resent.status).toBe(403);
    expect(await resent.text()).toContain("Reload the page");
    expect(await count()).toBe(1);
    // A new submission from the page still works, up to the cap.
    for (let n = 2; n <= 20; n++)
      expect(
        (
          await send("/assistants/keys", {
            name: `Job ${n}`,
            scope: "read",
            expiry: "90",
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await send("/assistants/keys", {
          name: "One too many",
          scope: "read",
          expiry: "90",
        })
      ).status,
    ).toBe(409);
    expect(await count()).toBe(20);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const capped = await (await send("/assistants")).text();
    expect(capped).toContain("You have 20 active keys");
    expect(capped).not.toContain("Sign in again");
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

// Deletion and disconnect run against the native lifecycle stand-ins in
// auth-fixtures.ts; check-auth-integration.ts runs the native functions.
const operationIn = (html: string) =>
  /name="operation" value="([^"]+)"/.exec(html)![1]!;
async function deletionFixture() {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { db } = fixture.local;
  const { userId } = await lookupIdentityAccount(fixture.local.env, {
    provider: issuer,
    subject: "account",
  });
  await fixtureStore(db, userId).saveMemo(memoSave());
  await db.query(
    sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id) VALUES(${userId},now(),'cus_fixture')`,
  );
  // What the person, or a later sign-in, would find of the account.
  const remains = async () => ({
    account: (await db.query(sql`SELECT 1 FROM users WHERE id=${userId}`))
      .length,
    writing: (await db.query(sql`SELECT 1 FROM memos WHERE user_id=${userId}`))
      .length,
    sessions: (await db.query(sql`SELECT 1 FROM milton_app.session`)).length,
    customer: (
      await db.query<{ customer: string | null }>(
        sql`SELECT stripe_customer_id AS customer FROM trial_accounts WHERE user_id=${userId}`,
      )
    )[0]?.customer,
  });
  return { ...fixture, stripe, userId, remains };
}

test("account deletion needs the exact phrase and a fresh sign-in; either refusal starts nothing and changes nothing; with a customer on record and billing unconfigured it erases nothing", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  try {
    const form = await send("/account/delete");
    expect(form.status).toBe(200);
    const operation = operationIn(await form.text());
    const before = await fixture.remains();
    expect(before).toEqual({
      account: 1,
      writing: 1,
      sessions: 1,
      customer: "cus_fixture",
    });
    const wrong = await send("/account/delete", {
      operation,
      confirm: "delete my acount",
    });
    expect(wrong.status).toBe(400);
    const refused = await wrong.text();
    expect(refused).toContain("Nothing was deleted.");
    expect(refused).toContain(
      '<a href="/account/delete">Back to account deletion</a>',
    );
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const stale = await send("/account/delete", {
      operation,
      confirm: "delete my account",
    });
    expect(stale.status).toBe(403);
    const stalePost = await stale.text();
    expect(stalePost).toContain("Sign in again");
    expect(stalePost).toContain(
      'href="/login?fresh=1&amp;next=/account/delete"',
    );
    expect(await fixture.remains()).toEqual(before);
    expect(stripe.calls).toEqual([]);
    // No deletion began: the session still reads, and while stale the page
    // shows its disclosures and asks for a fresh sign-in instead of the form.
    expect((await send("/tps-report")).status).toBe(200);
    const stalePage = await send("/account/delete");
    expect(stalePage.status).toBe(200);
    const staleHtml = await stalePage.text();
    expect(staleHtml).toContain(
      "Deleting your Milton account cannot be undone.",
    );
    expect(staleHtml).toContain("Your memos, their tweaks,");
    expect(staleHtml).toContain(
      "Milton keeps minimal one-way identity fingerprints",
    );
    expect(staleHtml).toContain(
      "Deleting your account needs a sign-in from the last 5 minutes.",
    );
    expect(staleHtml).toContain(
      '<a class="button" href="/login?fresh=1&amp;next=/account/delete">Sign in again</a>',
    );
    expect(staleHtml).not.toContain('action="/account/delete"');
    expect(staleHtml).not.toContain("Type <code>delete my account</code>");
    // Once fresh again, the page offers a new deletion rather than a retry.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true`,
    );
    const again = await send("/account/delete");
    expect(again.status).toBe(200);
    const offered = await again.text();
    expect(offered).toContain("Type <code>delete my account</code>");
    // With a customer on record and billing unconfigured, the deletion stops
    // before erasing anything.
    const unbilled = browser(
      appFor({ ...local.config, billing: undefined }),
      fixture.jar,
    );
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const stopped = await unbilled("/account/delete", {
      operation: operationIn(offered),
      confirm: "delete my account",
    });
    quiet.mockRestore();
    expect(stopped.status).toBe(503);
    expect(await fixture.remains()).toEqual(before);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("session_required keeps safe login destinations only, and security_status outages fail closed with 503", async () => {
  const fixture = await accountFixture();
  const { local, send } = fixture;
  const signedOut = browser(appFor(local.config));
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [path, href] of [
      ["/assistants", "/login?next=/assistants"],
      ["/assistants/keys/revoke?key=fictional", "/login?next=/assistants"],
      ["/account/delete", "/login?next=/account/delete"],
      ["/tps-report", "/login"],
      ["/account/memos", "/login"],
    ] as const) {
      const response = await signedOut(path);
      expect([path, response.status]).toEqual([path, 403]);
      expect(await response.text()).toContain(
        `<a class="button" href="${href}">Sign in to Milton</a>`,
      );
    }
    await local.pg.exec(`
      CREATE OR REPLACE FUNCTION milton_guard.security_status(text,text,text,text)
      RETURNS jsonb LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture security_status outage'; END $$;
    `);
    for (const path of ["/assistants", "/account/delete"]) {
      const response = await send(path);
      expect([path, response.status]).toEqual([path, 503]);
      const html = await response.text();
      expect(html).toContain("Sign-in is unavailable. Try again.");
      expect(html).not.toContain('action="/assistants/keys"');
      expect(html).not.toContain('action="/account/delete"');
    }
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a Stripe failure keeps the account and its writing; retries of the same operation resume where it stopped, end the customer once and finish; a sign-in admitted after the erase makes no account, and the person's later sign-up gets no second trial", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe, jar } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  // Native's admission of a sign-in by `subject`, with the deleted account's
  // verified email.
  const admit = authAdmission(local.config);
  const signIn = (subject: string) =>
    admit(
      new Request(appOrigin + "/internal/auth/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + local.config.admissionSecret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          issuer,
          subject,
          continuation: "c".repeat(64),
          verifiedEmail: "fixture@example.invalid",
          verifiedIdentities: [],
        }),
      }),
    );
  // Every row account creation writes; the fixture holds no other account.
  const created = async () => ({
    users: (await local.db.query(sql`SELECT 1 FROM users`)).length,
    identities: (await local.db.query(sql`SELECT 1 FROM identities`)).length,
    trials: (await local.db.query(sql`SELECT 1 FROM trial_accounts`)).length,
    fingerprints: (
      await local.db.query(sql`SELECT 1 FROM milton_app.account_fingerprint`)
    ).length,
  });
  const none = { users: 0, identities: 0, trials: 0, fingerprints: 0 };
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    const before = await fixture.remains();
    const confirm = { operation, confirm: "delete my account" };
    stripe.down = true;
    const failed = await send("/account/delete", confirm);
    expect(failed.status).toBe(503);
    const failedPage = await failed.text();
    expect(failedPage).toContain("Account deletion is incomplete.");
    expect(failedPage).toContain(`name="operation" value="${operation}"`);
    expect(failedPage).not.toContain("Your writing has been erased.");
    expect(await fixture.remains()).toEqual(before);
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
      "GET /v1/customers/cus_fixture",
    ]);
    // Reloading offers the same operation's retry, not a new deletion.
    const reload = await send("/account/delete");
    expect(reload.status).toBe(503);
    expect(operationIn(await reload.text())).toBe(operation);
    // Stripe answers, then erasing the writing fails: the customer has ended,
    // the account and its writing remain.
    stripe.down = false;
    stripe.calls.length = 0;
    await local.pg.exec(
      `CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture erase outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_outage BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fixture_outage()`,
    );
    const unerased = await send("/account/delete", confirm);
    expect(unerased.status).toBe(503);
    expect(await unerased.text()).not.toContain(
      "Your writing has been erased.",
    );
    expect(await fixture.remains()).toEqual({ ...before, customer: null });
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
    // Then native cleanup fails: the writing is erased without asking Stripe
    // again, and the retry page says so.
    await local.pg.exec(`DROP TRIGGER fixture_outage ON users`);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail='cleanup_operation'`,
    );
    stripe.calls.length = 0;
    const partial = await send("/account/delete", confirm);
    expect(partial.status).toBe(503);
    expect(await partial.text()).toContain("Your writing has been erased.");
    expect(await fixture.remains()).toEqual({
      account: 0,
      writing: 0,
      sessions: 0,
      customer: undefined,
    });
    expect(stripe.calls).toEqual([]);
    // A sign-in whose native identity read came before the refusal reaches
    // admission only now, the writing erased and the native user still there:
    // it is refused as final and makes no account for the deleted identity.
    expect((await signIn("account")).status).toBe(410);
    expect(await created()).toEqual(none);
    // The next retry finishes without asking Stripe again, and signs out.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail=NULL`,
    );
    stripe.calls.length = 0;
    const done = await send("/account/delete", confirm);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Account deleted");
    expect(stripe.calls).toEqual([]);
    expect(done.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^milton-session=; .*Max-Age=0/),
    );
    expect(jar.get("milton-session")).toBe("");
    expect((await signIn("account")).status).toBe(410);
    expect(await created()).toEqual(none);
    // Signing up again makes a new native user, so a new subject: it gets a
    // new, empty account whose trial starts canceled, as deletion kept the
    // email's trial-eligibility fingerprint (the account was made without one).
    expect((await signIn("account-again")).status).toBe(204);
    const returning = await local.db.query<{
      user_id: string;
      subscription_status: string | null;
    }>(sql`SELECT user_id,subscription_status FROM trial_accounts`);
    expect(returning).toHaveLength(1);
    expect(returning[0]!.user_id).not.toBe(fixture.userId);
    expect(returning[0]!.subscription_status).toBe("canceled");
    expect(stripe.calls).toEqual([]);
    // Only a deletion past pending refuses: a finished disconnect, or a
    // deletion still pending, leaves a first sign-in admitted.
    for (const [subject, kind, progress] of [
      ["disconnected", "disconnect", "complete"],
      ["pending-delete", "delete", "pending"],
    ]) {
      await local.db.query(
        sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,requester_hash,progress) VALUES(${crypto.randomUUID()}::uuid,${issuer},${subject},'f:1','m_fixture',${kind},${"a".repeat(64)},${progress})`,
      );
      expect([subject, (await signIn(subject!)).status]).toEqual([
        subject,
        204,
      ]);
    }
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a checkout in flight as it begins links no customer and opens no session, nothing enrols the account, and the erase first ends a customer linked late", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe, userId } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    // A returning deleted identity: no customer, so checkout makes one.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    // Erasing fails, so the deletion stops once its Stripe step is done.
    await local.pg.exec(
      `CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture erase outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_outage BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fixture_outage()`,
    );
    // The checkout is past its sign-in check when the deletion begins, while
    // Stripe creates its customer.
    let deletion: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      deletion = await send("/account/delete", confirm);
    };
    const checkout = await send("/billing/checkout", {});
    expect(deletion?.status).toBe(503);
    expect(checkout.status).toBe(409);
    expect(await checkout.text()).toContain("This account is being deleted");
    // The customer Stripe made holds the email, so it is deleted at once.
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "POST /v1/customers",
      "DELETE /v1/customers/cus_fixture",
    ]);
    expect(await fixture.remains()).toMatchObject({
      account: 1,
      customer: null,
    });
    // Nothing enrols the account either: enrolment refuses it, and the
    // subscription backfill counts it as skipped.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status=NULL`,
    );
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    stripe.calls.length = 0;
    await expect(
      ensureSubscription(local.config, userId),
    ).rejects.toMatchObject({ code: "account_deleting", status: 409 });
    expect(
      await backfillSubscriptions(
        local.config,
        { apply: true, allowTestKey: true },
        async () => {},
      ),
    ).toEqual({ total: 1, created: 0, skipped: 1, failed: 0, still_null: 1 });
    expect(stripe.calls).toEqual([]);
    // A customer linked anyway, as an image without that refusal could while a
    // release rolls out, is ended before the erase.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id='cus_fixture'`,
    );
    await local.pg.exec(`DROP TRIGGER fixture_outage ON users`);
    stripe.calls.length = 0;
    const done = await send("/account/delete", confirm);
    expect(done.status).toBe(200);
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
    expect(await fixture.remains()).toEqual({
      account: 0,
      writing: 0,
      sessions: 0,
      customer: undefined,
    });
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a refused link leaves alone the customer an earlier request linked under the same idempotency key", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    // Ending the customer fails, so the deletion stops refused, the customer
    // still linked.
    stripe.down = "DELETE /v1/customers/cus_fixture";
    // While Stripe creates this checkout's customer, another checkout in the
    // same minute gets the same one and links it, then the deletion begins.
    let earlier: Response | undefined;
    let deletion: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      earlier = await send("/billing/checkout", {});
      deletion = await send("/account/delete", confirm);
    };
    const later = await send("/billing/checkout", {});
    expect(earlier?.status).toBe(200);
    expect(deletion?.status).toBe(503);
    expect(later.status).toBe(409);
    // Only the deletion tries to delete the linked customer.
    expect(
      stripe.calls.filter(({ call }) => String(call).startsWith("DELETE")),
    ).toHaveLength(1);
    expect((await fixture.remains()).customer).toBe("cus_fixture");
    stripe.down = false;
    stripe.calls.length = 0;
    expect((await send("/account/delete", confirm)).status).toBe(200);
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("checkout: of two customers made in different minutes, the one not linked is deleted at once and the linked one is kept", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const start = Date.now();
  try {
    // A returning identity: a status but no customer, so checkout makes one.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    // While Stripe creates this checkout's customer, a second checkout in the
    // next minute, so under another idempotency key, makes its own and links it.
    await send("/");
    setSystemTime(new Date(start));
    stripe.customerIds = ["cus_fixture", "cus_fixtureUnlinked"];
    let earlier: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      setSystemTime(new Date(start + 60_000));
      earlier = await send("/billing/checkout", {});
    };
    const later = await send("/billing/checkout", {});
    expect(earlier?.status).toBe(200);
    expect(later.status).toBe(200);
    const creates = stripe.calls.filter(
      ({ call }) => call === "POST /v1/customers",
    );
    expect(creates).toHaveLength(2);
    expect(creates[0]!.idempotency).not.toBe(creates[1]!.idempotency);
    // Both sessions open for the linked customer; only the other is deleted.
    expect(
      stripe.calls
        .filter(({ call }) => call === "POST /v1/checkout/sessions")
        .map(({ customer }) => customer),
    ).toEqual(["cus_fixture", "cus_fixture"]);
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => call.startsWith("DELETE")),
    ).toEqual(["DELETE /v1/customers/cus_fixtureUnlinked"]);
    // No Stripe call, the delete included, holds a transaction open.
    expect(stripe.inTransaction).toEqual([]);
    expect((await fixture.remains()).customer).toBe("cus_fixture");
  } finally {
    setSystemTime();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a checkout with a stored customer expires the session it opened once the deletion has begun", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    // Erasing fails, so the deletion stops once its Stripe step is done.
    await local.pg.exec(
      `CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture erase outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_outage BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fixture_outage()`,
    );
    // The deletion begins and ends the customer while checkout copies the email.
    let deletion: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      deletion = await send("/account/delete", {
        operation,
        confirm: "delete my account",
      });
    };
    const checkout = await send("/billing/checkout", {});
    expect(deletion?.status).toBe(503);
    expect(checkout.status).toBe(409);
    expect(await checkout.text()).toContain("This account is being deleted");
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => !call.startsWith("GET /v1/subscriptions")),
    ).toEqual([
      "POST /v1/customers/cus_fixture",
      "DELETE /v1/customers/cus_fixture",
      "POST /v1/checkout/sessions",
      "POST /v1/checkout/sessions/cs_test_fixture/expire",
    ]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a checkout expires its session when the deletion finishes, account erased, while Stripe opens it", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  try {
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    let deletion: Response | undefined;
    stripe.onSession = async () => {
      stripe.onSession = async () => {};
      deletion = await send("/account/delete", {
        operation,
        confirm: "delete my account",
      });
    };
    const checkout = await send("/billing/checkout", {});
    expect(deletion?.status).toBe(200);
    expect((await fixture.remains()).account).toBe(0);
    expect(checkout.status).toBe(409);
    expect(await checkout.text()).not.toContain("checkout.stripe.com");
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => !call.startsWith("GET /v1/subscriptions")),
    ).toEqual([
      "POST /v1/customers/cus_fixture",
      "POST /v1/checkout/sessions",
      "DELETE /v1/customers/cus_fixture",
      "POST /v1/checkout/sessions/cs_test_fixture/expire",
    ]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("billing answers 409 to an account whose deletion has begun, before any Stripe call", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe, userId } = fixture;
  try {
    await send("/");
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    // A refusal recorded after this request's sign-in check, which is all a
    // request already past that check would see of it.
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,requester_hash,progress) VALUES(${crypto.randomUUID()}::uuid,${issuer},'account','f:1',${userId},'delete',${"a".repeat(64)},'refused')`,
    );
    for (const route of ["/billing/checkout", "/billing/portal"]) {
      const refused = await send(route, {});
      expect([route, refused.status]).toEqual([route, 409]);
      expect(await refused.text()).toContain("This account is being deleted");
    }
    expect(stripe.calls).toEqual([]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("account deletion: native refusal and the progress billing reads commit together", async () => {
  const fixture = await deletionFixture();
  const { local, send } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    await local.pg.exec(
      `CREATE FUNCTION fixture_refusal_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture refusal outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_refusal_outage BEFORE UPDATE ON milton_app.lifecycle FOR EACH ROW WHEN (NEW.progress='refused') EXECUTE FUNCTION fixture_refusal_outage()`,
    );
    expect((await send("/account/delete", confirm)).status).toBe(503);
    // Neither committed: native deletion has not begun, so billing reading
    // the operation as pending is right, and the session still works.
    const native = await local.db.query(
      sql`SELECT 1 FROM milton_guard.fixture_operation`,
    );
    const progress = await local.db.query<{ progress: string }>(
      sql`SELECT progress FROM milton_app.lifecycle`,
    );
    expect([native.length, progress]).toEqual([0, [{ progress: "pending" }]]);
    expect((await send("/tps-report")).status).toBe(200);
    await local.pg.exec(
      `DROP TRIGGER fixture_refusal_outage ON milton_app.lifecycle`,
    );
    expect((await send("/account/delete", confirm)).status).toBe(200);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("disconnect ends only a listed connection: another one is refused and starts nothing; an interrupted one is offered for retry and finishes", async () => {
  const fixture = await accountFixture();
  const { local, send } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const listing = async () => {
    const response = await send("/assistants");
    expect(response.status).toBe(200);
    return response.text();
  };
  try {
    await local.db.query(
      sql`INSERT INTO milton_guard.fixture_connection(reference,subject,client_id,scopes) VALUES('listed-ref','account','https://assistant.example/client','["milton:read","milton:write"]'),('elsewhere-ref','another-person','https://elsewhere.example/client','["milton:read"]')`,
    );
    const page = await listing();
    expect(page).toContain("<strong><bdi>assistant.example</bdi></strong>");
    expect(page).toContain('name="connection" value="listed-ref"');
    expect(page).not.toContain("elsewhere");
    const operation = operationIn(page);
    // A connection this list does not show is refused before any operation.
    const refused = await send("/assistants/disconnect", {
      connection: "elsewhere-ref",
      operation,
    });
    expect(refused.status).toBe(401);
    const unchanged = await listing();
    expect(unchanged).toContain('name="connection" value="listed-ref"');
    expect(unchanged).not.toContain("Disconnect cleanup is incomplete");
    // When native begin_operation fails, the answer is a retry page for the
    // same operation, and the request stays listed for retry.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail='begin_operation'`,
    );
    const failed = await send("/assistants/disconnect", {
      connection: "listed-ref",
      operation,
    });
    expect(failed.status).toBe(503);
    const failedPage = await failed.text();
    expect(failedPage).toContain("Finish disconnecting");
    expect(failedPage).toContain(
      "Retry to finish disconnecting <bdi>assistant.example</bdi>.",
    );
    expect(operationIn(failedPage)).toBe(operation);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail=NULL`,
    );
    const pending = await listing();
    expect(pending).toContain(
      "Retry to finish disconnecting <bdi>assistant.example</bdi>.",
    );
    // The retry form carries only the operation.
    const retry = await send("/assistants/disconnect", {
      operation: operationIn(failedPage),
    });
    expect(retry.status).toBe(303);
    expect(retry.headers.get("Location")).toBe(appOrigin + "/assistants");
    const after = await listing();
    expect(after).toContain("No AIs are connected.");
    expect(after).not.toContain("Disconnect cleanup is incomplete");
    // The other person's connection is untouched.
    expect(
      await local.db.query(
        sql`SELECT reference FROM milton_guard.fixture_connection WHERE active`,
      ),
    ).toEqual([{ reference: "elsewhere-ref" }]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("Connected AIs shows one row per client with its access per device, and its one Disconnect ends every approval of that client", async () => {
  const fixture = await accountFixture();
  const { local, send } = fixture;
  try {
    await local.db.query(
      sql`INSERT INTO milton_guard.fixture_connection(reference,subject,client_id,scopes) VALUES
        ('a1','account','https://claude.example/client','["milton:read","milton:write"]'),
        ('a2','account','https://claude.example/client','["milton:read"]'),
        ('a3','account','https://claude.example/client','["milton:read","milton:write"]'),
        ('b1','account','https://muse.example/client','["milton:read"]'),
        ('c1','account','https://solo.example/client','["milton:read","milton:write"]')`,
    );
    const page = await (await send("/assistants")).text();
    expect(
      page.match(/<strong><bdi>claude\.example<\/bdi><\/strong>/g),
    ).toHaveLength(1);
    expect(page).toContain(
      "<p>Read and write on 2 devices · Read only on 1 device</p>",
    );
    expect(page).toContain("<p>Read only</p>");
    expect(page).toContain("<p>Read and write</p>");
    expect(page.match(/name="connection"/g)).toHaveLength(3);
    const row =
      /<li><p><strong><bdi>claude\.example<\/bdi><\/strong>[\s\S]*?<\/li>/.exec(
        page,
      )![0];
    const connection = /name="connection" value="([^"]+)"/.exec(row)![1]!;
    expect(["a1", "a2", "a3"]).toContain(connection);
    const ended = await send("/assistants/disconnect", {
      connection,
      operation: operationIn(row),
    });
    expect(ended.status).toBe(303);
    expect(
      await local.db.query(
        sql`SELECT reference FROM milton_guard.fixture_connection WHERE active ORDER BY reference`,
      ),
    ).toEqual([{ reference: "b1" }, { reference: "c1" }]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("access per device names each access once, with its device count", () => {
  expect(accessSummary({ write: 1, read: 0 })).toBe("Read and write");
  expect(accessSummary({ write: 0, read: 1 })).toBe("Read only");
  expect(accessSummary({ write: 2, read: 0 })).toBe(
    "Read and write on 2 devices",
  );
  expect(accessSummary({ write: 0, read: 10 })).toBe("Read only on 10 devices");
  expect(accessSummary({ write: 1, read: 1 })).toBe(
    "Read and write on 1 device · Read only on 1 device",
  );
  expect(accessSummary({ write: 1, read: 3 })).toBe(
    "Read and write on 1 device · Read only on 3 devices",
  );
});

test("trial reminders stay outside TPS and expired accounts retain web view and download", async () => {
  const fixture = await memoPageFixture();
  try {
    const saved = await fixture.author.saveMemo(
      memoSave({ final: "Be concise." }),
    );
    expect(saved.status).toBe("saved");
    const exported = await fixture.store.exportTps();
    expect(await (await fixture.send("/")).text()).not.toContain(
      "Milton subscription",
    );
    await fixture.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await fixture.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,subscription_status,trial_end) SELECT id,created_at,'trialing',clock_timestamp()+interval '30 days' FROM users`,
    );
    const freshTrial = await (await fixture.send("/")).text();
    expect(freshTrial).not.toContain("trial starts");
    expect(freshTrial).not.toContain("Milton subscription");
    await fixture.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days'`,
    );
    const warning = await fixture.send("/");
    expect(warning.status).toBe(200);
    const warned = await warning.text();
    expect(warned).toContain("days left in your Milton trial");
    // Without billing configured there is nothing to press.
    expect(warned).not.toContain('action="/billing');
    // Page views do not consume an AI's reminder milestone.
    expect(
      (await fixture.db.query(sql`SELECT notice_stage FROM trial_accounts`))[0]!
        .notice_stage,
    ).toBe(0);
    await fixture.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    const expired = await fixture.send("/tps-report");
    expect(expired.status).toBe(200);
    const html = await expired.text();
    expect(html).toContain("AI reads and saves are paused until");
    expect(html).toContain("Your memos and their tweaks are still here");
    expect(html).not.toContain('action="/billing');
    expect(html).not.toContain("it keeps a memo here");
    expect(html).toContain("decline a vendor&#39;s meeting request");
    const download = await fixture.send("/download");
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(exported);
  } finally {
    await fixture.dispose();
  }
});

// A second account in the same store, with a memo, its changes and a
// legacy note of its own.
async function otherAccount(
  fixture: Awaited<ReturnType<typeof memoPageFixture>>,
) {
  const bindings = { storeDatabase: fixture.db, appOrigin };
  const identity = { provider: issuer, subject: "page-alpha" };
  await resolveIdentityAccount(bindings, identity);
  const { userId } = await lookupIdentityAccount(bindings, identity);
  const saved = await fixtureStore(fixture.db, userId).saveMemo(
    memoSave({
      first_draft: "Alpha's first draft.",
      final: "Alpha's final.",
      mode: "draft",
      new_kind: "alpha follow-up",
      request: "alpha asked for this",
    }),
  );
  const [tweak] = await seedLegacy(fixture.pg, userId, {
    notes: ["alpha signs as Ada"],
    citedBy: saved.memo!.memo_id,
  });
  // A note no memo cites any more, as an earlier release could leave one.
  await seedLegacy(fixture.pg, userId, { notes: ["alpha uncited note"] });
  return { userId, memo: saved.memo!.memo_id, tweak: tweak! };
}

test("the TPS page lists memos newest first, escaped, opens each only for its own account, and downloads TPS.md", async () => {
  const fixture = await memoPageFixture();
  try {
    const empty = await (await fixture.send("/")).text();
    expect(empty).toContain("No memos on file yet.");
    expect(empty).toContain('href="/assistants#connect"');
    // The Comments line's office jokes may name a cover sheet; no section
    // does.
    expect(empty).not.toMatch(/id="cover-sheet"|No cover sheet yet|<textarea/);
    for (const [path, method] of [
      ["/download", "PUT"],
      ["/download", "POST"],
      ["/tps/forget", "GET"],
      ["/tps/memo/" + crypto.randomUUID(), "POST"],
    ] as const)
      expect(
        (
          await fixture.app(
            new Request(appOrigin + path, {
              method,
              headers: { Host: "localhost:3001" },
            }),
          )
        ).status,
      ).toBe(405);
    const steered = await fixture.author.saveMemo(
      memoSave({
        first_draft: "Hi! Hope you're well. <script>alert('draft')</script>",
        final: "No, thanks. <script>alert('final')</script>\n\n–P",
        mode: "draft",
        new_kind: "vendor decline",
      }),
    );
    const untouched = await fixture.author.saveMemo(
      memoSave({ first_draft: "Same.", final: "Same.", mode: "draft" }),
    );
    // A legacy note and cover sheet never reach the page.
    await seedLegacy(fixture.pg, fixture.userId, {
      cover: ["Legacy cover line"],
      notes: ["legacy note <b>"],
      citedBy: steered.memo!.memo_id,
    });
    const own = await fixture.author.saveMemo(
      memoSave({ final: "My own words & more." }),
    );
    const [a, b, c] = [steered, untouched, own].map((s) => s.memo!.memo_id) as [
      string,
      string,
      string,
    ];
    const alpha = await otherAccount(fixture);
    const html = await (await fixture.send("/tps-report")).text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("Email · <bdi>vendor decline</bdi>");
    expect(html).toContain("ai.example · steered by you");
    expect(html).toContain("ai.example · accepted untouched");
    expect(html).toContain("ai.example · your words");
    // Each memo shows its tweaks: the changes code found, escaped.
    expect(html).toContain('<span class="tweak-label">Tweaks:</span>');
    expect(html).toContain(
      '<li class="change-row"><p><bdi class="typed">“&#39;draft&#39;”</bdi> → <bdi class="typed">“&#39;final&#39;”</bdi></p></li>',
    );
    expect(html).toContain(
      "First drafts: 2 scored memos so far. 8 more to start the scoreboard.",
    );
    // No retired section: cover sheet, tweak list, reword form, rounds or
    // tweak score.
    for (const retired of [
      "Legacy cover line",
      "legacy note",
      'id="cover-sheet"',
      'id="tweaks"',
      "/tps/tweaks",
      "Reword",
      " round",
      "Rounds",
      "needed again",
      "Served:",
      "Taught:",
    ])
      expect([retired, html.includes(retired)]).toEqual([retired, false]);
    // Newest first.
    const at = (id: string) => html.indexOf(`href="/tps/memo/${id}"`);
    expect(at(c)).toBeGreaterThan(0);
    expect(at(c)).toBeLessThan(at(b));
    expect(at(b)).toBeLessThan(at(a));
    for (const foreign of ["Alpha", "alpha signs", alpha.memo, alpha.userId])
      expect(html).not.toContain(foreign);
    const full = await fixture.send(`/tps/memo/${a}`);
    expect(full.status).toBe(200);
    const memo = await full.text();
    for (const text of [
      "Hi! Hope you&#39;re well. &lt;script&gt;alert(&#39;draft&#39;)&lt;/script&gt;",
      "No, thanks. &lt;script&gt;alert(&#39;final&#39;)&lt;/script&gt;\n\n–P",
      "decline a vendor&#39;s meeting request",
      "Drafted by your AI",
      `<input type="hidden" name="memo" value="${a}"/>`,
    ])
      expect(memo).toContain(text);
    expect(memo).not.toContain("<script>");
    expect(await (await fixture.send(`/tps/memo/${c}`)).text()).toContain(
      "Your own writing: there’s no first draft.",
    );
    for (const path of [
      `/tps/memo/${alpha.memo}`,
      `/tps/memo/${crypto.randomUUID()}`,
      "/tps/memo/not-a-memo",
    ]) {
      const missing = await fixture.send(path);
      expect([path, missing.status]).toEqual([path, 404]);
      expect(await missing.text()).not.toContain("Alpha");
    }
    const download = await fixture.send("/download");
    expect(download.headers.get("Content-Type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(download.headers.get("Content-Disposition")).toBe(
      'attachment; filename="TPS.md"',
    );
    expect(download.headers.get("Cache-Control")).toBe("no-store");
    const text = await download.text();
    expect(text).toBe(await fixture.store.exportTps());
    expect(text).toContain(
      "~~~text\nNo, thanks. <script>alert('final')</script>",
    );
    expect(text).not.toMatch(/alpha/i);
    expect(text).toContain("## Earlier notes from your edits (no longer used)");
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("the TPS page counts exactly 200 memos as 200, and only more as 200+", async () => {
  const fixture = await memoPageFixture();
  try {
    const add = (from: number, to: number) =>
      fixture.pg.query(
        `INSERT INTO memos(user_id,id,medium,summary,first_draft_state,final,tier,client_json,request_id,created_at)
         SELECT $1,gen_random_uuid(),'email','fictional note '||i,'none','Fictional final.','own','{}',gen_random_uuid(),
           timestamptz '2026-01-01T00:00:00Z'+i*interval '1 hour'
         FROM generate_series($2::int,$3::int) i`,
        [fixture.userId, from, to],
      );
    await add(1, 200);
    const exact = await (await fixture.send("/tps-report")).text();
    expect(exact).toContain('<dd class="fill">200</dd>');
    expect(exact).toContain('<span class="report-counts">200</span>');
    expect(exact).not.toContain("200+");
    expect(exact).not.toContain("This page lists your newest");
    await add(201, 201);
    const more = await (await fixture.send("/tps-report")).text();
    expect(more).toContain('<dd class="fill">200+</dd>');
    expect(more).toContain('<span class="report-counts">200+</span>');
    expect(more).toContain("This page lists your newest 200 memos.");
    expect(more.match(/class="memo-row"/g)).toHaveLength(200);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("right-to-left writing takes its own direction: memo texts and summaries per block, kind, request and change sides isolated", async () => {
  const fixture = await memoPageFixture();
  try {
    const saved = await fixture.author.saveMemo(
      memoSave({
        first_draft: "مرحبًا سارة،\n\nلا شكرًا.\n\nسام",
        final: "Hi Sara,\n\nشكرًا، لكن لا.\n\nسام",
        mode: "draft",
        new_kind: "رفض مورّد",
        request: "اكتب ردًا قصيرًا!",
        context: {
          summary: "رفض طلب اجتماع، بلطف.",
          medium: "email",
          audience: "مورّد",
          purpose: "رفض",
        },
      }),
    );
    const list = await (await fixture.send("/")).text();
    for (const text of [
      '<span class="memo-label">Email · <bdi>رفض مورّد</bdi></span>',
      '<p class="typed" dir="auto">رفض طلب اجتماع، بلطف.</p>',
      '<bdi class="typed">اكتب ردًا قصيرًا!</bdi>',
      '<p>added: <bdi class="typed">“لكن”</bdi></p>',
    ])
      expect([text, list.includes(text)]).toEqual([text, true]);
    const memo = await (
      await fixture.send(`/tps/memo/${saved.memo!.memo_id}`)
    ).text();
    for (const text of [
      '<p class="memo-label">Email · <bdi>رفض مورّد</bdi></p>',
      "<dd><bdi>رفض مورّد</bdi></dd>",
      '<p dir="auto">رفض طلب اجتماع، بلطف.</p>',
      "<dd><bdi>مورّد</bdi></dd>",
      "<dd><bdi>رفض</bdi></dd>",
      '<pre class="memo-text" dir="auto"><span>اكتب ردًا قصيرًا!</span></pre>',
      '<pre class="memo-text" dir="auto"><span>Hi Sara,\n\nشكرًا، لكن لا.\n\nسام</span></pre>',
    ])
      expect([text, memo.includes(text)]).toEqual([text, true]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("a memo page lists code's changes unlabelled and what the person asked, and Remove clears the request", async () => {
  const fixture = await memoPageFixture();
  try {
    const asked =
      "Say no to the call, politely. ".repeat(5) + "\nKeep it short.";
    const long = "We looked at it closely. ".repeat(14).trim();
    const saved = await fixture.author.saveMemo(
      memoSave({
        first_draft: `Hi Dana, I hope you're well! Thanks so much for the demo. It was a **useful** look at the tool.\n\n${long}\n\nWe can't take a call this month.\n\nBest,\nSam`,
        final:
          "Dana — thanks for the demo. It was a useful look at the tool.\n\nWe'll pass for now.\n\n–S",
        mode: "draft",
        request: asked,
      }),
    );
    const id = saved.memo!.memo_id;
    const list = await (await fixture.send("/")).text();
    expect(list).toContain(
      `<span class="tweak-label">You asked:</span> <bdi class="typed">${"Say no to the call, politely. ".repeat(4)}…</bdi>`,
    );
    const page = await (await fixture.send(`/tps/memo/${id}`)).text();
    // The list shows every row the memo page lists, formatting included.
    const rows = page.match(/<li class="change-row/g)?.length ?? 0;
    expect(rows).toBeGreaterThan(3);
    expect(list.match(/<li class="change-row/g)?.length).toBe(rows);
    expect(list).toContain("ai.example · steered by you");
    expect(page).not.toMatch(/Rounds|Served tweaks|Taught tweaks/);
    for (const text of [
      '<h2 id="memo-asked">You asked</h2>',
      "Keep it short.",
      'action="/tps/request/remove"',
      '<h2 id="memo-changes">Tweaks</h2>',
      '<bdi class="typed">“Hi Dana, I hope you&#39;re well! Thanks so much”</bdi> → <bdi class="typed">“Dana — thanks”</bdi>',
      // A Markdown-only spot says so; a side cut at 300 characters says so.
      "<span>formatting</span>",
      "…”</bdi>",
      "<span>shortened to 300 characters</span>",
    ])
      expect(page).toContain(text);
    // No labels, no typed share, no tweak line on a change.
    for (const text of [
      "how it sounds",
      "<span>you typed</span>",
      "not labelled",
      "% of this final",
      '<span class="tweak-label">Tweak:</span>',
    ])
      expect(page).not.toContain(text);
    expect(await fixture.store.exportTps()).toContain(
      `~~~text\ndecline a vendor's meeting request\n~~~\nAsked:\n~~~text\n${"Say no to the call, politely. ".repeat(5)}\nKeep it short.\n~~~\n\n~~~text\nDana`,
    );
    // An edit of spacing alone lists no change, and never claims the first
    // draft was accepted as it was.
    const spacing = await fixture.author.saveMemo(
      memoSave({
        first_draft: "One line.\n\nAnother line.",
        final: "One line. Another line.",
        mode: "draft",
      }),
    );
    const spaced = await (
      await fixture.send(`/tps/memo/${spacing.memo!.memo_id}`)
    ).text();
    expect(spaced).toContain("Only spacing or line breaks changed");
    expect(spaced).not.toContain("you accepted the first draft as it was");
    // A memo whose changes a report may serve says so; one with nothing a
    // report would serve says nothing.
    const mayServe =
      "Your AIs may see a few of these changes when this memo is used as an example.";
    expect(page).toContain(mayServe);
    expect(spaced).not.toContain(mayServe);
    // A request's HTML and fences reach TPS.md as literal text in a fence
    // longer than any run of tildes inside it.
    await fixture.author.saveMemo(
      memoSave({
        first_draft: "Draft.",
        final: "Final.",
        mode: "draft",
        request: "<h1>Big</h1> <script>x</script>\n~~~\n# not a heading",
      }),
    );
    expect(await fixture.store.exportTps()).toContain(
      "Asked:\n~~~~text\n<h1>Big</h1> <script>x</script>\n~~~\n# not a heading\n~~~~\n",
    );
    // Remove takes the CSRF and Origin checks, then reloads the memo.
    expect(
      (
        await fixture.send(
          "/tps/request/remove",
          { memo: id },
          { Origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    const removed = await fixture.send("/tps/request/remove", { memo: id });
    expect(removed.status).toBe(303);
    expect(removed.headers.get("Location")).toBe(
      `${appOrigin}/tps/memo/${id}?done=request-removed#memo-asked`,
    );
    const after = await (
      await fixture.send(`/tps/memo/${id}?done=request-removed`)
    ).text();
    expect(after).toContain('<p role="status">Request removed.</p>');
    expect(after).not.toContain("Keep it short.");
    expect(await fixture.store.exportTps()).not.toContain("Say no to the call");
    // A memo saved before changes were listed shows no list; a too-large one
    // says the changes were too many to list.
    await fixture.db.query(
      sql`UPDATE memos SET changes_state=NULL WHERE id=${id}`,
    );
    expect(await (await fixture.send(`/tps/memo/${id}`)).text()).not.toContain(
      '<h2 id="memo-changes">',
    );
    await fixture.db.query(sql`DELETE FROM memo_changes WHERE memo_id=${id}`);
    await fixture.db.query(
      sql`UPDATE memos SET changes_state='too_large' WHERE id=${id}`,
    );
    const large = await (await fixture.send(`/tps/memo/${id}`)).text();
    expect(large).toContain(
      "Too many changes to list; the first draft and final above show them all.",
    );
    expect(large).not.toContain('<li class="change-row');
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("forget changes only the session account's memos; the retired tweak and cover sheet routes are gone, and a stale POST to one changes nothing", async () => {
  const fixture = await memoPageFixture();
  try {
    const alpha = await otherAccount(fixture);
    const saved = await fixture.author.saveMemo(
      memoSave({
        first_draft: "Hi! Long draft.",
        final: "Short.",
        mode: "draft",
      }),
    );
    const memo = saved.memo!.memo_id;
    // The session account's own legacy rows, which no web route may change.
    const [note] = await seedLegacy(fixture.pg, fixture.userId, {
      cover: ["No em dashes"],
      notes: ["no opener", "two sentences"],
      citedBy: memo,
    });
    const legacy = async (userId: string) =>
      (
        await fixture.db.query(
          sql`SELECT (SELECT count(*)::int FROM memos WHERE user_id=${userId}) AS memos,
            (SELECT string_agg(text||':'||coalesce(text_changed_at::text,''),',' ORDER BY id) FROM tweaks WHERE user_id=${userId}) AS tweaks,
            (SELECT string_agg(version||':'||text,',' ORDER BY version) FROM cover_sheets WHERE user_id=${userId}) AS covers`,
        )
      )[0];
    const before = [await legacy(alpha.userId), await legacy(fixture.userId)];
    await fixture.send("/");
    // Stale POSTs from an old page, valid CSRF and Origin included: not
    // found, and nothing changes, for this account or another.
    for (const [path, fields] of [
      ["/tps/tweaks/reword", { tweak: note!, text: "taken over" }],
      ["/tps/tweaks/reword", { tweak: alpha.tweak, text: "taken over" }],
      ["/tps/tweaks/delete", { tweak: note! }],
      ["/tps/tweaks/delete", { tweak: alpha.tweak }],
      ["/tps/cover-sheet", { text: "Mine.", expected_version: "1" }],
      ["/tps/forget", { memo: alpha.memo }],
      ["/tps/request/remove", { memo: alpha.memo }],
      ["/tps/forget", { memo: "not-a-memo" }],
    ] as const)
      expect([path, (await fixture.send(path, fields)).status]).toEqual([
        path,
        404,
      ]);
    expect([await legacy(alpha.userId), await legacy(fixture.userId)]).toEqual(
      before,
    );
    expect(
      await fixture.db.query(
        sql`SELECT request FROM memos WHERE user_id=${alpha.userId}`,
      ),
    ).toEqual([{ request: "alpha asked for this" }]);
    // Forgetting a memo takes its changes and the notes only it cited.
    const forgot = await fixture.send("/tps/forget", { memo });
    expect(forgot.status).toBe(303);
    expect(forgot.headers.get("Location")).toBe(
      appOrigin + "/?done=forgot#memos",
    );
    expect((await fixture.store.read()).memos).toEqual([]);
    expect(await legacy(fixture.userId)).toEqual({
      memos: 0,
      tweaks: null,
      covers: "1:No em dashes",
    });
    expect(await legacy(alpha.userId)).toEqual(before[0]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("Keep memos turns off and on, and Delete all memos asks first, then keeps a legacy cover sheet and other accounts", async () => {
  const fixture = await memoPageFixture();
  try {
    const alpha = await otherAccount(fixture);
    const settings = await (await fixture.send("/account/memos")).text();
    expect(settings).toContain("Turn off Keep memos");
    const off = await fixture.send("/account/memos", { keep: "off" });
    expect(off.status).toBe(303);
    expect(off.headers.get("Location")).toBe(
      appOrigin + "/account/memos?done=off",
    );
    expect((await fixture.store.read()).keep_memos).toBe(false);
    expect(
      await (await fixture.send("/account/memos?done=off")).text(),
    ).toContain("Turn on Keep memos");
    expect(await (await fixture.send("/")).text()).toContain(
      "Keep memos is off",
    );
    expect(
      (await fixture.send("/account/memos", { keep: "maybe" })).status,
    ).toBe(400);
    // A page's body is bounded before it is read.
    expect(
      (await fixture.send("/account/memos", { keep: "x".repeat(300_000) }))
        .status,
    ).toBe(413);
    expect(
      (
        await fixture.send(
          "/account/memos",
          { keep: "on" },
          { Origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    expect((await fixture.store.read()).keep_memos).toBe(false);
    expect((await fixture.send("/account/memos", { keep: "on" })).status).toBe(
      303,
    );
    expect((await fixture.store.read()).keep_memos).toBe(true);

    const kept = await fixture.author.saveMemo(
      memoSave({
        first_draft: "Draft.",
        final: "Final.",
        mode: "draft",
        new_kind: "vendor decline",
      }),
    );
    await seedLegacy(fixture.pg, fixture.userId, {
      cover: ["Sign off –P"],
      notes: ["be brief"],
      citedBy: kept.memo!.memo_id,
    });
    const counts = (userId: string) =>
      fixture.db.query(
        sql`SELECT (SELECT count(*) FROM memos WHERE user_id=${userId})::int AS memos,
          (SELECT count(*) FROM tweaks WHERE user_id=${userId})::int AS tweaks,
          (SELECT count(*) FROM memo_kinds WHERE user_id=${userId})::int AS kinds,
          (SELECT count(*) FROM cover_sheets WHERE user_id=${userId})::int AS covers`,
      );
    const confirm = await (await fixture.send("/account/memos/delete")).text();
    expect(confirm).toContain('<input type="hidden" name="confirm"');
    expect(confirm).toContain(
      "A cover sheet from an earlier version of Milton stays until you delete your account.",
    );
    // The download it offers as a backup leaves out first drafts; say so.
    expect(confirm).toContain("it leaves out first drafts");
    expect(
      (await fixture.send("/account/memos/delete", { confirm: "yes" })).status,
    ).toBe(400);
    expect(await counts(fixture.userId)).toEqual([
      { memos: 1, tweaks: 1, kinds: 1, covers: 1 },
    ]);
    const deleted = await fixture.send("/account/memos/delete", {
      confirm: "delete all memos",
    });
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("Location")).toBe(
      appOrigin + "/account/memos?done=deleted",
    );
    expect(await counts(fixture.userId)).toEqual([
      { memos: 0, tweaks: 0, kinds: 0, covers: 1 },
    ]);
    expect(await counts(alpha.userId)).toEqual([
      { memos: 1, tweaks: 2, kinds: 1, covers: 0 },
    ]);
    expect(await fixture.store.exportTps()).toContain(
      "## Cover sheet (no longer used)\n\n~~~text\nSign off –P\n~~~",
    );
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("a live session whose account is closing refuses its pages with account_unavailable", async () => {
  const fixture = await memoPageFixture();
  try {
    await fixture.db.query(sql`UPDATE users SET status='deleting'`);
    for (const path of ["/", "/tps-report", "/assistants", "/account/memos"]) {
      const response = await fixture.send(path);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(
        "Sign in to Milton before connecting your AI.",
      );
    }
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("the MCP host redirects browser paths to the app host unchanged", async () => {
  const { createMcpApp } = await import("../src/index");
  const app = createMcpApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin,
  });
  for (const path of [
    "/login?flow=a%2Bb",
    "/tps-report",
    "/unrelated/%25252541",
    // Only /mcp/ itself is the MCP host's own 404.
    "/mcp/x",
  ]) {
    const response = await app(
      new Request("https://mcp.example" + path, {
        headers: { Host: "mcp.example" },
      }),
    );
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe(appOrigin + path);
  }
  // The app host's /mcp/ is still its own not-found page.
  const appSlash = await appFor({ resource: "https://mcp.example/mcp" })(
    new Request(appOrigin + "/mcp/", {
      method: "POST",
      headers: { Host: new URL(appOrigin).host },
      body: "{}",
    }),
  );
  expect(appSlash.status).toBe(404);
  expect(appSlash.headers.get("Content-Type")).toContain("text/html");
});

test("an unexpected error shows a browser page PC LOAD LETTER and answers everything else with the same JSON", async () => {
  // The host check runs before every route; a throwing Host read reaches onError.
  const failing = (path: string, init: RequestInit) => {
    const request = new Request(appOrigin + path, init);
    const get = request.headers.get.bind(request.headers);
    request.headers.get = (name) => {
      if (name.toLowerCase() === "host") throw new RangeError("Fixture");
      return get(name);
    };
    return request;
  };
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = appFor({});
    const shown = await app(
      failing("/tps-report", {
        headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      }),
    );
    expect(shown.status).toBe(503);
    expect(shown.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(shown.headers.get("Cache-Control")).toBe("no-store");
    const html = await shown.text();
    expect(html).toContain("<h1>PC LOAD LETTER</h1>");
    expect(html).toContain(
      "<p>Something went wrong on our side. Your memos are unchanged. Try again in a moment.</p></div></main>",
    );
    for (const request of [
      failing("/tps-report", { headers: { Accept: "application/json" } }),
      failing("/health", { headers: { Accept: "text/html" } }),
      failing("/.well-known/oauth-protected-resource", {
        headers: { Accept: "text/html" },
      }),
      failing("/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      failing("/billing/webhook", {
        method: "POST",
        headers: { Accept: "text/html", "Content-Type": "application/json" },
        body: "{}",
      }),
    ]) {
      const response = await app(request);
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe(
        '{"error":"server_unavailable","message":"Milton is unavailable. Try again."}',
      );
    }
    expect(
      logged.mock.calls.map(([line]) => JSON.parse(String(line)).where),
    ).toEqual(["http", "http", "http", "http", "http", "http"]);
  } finally {
    logged.mockRestore();
  }
});

/** The three services' fronts, as Cloud Run serves them. */
async function serviceFronts() {
  const { createCloudApp } = await import("../src/cloud-app");
  const { createAdmitApp, createMcpApp } = await import("../src/index");
  const { admitRuntimeConfig } = await import("../src/config");
  const config = {
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin: "https://app.example",
    ...clientSettings,
    billing: {
      secretKey: "rk_test_fixtureNotAKey",
      webhookSecret: "whsec_fixtureNotASecret",
      priceId: "price_fixture",
    },
  };
  const roles = {
    app: createCloudApp(config),
    mcp: createMcpApp(config),
    admit: createAdmitApp(
      admitRuntimeConfig({
        NODE_ENV: "production",
        AUTH_ISSUER: issuer,
        AUTH_ADMISSION_SECRET: clientSettings.admissionSecret,
        MILTON_TRIAL_FINGERPRINT_KEY: clientSettings.trialFingerprintKey,
      }),
    ),
  };
  const hosts = {
    app: "app.example",
    mcp: "mcp.example",
    admit: "milton-admit.example.run.app",
  };
  return { roles, hosts };
}

test("a client's own mistake (TRACE on the app, a body that breaks off, a target with credentials) gets a 4xx before any work and logs nothing", async () => {
  const { roles, hosts } = await serviceFronts();
  // A body that breaks off as a client hanging up does: Node's request stream
  // errors with ECONNRESET after the first chunk.
  const brokenBody = () => {
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent)
          controller.error(
            Object.assign(new Error("aborted"), { code: "ECONNRESET" }),
          );
        else controller.enqueue(new TextEncoder().encode('{"a":'));
        sent = true;
      },
    });
  };
  const json = { "Content-Type": "application/json" };
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  // How the request arrives: whole; with a body that breaks off; or with a
  // target carrying credentials, as Bun's Request holds it ("userinfo") or as
  // @hono/node-server's request holds it under Node, whose body getter then
  // throws Node's TypeError ("credentials").
  type Arrival = "whole" | "broken" | "credentials" | "userinfo";
  type Case = [
    keyof typeof roles,
    string,
    string,
    Record<string, string>,
    Arrival,
    number,
    string | null,
    string,
  ];
  const arrive = (
    role: keyof typeof roles,
    method: string,
    path: string,
    headers: Record<string, string>,
    arrival: Arrival,
  ) => {
    const userinfo = arrival === "whole" || arrival === "broken" ? "" : "u:p@";
    const request = new Request(`http://${userinfo}${hosts[role]}${path}`, {
      method,
      headers: { Host: hosts[role], ...headers },
      ...(arrival === "broken" ? { body: brokenBody(), duplex: "half" } : {}),
      ...((arrival === "credentials" || arrival === "userinfo") &&
      method !== "GET"
        ? { body: "{}" }
        : {}),
    } as RequestInit);
    if (arrival === "credentials")
      Object.defineProperty(request, "body", {
        get() {
          throw new TypeError(
            "Request cannot be constructed from a URL that includes credentials",
          );
        },
      });
    return roles[role](request);
  };
  const admitHeaders = {
    ...json,
    Authorization: "Bearer " + clientSettings.admissionSecret,
  };
  // [role, method, path, headers, arrival, status, Allow, body]
  const cases: Case[] = [
    // The MCP endpoint keeps its own method answer.
    [
      "mcp",
      "TRACE",
      "/mcp",
      {},
      "whole",
      405,
      "POST, OPTIONS",
      '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}',
    ],
    // A body that breaks off, on every route that reads one, and a target
    // with credentials on every role.
    ...(
      [
        ["app", "/", form, "broken"],
        ["app", "/assistants/keys", form, "broken"],
        ["app", "/billing/webhook", json, "broken"],
        ["mcp", "/mcp", json, "broken"],
        ["admit", "/internal/auth/admit", admitHeaders, "broken"],
        ["app", "/assistants/keys", form, "credentials"],
        ["mcp", "/mcp", json, "credentials"],
        ["admit", "/internal/auth/admit", admitHeaders, "credentials"],
        ["app", "/assistants/keys", form, "userinfo"],
        ["mcp", "/mcp", json, "userinfo"],
        ["admit", "/internal/auth/admit", admitHeaders, "userinfo"],
      ] as const
    ).map(([role, path, headers, arrival]): Case => [
      role,
      "POST",
      path,
      headers,
      arrival,
      400,
      null,
      "",
    ]),
    // The check is each service's first step, ahead of a static asset, a
    // route outside /mcp and admission's own path check.
    ...(
      [
        ["app", "/milton.css"],
        ["mcp", "/health"],
        ["admit", "/no-such-path"],
      ] as const
    ).flatMap(([role, path]) =>
      (["userinfo", "credentials"] as const).map((arrival): Case => [
        role,
        "GET",
        path,
        {},
        arrival,
        400,
        null,
        "",
      ]),
    ),
  ];
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  try {
    for (const [
      role,
      method,
      path,
      headers,
      arrival,
      status,
      allow,
      body,
    ] of cases) {
      const response = await arrive(role, method, path, headers, arrival);
      expect([
        role,
        method,
        path,
        arrival,
        response.status,
        response.headers.get("Allow"),
        await response.text(),
      ]).toEqual([role, method, path, arrival, status, allow, body]);
    }
    // Node's Request cannot carry TRACE either; on the app it escaped as a
    // 500. Each route now answers it as it answers PUT.
    for (const path of [
      "/tps-report",
      "/health",
      "/milton.css",
      "/.well-known/oauth-protected-resource",
      "/billing/webhook",
      "/no-such-page",
    ]) {
      const [trace, put] = await Promise.all(
        ["TRACE", "PUT"].map((method) =>
          arrive("app", method, path, {}, "whole"),
        ),
      );
      expect([path, trace!.status, trace!.headers.get("Allow")]).toEqual([
        path,
        put!.status,
        put!.headers.get("Allow"),
      ]);
    }
    expect([...errors.mock.calls, ...infos.mock.calls]).toEqual([]);
    // The same socket error from Milton's own side (here a Host read) is no
    // client's mistake: a 503, logged by class and code.
    const failing = new Request(appOrigin + "/tps-report", {
      method: "POST",
      headers: form,
      body: "a=1",
    });
    const get = failing.headers.get.bind(failing.headers);
    failing.headers.get = (name) => {
      if (name.toLowerCase() === "host")
        throw Object.assign(new Error("Fixture"), { code: "ECONNRESET" });
      return get(name);
    };
    expect((await appFor({})(failing)).status).toBe(503);
    expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual(
      [
        {
          event: "unexpected_error",
          where: "http",
          class: "Error",
          code: "ECONNRESET",
        },
      ],
    );
  } finally {
    errors.mockRestore();
    infos.mockRestore();
  }
});

test("Milton's own error in front of the routes (a body locked before the rebuild, a failing getter, a failed body read, a throw right after the rebuild) is a logged 503 on every service, never a silent 400 or an unlogged 500", async () => {
  const http = await import("../src/http");
  const { roles, hosts } = await serviceFronts();
  const paths = {
    app: "/assistants/keys",
    mcp: "/mcp",
    admit: "/internal/auth/admit",
  };
  type Role = keyof typeof roles;
  const roles3 = ["app", "mcp", "admit"] as const;
  const post = (role: Role) =>
    new Request(`http://${hosts[role]}${paths[role]}`, {
      method: "POST",
      headers: {
        Host: hosts[role],
        "Content-Type": "application/json",
        Authorization: "Bearer " + clientSettings.admissionSecret,
      },
      body: "{}",
    });
  const throwing = (property: "url" | "body", error: Error) => (role: Role) => {
    const request = post(role);
    Object.defineProperty(request, property, {
      get() {
        throw error;
      },
    });
    return request;
  };
  // [fault, the class logged, the request that carries it]
  const faults: [string, string, (role: Role) => Request][] = [
    // A later change that reads the body first, such as a middleware.
    [
      "body locked before the rebuild",
      "TypeError",
      (role) => {
        const request = post(role);
        request.body!.getReader();
        return request;
      },
    ],
    // Reading the request fails in Milton. Only a TypeError from parsing the
    // client's target is the client's; one from a getter is not.
    [
      "url getter, RangeError",
      "RangeError",
      throwing("url", new RangeError("Fixture")),
    ],
    [
      "url getter, TypeError",
      "TypeError",
      throwing("url", new TypeError("Fixture")),
    ],
    [
      "body getter, RangeError",
      "RangeError",
      throwing("body", new RangeError("Fixture")),
    ],
    [
      "body getter, TypeError",
      "TypeError",
      throwing("body", new TypeError("Fixture")),
    ],
    // A body read that fails other than by the client hanging up.
    [
      "failed body read",
      "Error",
      (role) => {
        let sent = false;
        return new Request(post(role), {
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent)
                controller.error(
                  Object.assign(new Error("Premature close"), {
                    code: "ERR_STREAM_PREMATURE_CLOSE",
                  }),
                );
              else controller.enqueue(new TextEncoder().encode("{"));
              sent = true;
            },
          }),
          duplex: "half",
        } as RequestInit);
      },
    ],
  ];
  // Each service's own 503. The app's is empty when it cannot read the URL of
  // the request that failed, to choose its page or JSON.
  const appJson =
    '{"error":"server_unavailable","message":"Milton is unavailable. Try again."}';
  const mcpJson =
    '{"error":"server_unavailable","message":"Milton is unavailable. Try again.","code":"server_unavailable","next":{"action":"retry","text":"Retry once with exactly the same arguments (a save keeps its request_id). If it fails again, tell the person Milton is unavailable and nothing is confirmed."}}';
  const body = (role: Role, fault: string) =>
    role === "admit"
      ? ""
      : role === "mcp"
        ? mcpJson
        : fault.startsWith("url getter")
          ? ""
          : appJson;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  const rebuild = http.rebuildRequest;
  const after = spyOn(http, "rebuildRequest");
  try {
    const seen: unknown[] = [];
    const answer = async (role: Role, fault: string, request: Request) => {
      errors.mockClear();
      const response = await roles[role](request).catch(() => null);
      seen.push([
        role,
        fault,
        response?.status ?? "threw",
        errors.mock.calls.map(([line]) => JSON.parse(String(line)).class),
        await response?.text(),
      ]);
    };
    for (const [fault, , make] of faults)
      for (const role of roles3) await answer(role, fault, make(role));
    // A TypeError of Milton's own, thrown right after the rebuild succeeds.
    after.mockImplementation((...args) => {
      const rebuilt = rebuild(...args);
      if (rebuilt instanceof Request) throw new TypeError("Fixture");
      return rebuilt;
    });
    for (const role of roles3)
      await answer(role, "after the rebuild", post(role));
    expect(seen).toEqual(
      [...faults, ["after the rebuild", "TypeError"] as const].flatMap(
        ([fault, logged]) =>
          roles3.map((role) => [role, fault, 503, [logged], body(role, fault)]),
      ),
    );
  } finally {
    after.mockRestore();
    errors.mockRestore();
    infos.mockRestore();
  }
});

test("when a service's own 503 cannot be built, an error inside its routes still logs one line and answers an empty 503", async () => {
  const http = await import("../src/http");
  const { roles, hosts } = await serviceFronts();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  // Milton's own error inside the routes: the app's form routes and MCP's
  // handler both read the body through boundRequest.
  const read = spyOn(http, "boundRequest").mockImplementation(() => {
    throw new Error("Fixture");
  });
  // And the 503 builders fail too.
  const json = spyOn(Response, "json").mockImplementation(() => {
    throw new RangeError("Fixture");
  });
  try {
    const seen: unknown[] = [];
    for (const [role, path, headers] of [
      [
        "app",
        "/assistants/keys",
        {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
      ],
      [
        "mcp",
        "/mcp",
        {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
      ],
    ] as const) {
      errors.mockClear();
      const response = await roles[role](
        new Request(`http://${hosts[role]}${path}`, {
          method: "POST",
          headers: { Host: hosts[role], ...headers },
          body: "{}",
        }),
      );
      seen.push([
        role,
        response.status,
        response.headers.get("Cache-Control"),
        await response.text(),
        errors.mock.calls.map(([line]) => JSON.parse(String(line))),
      ]);
    }
    expect(seen).toEqual(
      ["app", "mcp"].map((role) => [
        role,
        503,
        "no-store",
        "",
        [{ event: "unexpected_error", where: "http", class: "Error" }],
      ]),
    );
  } finally {
    json.mockRestore();
    read.mockRestore();
    errors.mockRestore();
    infos.mockRestore();
  }
});

test("only a body read the client broke off is the client's 400: any other failed read, and a failure of the size bound itself, still answers 503 and logs", async () => {
  const app = appFor({});
  const failing = (error: unknown) => {
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(error);
        else controller.enqueue(new TextEncoder().encode("a=1"));
        sent = true;
      },
    });
  };
  // Over the bound, with a cancel that rejects: still answers 413 cleanly.
  const overWithFailingCancel = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(200_000));
      },
      cancel() {
        return Promise.reject(new Error("Fixture"));
      },
    });
  // A failure inside the size-bound loop itself (outside reader.read()).
  const failingSizeBound = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const bad = new Uint8Array(1);
        Object.defineProperty(bad, "byteLength", {
          get() {
            throw new Error("Fixture");
          },
        });
        controller.enqueue(bad);
      },
    });
  const post = (body: ReadableStream<Uint8Array>) =>
    app(
      new Request(appOrigin + "/logout", {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        duplex: "half",
      } as RequestInit),
    );
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The client's: what Node gives a request stream whose client hung up.
    expect(
      (
        await post(
          failing(Object.assign(new Error("aborted"), { code: "ECONNRESET" })),
        )
      ).status,
    ).toBe(400);
    expect(errors.mock.calls).toEqual([]);
    // Over the bound with a rejecting cancel still answers 413 with security headers and logs nothing.
    const overReply = await post(overWithFailingCancel());
    expect(overReply.status).toBe(413);
    expect(overReply.headers.get("Cache-Control")).toBe("no-store");
    expect(overReply.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(errors.mock.calls).toEqual([]);
    // Milton's: memory pressure in the read, a bug in the stream code, an
    // error with another code, and a failure inside the bound.
    const own: [ReadableStream<Uint8Array>, object][] = [
      [
        failing(new RangeError("Array buffer allocation failed")),
        { class: "RangeError" },
      ],
      [failing(new TypeError("Fixture")), { class: "TypeError" }],
      [
        failing(
          Object.assign(new Error("Fixture"), {
            code: "ERR_INTERNAL_ASSERTION",
          }),
        ),
        { class: "Error", code: "ERR_INTERNAL_ASSERTION" },
      ],
      [failingSizeBound(), { class: "Error" }],
    ];
    for (const [body, logged] of own) {
      errors.mockClear();
      expect((await post(body)).status).toBe(503);
      expect(
        errors.mock.calls.map(([line]) => JSON.parse(String(line))),
      ).toEqual([{ event: "unexpected_error", where: "http", ...logged }]);
    }
    // Direct unit checks on boundRequest: both 413 paths set no-store +
    // no-referrer, release the stream lock, and ignore rejected cancel().
    const { boundRequest } = await import("../src/http");
    const byHeader = await boundRequest(
      new Request(appOrigin + "/logout", {
        method: "POST",
        headers: { "Content-Length": "100" },
        body: "a",
      }),
      10,
    );
    expect(byHeader).toBeInstanceOf(Response);
    const headerRes = byHeader as Response;
    expect(headerRes.status).toBe(413);
    expect(headerRes.headers.get("Cache-Control")).toBe("no-store");
    expect(headerRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(await headerRes.json()).toEqual({ error: "request_too_large" });

    for (const rejectCancel of [false, true]) {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(8));
        },
        cancel() {
          if (rejectCancel) return Promise.reject(new Error("cancel failed"));
        },
      });
      const req = new Request(appOrigin + "/logout", {
        method: "POST",
        body: stream,
        duplex: "half",
      } as RequestInit);
      const bounded = await boundRequest(req, 10);
      expect(bounded).toBeInstanceOf(Response);
      const res = bounded as Response;
      expect(res.status).toBe(413);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(await res.json()).toEqual({ error: "request_too_large" });
      expect(req.body!.locked).toBe(false);
    }

    // Lock is also released on ECONNRESET and on unexpected read throws.
    for (const err of [
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      new TypeError("boom"),
    ]) {
      const req = new Request(appOrigin + "/logout", {
        method: "POST",
        body: failing(err),
        duplex: "half",
      } as RequestInit);
      if ((err as { code?: string }).code === "ECONNRESET") {
        const res = await boundRequest(req);
        expect(res).toBeInstanceOf(Response);
        expect((res as Response).status).toBe(400);
      } else {
        await expect(boundRequest(req)).rejects.toBe(err);
      }
      expect(req.body!.locked).toBe(false);
    }
  } finally {
    errors.mockRestore();
  }
});

test("an unrecognized database failure logs its class and code once, never its message", async () => {
  const { databaseFailure } = await import("../src/store/database");
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = databaseFailure(
      Object.assign(new TypeError("postgres://user:pw@db.private.example"), {
        code: "57P01",
      }),
    );
    expect(failure.code).toBe("store_unavailable");
    // Already typed: no second line.
    databaseFailure(failure);
    // A mapped trigger refusal is an answer, not a failure.
    databaseFailure({ code: "P0001", message: "save_receipt_is_immutable" });
    expect(logged).toHaveBeenCalledTimes(1);
    const line = String(logged.mock.calls[0]![0]);
    expect(JSON.parse(line)).toEqual({
      event: "unexpected_error",
      where: "store",
      class: "TypeError",
      code: "57P01",
    });
    expect(line).not.toContain("private.example");
  } finally {
    logged.mockRestore();
  }
});

test("OIDC callback is correlated once, checks native proof on every use, and classifies real library outages", async () => {
  const local = await pageFixture("oidc-person");
  const protocol = await protocolFixture(local.config);
  let slowUserInfo = false;
  let rotatedSecret = false;
  const config = {
    ...local.config,
    authFetch: (async (input, init) => {
      if (slowUserInfo && String(input).endsWith("/oauth2/userinfo"))
        await Bun.sleep(50);
      if (rotatedSecret && String(input).endsWith("/oauth2/token"))
        return Response.json(
          {
            error: "invalid_client",
            error_description: "Fictional rejected client fixture-secret-text",
          },
          { status: 401 },
        );
      return protocol.transport(input, init);
    }) satisfies typeof protocol.transport,
  };
  const app = appFor(config);
  const jar = new Map<string, string>();
  const send = browser(app, jar);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const start = async () => {
    const login = await send("/login");
    expect(login.status).toBe(303);
    const authorize = new URL(login.headers.get("Location")!);
    expect(authorize.origin).toBe(new URL(issuer).origin);
    expect(authorize.searchParams.get("scope")).toBe("openid profile email");
    expect(authorize.searchParams.has("resource")).toBe(false);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    protocol.state.nonce = authorize.searchParams.get("nonce")!;
    protocol.state.challenge = authorize.searchParams.get("code_challenge")!;
    return (
      "/auth/callback?code=fictional&state=" +
      authorize.searchParams.get("state")
    );
  };
  try {
    // A callback completes only in the browser that started it, and only
    // while its flow is unexpired.
    const other = browser(app, new Map());
    await other("/login");
    expect((await other(await start())).status).toBe(401);
    const late = await start();
    await local.db.query(sql`UPDATE milton_app.flow SET expires_at=now()`);
    expect((await send(late)).status).toBe(401);
    let callback = await start();
    const signedIn = await send(callback);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("Cache-Control")).toBe("no-store");
    // The native access token proves the sign-in and is never stored: no field
    // of the fixture's session or the new one holds it.
    const stored = await local.db.query<{ row: string }>(
      sql`SELECT row_to_json(s)::text AS row FROM milton_app.session s`,
    );
    expect(stored).toHaveLength(2);
    expect(stored.filter((s) => s.row.includes("fictional-opaque"))).toEqual(
      [],
    );
    expect((await send("/tps-report")).status).toBe(403); // verified identity has not been admitted in this protocol unit fixture
    await resolveIdentityAccount(config, {
      provider: issuer,
      subject: "oidc-person",
    });
    expect((await send("/tps-report")).status).toBe(200);
    expect((await send("/auth/logged-out")).status).toBe(303);
    expect((await send("/tps-report")).status).toBe(200);
    expect((await send(callback)).status).toBe(401);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET active=false`,
    );
    expect((await send("/tps-report")).status).toBe(403);
    callback = await start();
    expect((await send(callback)).status).toBe(401); // delayed callback after fence
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET active=true`,
    );
    // An app session past its expiry signs nothing in, whatever the cookie.
    await local.db.query(
      sql`UPDATE milton_app.session SET expires_at=created_at`,
    );
    expect((await send("/tps-report")).status).toBe(403);
    await local.db.query(
      sql`UPDATE milton_app.session SET expires_at=created_at+interval '1 hour'`,
    );
    expect((await send("/tps-report")).status).toBe(200);
    for (const fault of ["/oauth2/token", "/oauth2/userinfo", "network"]) {
      callback = await start();
      protocol.state.down = fault;
      expect((await send(callback)).status).toBe(503);
      expect((await send(callback)).status).toBe(401);
      protocol.state.down = "";
    }
    // A one-sided secret rotation refuses every sign-in: logged once per attempt,
    // class and code only. A person declining at the auth service is not logged.
    logged.mockClear();
    callback = await start();
    rotatedSecret = true;
    expect((await send(callback)).status).toBe(401);
    rotatedSecret = false;
    callback = (await start()).replace("code=fictional", "error=access_denied");
    expect((await send(callback)).status).toBe(401);
    const lines = logged.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([
      '{"event":"unexpected_error","where":"oidc","class":"ResponseBodyError","code":"OAUTH_RESPONSE_BODY_ERROR"}',
    ]);
    for (const secret of [
      config.oidc.clientSecret,
      "fixture-secret-text",
      "invalid_client",
      "fictional",
    ])
      expect(lines.join()).not.toContain(secret);
    callback = await start();
    await local.db.query(
      sql`UPDATE milton_app.flow SET verifier='corrupted-verifier'`,
    );
    expect((await send(callback)).status).toBe(401);
    for (const fault of [
      "wrongNonce",
      "wrongSubject",
      "wrongIssuer",
      "wrongAudience",
      "wrongSid",
      "unverified",
      "refresh",
    ] as const) {
      callback = await start();
      protocol.state[fault] = true;
      expect((await send(callback)).status).toBe(401);
      protocol.state[fault] = false;
    }
    // UserInfo and introspection run together; when both fail, the slower
    // UserInfo refusal is reported, as when they ran one after the other.
    callback = await start();
    slowUserInfo = protocol.state.wrongSubject = true;
    protocol.state.down = "/oauth2/introspect";
    expect((await send(callback)).status).toBe(401);
    slowUserInfo = protocol.state.wrongSubject = false;
    protocol.state.down = "";
    callback = await start();
    protocol.state.sid = "";
    expect((await send(callback)).status).toBe(401);
    protocol.state.sid = "sid";
    callback = await start();
    expect((await send(callback)).status).toBe(303);
    await send("/tps-report");
    expect(
      (await send("/logout", {}, { Origin: "https://foreign.example" })).status,
    ).toBe(403);
    const logout = await send("/logout", {});
    expect(logout.status).toBe(200);
    expect(logout.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self'",
    );
    const destination = new URL(
      /content="0;url=([^"]+)"/
        .exec(await logout.text())![1]!
        .replaceAll("&amp;", "&"),
    );
    expect(destination.pathname).toBe("/api/auth/oauth2/end-session");
    expect([...destination.searchParams.keys()].sort()).toEqual([
      "client_id",
      "post_logout_redirect_uri",
    ]);
    expect(destination.searchParams.get("post_logout_redirect_uri")).toBe(
      appOrigin + "/auth/logged-out",
    );
    expect((await send("/tps-report")).status).toBe(403);
    // "Switch account" ends the session the same way and carries one fixed
    // logout state back; only that exact value turns into a fresh sign-in.
    callback = await start();
    expect((await send(callback)).status).toBe(303);
    await send("/tps-report");
    const switched = new URL(
      /content="0;url=([^"]+)"/
        .exec(await (await send("/logout", { next: "login" })).text())![1]!
        .replaceAll("&amp;", "&"),
    );
    expect(switched.pathname).toBe("/api/auth/oauth2/end-session");
    expect(switched.searchParams.get("post_logout_redirect_uri")).toBe(
      appOrigin + "/auth/logged-out",
    );
    const state = switched.searchParams.get("state");
    expect((await send("/tps-report")).status).toBe(403);
    const back = await send("/auth/logged-out?state=" + state);
    expect(back.status).toBe(303);
    expect(back.headers.get("Location")).toBe(appOrigin + "/login?fresh=1");
    for (const forged of [
      "state=login",
      "state=" + encodeURIComponent("https://foreign.example/"),
      `state=${state}&state=${state}`,
    ]) {
      const signedOut = await send("/auth/logged-out?" + forged);
      expect(signedOut.status).toBe(200);
      expect(await signedOut.text()).toContain("Signed out");
    }
  } finally {
    logged.mockRestore();
    await local.dispose();
  }
}, 30000);

test("GET /login starts at most 30 sign-ins a minute per network: the 31st gets 429 and writes nothing, another network is unaffected, and a minute later the first starts again", async () => {
  const local = await pageFixture("oidc-person");
  const protocol = await protocolFixture(local.config);
  const send = browser(
    appFor({ ...local.config, authFetch: protocol.transport }),
  );
  const from = (client: string) => ({
    "X-Forwarded-For": `${client}, 203.0.113.1`,
  });
  const flows = async () =>
    (
      await local.db.query<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM milton_app.flow`,
      )
    )[0]!.n;
  const start = Date.now();
  try {
    for (let n = 1; n <= 30; n++) {
      expect(
        (await send("/login", undefined, from("198.51.100.7"))).status,
      ).toBe(303);
      expect(await flows()).toBe(n);
    }
    const refused = await send("/login", undefined, from("198.51.100.7"));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await refused.text()).toContain(
      "Too many attempts. Wait a minute and try again.",
    );
    expect(await flows()).toBe(30);
    expect((await send("/login", undefined, from("198.51.100.8"))).status).toBe(
      303,
    );
    expect(await flows()).toBe(31);
    setSystemTime(new Date(start + 60_000));
    expect((await send("/login", undefined, from("198.51.100.7"))).status).toBe(
      303,
    );
    expect(await flows()).toBe(32);
  } finally {
    setSystemTime();
    await local.dispose();
  }
});

test("authenticated admission requires verified provider IDs, converges and preserves trial eligibility without merging ownership", async () => {
  const local = await pageFixture();
  await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
  const admit = authAdmission(local.config);
  const payload = {
    issuer,
    subject: "first",
    continuation: "a".repeat(64),
    verifiedEmail: "first@example.invalid",
    verifiedIdentities: [{ provider: "google", subject: "stable-social" }],
  };
  const post = (body: unknown, secret = local.config.admissionSecret) =>
    admit(
      new Request(appOrigin + "/internal/auth/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  try {
    for (const body of [
      { ...payload, issuer: "https://other.example/api/auth" },
      { ...payload, verifiedIdentities: undefined },
      { ...payload, verifiedIdentities: [{ provider: "google", subject: "" }] },
      { ...payload, unexpected: true },
      // Sent escaped, as JSON.stringify sends them: a lone surrogate or a NUL.
      { ...payload, subject: "first\ud800" },
      { ...payload, subject: "first\0" },
      {
        ...payload,
        verifiedIdentities: [{ provider: "google", subject: "stable\udc00" }],
      },
    ])
      expect((await post(body)).status).toBe(400);
    expect((await post(payload, "incorrect")).status).toBe(401);
    // A body that is not UTF-8 is invalid, never read with replacement characters.
    const [head, tail] = JSON.stringify({ ...payload, subject: "?" }).split(
      "?",
    );
    const text = new TextEncoder();
    const notUtf8 = await admit(
      new Request(appOrigin + "/internal/auth/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + local.config.admissionSecret,
          "Content-Type": "application/json",
        },
        body: new Uint8Array([
          ...text.encode(head),
          0x66,
          0xff,
          ...text.encode(tail),
        ]),
      }),
    );
    expect(notUtf8.status).toBe(400);
    expect((await local.db.query(sql`SELECT 1 FROM users`)).length).toBe(0);
    expect((await post(payload)).status).toBe(204);
    expect((await post(payload)).status).toBe(204);
    const first = (
      await lookupIdentityAccount(local.config, {
        provider: issuer,
        subject: "first",
      })
    ).userId;
    // The first claimant of its fingerprints gets its trial.
    expect(
      await local.db.query(
        sql`SELECT subscription_status FROM trial_accounts WHERE user_id=${first}`,
      ),
    ).toEqual([{ subscription_status: null }]);
    expect(
      (
        await post({
          ...payload,
          subject: "second",
          verifiedEmail: "changed@example.invalid",
        })
      ).status,
    ).toBe(204);
    const second = (
      await lookupIdentityAccount(local.config, {
        provider: issuer,
        subject: "second",
      })
    ).userId;
    expect(second).not.toBe(first);
    expect(
      (
        await local.db.query<{ subscription_status: string }>(
          sql`SELECT subscription_status FROM trial_accounts WHERE user_id=${second}`,
        )
      )[0]?.subscription_status,
    ).toBe("canceled");
    await local.db.query(sql`DELETE FROM users WHERE id=${first}`);
    expect(
      (
        await post({
          ...payload,
          subject: "recreated",
          verifiedEmail: "again@example.invalid",
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await local.db.query<{ subscription_status: string }>(
          sql`SELECT t.subscription_status FROM trial_accounts t JOIN identities i ON i.user_id=t.user_id WHERE i.subject='recreated'`,
        )
      )[0]?.subscription_status,
    ).toBe("canceled");
    const fingerprintRows = await local.db.query(
      sql`SELECT * FROM milton_app.trial_fingerprint`,
    );
    expect(JSON.stringify(fingerprintRows)).not.toContain("stable-social");
    expect(JSON.stringify(fingerprintRows)).not.toContain("example.invalid");
  } finally {
    await local.dispose();
  }
}, 30000);

test("checkout's live read never lands over a newer write, an empty one included: one conflict reads again, a second answers 503", async () => {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { send, local } = fixture;
  const status = async () =>
    (
      await local.db.query<{ status: string }>(
        sql`SELECT subscription_status AS status FROM trial_accounts`,
      )
    )[0]?.status;
  try {
    await send("/");
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,subscription_status) SELECT id,clock_timestamp(),'cus_fixture','canceled' FROM users`,
    );
    // While each read is out, another writer stores a newer state, advancing
    // the revision as every Stripe-state writer does, and the read answers what
    // Stripe had before it.
    const newer = (status: string) =>
      local.db.query(
        sql`UPDATE trial_accounts SET subscription_status=${status},stripe_revision=stripe_revision+1`,
      );
    let conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      await newer("past_due");
      stripe.subscriptions = [stripeSubscription("active")];
    };
    stripe.subscriptions = [stripeSubscription("trialing")];
    // The first read is stale; the second sees active and goes to the portal.
    const healed = await send("/billing/checkout", {});
    expect(healed.status).toBe(200);
    expect(await healed.text()).toContain("billing.stripe.com");
    expect(await status()).toBe("active");
    expect(
      stripe.calls.filter(({ call }) => String(call).startsWith("GET")),
    ).toHaveLength(2);
    // Two conflicts in a row: 503, nothing sold, and the newer write stands.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    conflicts = 2;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      await newer(conflicts ? "paused" : "past_due");
    };
    stripe.subscriptions = [stripeSubscription("trialing")];
    stripe.calls.length = 0;
    expect((await send("/billing/checkout", {})).status).toBe(503);
    expect(await status()).toBe("past_due");
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    ]);
    // An empty read is checked too: the stored state goes canceled to active
    // while a read that finds nothing managed is out. It must not sell a second
    // subscription: it reads again, finds active and goes to the portal.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      await newer("active");
      stripe.subscriptions = [stripeSubscription("active")];
    };
    stripe.subscriptions = [stripeSubscription("canceled")];
    stripe.calls.length = 0;
    const empty = await send("/billing/checkout", {});
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain("billing.stripe.com");
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "POST /v1/customers/cus_fixture",
      "POST /v1/billing_portal/sessions",
    ]);
    expect(await status()).toBe("active");
    // A click racing a webhook: Stripe ended the stored trial, and while the
    // click's read is out a webhook stores the payment that just landed. The
    // stale read never lands; the click reads again and goes to the portal.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing'`,
    );
    const paid = stripeSubscription("active");
    const paidState = {
      id: paid.id,
      status: paid.status,
      trialEnd: paid.trial_end,
      periodStart: paid.items.data[0]!.current_period_start,
      periodEnd: paid.items.data[0]!.current_period_end,
    };
    const webhook = (id: string, read: () => Promise<typeof paidState>) =>
      applyStripeEvent(
        local.env,
        { id, type: "invoice.paid", payloadSha256: "0".repeat(64) },
        "cus_fixture",
        read,
      );
    conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      stripe.subscriptions = [paid];
      await webhook("evt_paid", async () => paidState);
    };
    stripe.subscriptions = [stripeSubscription("canceled")];
    stripe.calls.length = 0;
    const raced = await send("/billing/checkout", {});
    expect(await raced.text()).toContain("billing.stripe.com");
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "POST /v1/customers/cus_fixture",
      "POST /v1/billing_portal/sessions",
    ]);
    expect(await status()).toBe("active");
    // Checked before the two clicks below, whose transactions would count
    // against each other's calls.
    expect(stripe.inTransaction).toEqual([]);
    // Two clicks at once on a trial Stripe has ended: the row ends canceled,
    // and each click opens one Checkout session, as two clicks on a stored
    // canceled status already do. Nothing else is created.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing'`,
    );
    stripe.onList = async () => {};
    stripe.subscriptions = [stripeSubscription("canceled")];
    stripe.calls.length = 0;
    for (const response of await Promise.all([
      send("/billing/checkout", {}),
      send("/billing/checkout", {}),
    ]))
      expect(await response.text()).toContain("checkout.stripe.com");
    expect(await status()).toBe("canceled");
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => call.startsWith("POST"))
        .toSorted(),
    ).toEqual([
      "POST /v1/checkout/sessions",
      "POST /v1/checkout/sessions",
      "POST /v1/customers/cus_fixture",
      "POST /v1/customers/cus_fixture",
    ]);
    // Three overlapping clicks while Stripe agrees with the row: Stripe answers
    // a list only once every click still running is waiting on one, so each
    // read overlaps the others. A read the row already holds writes nothing,
    // so none conflicts and all three reach the portal.
    const revision = async () =>
      (
        await local.db.query<{ revision: string }>(
          sql`SELECT stripe_revision::text AS revision FROM trial_accounts`,
        )
      )[0]!.revision;
    stripe.subscriptions = [paid];
    expect(await (await send("/billing/checkout", {})).text()).toContain(
      "billing.stripe.com",
    );
    const agreed = await revision();
    // Three clicks at once; each list answers when every click still running
    // is waiting on one.
    const overlapping = async () => {
      let running = 3;
      const waiting: (() => void)[] = [];
      const answer = () => {
        if (waiting.length >= running) for (const go of waiting.splice(0)) go();
      };
      stripe.onList = () =>
        new Promise<void>((go) => {
          waiting.push(go);
          answer();
        });
      const three = await Promise.all(
        [1, 2, 3].map(() =>
          send("/billing/checkout", {}).finally(() => {
            running--;
            answer();
          }),
        ),
      );
      stripe.onList = async () => {};
      return Promise.all(
        three.map(async (response) => ({
          status: response.status,
          text: await response.text(),
        })),
      );
    };
    for (const { status, text } of await overlapping()) {
      expect(status).toBe(200);
      expect(text).toContain("billing.stripe.com");
    }
    expect(await revision()).toBe(agreed);
    // A webhook whose read is out while a click finds Stripe agreeing with the
    // row: the click writes nothing, so the webhook lands on its first read.
    let reads = 0;
    let during: Response | undefined;
    expect(
      await webhook("evt_duringClick", async () => {
        if (reads++ === 0) during = await send("/billing/checkout", {});
        return paidState;
      }),
    ).toEqual({ recorded: true });
    expect(reads).toBe(1);
    expect(await during!.text()).toContain("billing.stripe.com");
    // An agreeing read stands even when the revision moved under it: a webhook
    // rewrites the same state while the click's read is out, and the click
    // reads once.
    conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- > 0)
        await webhook("evt_sameAgain", async () => paidState);
    };
    stripe.calls.length = 0;
    expect(await (await send("/billing/checkout", {})).text()).toContain(
      "billing.stripe.com",
    );
    expect(
      stripe.calls.filter(({ call }) => String(call).startsWith("GET")),
    ).toHaveLength(1);
    stripe.onList = async () => {};
    // Three clicks at once on a stored canceled row Stripe lists nothing for:
    // canceled is held too, so all three reach Checkout, nothing written.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled',stripe_revision=stripe_revision+1`,
    );
    stripe.subscriptions = [];
    const canceled = await revision();
    for (const { status, text } of await overlapping()) {
      expect(status).toBe(200);
      expect(text).toContain("checkout.stripe.com");
    }
    expect(await revision()).toBe(canceled);
    // A stored subscription the portal manages, and a failure that is not
    // Stripe's: two conflicts, or a database error, are answered as errors,
    // never by the portal.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='active',stripe_revision=stripe_revision+1`,
    );
    stripe.subscriptions = [paid];
    conflicts = 2;
    stripe.onList = async () => {
      if (conflicts-- > 0) await newer("past_due");
    };
    stripe.calls.length = 0;
    expect((await send("/billing/checkout", {})).status).toBe(503);
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    ]);
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='active'`,
    );
    stripe.onList = () =>
      local.pg
        .exec(
          `ALTER TABLE trial_accounts RENAME COLUMN stripe_revision TO hidden_revision`,
        )
        .then(() => {});
    stripe.calls.length = 0;
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const broken = await send("/billing/checkout", {});
    quiet.mockRestore();
    stripe.onList = async () => {};
    await local.pg.exec(
      `ALTER TABLE trial_accounts RENAME COLUMN hidden_revision TO stripe_revision`,
    );
    expect(broken.status).toBe(503);
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    ]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("checkout reads Stripe before trusting a stored subscription, stores what it found and decides from it; a failed read changes nothing", async () => {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { send, local } = fixture;
  const listCall =
    "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100";
  const emailCall = "POST /v1/customers/cus_fixture";
  const portalUrl = "https://billing.stripe.com/p/session/test_fixture";
  const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_fixture";
  const row = async () =>
    (
      await local.db.query<Record<string, string>>(
        sql`SELECT subscription_status AS status,stripe_subscription_id AS subscription,
          stripe_revision::text AS revision,trial_end::text AS trial_end,
          current_period_start::text AS period_start,
          current_period_end::text AS period_end FROM trial_accounts`,
      )
    )[0]!;
  // One click: its status, where it leaves for, its page and every Stripe call.
  const click = async () => {
    stripe.calls.length = 0;
    const response = await send("/billing/checkout", {});
    const html = await response.text();
    return {
      status: response.status,
      to: html.match(/content="0;url=([^"]+)"/)?.[1],
      html,
      calls: stripe.calls.map(({ call }) => call),
    };
  };
  // A list read that fails as Stripe can: a 5xx, unreachable, or slower than
  // the 5 s timeout. Every other call answers as usual.
  const answer = billing.fetch;
  let failure: string | undefined;
  billing.fetch = async (url: string, init: RequestInit) => {
    const answered = await answer(url, init);
    if (!failure || !url.includes("/v1/subscriptions")) return answered;
    if (failure === "5xx") return Response.json({}, { status: 502 });
    if (failure === "unreachable") throw new TypeError("fetch failed");
    return new Promise<Response>((_, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
    );
  };
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await send("/");
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "account",
    });
    const access = async () => (await trialStatus(local.db, userId)).status;
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    // What the last webhook left before webhooks stopped arriving: a trial
    // that ended 40 days ago and still reads as a trial.
    await local.db
      .query(sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,stripe_subscription_id,subscription_status,trial_end,current_period_start,current_period_end)
      VALUES (${userId},clock_timestamp()-interval '70 days','cus_fixture','sub_fixture','trialing',
        clock_timestamp()-interval '40 days',clock_timestamp()-interval '70 days',clock_timestamp()-interval '40 days')`);
    expect(await access()).toBe("trial");
    // Stripe canceled it when the trial ended with no card: the person reaches
    // Checkout, and the row learns it.
    stripe.subscriptions = [stripeSubscription("canceled")];
    expect(await click()).toMatchObject({
      status: 200,
      to: checkoutUrl,
      calls: [listCall, emailCall, "POST /v1/checkout/sessions"],
    });
    expect((await row()).status).toBe("canceled");
    expect(await access()).toBe("expired");
    // A trial Stripe says was paid: the portal, and the row reads active.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing'`,
    );
    stripe.subscriptions = [stripeSubscription("active")];
    expect(await click()).toMatchObject({
      status: 200,
      to: portalUrl,
      calls: [listCall, emailCall, "POST /v1/billing_portal/sessions"],
    });
    expect((await row()).status).toBe("active");
    expect(await access()).toBe("paid");
    // A past_due past its grace that was in fact paid: access comes back, it
    // goes to the portal to manage the subscription it has, and nothing is
    // created.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='past_due',current_period_start=clock_timestamp()-interval '10 days'`,
    );
    expect(await access()).toBe("expired");
    expect(await click()).toMatchObject({
      status: 200,
      to: portalUrl,
      calls: [listCall, emailCall, "POST /v1/billing_portal/sessions"],
    });
    expect((await row()).status).toBe("active");
    expect(await access()).toBe("paid");
    // Stored and Stripe agree: one extra read, and nothing written, the
    // revision included.
    const before = await row();
    expect(await click()).toMatchObject({
      status: 200,
      to: portalUrl,
      calls: [listCall, emailCall, "POST /v1/billing_portal/sessions"],
    });
    expect(await row()).toEqual(before);
    // A read that differs from the row in one column alone is written; read
    // again, it agrees and writes nothing. The row holds a read only when every
    // column matches, a trial end missing on both sides included.
    type Sub = Omit<ReturnType<typeof stripeSubscription>, "trial_end"> & {
      trial_end: number | null;
    };
    let current = stripe.subscriptions[0] as Sub;
    const period = (change: Partial<Sub["items"]["data"][number]>) => ({
      ...current,
      items: { data: [{ ...current.items.data[0]!, ...change }] },
    });
    for (const [column, change] of [
      ["subscription", () => ({ ...current, id: "sub_fixtureRenewed" })],
      [
        "trial_end",
        () => ({ ...current, trial_end: current.trial_end! + 86400 }),
      ],
      [
        "period_start",
        () =>
          period({
            current_period_start:
              current.items.data[0]!.current_period_start + 1,
          }),
      ],
      [
        "period_end",
        () =>
          period({
            current_period_end: current.items.data[0]!.current_period_end + 1,
          }),
      ],
      ["trial_end", () => ({ ...current, trial_end: null })],
    ] as const) {
      const stored = await row();
      current = change();
      stripe.subscriptions = [current];
      expect(await click()).toMatchObject({ status: 200, to: portalUrl });
      const written = await row();
      expect([
        column,
        written[column] === stored[column],
        written.revision,
      ]).toEqual([column, false, String(Number(stored.revision) + 1)]);
      expect(await click()).toMatchObject({ status: 200, to: portalUrl });
      expect(await row()).toEqual(written);
    }
    // Stripe lists nothing for a customer whose subscription is stored: as
    // with the webhook, the row reads canceled and the person reaches Checkout.
    const last = await row();
    stripe.subscriptions = [];
    expect(await click()).toMatchObject({
      status: 200,
      to: checkoutUrl,
      calls: [listCall, emailCall, "POST /v1/checkout/sessions"],
    });
    expect(await row()).toMatchObject({
      status: "canceled",
      subscription: last.subscription,
    });
    expect(await access()).toBe("expired");
    // A failed read changes neither the stored state nor access. A stored
    // subscription the portal manages goes there, as before this read, since
    // the portal never sells a second one: a paying person is never locked
    // out by it. Anything else answers today's 503, and nothing is sold.
    const failures = [
      ...["trialing", "active", "past_due", "canceled"].flatMap((status) => [
        [status, "5xx"],
        [status, "unreachable"],
      ]),
      ["past_due", "slow"],
    ];
    for (const [status, how] of failures) {
      await local.db.query(
        sql`UPDATE trial_accounts SET subscription_status=${status},current_period_start=clock_timestamp()-interval '1 day'`,
      );
      const stored = await row();
      const had = await access();
      failure = how;
      const failed = await click();
      failure = undefined;
      expect([status, how, failed.status, failed.to, failed.calls]).toEqual(
        status === "canceled"
          ? [status, how, 503, undefined, [listCall]]
          : [
              status,
              how,
              200,
              portalUrl,
              [listCall, emailCall, "POST /v1/billing_portal/sessions"],
            ],
      );
      if (status === "canceled")
        expect(failed.html).toContain(
          "Billing is unavailable right now. Nothing was charged. Try again.",
        );
      expect(await row()).toEqual(stored);
      expect(await access()).toBe(had);
    }
    // Logged either way, so a read that keeps failing stays visible.
    const reasonFor = (how: string | undefined) =>
      how === "5xx"
        ? "stripe_http_502"
        : how === "unreachable"
          ? "stripe_network"
          : "stripe_timeout";
    expect(quiet.mock.calls.map(([line]) => String(line))).toEqual(
      failures.map(([, how]) =>
        JSON.stringify({
          event: "unexpected_error",
          where: "billing",
          reason: reasonFor(how),
          class: "AuthError",
          code: "billing_unavailable",
        }),
      ),
    );
    // A test account is refused before any Stripe call, whatever it holds.
    await local.db.query(
      sql`UPDATE users SET test_account=true WHERE id=${userId}`,
    );
    expect(await click()).toMatchObject({ status: 409, calls: [] });
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("unexpected failures in lifecycle, admission and OIDC log once without leaking or double-logging", async () => {
  const local = await pageFixture("log-person");
  const protocol = await protocolFixture(local.config);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const lines = () =>
    logged.mock.calls.map(([line]) => JSON.parse(String(line)));
  const pgTerminating = () =>
    Object.assign(new Error("terminating"), { code: "57P01" });
  const pgDownDb = {
    ...local.db,
    query: async () => {
      throw pgTerminating();
    },
    transaction: async () => {
      throw pgTerminating();
    },
    withConnection: async () => {
      throw pgTerminating();
    },
  };
  const store57P01 = {
    event: "unexpected_error",
    where: "store",
    class: "Error",
    code: "57P01",
  };
  const sessionUser = {
    id: "log-person",
    subject: "log-person",
    sid: "sid",
    binding: "binding",
    incarnation: "f:1",
    generation: "f:2",
    email: "fixture@example.invalid",
  };
  try {
    // 1. lifecycle: raw PG outage logs ONCE under "store" (never double/triple logged).
    const downCycle = lifecycle({
      config: { ...local.config, storeDatabase: pgDownDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(downCycle.pending("disconnect")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([store57P01]);
    logged.mockClear();
    await expect(downCycle.pending("delete")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([store57P01]);

    // Invalid lifecycle rows log once under "lifecycle" (ZodError / lifecycle_row_invalid).
    const badRowDb = {
      ...local.db,
      async query<Row extends Record<string, unknown>>(): Promise<Row[]> {
        return [
          { operation_id: "not-a-uuid", progress: "bogus" },
        ] as unknown as Row[];
      },
    };
    const badCycle = lifecycle({
      config: { ...local.config, storeDatabase: badRowDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(badCycle.pending("disconnect")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([
      { event: "unexpected_error", where: "lifecycle", class: "ZodError" },
    ]);
    logged.mockClear();
    await expect(badCycle.pending("delete")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "lifecycle",
        reason: "lifecycle_row_invalid",
        class: "ZodError",
      },
    ]);

    // startOperation: PG outage logs once under "store"; saveEligibility key
    // mismatch logs once under "lifecycle" with reason eligibility_key_mismatch;
    // 403 fresh_sign_in_required stays unlogged.
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "log-person",
    });
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "log-person",
    });
    const opId = crypto.randomUUID();
    const startFailDb = {
      ...local.db,
      transaction: async <T>(
        _work: Parameters<typeof local.db.transaction<T>>[0],
      ): Promise<T> => {
        throw pgTerminating();
      },
    };
    const startFailCycle = lifecycle({
      config: { ...local.config, storeDatabase: startFailDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(startFailCycle.run("delete", opId)).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([store57P01]);

    // saveEligibility key mismatch inside startOperation logs lifecycle + eligibility_key_mismatch.
    const badKeyCycle = lifecycle({
      config: { ...local.config, trialFingerprintKey: "wrong-key" },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(badKeyCycle.run("delete", opId)).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "lifecycle",
        reason: "eligibility_key_mismatch",
        class: "AuthError",
        code: "auth_unavailable",
      },
    ]);

    // 403 AuthError (stale session) inside startOperation is not logged.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false WHERE subject='log-person'`,
    );
    logged.mockClear();
    await expect(badKeyCycle.run("delete", opId)).rejects.toMatchObject({
      code: "fresh_sign_in_required",
    });
    expect(lines()).toEqual([]);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true WHERE subject='log-person'`,
    );

    // Insert a pending operation, then verify advanceOperation failures:
    // (a) raw PG outage logs ONCE under "store" and skips the fallback findOperation query.
    const { hash } = await import("../src/auth-oidc");
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,client_id,kind,requester_hash)
        VALUES(${opId}::uuid,${issuer},${sessionUser.id},${sessionUser.incarnation},${userId},'','delete',${hash(local.token)})`,
    );
    let queries = 0;
    const flapDb = {
      ...local.db,
      query: async <R extends Record<string, unknown>>(
        s: Parameters<typeof local.db.query<R>>[0],
      ) => {
        if (++queries === 1) return local.db.query<R>(s);
        throw pgTerminating();
      },
    };
    const flapCycle = lifecycle({
      config: { ...local.config, storeDatabase: flapDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    const res = await flapCycle.run("delete", opId);
    expect(res.failed).toBe(true);
    expect(res.operation.operation_id).toBe(opId);
    expect(queries).toBe(2);
    expect(lines()).toEqual([store57P01]);

    // (b) non-store_unavailable failure (e.g., Stripe failure during delete)
    // logs once under "lifecycle" with attached Stripe reason and falls back cleanly.
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,subscription_status)
        VALUES(${userId},clock_timestamp(),'cus_fixture','active')`,
    );
    const { billing: badStripe } = fakeStripe();
    badStripe.fetch = async () =>
      Response.json(
        { error: { code: "resource_missing", message: "No such customer" } },
        { status: 404 },
      );
    const stripeCycle = lifecycle({
      config: { ...local.config, billing: badStripe },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    const stripeRes = await stripeCycle.run("delete", opId);
    expect(stripeRes.failed).toBe(true);
    expect(stripeRes.operation.progress).toBe("refused");
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "lifecycle",
        reason: "stripe_http_404_resource_missing",
        class: "AuthError",
        code: "billing_unavailable",
      },
    ]);

    // 2. admission: eligibility_key_mismatch logs reason; raw PG 57P01 logs
    // once under "store"; 4xx & ensureSubscription auth_unavailable do not double-log.
    const postAdmit = (cfg: typeof local.config, path: string, body: unknown) =>
      authAdmission(cfg)(
        new Request(appOrigin + path, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + cfg.admissionSecret,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
    const admitPayload = {
      issuer,
      subject: "admit-log",
      continuation: "b".repeat(64),
      verifiedEmail: "admit@example.invalid",
      verifiedIdentities: [],
    };
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, trialFingerprintKey: "wrong-key" },
          "/internal/auth/admit",
          admitPayload,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "admission",
        reason: "eligibility_key_mismatch",
        class: "Error",
      },
    ]);

    // preserve-eligibility: 4xx logs nothing; key mismatch logs admission with
    // reason; raw PG error inside tx logs once under "store".
    const preserveUnknown = {
      issuer,
      subject: "no-such-subject",
      sid: "sid",
      incarnation: "f:1",
      generation: "f:2",
    };
    logged.mockClear();
    expect(
      (
        await postAdmit(
          local.config,
          "/internal/auth/preserve-eligibility",
          preserveUnknown,
        )
      ).status,
    ).toBe(401);
    expect(lines()).toEqual([]);

    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "preserve-person",
    });
    await local.db.query(
      sql`INSERT INTO milton_guard.fixture_authority(subject) VALUES('preserve-person')`,
    );
    const preserveKnown = {
      issuer,
      subject: "preserve-person",
      sid: "sid",
      incarnation: "f:1",
      generation: "f:2",
    };
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, trialFingerprintKey: "wrong-key" },
          "/internal/auth/preserve-eligibility",
          preserveKnown,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "admission",
        reason: "eligibility_key_mismatch",
        class: "AuthError",
        code: "auth_unavailable",
      },
    ]);

    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, storeDatabase: startFailDb },
          "/internal/auth/preserve-eligibility",
          preserveKnown,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([store57P01]);

    // /internal/auth/admit: raw PG outage logs once under "store"; Stripe failure
    // inside ensureSubscription logs billing only (not admission).
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, storeDatabase: pgDownDb },
          "/internal/auth/admit",
          admitPayload,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([store57P01]);

    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    const { stripe, billing } = fakeStripe();
    stripe.down = true;
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, billing },
          "/internal/auth/admit",
          admitPayload,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "billing",
        reason: "stripe_http_500",
        class: "AuthError",
        code: "billing_unavailable",
      },
    ]);

    // 3. OIDC beginLogin: raw PG outage logs once under "store"; non-store_unavailable
    // failure logs once under "oidc".
    logged.mockClear();
    await expect(
      beginLogin({
        ...local.config,
        authFetch: protocol.transport,
        storeDatabase: pgDownDb,
      }),
    ).rejects.toMatchObject({ code: "auth_unavailable" });
    expect(lines()).toEqual([store57P01]);

    const configFailDb = {
      ...local.db,
      transaction: async <T>(): Promise<T> => {
        throw new StoreError("configuration", "fictional config fault", 503);
      },
    };
    logged.mockClear();
    await expect(
      beginLogin({
        ...local.config,
        authFetch: protocol.transport,
        storeDatabase: configFailDb,
      }),
    ).rejects.toMatchObject({ code: "auth_unavailable" });
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "oidc",
        class: "StoreError",
        code: "configuration",
      },
    ]);
  } finally {
    logged.mockRestore();
    await local.dispose();
  }
});

test("billing error pages link back to the TPS report except when the account is deleting or unavailable", async () => {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { local, send } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const backLink = '<p><a href="/">Back to your TPS report</a></p>';
  try {
    await send("/");
    // 409 trial_not_started and 409 subscription_not_found render the back link.
    const noTrial = await send("/billing/checkout", {});
    expect(noTrial.status).toBe(409);
    expect(await noTrial.text()).toContain(backLink);

    const noSub = await send("/billing/portal", {});
    expect(noSub.status).toBe(409);
    expect(await noSub.text()).toContain(backLink);

    // 503 billing_unavailable on checkout and portal renders the back link.
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,subscription_status)
        SELECT id,clock_timestamp(),'cus_fixture','canceled' FROM users`,
    );
    stripe.down = true;
    const checkoutDown = await send("/billing/checkout", {});
    expect(checkoutDown.status).toBe(503);
    expect(await checkoutDown.text()).toContain(backLink);

    const portalDown = await send("/billing/portal", {});
    expect(portalDown.status).toBe(503);
    expect(await portalDown.text()).toContain(backLink);
    stripe.down = false;

    // 409 account_deleting omits the back link on both routes.
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "account",
    });
    const { hash } = await import("../src/auth-oidc");
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,client_id,kind,progress,requester_hash)
        VALUES(${crypto.randomUUID()}::uuid,${issuer},'account','f:1',${userId},'','delete','refused',${hash(local.token)})`,
    );
    for (const path of ["/billing/checkout", "/billing/portal"]) {
      const deleting = await send(path, {});
      expect([path, deleting.status]).toEqual([path, 409]);
      const html = await deleting.text();
      expect(html).toContain("being deleted");
      expect(html).not.toContain(backLink);
    }

    // 403 account_unavailable also omits the back link.
    await local.db.query(
      sql`UPDATE users SET status='deleting' WHERE id=${userId}`,
    );
    const unavail = await send("/billing/checkout", {});
    expect(unavail.status).toBe(403);
    expect(await unavail.text()).not.toContain(backLink);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
});
