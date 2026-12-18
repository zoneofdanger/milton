import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http, { request as httpRequest } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  serve,
  type Http2Bindings,
  type HttpBindings,
  type ServerType,
} from "@hono/node-server";
import * as oidc from "openid-client";
import pg from "pg";
import { versionAssets } from "@milton/theme/assets";
import { createApp as createAuthPages } from "../../../apps/auth/src/app";
import { createCloudApp as createAuthCloudApp } from "../../../apps/auth/src/cloud-app";
import { AUTH_ORIGIN, ISSUER } from "../../../apps/auth/src/config";
import { createProvider } from "../../../apps/auth/src/provider";
import {
  assertPortFree,
  endPool,
  startCluster,
} from "../../../apps/auth/scripts/cluster";
import { fixtureConfig } from "../../../apps/auth/test/fixture-config";
import { fingerprintKeyCheck } from "../../src/auth-admission";
import { lifecycle } from "../../src/auth-lifecycle";
import type { SessionUser } from "../../src/auth-session";
import { cloudRequests } from "../../src/cloud-app";
import {
  admitRuntimeConfig,
  runtimeConfig,
  type RuntimeConfig,
} from "../../src/config";
import { createMiltonHandler } from "../../src/handler";
import { createAdmitApp, createMcpApp, createMiltonApp } from "../../src/index";
import {
  closeDatabasePools,
  postgresDatabase,
  type StoreDatabase,
} from "../../src/store/database";
import { createConnectionKey } from "../../src/store/connection-keys";
import { createAccessTokenVerifier } from "../../src/token";
import { loadBootstrapManifest } from "../../test/fresh-schema";
import type { Fetch } from "../e2e-http";
import { ownerPools, type provisionTestAccount } from "../test-account";

// Fictional run.app origin matching milton-admit's shape; never fetched here.
export const ADMIT_ORIGIN =
  "https://milton-admit-000000000000.us-east4.run.app";

export const secret = () => randomBytes(32).toString("hex");

export type ClusterHandle = Awaited<ReturnType<typeof startCluster>>;
export type McpResult = {
  result: {
    tools?: { name: string }[];
    content?: { text: string }[];
    isError?: boolean;
  };
};

export interface StripeStub {
  customers: number;
  subscriptions: number;
  deleteDown: boolean;
  deleted: boolean;
  requests: number;
}

export interface TestAccountEnv {
  authAssets: string;
  authPages: ReturnType<typeof createAuthPages>;
  dispatch: Fetch;
  owners: ReturnType<typeof ownerPools>;
  quiet: () => Promise<string>;
  getMcpRequests: () => number;
  setMcpRequests: (n: number) => void;
  nextCheckClient: () => number;
}

export interface LoopbackServers {
  ports: Map<string, number>;
  loopback: (from: string) => Fetch;
  clearRates: () => Promise<unknown>;
  outbound: string[];
  getAdmittedOverLoopback: () => number;
  /** The loopback app's own configuration (a copy of `config`). */
  appConfig: RuntimeConfig;
}

export interface ServerIntegrationContext {
  readonly sourceRoot: URL;
  readonly cluster: ClusterHandle;
  readonly port: number;
  readonly root: string;
  readonly cert: string;
  readonly pools: pg.Pool[];
  readonly servers: ServerType[];
  readonly credentials: Record<string, string>;
  readonly journal: { entries: { tag: string }[] };
  readonly admin: pg.Pool;
  readonly owner: pg.Pool;
  readonly authOwner: pg.Pool;
  readonly appOwner: pg.Pool;
  readonly authPool: pg.Pool;
  readonly appPool: pg.Pool;
  readonly mcpPool: pg.Pool;
  readonly ownerUrl: URL;
  readonly ownerDb: StoreDatabase;
  readonly personId: string;
  readonly fingerprintKey: string;
  readonly url: (service: string) => string;
  readonly sourceFile: (path: string) => string;
  readonly keyStatus: string;
  readonly keyStatusShape: () => Promise<
    | {
        definer: boolean;
        config: string[];
        public: boolean;
        app: boolean;
        mcp: boolean;
        voice: boolean;
        auth: boolean;
      }
    | undefined
  >;
  readonly keyStatusGrants: {
    definer: boolean;
    config: string[];
    public: boolean;
    app: boolean;
    mcp: boolean;
    voice: boolean;
    auth: boolean;
  };
  readonly nativeConfig: ReturnType<typeof fixtureConfig>;
  readonly omitted: URL;
  readonly childEnv: Record<string, string>;
  readonly child: (
    args: string[],
    extra?: Record<string, string>,
  ) => SpawnSyncReturns<string>;
  readonly nativeOwnerUrl: URL;
  readonly ownerEnv: { AUTH_OWNER_DATABASE_URL: string };

  sessionSchemaMigrated: boolean;
  fixed:
    { AUTH_APP_CLIENT_ID: string; AUTH_APP_CLIENT_SECRET: string } | undefined;
  restoreOutbound: () => void;

  // App / Auth / MCP services initialized lazily by ensureAppServices()
  appServicesReady: boolean;
  app: ReturnType<typeof createMiltonApp>;
  admit: ReturnType<typeof createAdmitApp>;
  admitConfig: ReturnType<typeof admitRuntimeConfig>;
  mail: { url: string; kind: string }[];
  drainMail: () => Promise<unknown>;
  dropLinkNotification: boolean;
  preservationFailure: "none" | "before" | "after";
  preservationCalls: number;
  identityCalls: number;
  idToken: string;
  invoke: (request: Request) => Promise<Response>;
  admitVia: (request: Request) => Promise<Response>;
  nativeService: ReturnType<typeof createProvider>;
  native: ReturnType<typeof createProvider> & {
    handler: (request: Request) => Promise<Response>;
  };
  transport: NonNullable<RuntimeConfig["authFetch"]>;
  config: RuntimeConfig;
  lifecycleFor: (
    user: SessionUser,
    token: string,
  ) => ReturnType<typeof lifecycle>;
  stripe: StripeStub;
  authCookies: Map<string, string>;
  appCookies: Map<string, string>;
  request: (
    handler: (r: Request) => Promise<Response>,
    url: string,
    jar: Map<string, string>,
    body?: Record<string, unknown>,
    form?: boolean,
  ) => Promise<Response>;
  mcpConfig: {
    issuer: string;
    resource: string;
    appOrigin: string;
    DATABASE_URL: string;
  };
  mcp: ReturnType<typeof createMiltonHandler>;
  rpc: (
    access: string,
    method: string,
    params?: unknown,
    extra?: Record<string, string>,
  ) => Promise<Response>;
  result: (response: Response) => Promise<McpResult>;

  // Stateful walkthrough fields shared across sequential lifecycle stages
  password: string;
  session?: { user: { id: string }; session: { id: string } };
  assistant?: { client_id: string; client_secret: string };
  assistantClient?: oidc.Configuration;
  authorizeAssistant?: (scope: string) => Promise<oidc.TokenEndpointResponse>;
  grant?: oidc.TokenEndpointResponse;
  readGrant?: oidc.TokenEndpointResponse;
  usageUser?: string;
  keyCall?: (key: string) => Promise<number>;
  appKey?: (name: string) => Promise<string>;
  storedKey?: (
    userId: string,
    b: { subject: string; incarnation: string; generation: string },
  ) => Promise<string>;
  keyRevoked?: (key: string) => Promise<boolean>;
  personAccount?: { userId: string };
  racedKeys?: string[];
  beforeRecoveryKey?: string;
  unrelatedKey?: string;
  row?: {
    subject: string;
    sid: string;
    binding: string;
    incarnation: string;
    generation: string;
  };
  user?: SessionUser;
  token?: string;
  reconnect?: oidc.TokenEndpointResponse;
  nextPassword?: string;
  deleteForm?: (operation: string) => {
    csrf: string;
    operation: string;
    confirm: string;
  };
  operation?: string;
  deletions?: ReturnType<typeof lifecycle>;
  deletion?: { operation_id: string; user_id: string };
  deletionKey?: string;

  // Test account + e2e state
  testAccountEnv?: TestAccountEnv;
  testAccountProvisioned?: {
    secrets: string;
    provisioned: Awaited<ReturnType<typeof provisionTestAccount>>;
  };

  // Loopback HTTP state
  loopbackServers?: LoopbackServers;
  loopbackAccounts?: Record<string, unknown>;

  // Idempotent prerequisite helpers
  ensureSessionSchema: () => Promise<void>;
  ensureFixedClient: () => Promise<{
    AUTH_APP_CLIENT_ID: string;
    AUTH_APP_CLIENT_SECRET: string;
  }>;
  ensureAppServices: () => Promise<void>;
  ensureUnrelatedKey: () => Promise<string>;
  ensureTestAccountEnv: () => Promise<TestAccountEnv>;
  ensureLoopbackServers: () => Promise<LoopbackServers>;
  dispose: () => Promise<void>;
}

export async function createServerIntegrationContext(): Promise<ServerIntegrationContext> {
  const sourceRoot = pathToFileURL(process.cwd() + "/");
  for (const p of [20201, 20202, 20203, 20204])
    await assertPortFree(p, "owned_fixture_port_in_use");
  assert.match(process.version, /^v26\./);
  const cluster = await startCluster({
    prefix: "milton-app-auth-",
    portRefusal: "owned_fixture_port_in_use",
    hba: "hostssl all all 127.0.0.1/32 scram-sha-256\n",
  });
  const port = cluster.port;
  const root = cluster.dir;
  const cert = cluster.cert;
  const pools: pg.Pool[] = [];
  const servers: ServerType[] = [];

  try {
    const admin = new pg.Pool({
      host: root,
      port,
      user: "disposable_cluster",
      database: "postgres",
    });
    pools.push(admin);
    for (const role of ["milton_auth_owner", "milton_app_owner"])
      await admin.query(`CREATE ROLE ${role} NOLOGIN NOINHERIT`);
    const credentials: Record<string, string> = {};
    // The voice login exists before owner file 018, as it does once the operator
    // gives it a password, so 018's audit of an existing role runs here.
    for (const service of ["auth", "app", "mcp", "guide", "voice"]) {
      const password = secret();
      credentials[service] = password;
      await admin.query(
        `CREATE ROLE milton_${service}_runtime LOGIN NOINHERIT PASSWORD '${password}'`,
      );
    }
    await admin.query("CREATE DATABASE milton");
    const owner = new pg.Pool({
      host: root,
      port,
      user: "disposable_cluster",
      database: "milton",
    });
    pools.push(owner);
    await owner.query(
      "REVOKE ALL ON DATABASE milton FROM PUBLIC; GRANT CONNECT ON DATABASE milton TO milton_auth_runtime,milton_app_runtime,milton_mcp_runtime,milton_guide_runtime; REVOKE CREATE ON SCHEMA public FROM PUBLIC; CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial,hash text,created_at bigint)",
    );
    const manifest = loadBootstrapManifest(new URL("../", sourceRoot));
    const { journal } = manifest;
    const writing = (tag: string) =>
      owner.query(
        readFileSync(join(manifest.drizzleDir, `${tag}.sql`), "utf8"),
      );
    for (const tag of manifest.preDropDrizzleTags) await writing(tag);
    const authOwner = new pg.Pool({
      host: root,
      port,
      user: "disposable_cluster",
      database: "milton",
      options: "-c role=milton_auth_owner",
    });
    pools.push(authOwner);
    await owner.query(
      "GRANT CREATE ON DATABASE milton TO milton_auth_owner,milton_app_owner; GRANT USAGE ON SCHEMA public TO milton_app_owner; GRANT REFERENCES ON public.users TO milton_app_owner; ALTER DEFAULT PRIVILEGES FOR ROLE milton_auth_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC",
    );
    await authOwner.query(
      "CREATE SCHEMA milton_auth AUTHORIZATION milton_auth_owner; GRANT USAGE ON SCHEMA milton_auth TO milton_auth_runtime",
    );
    for (const file of manifest.authMigrationFiles)
      await authOwner.query(
        readFileSync(join(manifest.authMigrationsDir, file), "utf8"),
      );
    const appOwner = new pg.Pool({
      host: root,
      port,
      user: "disposable_cluster",
      database: "milton",
      options: "-c role=milton_app_owner",
    });
    pools.push(appOwner);
    await owner.query(
      "CREATE SCHEMA neon_auth; CREATE TABLE neon_auth.retained(value text); INSERT INTO neon_auth.retained VALUES('fictional retained metadata'); INSERT INTO users(id) VALUES('m_00000000-0000-4000-8000-000000000001'); INSERT INTO identities(provider,subject,user_id) VALUES('neon','legacy-person','m_00000000-0000-4000-8000-000000000001'); INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES('m_00000000-0000-4000-8000-000000000001',now()-interval '40 days','canceled');",
    );
    const ownerUrl = new URL(
      `postgresql://disposable_cluster@127.0.0.1:${port}/milton`,
    );
    ownerUrl.searchParams.set("sslmode", "verify-full");
    ownerUrl.searchParams.set("sslrootcert", cert);
    const appMigrationUrl = new URL(ownerUrl);
    appMigrationUrl.searchParams.set("options", "-c role=milton_app_owner");
    const applied = spawnSync(
      "bun",
      ["--no-env-file", "scripts/migrate.ts", "--app-auth"],
      {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          LC_ALL: "C",
          MILTON_OWNER_DATABASE_URL: appMigrationUrl.href,
        },
        encoding: "utf8",
      },
    );
    assert.equal(applied.status, 0, "actual owner-only app migration CLI");
    const roleTimeouts = async () =>
      (
        await owner.query(
          "SELECT r.rolname role,s.setconfig config FROM pg_db_role_setting s JOIN pg_roles r ON r.oid=s.setrole JOIN pg_database d ON d.oid=s.setdatabase WHERE d.datname='milton' ORDER BY 1",
        )
      ).rows;
    const bounded = ["statement_timeout=20s", "lock_timeout=10s"];
    const timeouts = [
      { role: "milton_app_runtime", config: bounded },
      { role: "milton_auth_runtime", config: ["statement_timeout=5s"] },
      { role: "milton_mcp_runtime", config: bounded },
    ];
    // 000-app-owner.sql is superseded by the multi-role setup above,
    // 005-app.up.sql ran via scripts/migrate.ts --app-auth, and 008/012/013 are
    // rehearsed as milton_app_owner in later stages.
    const handledSeparately = new Set([
      "000-app-owner.sql",
      "005-app.up.sql",
      "008-drop-legacy-mapping.up.sql",
      "012-session-token-nullable.up.sql",
      "013-drop-session-access-token.up.sql",
    ]);
    for (const file of manifest.preDropOwnerFiles) {
      if (handledSeparately.has(file)) continue;
      const sqlText = readFileSync(join(manifest.migrationsDir, file), "utf8");
      if (file === "005-app-roles.sql") {
        await owner.query(sqlText);
      } else if (file === "007-role-timeouts.up.sql") {
        for (let n = 0; n < 2; n++) {
          await owner.query(sqlText);
          assert.deepEqual(await roleTimeouts(), timeouts);
        }
      } else if (file === "015-drop-guide-roles.sql") {
        await owner.query(
          "GRANT milton_guide_worker TO milton_guide_runtime WITH INHERIT TRUE",
        );
        for (let n = 0; n < 2; n++) await owner.query(sqlText);
      } else {
        for (let n = 0; n < 2; n++) await owner.query(sqlText);
      }
    }
    for (const statement of [
      "INSERT INTO instruction_cards(user_id,id) VALUES($1,'legacy-card')",
      "INSERT INTO sample_kinds(user_id,id,report,label) VALUES($1,'legacy-kind','email','fictional legacy note')",
      "INSERT INTO samples(user_id,id,client_json) VALUES($1,'legacy-sample','{}')",
      "INSERT INTO guide_accounts(user_id) VALUES($1)",
      `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES($1,gen_random_uuid()::text,repeat('a',64),'{"status":"saved","request_id":"r","version":"v"}')`,
      `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES($1,gen_random_uuid()::text,repeat('a',64),'{"status":"saved","request_id":"r","forgotten":["m"]}')`,
    ])
      await owner.query(statement, ["m_00000000-0000-4000-8000-000000000001"]);
    for (const tag of manifest.preRetiredDropDrizzleTags) await writing(tag);
    // Rerunning 014 before 016 proves 016 cleanly restates every pre-0018 memo grant.
    await owner.query(
      readFileSync(join(manifest.migrationsDir, "014-memos-roles.sql"), "utf8"),
    );
    for (const file of manifest.preRetiredDropOwnerFiles) {
      const sqlText = readFileSync(join(manifest.migrationsDir, file), "utf8");
      for (let n = 0; n < 2; n++) await owner.query(sqlText);
    }
    for (const tag of manifest.postRetiredDropDrizzleTags) await writing(tag);
    for (const file of manifest.postRetiredDropOwnerFiles) {
      const sqlText = readFileSync(join(manifest.migrationsDir, file), "utf8");
      // 019 changes milton_app, so it runs as milton_app_owner, as in production.
      const runner = file === "019-voice-purge.up.sql" ? appOwner : owner;
      for (let n = 0; n < 2; n++) await runner.query(sqlText);
    }
    // 0021 drops what 018 names, so 018 to 020 ran first; 018 is never rerun after.
    for (const tag of manifest.postVoiceDropDrizzleTags) await writing(tag);
    for (const file of manifest.postVoiceDropOwnerFiles) {
      const sqlText = readFileSync(join(manifest.migrationsDir, file), "utf8");
      for (let n = 0; n < 2; n++) await owner.query(sqlText);
    }
    // Native auth from 012 onward needs the voice login 018 checked.
    for (const file of manifest.postVoiceAuthMigrationFiles)
      await authOwner.query(
        readFileSync(join(manifest.authMigrationsDir, file), "utf8"),
      );
    assert.deepEqual(
      (
        await owner.query(
          `SELECT
            (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('accepted_changes','instruction_card_versions','instruction_cards','instruction_card_position','sample_versions','samples','sample_kinds','report_guides','guide_accounts','guide_spend','guide_budget_lock'))::int old_relations,
            (SELECT string_agg(proname,',' ORDER BY proname) FROM pg_proc p WHERE pronamespace='public'::regnamespace
              -- btree_gin's own support functions (0020) are no writing function.
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')) functions,
            (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'milton_guide%')::int guide_roles,
            (SELECT count(*) FROM save_requests)::int receipts,
            (SELECT count(*) FROM users)::int users`,
        )
      ).rows[0],
      {
        old_relations: 0,
        functions:
          "milton_save_request_guard,milton_user_id_guard,prune_usage_calls",
        guide_roles: 0,
        receipts: 1,
        users: 1,
      },
      "015 and 0013 leave no old writing table, function, old-store receipt or guide role",
    );

    const poolConfig = (service: string): pg.PoolConfig => ({
      host: "127.0.0.1",
      port,
      user: `milton_${service}_runtime`,
      password: credentials[service],
      database: "milton",
      ssl: { ca: readFileSync(cert, "utf8"), rejectUnauthorized: true },
    });
    const authPool = new pg.Pool(poolConfig("auth")),
      appPool = new pg.Pool(poolConfig("app")),
      mcpPool = new pg.Pool(poolConfig("mcp"));
    pools.push(authPool, appPool, mcpPool);
    for (const [pool, statement, lock] of [
      [appPool, "20s", "10s"],
      [mcpPool, "20s", "10s"],
      [authPool, "5s", "0"],
    ] as const)
      assert.deepEqual(
        (
          await pool.query(
            "SELECT current_setting('statement_timeout') statement, current_setting('lock_timeout') lock",
          )
        ).rows[0],
        { statement, lock },
      );

    const url = (service: string) => {
      const u = new URL(
        `postgresql://milton_${service}_runtime@127.0.0.1:${port}/milton`,
      );
      u.password = credentials[service]!;
      u.searchParams.set("sslmode", "verify-full");
      u.searchParams.set("sslrootcert", cert);
      return u.href;
    };
    const ownerDb = postgresDatabase(ownerUrl.href);
    const personId = "m_00000000-0000-4000-8000-000000000001";
    const fingerprintKey = secret();
    await owner.query(
      "INSERT INTO milton_app.eligibility_policy(singleton,key_check) VALUES(true,$1)",
      [fingerprintKeyCheck(fingerprintKey)],
    );
    const sourceFile = (path: string) =>
      readFileSync(new URL(path, sourceRoot), "utf8");

    const keyStatus = "milton_guard.connection_key_status(text,text,text)";
    const keyStatusShape = async () =>
      (
        await owner.query<{
          definer: boolean;
          config: string[];
          public: boolean;
          app: boolean;
          mcp: boolean;
          voice: boolean;
          auth: boolean;
        }>(
          `SELECT p.prosecdef definer,p.proconfig config,
            EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) public,
            has_function_privilege('milton_app_runtime',p.oid,'EXECUTE') app,
            has_function_privilege('milton_mcp_runtime',p.oid,'EXECUTE') mcp,
            has_function_privilege('milton_voice_runtime',p.oid,'EXECUTE') voice,
            has_function_privilege('milton_auth_runtime',p.oid,'EXECUTE') auth
            FROM pg_proc p WHERE p.oid=to_regprocedure($1)`,
          [keyStatus],
        )
      ).rows[0];
    const keyStatusGrants = {
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      public: false,
      app: true,
      mcp: true,
      voice: false,
      auth: false,
    };

    const nativeConfig = fixtureConfig({
      AUTH_DATABASE_URL: url("auth"),
      AUTH_APP_CLIENT_ID: "before-provision",
      AUTH_ADMISSION_URL: ADMIT_ORIGIN,
      PORT: 20203,
    });
    const omitted = new URL(url("auth"));
    omitted.searchParams.delete("sslmode");
    omitted.searchParams.delete("sslrootcert");
    const childEnv = {
      PATH: process.env.PATH!,
      LC_ALL: "C",
      NODE_EXTRA_CA_CERTS: cert,
      ...Object.fromEntries(
        Object.entries(nativeConfig).map(([k, v]) => [k, String(v)]),
      ),
      AUTH_DATABASE_URL: omitted.href,
    };
    const child = (args: string[], extra: Record<string, string> = {}) => {
      const result = spawnSync(process.execPath, args, {
        env: { ...childEnv, ...extra },
        encoding: "utf8",
      });
      assert.equal(
        result.status,
        0,
        "verified TLS child: " + result.stderr.slice(0, 300),
      );
      return result;
    };
    const nativeOwnerUrl = new URL(ownerUrl);
    nativeOwnerUrl.searchParams.delete("sslmode");
    nativeOwnerUrl.searchParams.delete("sslrootcert");
    nativeOwnerUrl.searchParams.set("options", "-c role=milton_auth_owner");
    const ownerEnv = { AUTH_OWNER_DATABASE_URL: nativeOwnerUrl.href };

    const ctx: ServerIntegrationContext = {
      sourceRoot,
      cluster,
      port,
      root,
      cert,
      pools,
      servers,
      credentials,
      journal,
      admin,
      owner,
      authOwner,
      appOwner,
      authPool,
      appPool,
      mcpPool,
      ownerUrl,
      ownerDb,
      personId,
      fingerprintKey,
      url,
      sourceFile,
      keyStatus,
      keyStatusShape,
      keyStatusGrants,
      nativeConfig,
      omitted,
      childEnv,
      child,
      nativeOwnerUrl,
      ownerEnv,

      sessionSchemaMigrated: false,
      fixed: undefined,
      restoreOutbound: () => {},
      appServicesReady: false,
      app: undefined as never,
      admit: undefined as never,
      admitConfig: undefined as never,
      mail: undefined as never,
      drainMail: undefined as never,
      dropLinkNotification: false,
      preservationFailure: "none",
      preservationCalls: 0,
      identityCalls: 0,
      idToken: "",
      invoke: undefined as never,
      admitVia: undefined as never,
      nativeService: undefined as never,
      native: undefined as never,
      transport: undefined as never,
      config: undefined as never,
      lifecycleFor: undefined as never,
      stripe: undefined as never,
      authCookies: undefined as never,
      appCookies: undefined as never,
      request: undefined as never,
      mcpConfig: undefined as never,
      mcp: undefined as never,
      rpc: undefined as never,
      result: undefined as never,
      password: "Fictional forest password with spaces 239",

      ensureSessionSchema: async () => {
        if (ctx.sessionSchemaMigrated) return;
        await appOwner.query(
          sourceFile("./migrations/012-session-token-nullable.up.sql"),
        );
        await appOwner.query(
          sourceFile("./migrations/013-drop-session-access-token.up.sql"),
        );
        ctx.sessionSchemaMigrated = true;
      },

      ensureFixedClient: async () => {
        if (ctx.fixed) return ctx.fixed;
        const ownerOutput = join(root, "owner-output");
        mkdirSync(ownerOutput, { recursive: true, mode: 0o700 });
        const provisionOutput = join(
          ownerOutput,
          "fictional-fixed-client.json",
        );
        if (!existsSync(provisionOutput)) {
          child(
            [
              new URL("../apps/auth/scripts/provision.ts", sourceRoot).pathname,
              "--apply",
              provisionOutput,
            ],
            { ...ownerEnv, MILTON_OWNER_OUTPUT_DIR: ownerOutput },
          );
        }
        ctx.fixed = JSON.parse(readFileSync(provisionOutput, "utf8")) as {
          AUTH_APP_CLIENT_ID: string;
          AUTH_APP_CLIENT_SECRET: string;
        };
        nativeConfig.AUTH_APP_CLIENT_ID = ctx.fixed.AUTH_APP_CLIENT_ID;
        return ctx.fixed;
      },

      ensureAppServices: async () => {
        if (ctx.appServicesReady) return;
        await ctx.ensureSessionSchema();
        const fixed = await ctx.ensureFixedClient();
        nativeConfig.AUTH_APP_CLIENT_ID = fixed.AUTH_APP_CLIENT_ID;
        const mail: { url: string; kind: string }[] = [];
        const { deliverMail } = await import("../../../apps/auth/src/mail.ts");
        const drainMail = () =>
          deliverMail(authPool, nativeConfig, async (_input, init) => {
            const m = JSON.parse(String(init?.body)) as {
              text: string;
              subject: string;
            };
            mail.push({
              url: m.text.split("\n")[0]!.split(": ").slice(1).join(": "),
              kind: m.subject.startsWith("Verify") ? "verify" : "reset",
            });
            return new Response(null, { status: 200 });
          });

        const idToken = [
          { alg: "RS256" },
          { aud: ADMIT_ORIGIN, exp: Math.floor(Date.now() / 1000) + 3600 },
          "fictional-signature",
        ]
          .map((p) =>
            Buffer.from(typeof p === "string" ? p : JSON.stringify(p)).toString(
              "base64url",
            ),
          )
          .join(".");
        const invoke = (req: Request) =>
          req.headers.get("x-serverless-authorization") === `Bearer ${idToken}`
            ? ctx.admit(req)
            : Promise.resolve(new Response(null, { status: 403 }));
        ctx.idToken = idToken;
        ctx.invoke = invoke;
        ctx.admitVia = invoke;

        const nativeService = createProvider(nativeConfig, {
          pool: authPool,
          boundaries: {
            mailDomain: async () => "deliverable",
            fetch: async (input, init) => {
              if (
                String(input) ===
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=" +
                  encodeURIComponent(ADMIT_ORIGIN)
              ) {
                assert.equal(
                  new Headers(init?.headers).get("metadata-flavor"),
                  "Google",
                );
                ctx.identityCalls++;
                return new Response(idToken);
              }
              if (
                String(input) ===
                ADMIT_ORIGIN + "/internal/auth/preserve-eligibility"
              ) {
                ctx.preservationCalls++;
                if (ctx.preservationFailure === "before")
                  throw new Error("fictional_before_callback");
                const response = await ctx.admitVia(
                  new Request(String(input), init),
                );
                if (ctx.preservationFailure === "after")
                  throw new Error("fictional_after_callback");
                return response;
              }
              if (String(input) === ADMIT_ORIGIN + "/internal/auth/admit") {
                if (ctx.dropLinkNotification)
                  throw new Error("fictional_link_notification_lost");
                const handoff = new Request(String(input), init);
                const [first, second] = await Promise.all([
                  ctx.admitVia(handoff.clone()),
                  ctx.admitVia(handoff.clone()),
                ]);
                assert(
                  [204, 410].includes(first.status),
                  "native admission contract",
                );
                assert.equal(
                  second.status,
                  first.status,
                  "concurrent native admission",
                );
                return first;
              }
              throw new Error("external_network_refused");
            },
          },
        });
        const native = {
          ...nativeService,
          handler: (req: Request) => nativeService.handler(req, "127.0.0.1"),
        };
        const transport: NonNullable<RuntimeConfig["authFetch"]> = async (
          input,
          init,
        ) => {
          const u = new URL(String(input));
          assert.equal(u.origin, AUTH_ORIGIN);
          return native.handler(
            new Request(u, {
              method: init.method,
              headers: init.headers,
              body: init.body as BodyInit | undefined,
              signal: init.signal,
            }),
          );
        };
        const config = runtimeConfig({
          NODE_ENV: "production",
          AUTH_ISSUER: ISSUER,
          APP_ORIGIN: "https://app.meetmilton.com",
          MCP_RESOURCE: "https://mcp.meetmilton.com/mcp",
          DATABASE_URL: url("app"),
          AUTH_APP_CLIENT_ID: fixed.AUTH_APP_CLIENT_ID,
          AUTH_APP_CLIENT_SECRET: fixed.AUTH_APP_CLIENT_SECRET,
          MILTON_TRIAL_FINGERPRINT_KEY: fingerprintKey,
        });
        const lifecycleFor = (u: SessionUser, tok: string) =>
          lifecycle({
            config,
            token: tok,
            signedIn: async () => u,
            fresh: async () => {},
          });
        const stripe: StripeStub = {
          customers: 0,
          subscriptions: 0,
          deleteDown: false,
          deleted: false,
          requests: 0,
        };
        config.billing = {
          secretKey: "rk_test_fixtureNotAKey",
          webhookSecret: "whsec_fixtureNotASecret",
          priceId: "price_fixture",
          fetch: async (input, init) => {
            stripe.requests++;
            const path = new URL(input).pathname;
            if (path === "/v1/customers" && init.method === "POST") {
              stripe.customers++;
              return Response.json({ id: "cus_fixture" });
            }
            if (path === "/v1/subscriptions" && init.method === "GET")
              return Response.json({ data: [] });
            if (path === "/v1/subscriptions" && init.method === "POST") {
              stripe.subscriptions++;
              const now = Math.floor(Date.now() / 1000);
              return Response.json({
                id: "sub_fixture",
                status: "trialing",
                created: now,
                trial_end: now + 30 * 86400,
                items: {
                  data: [
                    {
                      current_period_start: now,
                      current_period_end: now + 30 * 86400,
                    },
                  ],
                },
              });
            }
            if (
              path === "/v1/customers/cus_fixture" &&
              init.method === "DELETE"
            ) {
              if (stripe.deleteDown) return Response.json({}, { status: 503 });
              stripe.deleted = true;
              return Response.json({ deleted: true });
            }
            if (path === "/v1/customers/cus_fixture" && init.method === "GET")
              return Response.json({ deleted: stripe.deleted });
            throw new Error("unexpected_fictional_stripe_request");
          },
        };
        await owner.query("UPDATE public.store_config SET trials_enabled=true");
        config.authFetch = transport;
        const app = createMiltonApp(config, true);
        const admitConfig = admitRuntimeConfig({
          NODE_ENV: "production",
          AUTH_ISSUER: ISSUER,
          DATABASE_URL: url("app"),
          AUTH_ADMISSION_SECRET: nativeConfig.AUTH_ADMISSION_SECRET,
          MILTON_TRIAL_FINGERPRINT_KEY: fingerprintKey,
        });
        admitConfig.billing = config.billing;
        const admit = createAdmitApp(admitConfig);
        for (const path of [
          "/internal/auth/admit",
          "/internal/auth/preserve-eligibility",
        ])
          assert.equal(
            (
              await app(
                new Request("https://app.meetmilton.com" + path, {
                  method: "POST",
                  headers: {
                    Host: "app.meetmilton.com",
                    Authorization: `Bearer ${nativeConfig.AUTH_ADMISSION_SECRET}`,
                    "Content-Type": "application/json",
                  },
                  body: "{}",
                }),
              )
            ).status,
            404,
            "public app serves no admission route",
          );

        const authCookies = new Map<string, string>();
        const appCookies = new Map<string, string>();
        const request = async (
          handler: (r: Request) => Promise<Response>,
          targetUrl: string,
          jar: Map<string, string>,
          body?: Record<string, unknown>,
          form = false,
        ) => {
          const u = new URL(targetUrl),
            headers = new Headers({
              Host: u.host,
              Origin: u.origin,
              Accept: "text/html",
              Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; "),
            });
          if (body)
            headers.set(
              "Content-Type",
              form ? "application/x-www-form-urlencoded" : "application/json",
            );
          const response = await handler(
            new Request(u, {
              method: body ? "POST" : "GET",
              headers,
              ...(body
                ? {
                    body: form
                      ? new URLSearchParams(
                          Object.fromEntries(
                            Object.entries(body).map(([k, v]) => [
                              k,
                              String(v),
                            ]),
                          ),
                        )
                      : JSON.stringify(body),
                  }
                : {}),
            }),
          );
          await drainMail();
          for (const cookie of response.headers.getSetCookie()) {
            assert(!/;\s*Domain=/i.test(cookie));
            const pair = cookie.split(";")[0]!;
            const i = pair.indexOf("=");
            if (/Max-Age=0/i.test(cookie)) jar.delete(pair.slice(0, i));
            else jar.set(pair.slice(0, i), pair.slice(i + 1));
          }
          return response;
        };

        const mcpConfig = {
          issuer: ISSUER,
          resource: config.resource,
          appOrigin: config.appOrigin,
          DATABASE_URL: url("mcp"),
        };
        const verifier = createAccessTokenVerifier(
          mcpConfig,
          async (input, init) => native.handler(new Request(input, init)),
        );
        const mcp = createMiltonHandler(mcpConfig, verifier, () => {});
        const rpc = (
          access: string,
          method: string,
          params: unknown = {},
          extra: Record<string, string> = {},
        ) =>
          mcp(
            new Request(config.resource, {
              method: "POST",
              headers: {
                ...extra,
                Host: "mcp.meetmilton.com",
                Authorization: "Bearer " + access,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            }),
          );
        const result = async (response: Response): Promise<McpResult> => {
          assert.equal(response.status, 200, "MCP HTTP response");
          const text = await response.text();
          const messages =
            text.startsWith("event:") || text.startsWith("data:")
              ? text
                  .split("\n")
                  .filter((line) => line.startsWith("data: "))
                  .map((line) => JSON.parse(line.slice(6)))
              : [JSON.parse(text)];
          const message = messages.find(
            (value: { id?: number }) => value.id === 1,
          );
          assert(
            message?.result,
            "MCP request result must follow any tool-change notifications",
          );
          return message as McpResult;
        };

        ctx.app = app;
        ctx.admit = admit;
        ctx.admitConfig = admitConfig;
        ctx.mail = mail;
        ctx.drainMail = drainMail;
        ctx.nativeService = nativeService;
        ctx.native = native;
        ctx.transport = transport;
        ctx.config = config;
        ctx.lifecycleFor = lifecycleFor;
        ctx.stripe = stripe;
        ctx.authCookies = authCookies;
        ctx.appCookies = appCookies;
        ctx.request = request;
        ctx.mcpConfig = mcpConfig;
        ctx.mcp = mcp;
        ctx.rpc = rpc;
        ctx.result = result;
        ctx.appServicesReady = true;
      },

      ensureUnrelatedKey: async () => {
        if (ctx.unrelatedKey) return ctx.unrelatedKey;
        await ctx.ensureAppServices();
        const unrelated = (
          await authOwner.query<{
            id: string;
            incarnation: string;
            generation: string;
          }>(
            `INSERT INTO milton_auth."user"(id,name,email,"emailVerified") VALUES('fictional-unrelated-subject','Fictional','unrelated@example.com',true)
             ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name
             RETURNING id,"miltonIdentityIncarnation" incarnation,"miltonSecurityGeneration" generation`,
          )
        ).rows[0]!;
        const unrelatedUser = "m_00000000-0000-4000-8000-0000000000c1";
        await owner.query(
          "INSERT INTO users(id) VALUES($1) ON CONFLICT DO NOTHING",
          [unrelatedUser],
        );
        await owner.query(
          "INSERT INTO identities(provider,subject,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
          [ISSUER, unrelated.id, unrelatedUser],
        );
        ctx.unrelatedKey = (
          await createConnectionKey(
            postgresDatabase(url("app")),
            unrelatedUser,
            {
              issuer: ISSUER,
              subject: unrelated.id,
              incarnation: unrelated.incarnation,
              generation: unrelated.generation,
            },
            { name: "Fictional unrelated", scope: "read", expiry: null },
          )
        ).key;
        return ctx.unrelatedKey;
      },

      ensureTestAccountEnv: async () => {
        if (ctx.testAccountEnv) return ctx.testAccountEnv;
        await ctx.ensureAppServices();
        const authAssets = join(root, "auth-assets");
        mkdirSync(join(authAssets, "fonts"), { recursive: true });
        const theme = new URL("../packages/theme/public/", sourceRoot).pathname;
        cpSync(join(theme, "fonts"), join(authAssets, "fonts"), {
          recursive: true,
        });
        cpSync(join(theme, "favicon.svg"), join(authAssets, "favicon.svg"));
        writeFileSync(join(authAssets, "auth.css"), "body{}\n");
        versionAssets(authAssets, [
          "/auth.css",
          "/favicon.svg",
          "/fonts/geist-latin-variable.woff2",
          "/fonts/jetbrains-mono-latin.woff2",
          "/fonts/jetbrains-mono-regular.woff2",
        ]);
        const authPages = createAuthPages(ctx.nativeService, authAssets);
        let checkClient = 200;
        let mcpRequests = 0;
        const dispatch: Fetch = async (target, init) => {
          const u = new URL(target);
          const headers = new Headers(init.headers);
          headers.set("Host", u.host);
          if (u.host === "mcp.meetmilton.com") mcpRequests++;
          if (
            u.host === "mcp.meetmilton.com" ||
            u.origin === ctx.config.appOrigin
          )
            headers.set(
              "X-Forwarded-For",
              `198.51.100.${checkClient}, 192.0.2.1`,
            );
          const forwarded = new Request(u, {
            method: init.method,
            headers,
            body: init.body as BodyInit | undefined,
            signal: init.signal,
          });
          if (u.origin === AUTH_ORIGIN) return authPages.fetch(forwarded);
          if (u.origin === ctx.config.appOrigin) return ctx.app(forwarded);
          if (u.host === "mcp.meetmilton.com") return ctx.mcp(forwarded);
          throw new Error("external_network_refused");
        };
        const testOwnerNative = new URL(ownerUrl);
        testOwnerNative.searchParams.set(
          "options",
          "-c role=milton_auth_owner",
        );
        const owners = ownerPools(testOwnerNative.href, ownerUrl.href);
        pools.push(owners.native, owners.writing);
        const quiet = async () =>
          JSON.stringify(
            (
              await owner.query(
                "select (select count(*) from milton_guard.mail_job) mail,(select count(*) from users where test_account) marked",
              )
            ).rows[0],
          ) +
          JSON.stringify([
            ctx.stripe.customers,
            ctx.stripe.subscriptions,
            ctx.mail.length,
          ]);

        ctx.testAccountEnv = {
          authAssets,
          authPages,
          dispatch,
          owners,
          quiet,
          getMcpRequests: () => mcpRequests,
          setMcpRequests: (n: number) => {
            mcpRequests = n;
          },
          nextCheckClient: () => ++checkClient,
        };
        return ctx.testAccountEnv;
      },

      ensureLoopbackServers: async () => {
        if (ctx.loopbackServers) return ctx.loopbackServers;
        const env = await ctx.ensureTestAccountEnv();
        const clearRates = () =>
          owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
        const listen = (
          service: (
            req: Request,
            bindings: HttpBindings | Http2Bindings,
          ) => Response | Promise<Response>,
        ) =>
          new Promise<number>((resolve) => {
            servers.push(
              serve(
                { fetch: service, port: 0, hostname: "127.0.0.1" },
                (info) => resolve(info.port),
              ),
            );
          });
        const ports = new Map<string, number>();
        const loopback =
          (from: string): Fetch =>
          (target, init) =>
            new Promise<Response>((resolve, reject) => {
              const u = new URL(target);
              const targetPort = ports.get(u.origin);
              if (!targetPort)
                return reject(new Error("external_network_refused"));
              const headers = new Headers(init.headers);
              headers.set("Host", u.host);
              if (!headers.has("X-Forwarded-For"))
                headers.set("X-Forwarded-For", `${from}, 192.0.2.1`);
              const body =
                init.body === undefined || init.body === null
                  ? undefined
                  : typeof init.body === "string" ||
                      init.body instanceof URLSearchParams
                    ? String(init.body)
                    : init.body instanceof Uint8Array
                      ? init.body
                      : reject(new Error("unsupported_body"));
              if (
                init.body instanceof URLSearchParams &&
                !headers.has("Content-Type")
              )
                headers.set(
                  "Content-Type",
                  "application/x-www-form-urlencoded",
                );
              if (body !== undefined)
                headers.set(
                  "Content-Length",
                  String(Buffer.byteLength(body as string)),
                );
              const sent = httpRequest(
                {
                  host: "127.0.0.1",
                  port: targetPort,
                  method: init.method ?? "GET",
                  path: u.pathname + u.search,
                  headers: Object.fromEntries(headers),
                  signal: init.signal ?? undefined,
                },
                (incoming) => {
                  const chunks: Buffer[] = [];
                  incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
                  incoming.on("error", reject);
                  incoming.on("end", () => {
                    const received = new Headers();
                    for (const [name, value] of Object.entries(
                      incoming.headers,
                    ))
                      for (const one of [value ?? []].flat())
                        received.append(name, one);
                    const status = incoming.statusCode!;
                    resolve(
                      new Response(
                        [101, 204, 205, 304].includes(status)
                          ? null
                          : Buffer.concat(chunks),
                        { status, headers: received },
                      ),
                    );
                  });
                },
              );
              sent.on("error", reject);
              sent.end(body);
            });
        const loopConfig: RuntimeConfig = {
          ...ctx.config,
          authFetch: ((input: string, init: RequestInit) =>
            loopback("203.0.113.250")(
              String(input),
              init,
            )) as RuntimeConfig["authFetch"],
        };
        ports.set(
          ctx.config.appOrigin,
          await listen(
            cloudRequests(loopConfig, createMiltonApp(loopConfig, true)),
          ),
        );
        ports.set(
          AUTH_ORIGIN,
          await listen(createAuthCloudApp(ctx.nativeService, env.authAssets)),
        );
        ports.set(
          new URL(ctx.config.resource).origin,
          await listen(createMcpApp(ctx.mcpConfig)),
        );
        ports.set(ADMIT_ORIGIN, await listen(ctx.invoke));
        let admittedOverLoopback = 0;
        ctx.admitVia = async (req) => {
          admittedOverLoopback++;
          return loopback("203.0.113.252")(req.url, {
            method: req.method,
            headers: req.headers,
            body: await req.text(),
            signal: req.signal,
          });
        };
        const refused = await loopback("203.0.113.253")(
          ADMIT_ORIGIN + "/internal/auth/admit",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${nativeConfig.AUTH_ADMISSION_SECRET}`,
              "Content-Type": "application/json",
            },
            body: "{}",
          },
        );
        assert.equal(refused.status, 403, "no ID token, no admission");

        const outbound: string[] = [];
        const local = (host: string) =>
          ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
        const realFetch = globalThis.fetch;
        globalThis.fetch = (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const target = new URL(input instanceof Request ? input.url : input);
          if (target.origin === AUTH_ORIGIN)
            return loopback("203.0.113.251")(target.href, {
              method: input instanceof Request ? input.method : init?.method,
              headers: input instanceof Request ? input.headers : init?.headers,
              body: init?.body,
              signal: init?.signal,
            });
          if (!local(target.hostname)) {
            outbound.push(target.origin);
            throw new Error("outbound_request_refused");
          }
          return realFetch(input, init);
        }) as typeof fetch;
        const guarded = <T extends (...args: never[]) => unknown>(
          original: T,
          scheme: string,
        ) =>
          ((...args: unknown[]) => {
            const [first, second] = args;
            const options = (
              typeof first === "string" || first instanceof URL
                ? new URL(first)
                : (first ?? second ?? {})
            ) as { hostname?: string | null; host?: string | null };
            const host = options.hostname ?? options.host ?? "localhost";
            if (!local(host)) {
              outbound.push(`${scheme}://${host}`);
              throw new Error("outbound_request_refused");
            }
            return (original as unknown as (...all: unknown[]) => unknown)(
              ...args,
            );
          }) as unknown as T;
        const builtins = [
          [http, "http"],
          [https, "https"],
        ] as const;
        const saved = builtins.map(([mod]) => [mod.request, mod.get]);
        for (const [mod, scheme] of builtins) {
          mod.request = guarded(mod.request, scheme);
          mod.get = guarded(mod.get, scheme);
        }
        syncBuiltinESMExports();
        ctx.restoreOutbound = () => {
          globalThis.fetch = realFetch;
          builtins.forEach(([mod], i) => {
            mod.request = saved[i]![0]!;
            mod.get = saved[i]![1]!;
          });
          syncBuiltinESMExports();
        };

        ctx.loopbackServers = {
          ports,
          loopback,
          clearRates,
          outbound,
          getAdmittedOverLoopback: () => admittedOverLoopback,
          appConfig: loopConfig,
        };
        return ctx.loopbackServers;
      },

      dispose: async () => {
        ctx.restoreOutbound();
        for (const server of servers)
          if ("closeAllConnections" in server) {
            server.closeAllConnections();
            server.close();
          }
        await Promise.allSettled([...pools.map(endPool), closeDatabasePools()]);
        cluster.stop();
      },
    };

    return ctx;
  } catch (error) {
    for (const server of servers)
      if ("closeAllConnections" in server) {
        server.closeAllConnections();
        server.close();
      }
    await Promise.allSettled([...pools.map(endPool), closeDatabasePools()]);
    cluster.stop();
    throw error;
  }
}
