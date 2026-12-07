import { expect } from "bun:test";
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
import { createMiltonApp } from "../src/index";
import {
  lookupIdentityAccount,
  personStoreForCurrentRequest,
  resolveIdentityAccount,
} from "../src/store";
import { fixtureStore, memoSave, seedLegacy } from "./store-fixtures";
import { openTransactions } from "./local-store";
import type { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { RuntimeConfig } from "../src/config";
import { hash, randomToken } from "../src/auth-oidc";
import { localStore } from "./local-store";
import { fingerprintKeyCheck } from "../src/auth-admission";

export const appOrigin = "http://localhost:3001";
export const issuer = "https://auth.example/api/auth";
export const resource = appOrigin + "/mcp";
export const clientSettings = {
  oidc: {
    clientId: "app-fixture",
    clientSecret: "fictional-app-secret-32-characters",
  },
  admissionSecret: "fictional-admission-secret-32-characters",
  trialFingerprintKey: "fictional-trial-key-32-characters",
};

/** The app's own schema (`milton_app`) from its owner files, as every
 * production database has it: account creation reads its deletions. */
export async function appSchema(pg: PGlite) {
  await pg.exec(
    `CREATE ROLE milton_auth_runtime; CREATE ROLE milton_app_runtime; CREATE ROLE milton_mcp_runtime;`,
  );
  for (const file of [
    "005-app.up.sql",
    "012-session-token-nullable.up.sql",
    "013-drop-session-access-token.up.sql",
  ])
    await pg.exec(
      await Bun.file(new URL(`../migrations/${file}`, import.meta.url)).text(),
    );
}

/** Protocol unit fixture only. Native SQL/roles are exercised separately by the
 * explicit real-PostgreSQL rehearsal; these functions are not native evidence. */
export async function appStorage(pg: PGlite) {
  await appSchema(pg);
  // `fail` names one lifecycle function (begin_operation or cleanup_operation)
  // that raises for this subject, as a native outage would.
  await pg.exec(`CREATE SCHEMA milton_guard;
    CREATE TABLE milton_guard.fixture_authority(subject text PRIMARY KEY,active boolean DEFAULT true,fresh boolean DEFAULT true,fail text);
    CREATE TABLE milton_guard.fixture_connection(reference text PRIMARY KEY,subject text NOT NULL,client_id text NOT NULL,scopes jsonb NOT NULL DEFAULT '["milton:read"]',active boolean NOT NULL DEFAULT true);
    CREATE TABLE milton_guard.fixture_operation(operation_id text PRIMARY KEY,subject text NOT NULL,incarnation text NOT NULL,client_id text,kind text NOT NULL,progress text NOT NULL DEFAULT 'refused');
    CREATE FUNCTION milton_guard.app_status(text,text,text,text,text,text) RETURNS boolean LANGUAGE SQL AS $$ SELECT active AND NOT EXISTS(SELECT 1 FROM milton_guard.fixture_operation WHERE subject=$2 AND kind='delete') FROM milton_guard.fixture_authority WHERE subject=$2 $$;
    CREATE FUNCTION milton_guard.security_status(text,text,text,text) RETURNS jsonb LANGUAGE SQL AS $$ SELECT jsonb_build_object('fresh',fresh,'verified',true,'sessionId',$4,'verifiedEmail','fixture@example.invalid','verifiedIdentities','[]'::jsonb) FROM milton_guard.fixture_authority WHERE subject=$1 AND active AND NOT EXISTS(SELECT 1 FROM milton_guard.fixture_operation WHERE subject=$1 AND kind='delete') $$;
    CREATE FUNCTION milton_guard.list_connections(text,text,integer) RETURNS jsonb LANGUAGE SQL AS $$ SELECT coalesce(jsonb_agg(jsonb_build_object('reference',reference,'client_id',client_id,'scopes',scopes,'expires_at',now()+interval '1 day') ORDER BY reference),'[]'::jsonb) FROM (SELECT * FROM milton_guard.fixture_connection WHERE subject=$1 AND active ORDER BY reference LIMIT $3) c $$;
    CREATE FUNCTION milton_guard.connection_key_status(text,text,text) RETURNS boolean LANGUAGE SQL AS $$ SELECT coalesce((SELECT active FROM milton_guard.fixture_authority WHERE subject=$1),false) AND ($2,$3)=('f:1','f:2') $$;
    -- As native: a retry returns the original operation; a first call revokes the
    -- client's connections (every one for delete) and records the operation.
    CREATE FUNCTION milton_guard.begin_operation(text,text,text,text,text) RETURNS text LANGUAGE plpgsql AS $$
    DECLARE previous milton_guard.fixture_operation;
    BEGIN
     IF EXISTS(SELECT 1 FROM milton_guard.fixture_authority WHERE subject=$2 AND fail='begin_operation') THEN RAISE EXCEPTION 'fixture begin_operation outage'; END IF;
     IF $1 IS NULL OR length($1)<>36 OR $5 NOT IN ('disconnect','delete') OR ($5='disconnect' AND $4 IS NULL) THEN RAISE EXCEPTION 'invalid lifecycle operation'; END IF;
     SELECT * INTO previous FROM milton_guard.fixture_operation WHERE operation_id=$1;
     IF FOUND THEN
      IF (previous.subject,previous.incarnation,previous.client_id,previous.kind) IS DISTINCT FROM ($2,$3,$4,$5) THEN RAISE EXCEPTION 'misbound lifecycle retry'; END IF;
      RETURN $1;
     END IF;
     IF NOT EXISTS(SELECT 1 FROM milton_guard.fixture_authority WHERE subject=$2) OR $3<>'f:1' THEN RAISE EXCEPTION 'missing original identity'; END IF;
     UPDATE milton_guard.fixture_connection SET active=false WHERE subject=$2 AND ($5='delete' OR client_id=$4);
     INSERT INTO milton_guard.fixture_operation(operation_id,subject,incarnation,client_id,kind) VALUES($1,$2,$3,$4,$5);
     RETURN $1;
    END $$;
    -- Finishes in one bounded pass (native may answer 'tokens-cleaned' first).
    CREATE FUNCTION milton_guard.cleanup_operation(text,integer) RETURNS text LANGUAGE plpgsql AS $$
    DECLARE op milton_guard.fixture_operation;
    BEGIN
     IF $2 NOT BETWEEN 1 AND 16 THEN RAISE EXCEPTION 'bounded cleanup required'; END IF;
     SELECT * INTO STRICT op FROM milton_guard.fixture_operation WHERE operation_id=$1 FOR UPDATE;
     IF EXISTS(SELECT 1 FROM milton_guard.fixture_authority WHERE subject=op.subject AND fail='cleanup_operation') THEN RAISE EXCEPTION 'fixture cleanup_operation outage'; END IF;
     UPDATE milton_guard.fixture_operation SET progress='complete' WHERE operation_id=$1;
     RETURN 'complete';
    END $$;
  `);
}
export async function pageFixture(
  subject = "page-fixes",
  extra: Partial<RuntimeConfig> = {},
) {
  const local = await localStore();
  await appStorage(local.pg);
  await local.db.query(
    sql`INSERT INTO milton_app.eligibility_policy(singleton,key_check) VALUES(true,${fingerprintKeyCheck(clientSettings.trialFingerprintKey)})`,
  );
  await local.db.query(
    sql`INSERT INTO milton_guard.fixture_authority(subject) VALUES(${subject})`,
  );
  const token = randomToken();
  await local.db.query(
    sql`INSERT INTO milton_app.session(token_hash,issuer,subject,sid,binding,incarnation,generation,email,expires_at) VALUES(${hash(token)},${issuer},${subject},'sid','binding','f:1','f:2','fixture@example.invalid',now()+interval '1 hour')`,
  );
  return {
    ...local,
    token,
    config: {
      ...local.env,
      ...clientSettings,
      issuer,
      resource,
      appOrigin,
      ...extra,
    } satisfies RuntimeConfig,
  };
}
export async function protocolFixture(config: RuntimeConfig) {
  const key = await generateKeyPair("EdDSA");
  const jwk = {
    ...(await exportJWK(key.publicKey)),
    kid: "fixture",
    alg: "EdDSA",
  };
  const state = {
    nonce: "",
    challenge: "",
    subject: "oidc-person",
    sid: "sid",
    down: "",
    wrongNonce: false,
    wrongSubject: false,
    wrongIssuer: false,
    wrongAudience: false,
    wrongSid: false,
    unverified: false,
    refresh: false,
    expires: 3600,
    calls: [] as string[],
  };
  const metadata = {
    issuer: config.issuer,
    authorization_endpoint: config.issuer + "/oauth2/authorize",
    token_endpoint: config.issuer + "/oauth2/token",
    userinfo_endpoint: config.issuer + "/oauth2/userinfo",
    introspection_endpoint: config.issuer + "/oauth2/introspect",
    end_session_endpoint: config.issuer + "/oauth2/end-session",
    jwks_uri: config.issuer + "/jwks",
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["EdDSA"],
    token_endpoint_auth_methods_supported: ["client_secret_post"],
  };
  const transport: NonNullable<RuntimeConfig["authFetch"]> = async (
    input,
    init,
  ) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(config.issuer).origin)
      throw new Error("Unexpected test host");
    const path = url.pathname.slice(new URL(config.issuer).pathname.length);
    state.calls.push(path);
    if (state.down === "network" && path === "/oauth2/token")
      throw new TypeError("Fictional bounded network failure");
    if (state.down === path)
      return Response.json(
        { error: "temporarily_unavailable" },
        { status: 503 },
      );
    if (path === "/.well-known/openid-configuration")
      return Response.json(metadata);
    if (path === "/jwks") return Response.json({ keys: [jwk] });
    if (path === "/oauth2/token") {
      const fields = new URLSearchParams(String(init.body));
      if (
        fields.get("client_id") !== config.oidc.clientId ||
        fields.get("client_secret") !== config.oidc.clientSecret ||
        fields.get("redirect_uri") !== config.appOrigin + "/auth/callback" ||
        !fields.get("code_verifier") ||
        createHash("sha256")
          .update(fields.get("code_verifier")!)
          .digest("base64url") !== state.challenge
      )
        return Response.json({ error: "invalid_request" }, { status: 400 });
      const id = await new SignJWT({
        sub: state.subject,
        sid: state.wrongSid ? "another-session" : state.sid,
        nonce: state.wrongNonce ? "wrong" : state.nonce,
        miltonBinding: "binding",
        miltonIdentityIncarnation: "f:1",
        miltonSecurityGeneration: "f:2",
      })
        .setProtectedHeader({ alg: "EdDSA", kid: "fixture" })
        .setIssuer(state.wrongIssuer ? "https://wrong.example" : config.issuer)
        .setAudience(state.wrongAudience ? "other" : config.oidc.clientId)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(key.privateKey);
      return Response.json({
        access_token: "fictional-opaque",
        token_type: "Bearer",
        expires_in: state.expires,
        id_token: id,
        scope: "openid profile email",
        ...(state.refresh ? { refresh_token: "fictional-refresh" } : {}),
      });
    }
    if (path === "/oauth2/userinfo")
      return Response.json({
        sub: state.wrongSubject ? "another" : state.subject,
        email: "person@example.invalid",
        email_verified: !state.unverified,
      });
    if (path === "/oauth2/introspect")
      return Response.json({
        active: true,
        sub: state.subject,
        sid: state.sid,
        client_id: config.oidc.clientId,
        scope: "openid profile email",
        exp: Math.floor(Date.now() / 1000) + 3600,
        miltonBinding: "binding",
        miltonIdentityIncarnation: "f:1",
        miltonSecurityGeneration: "f:2",
      });
    throw new Error("Unexpected protocol endpoint");
  };
  return { state, transport };
}

export const appFor = (env: Partial<Parameters<typeof createMiltonApp>[0]>) =>
  createMiltonApp({ issuer, resource, appOrigin, ...clientSettings, ...env });
export function browser(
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

export async function accountFixture(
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
export async function memoPageFixture() {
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
export const tryAgain =
  "Milton could not start your subscription. Nothing was charged. Try again.";
export const stripeSubscription = (status: string, created?: number) => {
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
export function fakeStripe() {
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
export const stripeCall = (
  call: string,
  fields: Record<string, unknown> = {},
) => ({
  call,
  idempotency: null,
  bearer: true,
  version: "2026-10-28.endive",
  ...fields,
});

// The Cloud Run entry point, run as its own process with only the variables
// given and planted values that must never reach its output: the source under
// Bun, then the bundle check-types builds (server/dist) under Node, as
// production runs it; both must print the same. `$DIR` in a value is a fresh
// directory holding `payload.env`; `preload` is a module Node imports first.
// A start that does not refuse is stopped after 15 s: on a loaded machine a
// Bun start alone has taken over 4 s.
export const plantedDatabaseUrl =
  "postgresql://canary_role_5821:canary-pass-9147@canary-host-3307.invalid:6543/milton";
export const bundle = new URL("../dist/cloud-run.js", import.meta.url).pathname;
export const startupEnv = (env: Record<string, string>, dir: string) =>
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
export const needBundle = () => {
  if (!existsSync(bundle))
    throw new Error(
      "server/dist/cloud-run.js is missing: run `bun run check-types` first",
    );
};
export function startup(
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
export const refusal = (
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

// A FIFO already full, as a child's stderr: `writer` is the child's end and
// `drain` returns what has reached it so far, without the fill. The reader
// has its own open, so the child cannot make it blocking.
export function fullPipe(path: string) {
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
export async function refusedOnFullPipe(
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

// Deletion and disconnect run against the native lifecycle stand-ins in
// auth-fixtures.ts; check-auth-integration.ts runs the native functions.
export const operationIn = (html: string) =>
  /name="operation" value="([^"]+)"/.exec(html)![1]!;
export async function deletionFixture() {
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

// A second account in the same store, with a memo, its changes and a
// legacy note of its own.
export async function otherAccount(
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

/** The three services' fronts, as Cloud Run serves them. */
export async function serviceFronts() {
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
