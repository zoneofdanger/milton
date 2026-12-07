import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  readFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  createLocalJWKSet,
} from "jose";
import { createEmailVerificationToken } from "better-auth/api";
import { randomUUID, createHash, createHmac, randomBytes } from "node:crypto";
import pg from "pg";
import { bundleFixture } from "./bundle-fixture.ts";
import { httpFixture } from "./http-fixture.ts";
import { checkRuntimeRole } from "../src/roles.ts";
import { disposable } from "./disposable.ts";
import { endPool } from "./cluster.ts";
import {
  allowOutput,
  openOutput,
  provisionFixedApp,
  provisionToOutput,
  type OutputFs,
} from "./provision.ts";
import * as nodeFs from "node:fs";
import { fixtureConfig } from "../test/fixture-config.ts";
import { AUTH_MIGRATIONS } from "./migrations.ts";
import {
  deliverMail,
  openMail,
  verificationLinkFits,
  type MailJob,
} from "../src/mail.ts";
import { createProvider } from "../src/provider.ts";
import { transport } from "../src/adapter.ts";
import { AUTH_ORIGIN, ISSUER, safeError } from "../src/config.ts";
import { APP_SCHEME_ERROR } from "../src/http.ts";

const p = await disposable();
const secret = () => randomBytes(32).toString("hex");
/** The `where` of each auth_request line `run` logs (src/provider.ts); the
 * rest of console.error passes through. */
async function requestWheres<T>(run: () => Promise<T>) {
  const wheres: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    if (args[0] === "auth_request")
      wheres.push((JSON.parse(String(args[1])) as { where?: unknown }).where);
    else original(...args);
  };
  try {
    return { result: await run(), wheres };
  } finally {
    console.error = original;
  }
}
// Direct handler calls come from one fixed client; network buckets key on it.
const TEST_PEER = "127.0.0.1";
const config = fixtureConfig();
const admissions: Record<string, unknown>[] = [];
// The app's answer to each admission; a test sets 503 to refuse one, and
// onAdmit runs inside the admitting request.
let admitStatus = 204;
let preserveStatus = 204;
let onAdmit: ((subject: string) => void) | undefined;
const mail: { to: string; url: string; kind: "reset" | "verify" }[] = [];
// No real DNS: no-mail.example stands for a domain that takes no mail.
const mailDomain = async (domain: string) =>
  domain === "no-mail.example"
    ? ("undeliverable" as const)
    : ("deliverable" as const);
const boundaries = {
  mailDomain,
  fetch: async (input: string | URL | Request, init?: RequestInit) => {
    if (
      String(input) ===
      config.AUTH_ADMISSION_URL + "/internal/auth/preserve-eligibility"
    )
      return new Response(null, { status: preserveStatus });
    if (String(input) === config.AUTH_ADMISSION_URL + "/internal/auth/admit") {
      const admission = JSON.parse(String(init?.body)) as Record<
        string,
        unknown
      >;
      admissions.push(admission);
      onAdmit?.(String(admission.subject));
      return new Response(null, { status: admitStatus });
    }
    throw new Error("external_network_refused");
  },
  // Client metadata documents served by fictional AIs, by URL; every fetch
  // is recorded.
  clientDocument: async (url: RequestInfo | URL) => {
    documentFetches.push(String(url));
    const document = clientDocuments.get(String(url));
    if (!document) throw new Error("external_network_refused");
    return Response.json(document);
  },
};
const clientDocuments = new Map<string, Record<string, unknown>>();
const documentFetches: string[] = [];
const pools: pg.Pool[] = [];
let groups = 0;
const group = (name: string) => {
  groups++;
  console.log(`PASS ${name}`);
};
try {
  const nativeUrl = new URL("../migrations/001-native.up.sql", import.meta.url);
  assert(existsSync(nativeUrl), "reviewed native baseline required");
  await p.owner.query(readFileSync(nativeUrl, "utf8"));
  // Fictional retained data, unrelated storage and native rows survive the upgrade.
  await p.owner.query(
    `CREATE SCHEMA fictional_writing; CREATE TABLE fictional_writing.saved(id text PRIMARY KEY,body text); INSERT INTO fictional_writing.saved VALUES('fictional','fictional writing'); CREATE SCHEMA neon_auth; CREATE TABLE neon_auth.retained(value text); INSERT INTO neon_auth.retained VALUES('fictional');`,
  );
  await p.owner.query(
    `INSERT INTO milton_auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES('preserved','Fictional migration','preserved@example.com',true,now(),now());`,
  );
  await p.owner.query(
    `insert into milton_auth.account(id,"accountId","providerId","userId","createdAt","updatedAt") values('preserved-account','fictional-migration-subject','google','preserved',now(),now())`,
  );
  await p.owner.query(
    `insert into milton_auth.session(id,"userId",token,"expiresAt","createdAt","updatedAt") values('preserved-session','preserved',$1,now()+interval '1 day',now(),now());`,
    [secret()],
  );
  const preservedNative = await p.owner.query(
    `select (select row_to_json(a) from milton_auth.account a where id='preserved-account') as account,(select row_to_json(s) from milton_auth.session s where id='preserved-session') as session`,
  );
  const digest = (v: unknown) =>
    createHash("sha256").update(JSON.stringify(v)).digest("hex");
  await p.owner.query(
    `insert into milton_auth.verification(id,identifier,value,"expiresAt","createdAt","updatedAt") values('fictional-pre-upgrade','reset-password:fictional-pre-upgrade','preserved',now()+interval '1 hour',now(),now()),('fictional-non-recovery','fictional-non-recovery','fictional-non-recovery',now()+interval '1 hour',now(),now())`,
  );
  // 009 replaces consent_gate's body only: its owner, SECURITY DEFINER, search
  // path, privileges and trigger stay as 008 left them.
  const consentGate = async () =>
    (
      await p.owner.query(
        `select p.proowner::regrole::text owner,p.prosecdef definer,p.proconfig config,p.proacl::text acl,
          p.proacl is not null and not exists(select 1 from aclexplode(p.proacl) a where a.grantee=0) and not has_function_privilege('milton_auth_runtime',p.oid,'EXECUTE')
           and not has_function_privilege('milton_app_runtime',p.oid,'EXECUTE') and not has_function_privilege('milton_mcp_runtime',p.oid,'EXECUTE') owner_only,
          array(select t.tgrelid::regclass::text||':'||t.tgname from pg_trigger t where t.tgfoid=p.oid order by 1) triggers
          from pg_proc p where p.oid='milton_guard.consent_gate()'::regprocedure`,
      )
    ).rows[0];
  // 010 replaces cleanup_operation's body only: its owner, SECURITY DEFINER,
  // search path and privileges stay as 008 left them.
  const cleanupOperation = async () =>
    (
      await p.owner.query(
        `select p.proowner::regrole::text owner,p.prosecdef definer,p.proconfig config,p.proacl::text acl,
          p.proacl is not null and not exists(select 1 from aclexplode(p.proacl) a where a.grantee=0)
           and not has_function_privilege('public',p.oid,'EXECUTE')
           and has_function_privilege('milton_app_runtime',p.oid,'EXECUTE')
           and not has_function_privilege('milton_auth_runtime',p.oid,'EXECUTE')
           and not has_function_privilege('milton_mcp_runtime',p.oid,'EXECUTE') app_only
          from pg_proc p where p.oid='milton_guard.cleanup_operation(text,integer)'::regprocedure`,
      )
    ).rows[0];
  let before009: unknown, before010: unknown;
  // The rest over rows 001 left; this suite never needs 007.
  for (const n of AUTH_MIGRATIONS.filter(
    (n) => n !== "001-native" && n !== "007-connection-key-status",
  )) {
    if (n === "009-approvals-per-client") before009 = await consentGate();
    if (n === "010-safe-cleanup-json") before010 = await cleanupOperation();
    await p.owner.query(
      readFileSync(
        new URL(`../migrations/${n}.up.sql`, import.meta.url),
        "utf8",
      ),
    );
  }
  assert.deepEqual(await consentGate(), before009);
  assert.deepEqual(before009, {
    owner: "milton_auth_owner",
    definer: true,
    config: ["search_path=pg_catalog, pg_temp"],
    acl: (before009 as { acl: string }).acl,
    owner_only: true,
    triggers: ['milton_auth."oauthConsent":consent_binding'],
  });
  assert.deepEqual(await cleanupOperation(), before010);
  assert.deepEqual(before010, {
    owner: "milton_auth_owner",
    definer: true,
    config: ["search_path=pg_catalog, pg_temp"],
    acl: (before010 as { acl: string }).acl,
    app_only: true,
  });
  // Recovery005 retires only the pre-upgrade reset proof.
  for (const [id, n] of [
    ["fictional-pre-upgrade", 0],
    ["fictional-non-recovery", 1],
  ] as const)
    assert.equal(
      (
        await p.owner.query(
          "select count(*)::int n from milton_auth.verification where id=$1",
          [id],
        )
      ).rows[0].n,
      n,
    );
  assert.equal(
    (await p.owner.query('select count(*)::int as n from milton_auth."user"'))
      .rows[0].n,
    1,
  );
  // Every pre-upgrade column keeps its value; the upgrade only adds columns.
  const upgraded = (
    await p.owner.query(
      `select (select row_to_json(a) from milton_auth.account a where id='preserved-account') as account,(select row_to_json(s) from milton_auth.session s where id='preserved-session') as session`,
    )
  ).rows[0];
  for (const part of ["account", "session"] as const) {
    const before: Record<string, unknown> = preservedNative.rows[0][part];
    assert.equal(
      digest(Object.keys(before).map((column) => upgraded[part][column])),
      digest(Object.values(before)),
      part,
    );
  }
  assert.equal(
    (await p.owner.query("select body from fictional_writing.saved")).rows[0]
      .body,
    "fictional writing",
  );
  assert.equal(
    (await p.owner.query("select value from neon_auth.retained")).rows[0].value,
    "fictional",
  );
  group(
    "additive migrations preserve native rows and retire pre-upgrade reset proofs",
  );
  {
    // The real migrator, killed at its ledger write after 007's work: the
    // schema and the ledger must agree (both applied or neither).
    const o = p.configs.owner!;
    const ownerUrl = new URL(`postgresql://127.0.0.1:${o.port}/${o.database}`);
    ownerUrl.username = String(o.user);
    ownerUrl.password = String(o.password);
    ownerUrl.searchParams.set("options", "-c role=milton_auth_owner");
    let stderr = "";
    const migrate = (
      runner = new URL("./migrate.ts", import.meta.url).pathname,
    ) =>
      new Promise<number | null>((resolve) => {
        stderr = "";
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", runner, "up", "--apply"],
          {
            env: {
              PATH: process.env.PATH,
              LC_ALL: "C",
              NODE_EXTRA_CA_CERTS: p.caPath,
              AUTH_OWNER_DATABASE_URL: ownerUrl.href,
            },
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        child.stderr.on("data", (d) => (stderr += d));
        child.on("exit", resolve);
      });
    const admin = new pg.Pool({
      host: "127.0.0.1",
      port: o.port,
      user: "disposable_cluster",
      database: o.database,
      max: 2,
    });
    pools.push(admin);
    const agreed = async () => {
      const r = (
        await admin.query(
          "select to_regprocedure('milton_guard.connection_key_status(text,text,text)') is not null as schema, exists(select 1 from milton_credential.migration_ledger where name='007-connection-key-status') as ledger",
        )
      ).rows[0];
      assert.equal(r.schema, r.ledger, "native 007 schema and ledger disagree");
      return r.schema as boolean;
    };
    const killedAtLedgerWrite = async () => {
      const blocker = await admin.connect();
      try {
        // EXCLUSIVE blocks only the ledger insert, not its reads.
        await blocker.query(
          "begin; lock table milton_credential.migration_ledger in exclusive mode",
        );
        const exit = migrate();
        let pid: number | undefined;
        for (let n = 0; n < 400 && !pid; n++) {
          pid = (
            await admin.query(
              "select pid from pg_stat_activity where usename='fictional_migrator' and wait_event_type='Lock' and query ~* '^insert into milton_credential.migration_ledger'",
            )
          ).rows[0]?.pid;
          if (!pid) await new Promise((r) => setTimeout(r, 25));
        }
        assert(pid, "migrator reached its ledger write");
        await admin.query("select pg_terminate_backend($1)", [pid]);
        assert.notEqual(await exit, 0);
      } finally {
        await blocker.query("rollback");
        blocker.release();
      }
    };
    // 001-006 are applied above; record them so the runner has only 007 left.
    await p.owner.query(
      "create table milton_credential.migration_ledger(name text primary key)",
    );
    await p.owner.query(
      "insert into milton_credential.migration_ledger select unnest($1::text[])",
      [AUTH_MIGRATIONS.filter((n) => n !== "007-connection-key-status")],
    );
    await killedAtLedgerWrite();
    assert.equal(await agreed(), false);
    // A file that ends or rewinds the runner's transaction gets no ledger row
    // (a COMMIT is caught after the fact: its work is committed). A fixture
    // copy of the runner reads a 007 whose grant line carries the variant.
    const fixture = mkdtempSync(join(tmpdir(), "milton-migrate-fixture-"));
    try {
      mkdirSync(join(fixture, "scripts"));
      mkdirSync(join(fixture, "migrations"));
      const runner = readFileSync(
        new URL("./migrate.ts", import.meta.url),
        "utf8",
      );
      const fixtureRunner = runner
        .replaceAll('"../src/', `"${new URL("../src/", import.meta.url).href}`)
        .replace('from "pg"', `from "${import.meta.resolve("pg")}"`)
        .replace(
          '"./migrations.ts"',
          `"${new URL("./migrations.ts", import.meta.url).href}"`,
        );
      assert(
        !/"\.\.\/src\/|from "pg"|"\.\/migrations\.ts"/.test(fixtureRunner),
      );
      writeFileSync(join(fixture, "scripts", "migrate.ts"), fixtureRunner);
      for (const file of readdirSync(
        new URL("../migrations/", import.meta.url),
      ))
        writeFileSync(
          join(fixture, "migrations", file),
          readFileSync(
            new URL(`../migrations/${file}`, import.meta.url),
            "utf8",
          ),
        );
      const grant =
        /^(GRANT EXECUTE ON FUNCTION milton_guard\.connection_key_status.*;)$/m;
      const up = join(
        fixture,
        "migrations",
        "007-connection-key-status.up.sql",
      );
      const original = readFileSync(up, "utf8");
      assert.match(original, grant);
      for (const [suffix, refused] of [
        [" COMMIT;", true],
        // The chained transaction stays open and recreates a guessable name.
        [" COMMIT AND CHAIN; SAVEPOINT migration_file;", true],
        // Undoing the file's work in place must not leave its ledger row.
        [" ROLLBACK TO SAVEPOINT migration_file;", false],
      ] as const) {
        writeFileSync(up, original.replace(grant, `$1${suffix}`));
        assert.notEqual(
          await migrate(join(fixture, "scripts", "migrate.ts")),
          0,
          suffix,
        );
        if (refused)
          assert.match(
            stderr,
            /007-connection-key-status\.up\.sql .*MIGRATION_MUST_NOT_MANAGE_TRANSACTION/,
            suffix,
          );
        const r = (
          await admin.query(
            "select to_regprocedure('milton_guard.connection_key_status(text,text,text)') is not null as schema, exists(select 1 from milton_credential.migration_ledger where name='007-connection-key-status') as ledger",
          )
        ).rows[0];
        assert.equal(r.ledger, false, suffix);
        if (r.schema)
          await p.owner.query(
            "DROP FUNCTION milton_guard.connection_key_status(text,text,text)",
          );
      }
    } finally {
      rmSync(fixture, { recursive: true });
    }
    assert.equal(await migrate(), 0);
    assert.equal(await agreed(), true);
    assert.equal(
      (
        await admin.query(
          "select count(*)::int n from milton_credential.migration_ledger",
        )
      ).rows[0].n,
      AUTH_MIGRATIONS.length,
    );
    group(
      "native migrator killed at its ledger write leaves schema and ledger agreeing; a file ending its own transaction gets no ledger row",
    );
  }
  const authPool = new pg.Pool(p.configs.auth),
    appPool = new pg.Pool(p.configs.app),
    mcpPool = new pg.Pool(p.configs.mcp);
  pools.push(authPool, appPool, mcpPool);
  {
    // Each owner refusal that needs a database prints its code
    // (docs/accounts.md): a runtime login is not the owner.
    const code = async (work: Promise<unknown>) =>
      work.then(
        () => "none",
        (error: unknown) => safeError(error).code,
      );
    assert.equal(
      await code(provisionFixedApp(authPool, config)),
      "OWNER_ROLE_REQUIRED",
    );
    const a = p.configs.auth!;
    const runtimeUrl = new URL(
      `postgresql://127.0.0.1:${a.port}/${a.database}`,
    );
    runtimeUrl.username = String(a.user);
    runtimeUrl.password = String(a.password);
    for (const [script, args, label] of [
      ["maintain.ts", ["--apply"], "auth_maintenance"],
      ["migrate.ts", ["up", "--apply"], "auth_migration"],
    ] as const) {
      let stderr = "";
      const exit = await new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            new URL(`./${script}`, import.meta.url).pathname,
            ...args,
          ],
          {
            env: {
              PATH: process.env.PATH,
              LC_ALL: "C",
              NODE_EXTRA_CA_CERTS: p.caPath,
              AUTH_OWNER_DATABASE_URL: runtimeUrl.href,
            },
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        child.stderr.on("data", (d) => (stderr += d));
        child.on("exit", resolve);
      });
      assert.equal(exit, 1, script);
      assert.match(stderr, new RegExp(`${label}.*OWNER_ROLE_REQUIRED`), script);
      assert(!stderr.includes(String(a.password)), script);
    }
    group("owner refusals print their codes: a runtime login is not the owner");
  }
  let client: { AUTH_APP_CLIENT_ID: string; AUTH_APP_CLIENT_SECRET: string };
  {
    // Provisioning into its output file: every failure leaves the file, a
    // failure before COMMIT promotes nothing, and a failure at COMMIT leaves
    // the secret on disk (docs/accounts.md).
    const outDir = mkdtempSync(join(tmpdir(), "milton-owner-out-"));
    const promoted = async () =>
      (
        await p.owner.query(
          `select coalesce((select array_agg(client_id) from milton_guard.first_party_policy),'{}') policy,
            (select count(*)::int from milton_auth."oauthClient" where "skipConsent") promoted`,
        )
      ).rows[0] as { policy: string[]; promoted: number };
    const reserve = (name: string) => {
      const output = allowOutput(join(outDir, name), outDir);
      return { output, fd: openOutput(output) };
    };
    const injected = (code: string) =>
      Object.assign(new Error("injected"), { code });
    // Wraps a pool so `onQuery` sees each statement, on the pool or on a
    // connection it lends, before `run` sends it.
    const wrap = (
      onQuery: (
        text: string,
        run: () => Promise<pg.QueryResult>,
      ) => Promise<pg.QueryResult>,
    ) => {
      const query =
        (target: { query: (...args: never[]) => unknown }) =>
        (...args: unknown[]) =>
          onQuery(String(args[0]), () =>
            (target.query as (...a: unknown[]) => Promise<pg.QueryResult>)(
              ...args,
            ),
          );
      const lend = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(t, property) {
            if (property === "query")
              return query(t as { query: (...args: never[]) => unknown });
            const value = Reflect.get(t, property, t);
            return typeof value === "function" ? value.bind(t) : value;
          },
        });
      return new Proxy(p.owner, {
        get(target, property) {
          if (property === "query") return query(target);
          if (property === "connect")
            return async () => lend(await target.connect());
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    const left = async (
      name: string,
      pool: pg.Pool,
      fs?: OutputFs,
    ): Promise<{ left: string; code: string }> => {
      const { output, fd } = reserve(name);
      const result = await provisionToOutput(output, fd, pool, config, fs);
      assert(!result.ok, name);
      return { left: result.left, code: safeError(result.error).code };
    };
    try {
      // Another provisioner stores its client between this one's first
      // check and its locked check: refused after registration.
      const racer = "fictional-concurrent-provisioner";
      let raced = false;
      const racing = wrap(async (text, run) => {
        const result = await run();
        if (!raced && text.includes("from milton_guard.first_party_policy")) {
          raced = true;
          await p.owner.query(
            "insert into milton_guard.first_party_policy(client_id) values($1)",
            [racer],
          );
        }
        return result;
      });
      assert.deepEqual(await left("raced.json", racing), {
        left: "OUTPUT_RESERVATION_LEFT",
        code: "APP_PROVISION_CONCURRENT",
      });
      assert.deepEqual(await promoted(), { policy: [racer], promoted: 0 });
      await p.owner.query(
        "delete from milton_guard.first_party_policy where client_id=$1",
        [racer],
      );
      // The disk fills partway through the secret, or the sync fails.
      let writes = 0;
      assert.deepEqual(
        await left("full.json", p.owner, {
          ...nodeFs,
          writeSync: ((fd: number, bytes: Buffer, at: number) => {
            if (writes++) throw injected("ENOSPC");
            return nodeFs.writeSync(fd, bytes, at, 10);
          }) as typeof nodeFs.writeSync,
        }),
        { left: "OUTPUT_RESERVATION_LEFT", code: "ENOSPC" },
      );
      assert.equal(statSync(join(outDir, "full.json")).size, 10);
      assert.deepEqual(
        await left("unsynced.json", p.owner, {
          ...nodeFs,
          fsyncSync: () => {
            throw injected("EIO");
          },
        }),
        { left: "OUTPUT_RESERVATION_LEFT", code: "EIO" },
      );
      // The file synced but its directory's sync fails: still rolled back,
      // and the directory's descriptor is closed too. The file's descriptor
      // closes before the directory opens, so they can share a number: only
      // a close after the directory opened counts, and fstat must then fail
      // with EBADF at once, before anything else can open a file and reuse it.
      let syncs = 0;
      const dirFds: number[] = [];
      const dirClosed: (string | undefined)[] = [];
      assert.deepEqual(
        await left("undirsynced.json", p.owner, {
          ...nodeFs,
          openSync: ((...args: Parameters<typeof nodeFs.openSync>) => {
            const fd = nodeFs.openSync(...args);
            dirFds.push(fd);
            return fd;
          }) as typeof nodeFs.openSync,
          fsyncSync: (fd: number) => {
            if (syncs++) throw injected("EIO");
            nodeFs.fsyncSync(fd);
          },
          closeSync: (fd: number) => {
            nodeFs.closeSync(fd);
            if (fd !== dirFds[0]) return;
            try {
              nodeFs.fstatSync(fd);
              dirClosed.push("still open");
            } catch (error) {
              dirClosed.push((error as NodeJS.ErrnoException).code);
            }
          },
        }),
        { left: "OUTPUT_RESERVATION_LEFT", code: "EIO" },
      );
      assert.equal(syncs, 2);
      assert.equal(dirFds.length, 1);
      assert.deepEqual(dirClosed, ["EBADF"]);
      assert.deepEqual(await promoted(), { policy: [], promoted: 0 });
      // COMMIT reaches the server but its answer is lost: the secret is
      // already synced, so the file holds the app's secret.
      let locked = false;
      const lost = wrap(async (text, run) => {
        if (text.startsWith("lock table milton_guard.first_party_policy"))
          locked = true;
        const result = await run();
        if (locked && text === "commit") throw injected("08006");
        return result;
      });
      assert.deepEqual(await left("lost.json", lost), {
        left: "OUTPUT_HOLDS_SECRET",
        code: "08006",
      });
      client = JSON.parse(readFileSync(join(outDir, "lost.json"), "utf8"));
      assert.equal(statSync(join(outDir, "lost.json")).mode & 0o777, 0o600);
      assert.deepEqual(await promoted(), {
        policy: [client.AUTH_APP_CLIENT_ID],
        promoted: 1,
      });
      // The real script, as an owner runs it, refuses a second app and
      // leaves its (empty) reservation with the second line.
      const o = p.configs.owner!;
      const ownerUrl = new URL(
        `postgresql://127.0.0.1:${o.port}/${o.database}`,
      );
      ownerUrl.username = String(o.user);
      ownerUrl.password = String(o.password);
      ownerUrl.searchParams.set("options", "-c role=milton_auth_owner");
      const again = await new Promise<{ exit: number | null; stderr: string }>(
        (resolve) => {
          let stderr = "";
          const child = spawn(
            process.execPath,
            [
              "--experimental-strip-types",
              new URL("./provision.ts", import.meta.url).pathname,
              "--apply",
              join(outDir, "again.json"),
            ],
            {
              env: {
                ...Object.fromEntries(
                  Object.entries(config)
                    .filter(([, v]) => v !== undefined)
                    .map(([k, v]) => [k, String(v)]),
                ),
                PATH: process.env.PATH,
                LC_ALL: "C",
                NODE_EXTRA_CA_CERTS: p.caPath,
                AUTH_OWNER_DATABASE_URL: ownerUrl.href,
                MILTON_OWNER_OUTPUT_DIR: outDir,
              },
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          child.stderr.on("data", (d) => (stderr += d));
          child.on("exit", (exit) => resolve({ exit, stderr }));
        },
      );
      assert.equal(again.exit, 1);
      assert.match(
        again.stderr,
        /auth_provision.*APP_ALREADY_PROVISIONED[\s\S]*auth_provision.*OUTPUT_RESERVATION_LEFT/,
      );
      assert(!again.stderr.includes(String(o.password)));
      assert.equal(statSync(join(outDir, "again.json")).size, 0);
      // Nothing was ever removed.
      assert.deepEqual(readdirSync(outDir).sort(), [
        "again.json",
        "full.json",
        "lost.json",
        "raced.json",
        "undirsynced.json",
        "unsynced.json",
      ]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
    group(
      "provisioning leaves its output file on every failure: a lost race, a full disk or a failed file or directory sync promote nothing, a lost COMMIT answer leaves the secret on disk, and the script refuses a second app",
    );
  }
  config.AUTH_APP_CLIENT_ID = client.AUTH_APP_CLIENT_ID;
  const service = createProvider(config, { pool: authPool, boundaries });
  let cookie = "";
  const cookies = new Map<string, string>();
  const drain = () =>
    deliverMail(authPool, config, async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as {
        to: string[];
        reply_to: string;
        text: string;
        subject: string;
      };
      assert.equal(message.reply_to, "support@meetmilton.com");
      mail.push({
        to: message.to[0]!,
        url: message.text.split("\n")[0]!.split(": ").slice(1).join(": "),
        kind: message.subject.startsWith("Verify") ? "verify" : "reset",
      });
      return new Response(null, { status: 200 });
    });
  const tokenOf = (url: string) =>
    new URL(url).searchParams.get("token") ??
    decodeURIComponent(new URL(url).pathname.split("/").at(-1)!);
  async function call(
    path: string,
    body?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    const response = await service.handler(
      new Request(ISSUER + path, {
        method: body ? "POST" : "GET",
        headers: {
          origin: AUTH_ORIGIN,
          ...(cookie ? { cookie } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      TEST_PEER,
    );
    await drain();
    for (const update of response.headers.getSetCookie()) {
      const pair = update.split(";")[0]!;
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      if (/max-age=0/i.test(update)) cookies.delete(name);
      else cookies.set(name, pair.slice(i + 1));
    }
    cookie = [...cookies].map(([k, v]) => k + "=" + v).join("; ");
    return response;
  }
  // Discovery advertises only the client authentication Milton accepts.
  for (const path of [
    "/.well-known/openid-configuration",
    "/.well-known/oauth-authorization-server",
  ]) {
    const response = await service.handler(
      new Request(ISSUER + path),
      TEST_PEER,
    );
    assert.equal(response.status, 200);
    const metadata = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(metadata.token_endpoint_auth_methods_supported, [
      "none",
      "client_secret_basic",
      "client_secret_post",
    ]);
    assert.deepEqual(metadata.introspection_endpoint_auth_methods_supported, [
      "client_secret_post",
    ]);
    // A public client revokes its own refresh token with its client ID.
    assert.deepEqual(metadata.revocation_endpoint_auth_methods_supported, [
      "none",
      "client_secret_basic",
      "client_secret_post",
    ]);
    // The wrapper refuses the claims parameter, and native refuses
    // prompt=select_account; prompt=create lands on sign-in, not sign-up.
    assert.equal(metadata.claims_parameter_supported, false);
    assert.deepEqual(metadata.prompt_values_supported, [
      "login",
      "consent",
      "none",
    ]);
    for (const key of [
      "dpop_signing_alg_values_supported",
      "token_endpoint_auth_signing_alg_values_supported",
      "introspection_endpoint_auth_signing_alg_values_supported",
      "revocation_endpoint_auth_signing_alg_values_supported",
    ])
      assert(!(key in metadata), key);
    assert.equal(metadata.backchannel_logout_supported, false);
    assert.equal(metadata.backchannel_logout_session_supported, false);
  }
  group("discovery metadata advertises only supported client authentication");
  let password = " Ｆｉｃｔｉｏｎａｌ 🌲 password with spaces ";
  const email = "person@example.com";
  assert.equal(
    (
      await call("/sign-up/email", {
        email,
        password,
        name: "Fictional Person",
      })
    ).status,
    200,
  );
  assert.equal(mail.length, 1);
  assert.equal(cookie, "");
  assert.equal((await call("/sign-in/email", { email, password })).status, 403);
  // The built pages over this service: following the mailed link shows a
  // page and changes nothing, whoever fetches it and however often (a mail
  // scanner or previewer fetches every link); only the page's own POST
  // verifies, and lands where verification always has.
  const { createApp }: typeof import("../src/app.tsx") = await import(
    new URL("../dist/app.js", import.meta.url).href
  );
  const pages = createApp(
    service,
    new URL("../dist/public/", import.meta.url).pathname,
  );
  const isVerified = async () =>
    (
      await authPool.query(
        'select "emailVerified" as v from milton_auth."user" where email=$1',
        [email],
      )
    ).rows[0].v as boolean;
  const follow = async (url: string, headers: Record<string, string> = {}) => {
    const page = await pages.request(url, { headers });
    assert.equal(page.status, 200, "the link shows a page");
    assert.equal(page.headers.getSetCookie().length, 0);
    const token = /name="token" value="([^"]*)"/.exec(await page.text())?.[1];
    assert(token, "the page carries the token");
    return token;
  };
  const confirm = async (token: string, origin = AUTH_ORIGIN) => {
    const r = await pages.request(AUTH_ORIGIN + "/form/verify-email", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token }).toString(),
    });
    assert.equal(
      r.headers.getSetCookie().length,
      0,
      "verifying never signs in",
    );
    const html = await r.text();
    return {
      status: r.status,
      landing: /<a href="([^"]*)">Continue<\/a>/
        .exec(html)?.[1]
        ?.replaceAll("&amp;", "&"),
    };
  };
  for (const headers of [
    {},
    { "user-agent": "Mozilla/5.0 (compatible; FictionalLinkScanner/1.0)" },
    { cookie: "__Secure-better-auth.session_token=fictional" },
    { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate" },
  ] as Record<string, string>[])
    for (let n = 0; n < 5; n++) {
      assert.equal(await follow(mail[0]!.url, headers), tokenOf(mail[0]!.url));
      assert.equal(
        await isVerified(),
        false,
        "following the link verifies nothing",
      );
    }
  const linkToken = await follow(mail[0]!.url);
  // Another site's POST is refused as every form's is.
  assert.equal((await confirm(linkToken, "https://evil.example")).status, 403);
  assert.equal(await isVerified(), false);
  // A garbage or expired token lands where a dead link always has.
  assert.deepEqual(await confirm("fictional-garbage"), {
    status: 200,
    landing: AUTH_ORIGIN + "/security?error=INVALID_TOKEN",
  });
  assert.deepEqual(
    await confirm(
      await createEmailVerificationToken(
        config.AUTH_SECRET,
        email,
        undefined,
        -60,
      ),
    ),
    { status: 200, landing: AUTH_ORIGIN + "/security?error=TOKEN_EXPIRED" },
  );
  assert.equal(await isVerified(), false);
  // The page's POST verifies, after every fetch above.
  assert.deepEqual(await confirm(linkToken), {
    status: 200,
    landing: AUTH_ORIGIN + "/security",
  });
  assert.equal(await isVerified(), true);
  // A used link lands where a second click always has.
  assert.deepEqual(await confirm(linkToken), {
    status: 200,
    landing: AUTH_ORIGIN + "/security",
  });
  assert.equal(
    (
      await call("/sign-in/email", {
        email,
        password: password.normalize("NFKC"),
      })
    ).status,
    200,
  );
  assert(cookie.includes("__Secure-"));
  const session = (await (await call("/get-session")).json()) as {
    session: { id: string };
    user: { id: string };
  };
  assert(session.user.id);
  assert(session.session.id);
  const originalFence = (
    await authPool.query(
      'select "miltonIdentityIncarnation" as i,"miltonSecurityGeneration" as g from milton_auth.session where id=$1',
      [session.session.id],
    )
  ).rows[0];
  await p.owner.query(
    `update milton_auth.session set "updatedAt"=now()-interval '2 days',"expiresAt"=now()+interval '1 hour' where id=$1`,
    [session.session.id],
  );
  assert.equal((await call("/get-session")).status, 200);
  const renewed = (
    await authPool.query(
      `select "miltonIdentityIncarnation" as i,"miltonSecurityGeneration" as g,"expiresAt">now()+interval '6 days' as rolling from milton_auth.session where id=$1`,
      [session.session.id],
    )
  ).rows[0];
  assert.equal(renewed.i, originalFence.i);
  assert.equal(renewed.g, originalFence.g);
  assert.equal(renewed.rolling, true);
  {
    // An account holds at most 64 sessions: the 65th sign-in is refused.
    const c = await p.owner.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('credential.locked',$1,true)", [
        session.user.id,
      ]);
      await c.query(
        `insert into milton_auth.session(id,"userId",token,"expiresAt","createdAt","updatedAt","miltonIdentityIncarnation","miltonSecurityGeneration")
         select 'fictional-filler-'||n,u.id,md5(random()::text||n),now()+interval '1 hour',now(),now(),u."miltonIdentityIncarnation",u."miltonSecurityGeneration"
         from generate_series(1,63) n cross join milton_auth."user" u where u.id=$1`,
        [session.user.id],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    // From its own address, so the sign-in bucket the suite uses is untouched.
    const refused = await service.handler(
      new Request(ISSUER + "/sign-in/email", {
        method: "POST",
        headers: {
          origin: AUTH_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, password }),
      }),
      "198.51.100.64",
    );
    assert.notEqual(refused.status, 200, "a 65th session");
    const count = async () =>
      (
        await p.owner.query(
          'select count(*)::int as n from milton_auth.session where "userId"=$1',
          [session.user.id],
        )
      ).rows[0].n;
    assert.equal(await count(), 64);
    await p.owner.query(
      "delete from milton_auth.session where id like 'fictional-filler-%'",
    );
    assert.equal(await count(), 1);
  }
  {
    // One address takes at most 10 attempts a minute, however many networks
    // ask: the 11th, from an eleventh network, is refused.
    const guessed: number[] = [];
    for (let n = 1; n <= 11; n++)
      guessed.push(
        (
          await service.handler(
            new Request(ISSUER + "/sign-in/email", {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                email: "fictional-guessed@example.com",
                password: "A fictional wrong password " + n,
              }),
            }),
            "203.0.113." + n,
          )
        ).status,
      );
    assert(guessed.slice(0, 10).every((s) => s !== 429));
    assert.equal(guessed[10], 429);
  }
  {
    // A signed-in, verified person asking to resend to their own address gets
    // the generic answer, not native's "already verified".
    const resent = await service.handler(
      new Request(ISSUER + "/send-verification-email", {
        method: "POST",
        headers: {
          origin: AUTH_ORIGIN,
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({ email }),
      }),
      "198.51.100.65",
    );
    assert.equal(resent.status, 200);
  }

  group(
    "native signup; the mailed link's page changes nothing however often it is fetched, its same-origin POST verifies without login (dead, expired and used tokens land as before), and verified password signin",
  );
  assert.equal(
    (
      await call("/change-password", {
        currentPassword: password,
        newPassword: "A different fictional password 123",
        revokeOtherSessions: false,
      })
    ).status,
    200,
  );
  assert.equal((await call("/get-session")).status, 200);
  password = "A different fictional password 123";
  group("native password CAS rotates current session even false flag");
  // The server chooses the reset link's destination, whatever the request named.
  await call("/request-password-reset", {
    email,
    redirectTo: "/ACCOUNT-LOCKED-call-555-0100-now",
  });
  const reset = mail.findLast((m) => m.kind === "reset");
  assert(reset);
  assert.equal(
    reset.url,
    `${ISSUER}/reset-password/${tokenOf(reset.url)}?callbackURL=${encodeURIComponent(AUTH_ORIGIN + "/reset-password")}`,
  );
  const resetRowsBeforeGet = (
    await p.owner.query(
      "select count(*)::int n from milton_auth.verification where identifier like 'reset-password:%'",
    )
  ).rows[0].n;
  const resetRedirect = await service.handler(
    new Request(reset.url),
    TEST_PEER,
  );
  assert.equal(
    resetRedirect.status,
    302,
    "original native reset URL must redirect",
  );
  const resetLocation = new URL(resetRedirect.headers.get("location")!);
  assert.equal(resetLocation.origin, AUTH_ORIGIN);
  assert.equal(resetLocation.pathname, "/reset-password");
  assert.equal(resetLocation.searchParams.get("token"), tokenOf(reset.url));
  assert.equal(
    (
      await p.owner.query(
        "select count(*)::int n from milton_auth.verification where identifier like 'reset-password:%'",
      )
    ).rows[0].n,
    resetRowsBeforeGet,
    "native reset GET must not consume proof",
  );
  const unsafeReset = new URL(reset.url);
  unsafeReset.searchParams.set("callbackURL", "https://attacker.invalid/steal");
  const unsafeRedirect = await service.handler(
    new Request(unsafeReset),
    TEST_PEER,
  );
  assert.equal(unsafeRedirect.status, 302);
  assert.equal(
    unsafeRedirect.headers.get("location"),
    resetLocation.href,
    "a reset link leads to the reset form whatever callback it names",
  );
  const resetToken = tokenOf(reset.url);
  assert(resetToken);
  // A refused password leaves the token unspent, so the same link can retry.
  const refusedReset = await call("/reset-password", {
    token: resetToken,
    newPassword: "Short 7",
  });
  assert.equal(refusedReset.status, 400);
  assert.equal(
    ((await refusedReset.json()) as { error?: string }).error,
    "password_policy",
  );
  assert.equal(
    (
      await p.owner.query(
        "select count(*)::int n from milton_auth.verification where identifier like 'reset-password:%'",
      )
    ).rows[0].n,
    resetRowsBeforeGet,
    "a refused reset password must not consume proof",
  );
  assert.equal(
    (
      await call("/reset-password", {
        token: resetToken,
        newPassword: "Recovery fictional password 234",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call("/reset-password", {
        token: resetToken,
        newPassword: "Recovery fictional password 234",
      })
    ).status,
    400,
  );
  assert.equal(await (await call("/get-session")).json(), null);
  password = "Recovery fictional password 234";
  group("native recovery one-use consumes proof and fences previous session");
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  // Independent flow group: reset fixture rate windows, never production configuration.
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  const context = await service.provider.$context;
  const google = context.socialProviders.find((v) => v.id === "google");
  assert(google);
  google.validateAuthorizationCode = async () => ({
    accessToken: "fictional-boundary-only",
    scopes: ["openid", "email", "profile"],
  });
  google.getUserInfo = async () => ({
    user: { email, emailVerified: true, name: "Fictional Person" },
    data: { sub: "fictional-google-subject", email, email_verified: true },
  });
  async function social(link: boolean) {
    const start = await call(link ? "/link-social" : "/sign-in/social", {
      provider: "google",
      callbackURL: AUTH_ORIGIN + "/security",
    });
    assert.equal(start.status, 200);
    const data = (await start.json()) as { url: string };
    const state = new URL(data.url).searchParams.get("state");
    assert(state);
    return call(
      "/callback/google?code=fictional-code&state=" + encodeURIComponent(state),
    );
  }
  await call("/sign-out", {});
  const takeover = await social(false);
  assert.equal(takeover.status, 302);
  assert(
    (takeover.headers.get("location") ?? "").includes("account_not_linked"),
  );
  assert.equal(
    (
      await authPool.query(
        `select count(*)::int as n from milton_auth.account where "providerId"='google' and "userId"=$1`,
        [session.user.id],
      )
    ).rows[0].n,
    0,
  );
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  assert.equal((await social(true)).status, 302);
  const linked = (
    await authPool.query(
      `select id from milton_auth.account where "providerId"='google' and "userId"=$1`,
      [session.user.id],
    )
  ).rows[0];
  assert(linked);
  assert.equal(
    (await call("/unlink-account", { accountId: linked.id })).status,
    200,
  );
  assert.equal(await (await call("/get-session")).json(), null);
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  // A link whose admission finds the account's deletion begun (the app answers
  // 410) is refused as final, not retryable; native has linked it already.
  admitStatus = 410;
  const refusedLink = await social(true);
  admitStatus = 204;
  assert.deepEqual(
    [
      refusedLink.status,
      ((await refusedLink.json()) as { error?: string }).error,
    ],
    [403, "account_deleting"],
    "a link during a deletion is refused as final",
  );
  const relinked = (
    await authPool.query(
      `select id from milton_auth.account where "providerId"='google' and "userId"=$1`,
      [session.user.id],
    )
  ).rows[0];
  assert(relinked);
  // The app keeps the identity's trial history before native removes it; if
  // it cannot, the unlink waits and the link stays.
  preserveStatus = 503;
  const unpreserved = await call("/unlink-account", { accountId: relinked.id });
  preserveStatus = 204;
  assert.equal(unpreserved.status, 503);
  assert.equal(
    (
      await authPool.query(
        `select count(*)::int as n from milton_auth.account where id=$1`,
        [relinked.id],
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (await call("/unlink-account", { accountId: relinked.id })).status,
    200,
  );
  // The extra link and sign-in spend fixture rate windows the later groups use.
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  const credential = (
    await authPool.query(
      `select id from milton_auth.account where "providerId"='credential' and "userId"=$1`,
      [session.user.id],
    )
  ).rows[0];
  assert(credential);
  assert.equal(
    (await call("/unlink-account", { accountId: credential.id })).status,
    400,
  );
  assert(
    admissions.some(
      (v) =>
        Array.isArray(v.verifiedIdentities) &&
        v.verifiedIdentities.some(
          (i: { provider: string; subject: string }) =>
            i.provider === "google" && i.subject === "fictional-google-subject",
        ),
    ),
  );
  group(
    "native web social callback rejects implicit takeover; explicit link/unlink fences authority and protects last method",
  );
  const register = await call("/oauth2/register", {
    client_name: "Fictional assistant",
    redirect_uris: ["https://assistant.example.invalid/callback"],
    token_endpoint_auth_method: "client_secret_post",
    scope: "openid offline_access milton:read milton:write",
    grant_types: ["authorization_code", "refresh_token"],
  });
  assert.equal(register.status, 201);
  const assistant = (await register.json()) as {
    client_id: string;
    client_secret: string;
    basic?: boolean;
  };
  async function authorize(
    c: { client_id: string; client_secret: string; basic?: boolean },
    scope: string,
    resource?: string,
    consent = true,
  ) {
    const verifier = secret(),
      challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({
      client_id: c.client_id,
      redirect_uri:
        c.client_id === client.AUTH_APP_CLIENT_ID
          ? "https://app.meetmilton.com/auth/callback"
          : "https://assistant.example.invalid/callback",
      response_type: "code",
      scope,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: secret(),
      nonce: secret(),
    });
    if (resource) q.set("resource", resource);
    const r = await call("/oauth2/authorize?" + q.toString());
    let target = r.headers.get("location");
    if (!target) {
      const v = (await r.json()) as { url?: string };
      target = v.url ?? null;
    }
    assert(target);
    if (consent) {
      assert(new URL(target, AUTH_ORIGIN).pathname === "/consent");
      const chosen = await call("/oauth2/consent", {
        accept: true,
        scope,
        oauth_query: new URL(target, AUTH_ORIGIN).searchParams.toString(),
      });
      assert.equal(chosen.status, 200);
      target = ((await chosen.json()) as { url: string }).url;
    }
    const code = new URL(target, AUTH_ORIGIN).searchParams.get("code");
    assert(code);
    return token(
      {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: q.get("redirect_uri")!,
        ...(resource ? { resource } : {}),
      },
      c,
    );
  }
  async function token(body: Record<string, string>, c = assistant) {
    const r = await service.handler(
      new Request(ISSUER + "/oauth2/token", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(c.basic
            ? {
                authorization:
                  "Basic " +
                  Buffer.from(
                    encodeURIComponent(c.client_id) +
                      ":" +
                      encodeURIComponent(c.client_secret),
                  ).toString("base64"),
              }
            : {}),
        },
        body: new URLSearchParams({
          ...body,
          ...(c.basic
            ? {}
            : { client_id: c.client_id, client_secret: c.client_secret }),
        }),
      }),
      TEST_PEER,
    );
    assert.equal(r.status, 200);
    return (await r.json()) as {
      access_token: string;
      refresh_token?: string;
      id_token?: string;
    };
  }
  {
    // Native asks for the flow twice in one authorize (postLogin.shouldRedirect,
    // then consentReferenceId) and twice in one consent accept. Each request
    // admits once (one admission_identity, one POST to the app) and binds at
    // each ask. A refused admission still refuses, the next request admits
    // afresh, and a differing input in the same request admits afresh.
    const statements: string[] = [];
    const query = authPool.query;
    authPool.query = ((...args: [string, unknown[]]) => {
      statements.push(args[0]);
      return query.apply(authPool, args as never);
    }) as never;
    const counted = async (run: () => Promise<Response>) => {
      statements.length = 0;
      const before = admissions.length;
      const response = await run();
      const of = (name: string) =>
        statements.filter((s) => s.includes(`milton_guard.${name}(`)).length;
      return {
        response,
        admits: admissions.length - before,
        identity: of("admission_identity"),
        bind: of("bind_flow"),
      };
    };
    const once = { admits: 1, identity: 1, bind: 2 };
    const scope = "openid offline_access milton:read";
    const start = () =>
      new URLSearchParams({
        client_id: assistant.client_id,
        redirect_uri: "https://assistant.example.invalid/callback",
        response_type: "code",
        scope,
        code_challenge: createHash("sha256")
          .update(secret())
          .digest("base64url"),
        code_challenge_method: "S256",
        state: secret(),
        nonce: secret(),
        resource: "https://mcp.meetmilton.com/mcp",
      });
    try {
      admitStatus = 503;
      const { result: refused, wheres } = await requestWheres(() =>
        counted(() => call("/oauth2/authorize?" + start().toString())),
      );
      admitStatus = 204;
      assert.deepEqual(wheres, ["admission"]);
      assert.equal(refused.response.status, 503);
      assert.equal(refused.response.headers.get("location"), null);
      // Refused at the app, before any binding, and never asked again.
      const { response: _, ...tried } = refused;
      assert.deepEqual(tried, { admits: 1, identity: 1, bind: 0 });
      const first = await counted(() =>
        call("/oauth2/authorize?" + start().toString()),
      );
      const { response, ...counts } = first;
      assert.deepEqual(counts, once);
      const target = new URL(response.headers.get("location")!, AUTH_ORIGIN);
      assert.equal(target.pathname, "/consent");
      const { response: chosen, ...accepted } = await counted(() =>
        call("/oauth2/consent", {
          accept: true,
          scope,
          oauth_query: target.searchParams.toString(),
        }),
      );
      assert.equal(chosen.status, 200);
      assert(
        new URL(
          ((await chosen.json()) as { url: string }).url,
        ).searchParams.get("code"),
      );
      assert.deepEqual(accepted, once);
      // The first ask's admission leaves a newer security generation in this
      // request's snapshot: the second ask admits afresh, and is refused.
      onAdmit = (subject) => {
        const state = transport.getStore()!;
        state.users.set(subject, {
          ...state.users.get(subject)!,
          miltonSecurityGeneration: "fictional-advanced-generation",
        });
      };
      const { response: changed, ...rechecked } = await counted(() =>
        call("/oauth2/authorize?" + start().toString()),
      );
      onAdmit = undefined;
      assert.equal(changed.status, 400);
      assert.deepEqual(rechecked, { admits: 1, identity: 2, bind: 1 });
    } finally {
      admitStatus = 204;
      onAdmit = undefined;
      authPool.query = query;
    }
  }
  group(
    "one authorize and one consent accept each admit once and bind at each ask; refusals and changed inputs refuse",
  );
  {
    // An authorize error reaches the client's redirect URI only when it is
    // https or http on loopback, byte for byte as native sends it. One bound
    // for an app's own scheme is thrown (the app shows its error page; see the
    // HTTP fixture), whatever the error, the scheme's case, or whether native
    // answers with a Location or JSON. Deny and a code after Allow still go.
    const clear = () =>
      p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
    const nav = { accept: "text/html", "sec-fetch-mode": "navigate" };
    const clients = new Map<string, string>();
    for (const uri of [
      "ms-msdt://host/x",
      "Ms-Msdt://host/x",
      "search-ms://host/x",
      "itms-services://host/x",
      "tel://x/y",
      "smb://host/share",
      "intent://host/x",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "com.example.app:/callback",
      "http://127.0.0.1:33418/callback",
      "https://assistant.example.invalid/callback",
      "HTTPS://upper.example.invalid/callback",
    ]) {
      await clear();
      const r = await call("/oauth2/register", {
        client_name: "Fictional native assistant",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        redirect_uris: [uri],
        ...(/^https:/i.test(uri) ? {} : { application_type: "native" }),
      });
      assert.equal(r.status, 201, uri);
      clients.set(uri, ((await r.json()) as { client_id: string }).client_id);
    }
    const ask = (uri: string, change: Record<string, string> = {}) => {
      const q = new URLSearchParams({
        client_id: clients.get(uri)!,
        redirect_uri: uri,
        response_type: "code",
        scope: "openid offline_access milton:read",
        code_challenge: createHash("sha256")
          .update("fictional verifier")
          .digest("base64url"),
        code_challenge_method: "S256",
        state: "fictional-state",
        resource: "https://mcp.meetmilton.com/mcp",
      });
      for (const [k, v] of Object.entries(change))
        if (v) q.set(k, v);
        else q.delete(k);
      return "/oauth2/authorize?" + q.toString();
    };
    const iss =
      "&state=fictional-state&iss=https%3A%2F%2Fauth.meetmilton.com%2Fapi%2Fauth";
    // Each request shape, and the error native sends a web client for it.
    const shapes: [Record<string, string>, string][] = [
      [
        { prompt: "none" },
        "?error=login_required&error_description=authentication+required",
      ],
      [
        { scope: "milton:admin" },
        "?error=invalid_scope&error_description=The+following+scopes+are+invalid%3A+milton%3Aadmin",
      ],
      [
        { response_type: "token" },
        "#error=unsupported_response_type&error_description=response_type+must+be+one+of%3A+code",
      ],
      [
        { code_challenge: "", code_challenge_method: "" },
        "?error=invalid_request&error_description=pkce+is+required+for+public+clients",
      ],
      [
        { resource: "https://other.example.invalid/mcp" },
        "?error=invalid_target&error_description=requested+resource+https%3A%2F%2Fother.example.invalid%2Fmcp+is+not+configured",
      ],
      [
        { prompt: "bogus" },
        "?error=invalid_request&error_description=prompt%3A+unsupported+prompt+value%3A+bogus",
      ],
      [
        { max_age: "abc" },
        "?error=invalid_request&error_description=max_age%3A+max_age+must+be+a+non-negative+integer",
      ],
    ];
    const refused = async (
      path: string,
      headers: Record<string, string> = nav,
    ) => {
      await clear();
      await assert.rejects(call(path, undefined, headers), {
        message: APP_SCHEME_ERROR,
      });
    };
    const sent = async (
      path: string,
      headers: Record<string, string> = nav,
    ) => {
      await clear();
      const r = await call(path, undefined, headers);
      return (
        r.headers.get("location") ?? ((await r.json()) as { url: string }).url
      );
    };
    const jar = new Map(cookies),
      jarHeader = cookie;
    cookies.clear();
    cookie = "";
    // Signed out: a plain link, no Milton screen first.
    for (const uri of clients.keys())
      if (!/^https?:/i.test(uri)) await refused(ask(uri, { prompt: "none" }));
    for (const [change, error] of shapes) {
      await refused(ask("ms-msdt://host/x", change));
      for (const uri of [
        "http://127.0.0.1:33418/callback",
        "https://assistant.example.invalid/callback",
      ])
        assert.equal(await sent(ask(uri, change)), uri + error + iss);
    }
    // The fragment keeps the registered scheme's case.
    await refused(ask("Ms-Msdt://host/x", { response_type: "token" }));
    assert.equal(
      await sent(
        ask("HTTPS://upper.example.invalid/callback", {
          response_type: "token",
        }),
      ),
      "HTTPS://upper.example.invalid/callback" + shapes[2]![1] + iss,
    );
    // Native answers a JSON caller with the url instead of a Location.
    const json = { accept: "application/json" };
    await refused(ask("ms-msdt://host/x", { prompt: "none" }), json);
    assert.equal(
      await sent(
        ask("https://assistant.example.invalid/callback", { prompt: "none" }),
        json,
      ),
      "https://assistant.example.invalid/callback" + shapes[0]![1] + iss,
    );
    // Registration refuses a redirect URI whose query already has an `error`
    // key (read as the error it would carry) or with a character outside
    // printable ASCII (no Location header carries it as written).
    for (const uri of [
      "ms-msdt://host/x?error=0",
      "https://assistant.example.invalid/callback?state=s&error",
      "http://127.0.0.1:33418/callback?%65rror=x",
      "https://assistant.example.invalid/call\u0001back",
      "ms-msdt://host/\u007fx",
      "http://127.0.0.1:33418/call\tback",
      "https://assistant.example.invalid/日本",
    ]) {
      await clear();
      const r = await call("/oauth2/register", {
        client_name: "Fictional native assistant",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        application_type: "native",
        redirect_uris: ["ms-msdt://host/x", uri],
      });
      assert.equal(r.status, 400, JSON.stringify(uri));
      assert.equal(
        ((await r.json()) as { error: string }).error,
        "invalid_redirect_uri",
      );
    }
    // A client registered before that rule keeps its URI, and its own
    // `error=access_denied` exempts nothing: only a Deny on consent is.
    const earlier = "ms-msdt://host/x?error=access_denied";
    clients.set(earlier, clients.get("search-ms://host/x")!);
    await p.owner.query(
      `update milton_auth."oauthClient" set "redirectUris"=$1 where "clientId"=$2`,
      [JSON.stringify([earlier]), clients.get(earlier)],
    );
    await refused(ask(earlier, { prompt: "none" }));
    for (const [k, v] of jar) cookies.set(k, v);
    cookie = jarHeader;
    // Signed in, no approval yet: prompt=none is consent_required.
    await refused(
      ask("cursor://anysphere.cursor-mcp/oauth/callback", { prompt: "none" }),
    );
    assert.equal(
      await sent(ask("http://127.0.0.1:33418/callback", { prompt: "none" })),
      "http://127.0.0.1:33418/callback?error=consent_required&error_description=End-User+consent+is+required" +
        iss,
    );
    // The consent screen's Deny and Allow still answer the waiting app.
    for (const accept of [false, true]) {
      await clear();
      const screen = new URL(
        (
          await call(
            ask("ms-msdt://host/x", { state: `chose-${accept}` }),
            undefined,
            nav,
          )
        ).headers.get("location")!,
        AUTH_ORIGIN,
      );
      assert.equal(screen.pathname, "/consent");
      const chosen = await call(
        "/oauth2/consent",
        {
          accept,
          scope: "openid offline_access milton:read",
          oauth_query: screen.searchParams.toString(),
        },
        nav,
      );
      assert.equal(chosen.status, 200);
      const url = ((await chosen.json()) as { url: string }).url;
      if (accept)
        assert.match(
          url,
          /^ms-msdt:\/\/host\/x\?code=[^&]+&state=chose-true&iss=/,
        );
      else
        assert.equal(
          url,
          "ms-msdt://host/x?error=access_denied&error_description=User+denied+access&state=chose-false&iss=https%3A%2F%2Fauth.meetmilton.com%2Fapi%2Fauth",
        );
    }
    await clear();
  }
  group(
    "an authorize error is sent to an https or loopback client as native sends it, never to an app's own scheme; Deny and Allow still answer the app",
  );
  const grants = await authorize(
    assistant,
    "openid offline_access milton:read milton:write",
    "https://mcp.meetmilton.com/mcp",
  );
  assert(grants.refresh_token);
  const jwks = await (await call("/jwks")).json();
  const verified = await jwtVerify(
    grants.access_token,
    createLocalJWKSet(jwks),
    {
      issuer: ISSUER,
      audience: "https://mcp.meetmilton.com/mcp",
      algorithms: ["EdDSA"],
      typ: "at+jwt",
    },
  );
  assert.equal(verified.payload.client_id, assistant.client_id);
  assert.equal(verified.payload.azp, assistant.client_id);
  const claims = verified.payload;
  const status = () =>
    mcpPool.query(
      "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
      [
        claims.miltonBinding,
        claims.sub,
        assistant.client_id,
        ["milton:read"],
        ["https://mcp.meetmilton.com/mcp"],
      ],
    );
  assert((await status()).rows[0].binding);
  {
    // An approval yields one code: a second code row naming the consumed
    // binding is refused by code_gate, however it is written.
    const origin = (
      await p.owner.query(
        "select origin_session from milton_guard.authorization_binding where reference=$1",
        [claims.miltonBinding],
      )
    ).rows[0].origin_session;
    await assert.rejects(
      authPool.query(
        `insert into milton_auth.verification(id,identifier,value,"expiresAt","createdAt","updatedAt") values($1,$1,$2,now()+interval '10 minutes',now(),now())`,
        [
          "fictional-second-code",
          JSON.stringify({
            type: "authorization_code",
            userId: claims.sub,
            sessionId: origin,
            referenceId: claims.miltonBinding,
            query: {
              client_id: assistant.client_id,
              scope: "openid milton:read",
            },
            resource: ["https://mcp.meetmilton.com/mcp"],
          }),
        ],
      ),
      { code: "23514" },
      "a second code for a consumed approval",
    );
  }
  {
    // A code lasts 10 minutes: one issued 11 minutes ago is refused.
    const verifier = secret();
    const q = new URLSearchParams({
      client_id: assistant.client_id,
      redirect_uri: "https://assistant.example.invalid/callback",
      response_type: "code",
      scope: "openid milton:read",
      resource: "https://mcp.meetmilton.com/mcp",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: secret(),
    });
    const asked = await call("/oauth2/authorize?" + q.toString());
    const consent = new URL(
      asked.headers.get("location") ??
        ((await asked.json()) as { url: string }).url,
      AUTH_ORIGIN,
    );
    const chosen = await call("/oauth2/consent", {
      accept: true,
      scope: "openid milton:read",
      oauth_query: consent.searchParams.toString(),
    });
    const code = new URL(
      ((await chosen.json()) as { url: string }).url,
    ).searchParams.get("code");
    assert(code);
    // Only this flow's code, found by its state.
    const backdated = await p.owner.query(
      `update milton_auth.verification set "expiresAt"="expiresAt"-interval '11 minutes' where (case when value like '{%' then value::jsonb else '{}'::jsonb end)->'query'->>'state'=$1`,
      [q.get("state")],
    );
    assert.equal(backdated.rowCount, 1);
    const late = await service.handler(
      new Request(ISSUER + "/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: q.get("redirect_uri")!,
          resource: "https://mcp.meetmilton.com/mcp",
          client_id: assistant.client_id,
          client_secret: assistant.client_secret,
        }),
      }),
      TEST_PEER,
    );
    assert.equal(late.status, 400);
  }
  {
    // Revoking a refresh token retires its approval at once, so its JWT
    // access tokens stop working before they expire.
    const revoking = await authorize(
      assistant,
      "openid offline_access milton:read",
      "https://mcp.meetmilton.com/mcp",
    );
    const { miltonBinding } = decodeJwt(revoking.access_token);
    const live = async () =>
      (
        await mcpPool.query(
          "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
          [
            miltonBinding,
            claims.sub,
            assistant.client_id,
            ["milton:read"],
            ["https://mcp.meetmilton.com/mcp"],
          ],
        )
      ).rows[0].binding;
    assert(await live());
    const revoked = await service.handler(
      new Request(ISSUER + "/oauth2/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: revoking.refresh_token!,
          token_type_hint: "refresh_token",
          client_id: assistant.client_id,
          client_secret: assistant.client_secret,
        }),
      }),
      TEST_PEER,
    );
    assert.equal(revoked.status, 200);
    assert.equal(await live(), null, "the approval after its refresh revoke");
  }
  const appGrant = await authorize(
    {
      client_id: client.AUTH_APP_CLIENT_ID,
      client_secret: client.AUTH_APP_CLIENT_SECRET,
    },
    "openid profile email",
    undefined,
    false,
  );
  assert.equal(appGrant.refresh_token, undefined);
  assert(!appGrant.access_token.includes("."));
  const identity = await jwtVerify(
    appGrant.id_token!,
    createLocalJWKSet(jwks),
    {
      issuer: ISSUER,
      audience: client.AUTH_APP_CLIENT_ID,
      algorithms: ["EdDSA"],
    },
  );
  assert(identity.payload.sid);
  assert.equal(
    (
      await appPool.query(
        "select milton_guard.app_status($1,$2,$3,$4,$5,$6) as active",
        [
          identity.payload.miltonBinding,
          identity.payload.sub,
          client.AUTH_APP_CLIENT_ID,
          identity.payload.sid,
          identity.payload.miltonIdentityIncarnation,
          identity.payload.miltonSecurityGeneration,
        ],
      )
    ).rows[0].active,
    true,
  );
  {
    // The app session lives only while its native session does.
    const expire = (at: string) =>
      p.owner.query(
        `update milton_auth.session set "expiresAt"=${at} where id=$1`,
        [identity.payload.sid],
      );
    await expire("now()-interval '1 second'");
    assert.equal(
      (
        await appPool.query(
          "select milton_guard.app_status($1,$2,$3,$4,$5,$6) as active",
          [
            identity.payload.miltonBinding,
            identity.payload.sub,
            client.AUTH_APP_CLIENT_ID,
            identity.payload.sid,
            identity.payload.miltonIdentityIncarnation,
            identity.payload.miltonSecurityGeneration,
          ],
        )
      ).rows[0].active,
      false,
      "the app session after its native session expired",
    );
    await expire("now()+interval '1 day'");
  }
  await call("/sign-out", {});
  await token({
    grant_type: "refresh_token",
    refresh_token: grants.refresh_token!,
    resource: "https://mcp.meetmilton.com/mcp",
  });
  assert((await status()).rows[0].binding);
  const operation = randomUUID();
  await appPool.query("select milton_guard.begin_operation($1,$2,$3,$4,$5)", [
    operation,
    claims.sub,
    claims.miltonIdentityIncarnation,
    assistant.client_id,
    "disconnect",
  ]);
  assert.equal((await status()).rows[0].binding, null);
  // 010: malformed verification values starting with '{' (invalid syntax,
  // \u0000 escape, overflowing exponent) must not abort cleanup_operation; the
  // valid matching row still goes while the malformed rows stay untouched.
  const targetRef: string = (
    await p.owner.query(
      "select targets[1] as ref from milton_guard.security_operation where operation_id=$1",
      [operation],
    )
  ).rows[0]?.ref;
  assert(targetRef, "disconnect operation captured a target reference");
  const badIds = [
    "fictional-cleanup-bad-brace",
    "fictional-cleanup-bad-nul",
    "fictional-cleanup-bad-overflow",
  ];
  const validMatchId = "fictional-cleanup-valid-match";
  try {
    await p.owner.query(
      `insert into milton_auth.verification(id,identifier,value,"expiresAt","createdAt","updatedAt") values
        ($1,$1,'{',now()+interval '1 hour',now(),now()),
        ($2,$2,'placeholder',now()+interval '1 hour',now(),now()),
        ($3,$3,'placeholder',now()+interval '1 hour',now(),now()),
        ($4,$4,$5,now()+interval '1 hour',now(),now())`,
      [
        badIds[0],
        badIds[1],
        badIds[2],
        validMatchId,
        JSON.stringify({ referenceId: targetRef }),
      ],
    );
    await p.owner.query(
      "update milton_auth.verification set value=$1 where id=$2",
      [String.raw`{"referenceId":"\u0000"}`, badIds[1]],
    );
    await p.owner.query(
      "update milton_auth.verification set value=$1 where id=$2",
      ['{"n":1e200000}', badIds[2]],
    );
    for (let n = 0; n < 64; n++) {
      const r = await appPool.query(
        "select milton_guard.cleanup_operation($1,2) as progress",
        [operation],
      );
      if (r.rows[0].progress === "complete") break;
      if (n === 63) throw new Error("bounded_cleanup_did_not_finish");
    }
    assert.deepEqual(
      (
        await p.owner.query(
          "select id,value from milton_auth.verification where id=any($1::text[]) order by id",
          [[...badIds, validMatchId]],
        )
      ).rows,
      [
        { id: badIds[0], value: "{" },
        { id: badIds[1], value: String.raw`{"referenceId":"\u0000"}` },
        { id: badIds[2], value: '{"n":1e200000}' },
      ],
      "cleanup_operation deletes the valid matching verification row and leaves malformed rows untouched",
    );
  } finally {
    await p.owner.query(
      "delete from milton_auth.verification where id=any($1::text[])",
      [[...badIds, validMatchId]],
    );
  }
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  const reconnect = await authorize(
    assistant,
    "openid offline_access milton:read",
    "https://mcp.meetmilton.com/mcp",
  );
  assert(reconnect.refresh_token);
  await appPool.query("select milton_guard.cleanup_operation($1,2)", [
    operation,
  ]);
  assert.equal((await status()).rows[0].binding, null);
  const fresh = await jwtVerify(
    reconnect.access_token,
    createLocalJWKSet(jwks),
    {
      issuer: ISSUER,
      audience: "https://mcp.meetmilton.com/mcp",
      algorithms: ["EdDSA"],
      typ: "at+jwt",
    },
  );
  assert(!String(fresh.payload.scope).includes("milton:write"));
  group(
    "native code/S256/JWT/identity-only app; offline logout and durable disconnect/reconnect containment",
  );
  // UserInfo reads an account's claims only while the token's binding is
  // live: a disconnect (a), or a begun deletion that revokes every binding
  // and advances the generation while the native user still exists (b),
  // refuses at once a JWT access token with a live session, one with no
  // session and an opaque token, each answered with claims just before.
  // One binding per account and client, so each kind has its own client.
  {
    const jar = new Map(cookies),
      jarHeader = cookie;
    cookies.clear();
    cookie = "";
    const scope = "openid offline_access milton:read";
    const mcp = "https://mcp.meetmilton.com/mcp";
    const clients: (typeof assistant)[] = [];
    for (const kind of ["no-sid", "sid", "opaque"]) {
      const r = await call("/oauth2/register", {
        client_name: "Fictional UserInfo assistant " + kind,
        redirect_uris: ["https://assistant.example.invalid/callback"],
        token_endpoint_auth_method: "client_secret_post",
        scope,
        grant_types: ["authorization_code", "refresh_token"],
      });
      assert.equal(r.status, 201);
      clients.push((await r.json()) as typeof assistant);
    }
    const [noSidClient, sidClient, opaqueClient] = clients as [
      typeof assistant,
      typeof assistant,
      typeof assistant,
    ];
    const connect = async (address: string) => {
      await p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
      const secretWord = "Fictional UserInfo binding password";
      const signIn = async () =>
        assert.equal(
          (
            await call("/sign-in/email", {
              email: address,
              password: secretWord,
            })
          ).status,
          200,
        );
      await call("/sign-up/email", {
        email: address,
        password: secretWord,
        name: "Fictional UserInfo person",
      });
      await service.handler(
        new Request(
          mail.findLast((m) => m.kind === "verify" && m.to === address)!.url,
        ),
        TEST_PEER,
      );
      await signIn();
      const offline = await authorize(noSidClient, scope, mcp);
      await call("/sign-out", {});
      // Refreshed after sign-out, the JWT names no session, so native's own
      // session check cannot refuse it.
      const noSid = await token(
        {
          grant_type: "refresh_token",
          refresh_token: offline.refresh_token!,
          resource: mcp,
        },
        noSidClient,
      );
      await signIn();
      const withSid = await authorize(sidClient, scope, mcp);
      const opaque = await authorize(opaqueClient, scope);
      const claims = decodeJwt(withSid.access_token);
      assert(!decodeJwt(noSid.access_token).sid);
      assert(claims.sid);
      assert(!opaque.access_token.includes("."));
      return {
        subject: String(claims.sub),
        incarnation: String(claims.miltonIdentityIncarnation),
        tokens: [noSid, withSid, opaque].map((t) => t.access_token),
      };
    };
    const userInfo = async (tokens: string[]) => {
      const outcomes: {
        status: number;
        challenge: string | null;
        body: Record<string, unknown>;
      }[] = [];
      for (const t of tokens) {
        const r = await call("/oauth2/userinfo", undefined, {
          authorization: "Bearer " + t,
        });
        outcomes.push({
          status: r.status,
          challenge:
            r.status === 401 ? r.headers.get("www-authenticate") : null,
          body: (await r.json()) as Record<string, unknown>,
        });
      }
      return outcomes;
    };
    const answered = async (tokens: string[], subject: string) => {
      for (const r of await userInfo(tokens)) {
        assert.equal(r.status, 200);
        assert.equal(r.body.sub, subject);
      }
    };
    // RFC 6750 §3: each refusal carries the Bearer challenge.
    const refused = Array(3).fill({
      status: 401,
      challenge: 'Bearer error="invalid_token"',
      body: { error: "invalid_token" },
    });
    const operations: string[] = [];
    const disconnected = await connect("userinfo-disconnect@example.com");
    await answered(disconnected.tokens, disconnected.subject);
    // A JWT whose signature fails gets the same refusal, byte for byte,
    // whether or not its unverified claims name a live binding.
    {
      const [head, , signature] = disconnected.tokens[1]!.split(".");
      const live = decodeJwt(disconnected.tokens[1]!);
      const forged = (claims: Record<string, unknown>) =>
        [
          head,
          Buffer.from(JSON.stringify(claims)).toString("base64url"),
          "A".repeat(signature!.length),
        ].join(".");
      const raw = async (t: string) => {
        const r = await call("/oauth2/userinfo", undefined, {
          authorization: "Bearer " + t,
        });
        return [r.status, r.headers.get("www-authenticate"), await r.text()];
      };
      const unknown = await raw(
        forged({ ...live, miltonBinding: "fictional-unknown-binding" }),
      );
      assert.deepEqual(unknown, [
        401,
        'Bearer error="invalid_token"',
        '{"error":"invalid_token"}',
      ]);
      assert.deepEqual(
        await raw(forged(live)),
        unknown,
        "a forged token naming a live binding gets the same refusal",
      );
      // Its signature is checked before the binding lookup, so a forged
      // token never reaches it; the real token does.
      const lookups = async (t: string) => {
        const statements: string[] = [];
        const query = authPool.query;
        authPool.query = ((...a: Parameters<typeof query>) => {
          const q = a[0] as unknown;
          statements.push(
            typeof q === "string" ? q : String((q as { text?: string }).text),
          );
          return (query as (...b: unknown[]) => unknown).apply(authPool, a);
        }) as typeof query;
        try {
          await raw(t);
        } finally {
          authPool.query = query;
        }
        return statements.filter((q) =>
          q.startsWith("SELECT milton_guard.binding_status("),
        ).length;
      };
      assert.equal(await lookups(forged(live)), 0);
      assert.equal(await lookups(disconnected.tokens[1]!), 1);
      // The service's clock (it runs in this process) held at one instant,
      // and the key reads and logs of what runs meanwhile: a key read is
      // native's JWKS route called by the wrapper itself, not through it.
      const RealDate = Date;
      const observe = async <T>(
        at: number,
        run: () => Promise<T>,
        failKeys = false,
        alterKeys?: (keys: { kid: string }[]) => { kid: string }[],
      ) => {
        class At extends RealDate {
          constructor(...args: unknown[]) {
            // @ts-expect-error every Date form passes through unchanged
            super(...(args.length ? args : [at]));
          }
          static override now() {
            return at;
          }
        }
        const native = service.provider as {
          handler: (r: Request) => Promise<Response>;
        };
        const nativeHandler = native.handler;
        const logError = console.error;
        let reads = 0;
        const logs: unknown[] = [];
        native.handler = (r: Request) => {
          if (
            new URL(r.url).pathname.endsWith("/jwks") &&
            !r.headers.has("x-milton-transport-ip")
          ) {
            reads++;
            if (failKeys)
              return Promise.resolve(
                Response.json({ error: "fictional_outage" }, { status: 500 }),
              );
            if (alterKeys)
              return nativeHandler
                .call(service.provider, r)
                .then(async (served) =>
                  Response.json({
                    keys: alterKeys(
                      ((await served.json()) as { keys: { kid: string }[] })
                        .keys,
                    ),
                  }),
                );
          }
          return nativeHandler.call(service.provider, r);
        };
        console.error = (...a: unknown[]) => void logs.push(a[0]);
        globalThis.Date = At as DateConstructor;
        try {
          return { result: await run(), reads, logs };
        } finally {
          globalThis.Date = RealDate;
          console.error = logError;
          native.handler = nativeHandler;
        }
      };
      const b64 = (v: unknown) =>
        Buffer.from(JSON.stringify(v)).toString("base64url");
      const header = JSON.parse(Buffer.from(head!, "base64url").toString());
      const payload = b64({ ...live, jti: "fictional-other-key" });
      const keyless = (kid: string) =>
        [b64({ ...header, kid }), payload, "A".repeat(signature!.length)].join(
          ".",
        );
      // A token in another algorithm (none; HS256 keyed with the public key;
      // ES256) is refused before any key read or lookup.
      const publicKey = (
        (await (await call("/jwks")).json()) as {
          keys: { x: string }[];
        }
      ).keys[0]!.x;
      const hs256 = b64({ ...header, alg: "HS256" }) + "." + payload;
      for (const t of [
        [b64({ ...header, alg: "none" }), payload, ""].join("."),
        hs256 +
          "." +
          createHmac("sha256", publicKey).update(hs256).digest("base64url"),
        [b64({ ...header, alg: "ES256" }), payload, "A".repeat(86)].join("."),
      ]) {
        const seen = await observe(RealDate.now() + 5000, async () => [
          await raw(t),
          await lookups(t),
        ]);
        assert.deepEqual(seen.result, [unknown, 0]);
        assert.equal(seen.reads, 0);
      }
      // Two tokens naming unknown key IDs at one instant: one key read. Two
      // real tokens: none, the keys being cached.
      const t0 = RealDate.now() + 10000;
      const unknownKeys = await observe(t0, async () => [
        await raw(keyless("fictional-unknown-key-1")),
        await raw(keyless("fictional-unknown-key-2")),
      ]);
      assert.deepEqual(unknownKeys.result, [unknown, unknown]);
      assert.equal(unknownKeys.reads, 1);
      assert.equal(
        (
          await observe(t0, () =>
            answered(disconnected.tokens, disconnected.subject),
          )
        ).reads,
        0,
      );
      // A new signing key: a token it signed is accepted on its first
      // request, 1.5 s after the last key read; older keys still verify.
      const ctx = await service.provider.$context;
      const { symmetricEncrypt } = await import("better-auth/crypto");
      const pair = await generateKeyPair("EdDSA", {
        crv: "Ed25519",
        extractable: true,
      });
      await p.owner.query(
        `insert into milton_auth.jwks (id,"publicKey","privateKey","createdAt",alg,crv) values ($1,$2,$3,now(),'EdDSA','Ed25519')`,
        [
          "fictional-rotated-" + randomBytes(9).toString("base64url"),
          JSON.stringify(await exportJWK(pair.publicKey)),
          JSON.stringify(
            await symmetricEncrypt({
              key: ctx.secretConfig,
              data: JSON.stringify(await exportJWK(pair.privateKey)),
            }),
          ),
        ],
      );
      const rotated = await connect("userinfo-rotated-key@example.com");
      assert.match(
        decodeProtectedHeader(rotated.tokens[1]!).kid ?? "",
        /^fictional-rotated-/,
      );
      const accepted = await observe(t0 + 1500, async () => {
        await answered(rotated.tokens, rotated.subject);
        await answered(disconnected.tokens, disconnected.subject);
      });
      assert.equal(accepted.reads, 1);
      // Tokens jose refuses for their form get the one 401 and no log line:
      // no key ID once two keys exist, an unknown critical header, no JSON.
      for (const t of [
        [b64({ alg: "EdDSA" }), payload, "A".repeat(86)].join("."),
        [b64({ ...header, crit: ["zz"], zz: 1 }), payload, "A".repeat(86)].join(
          ".",
        ),
        "a.b.c",
      ]) {
        const seen = await observe(t0 + 3000, () => raw(t));
        assert.deepEqual([seen.result, seen.logs], [unknown, []]);
      }
      // Keys that cannot be read are the request's 503 with one log line,
      // never a refusal: a key ID not cached, and keys 11 minutes old.
      for (const [at, t] of [
        [t0 + 4000, keyless("fictional-unknown-key-3")],
        [t0 + 11 * 60000, disconnected.tokens[1]!],
      ] as const) {
        const failed = await observe(at, () => raw(t), true);
        assert.deepEqual(failed.result, [
          503,
          null,
          '{"error":"retryable_dependency_failure"}',
        ]);
        assert.deepEqual([failed.reads, failed.logs], [1, ["auth_request"]]);
      }
      // A key set serving the real token's key ID twice is a fault of the
      // keys, not the token: 503 with one log line, never a silent 401.
      const realKid = decodeProtectedHeader(disconnected.tokens[1]!).kid;
      const doubled = await observe(
        t0 + 22 * 60000,
        () => raw(disconnected.tokens[1]!),
        false,
        (keys) => [...keys, ...keys.filter((k) => k.kid === realKid)],
      );
      assert.deepEqual(
        [doubled.result, doubled.reads, doubled.logs],
        [
          [503, null, '{"error":"retryable_dependency_failure"}'],
          1,
          ["auth_request"],
        ],
      );
      // The real token after its expiry (a minute past exp) gets the one
      // refusal: native refuses it, and its binding is still live.
      assert.deepEqual(
        (
          await observe((Number(live.exp) + 60) * 1000, () =>
            raw(disconnected.tokens[1]!),
          )
        ).result,
        unknown,
        "an expired token",
      );
      await answered(disconnected.tokens, disconnected.subject);
    }
    for (const c of clients) {
      operations.push(randomUUID());
      await appPool.query(
        "select milton_guard.begin_operation($1,$2,$3,$4,$5)",
        [
          operations.at(-1),
          disconnected.subject,
          disconnected.incarnation,
          c.client_id,
          "disconnect",
        ],
      );
    }
    const afterDisconnect = await userInfo(disconnected.tokens);
    const deleting = await connect("userinfo-deletion@example.com");
    await answered(deleting.tokens, deleting.subject);
    operations.push(randomUUID());
    await appPool.query(
      "select milton_guard.begin_operation($1,$2,$3,null,'delete')",
      [operations.at(-1), deleting.subject, deleting.incarnation],
    );
    assert.equal(
      (
        await authPool.query(
          'select count(*)::int as n from milton_auth."user" where id=$1',
          [deleting.subject],
        )
      ).rows[0].n,
      1,
    );
    // Each case lists the no-sid JWT, the sid JWT and the opaque token.
    assert.deepEqual(
      {
        disconnect: afterDisconnect,
        deletion: await userInfo(deleting.tokens),
      },
      { disconnect: refused, deletion: refused },
      "UserInfo refuses with no claims once the binding is revoked",
    );
    // The begun deletion advanced the generation, so the browser session it
    // left behind is stale and native no longer answers with it.
    assert.notEqual(
      (await call("/get-session")).status,
      200,
      "the session a deletion left behind",
    );
    // Nor can the person sign in again while the deletion is under way.
    const sessions = async () =>
      (
        await p.owner.query(
          'select count(*)::int as n from milton_auth.session where "userId"=$1',
          [deleting.subject],
        )
      ).rows[0].n;
    const before = await sessions();
    assert.notEqual(
      (
        await call("/sign-in/email", {
          email: "userinfo-deletion@example.com",
          password: "Fictional UserInfo binding password",
        })
      ).status,
      200,
      "a sign-in during a deletion",
    );
    assert.equal(await sessions(), before);
    // One row a call: the account goes only after every token, consent and
    // code of its approvals is gone, however many calls that takes.
    for (const operation of operations)
      for (let n = 0; n < 64; n++) {
        const r = await appPool
          .query("select milton_guard.cleanup_operation($1,1) as progress", [
            operation,
          ])
          .catch((e) => assert.fail("cleanup refused mid-way: " + e.code));
        if (r.rows[0].progress === "complete") break;
        if (n === 63) throw new Error("bounded_cleanup_did_not_finish");
      }
    cookies.clear();
    for (const [k, v] of jar) cookies.set(k, v);
    cookie = jarHeader;
  }
  group(
    "UserInfo refuses a JWT (with or without sid) or opaque token at once after a disconnect or a begun deletion",
  );
  // An AI whose client ID is its metadata document's https URL connects as
  // it does in production: authorize, consent, a code exchange with no
  // secret, then UserInfo. The document is fetched once.
  const documentClient = async (name: string) => {
    const id = `https://documents.example.invalid/${name}.json`;
    clientDocuments.set(id, {
      client_id: id,
      client_name: "Fictional document assistant " + name,
      redirect_uris: ["https://documents.example.invalid/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    return id;
  };
  const documentAuthorize = async (id: string) => {
    const verifier = secret();
    const q = new URLSearchParams({
      client_id: id,
      redirect_uri: "https://documents.example.invalid/callback",
      response_type: "code",
      scope: "openid offline_access milton:read",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: secret(),
      resource: "https://mcp.meetmilton.com/mcp",
    });
    const r = await call("/oauth2/authorize?" + q.toString());
    return { r, q, verifier };
  };
  {
    await p.owner.query(
      'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
    );
    const id = await documentClient("honest");
    const { r, q, verifier } = await documentAuthorize(id);
    const target = new URL(r.headers.get("location")!, AUTH_ORIGIN);
    assert.equal(target.pathname, "/consent");
    const chosen = await call("/oauth2/consent", {
      accept: true,
      scope: q.get("scope"),
      oauth_query: target.searchParams.toString(),
    });
    assert.equal(chosen.status, 200);
    const code = new URL(
      ((await chosen.json()) as { url: string }).url,
    ).searchParams.get("code");
    assert(code);
    const exchanged = await service.handler(
      new Request(ISSUER + "/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: q.get("redirect_uri")!,
          client_id: id,
          resource: q.get("resource")!,
        }),
      }),
      TEST_PEER,
    );
    assert.equal(exchanged.status, 200);
    const tokens = (await exchanged.json()) as { access_token: string };
    assert.equal(decodeJwt(tokens.access_token).azp, id);
    const read = await call("/oauth2/userinfo", undefined, {
      authorization: "Bearer " + tokens.access_token,
    });
    assert.equal(read.status, 200);
    assert.deepEqual(
      documentFetches.filter((u) => u === id),
      [id],
    );
  }
  group(
    "a client metadata document client authorizes, exchanges its code without a secret and reads UserInfo; its document is fetched once",
  );
  // A client ID no document could ever be fetched for gets the refusal it
  // always got, without spending the process's per-minute document fetch
  // budget (120) or its per-origin one (30), so a new honest document client
  // still connects afterwards. 125 public IP literals fail only Milton's
  // rule; 35 dot-segment paths on one DNS host fail only the plugin's.
  {
    await p.owner.query(
      'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
    );
    const answers = new Set<string>();
    for (let k = 0; k < 160; k++) {
      const r = await service.handler(
        new Request(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: "fictional-code",
            code_verifier: secret(),
            redirect_uri: "https://documents.example.invalid/callback",
            client_id:
              k < 125
                ? `https://93.184.216.${k}/never.json`
                : `https://documents.example.invalid/never/../${k}.json`,
          }),
        }),
        `198.51.100.${20 + (k % 8)}`,
      );
      answers.add(
        `${r.status} ${((await r.json()) as { error?: string }).error}`,
      );
    }
    assert.deepEqual([...answers], ["400 invalid_client"]);
    const { r } = await documentAuthorize(await documentClient("afterwards"));
    assert.equal(
      new URL(r.headers.get("location") ?? "/", AUTH_ORIGIN).pathname,
      "/consent",
    );
  }
  group(
    "client IDs no document could be fetched for are refused without spending the document fetch budget; a new document client still connects",
  );
  // A document client can never end a session: the plugin refuses a
  // document holding enable_end_session and never sets it on a refresh. So
  // end-session refuses an https client ID before native runs, with
  // native's own refusal of an unknown logout client, and fetches nothing:
  // the connected client above, an unknown one, an unfetchable one.
  {
    const fetched = documentFetches.length;
    for (const id of [
      "https://documents.example.invalid/honest.json",
      "https://documents.example.invalid/unknown.json",
      "https://127.0.0.1/never.json",
    ]) {
      const r = await call(
        "/oauth2/end-session?" + new URLSearchParams({ client_id: id }),
      );
      assert.deepEqual(
        [r.status, r.headers.get("pragma"), await r.json()],
        [
          400,
          "no-cache",
          {
            error: "invalid_client",
            error_description: "The logout client does not exist",
          },
        ],
      );
      // A person's browser sent there gets native's logout error page.
      const page = await call(
        "/oauth2/end-session?" + new URLSearchParams({ client_id: id }),
        undefined,
        { accept: "text/html", "sec-fetch-mode": "navigate" },
      );
      assert.deepEqual(
        [page.status, page.headers.get("content-type"), await page.text()],
        [
          400,
          "text/html; charset=utf-8",
          '<!doctype html><html><head><meta charset="utf-8"><title>Logout error</title></head><body><main><h1>Logout error</h1><p data-oidc-logout-state="error">The logout client does not exist</p></main></body></html>',
        ],
      );
    }
    // A repeated client_id keeps native's own refusal, before any fetch.
    const repeated = await call(
      "/oauth2/end-session?" +
        new URLSearchParams([
          ["client_id", "https://documents.example.invalid/honest.json"],
          ["client_id", "fictional-other-client"],
        ]),
      undefined,
      { accept: "text/html", "sec-fetch-mode": "navigate" },
    );
    assert.deepEqual(
      [repeated.status, await repeated.json()],
      [
        400,
        {
          error: "invalid_request",
          error_description: "client_id must not appear more than once",
        },
      ],
    );
    assert.equal(documentFetches.length, fetched);
  }
  group(
    "end-session refuses a document client's https client ID before native, fetching nothing",
  );
  // Native 009: one client ID on several machines. A consent keeps the
  // client's other active approvals and its pending ones; past 10 active, it
  // revokes exactly the oldest. Another client's and another account's are
  // untouched, and a disconnect revokes every approval of the client.
  {
    const jar = new Map(cookies),
      jarHeader = cookie;
    cookies.clear();
    cookie = "";
    const reset = () =>
      p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
    await reset();
    const scope = "openid offline_access milton:read";
    const writeScope = scope + " milton:write";
    const mcp = "https://mcp.meetmilton.com/mcp";
    const registered: (typeof assistant)[] = [];
    for (const name of ["shared", "other"]) {
      const r = await call("/oauth2/register", {
        client_name: "Fictional approvals assistant " + name,
        redirect_uris: ["https://assistant.example.invalid/callback"],
        token_endpoint_auth_method: "client_secret_post",
        scope: writeScope,
        grant_types: ["authorization_code", "refresh_token"],
      });
      assert.equal(r.status, 201);
      registered.push((await r.json()) as typeof assistant);
    }
    const [shared, other] = registered as [typeof assistant, typeof assistant];
    const secretWord = "Fictional approvals binding password";
    const signUp = async (address: string) => {
      await reset();
      await call("/sign-up/email", {
        email: address,
        password: secretWord,
        name: "Fictional approvals person",
      });
      await service.handler(
        new Request(
          mail.findLast((m) => m.kind === "verify" && m.to === address)!.url,
        ),
        TEST_PEER,
      );
      assert.equal(
        (await call("/sign-in/email", { email: address, password: secretWord }))
          .status,
        200,
      );
    };
    // An authorize left at the consent screen (its binding pending), and its
    // accept and code exchange.
    const begin = async (c: typeof assistant, chosen = scope) => {
      const verifier = secret();
      const q = new URLSearchParams({
        client_id: c.client_id,
        redirect_uri: "https://assistant.example.invalid/callback",
        response_type: "code",
        scope: chosen,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: secret(),
        nonce: secret(),
        resource: mcp,
      });
      const r = await call("/oauth2/authorize?" + q.toString());
      const target = new URL(r.headers.get("location")!, AUTH_ORIGIN);
      assert.equal(target.pathname, "/consent");
      return { c, verifier, target, chosen };
    };
    const accept = async ({
      c,
      verifier,
      target,
      chosen: chosenScope,
    }: Awaited<ReturnType<typeof begin>>) => {
      const chosen = await call("/oauth2/consent", {
        accept: true,
        scope: chosenScope,
        oauth_query: target.searchParams.toString(),
      });
      assert.equal(chosen.status, 200);
      const code = new URL(
        ((await chosen.json()) as { url: string }).url,
      ).searchParams.get("code");
      assert(code);
      const t = await token(
        {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: "https://assistant.example.invalid/callback",
          resource: mcp,
        },
        c,
      );
      return { ...t, binding: String(decodeJwt(t.access_token).miltonBinding) };
    };
    const approve = async (c: typeof assistant) => accept(await begin(c));
    const states = async (references: string[]) =>
      (
        await p.owner.query<{ state: string }>(
          "select state from milton_guard.authorization_binding b join unnest($1::text[]) with ordinality r(reference,n) using (reference) order by n",
          [references],
        )
      ).rows.map((r) => r.state);
    const pendingOf = async (subject: string) =>
      (
        await p.owner.query<{ reference: string }>(
          "select reference from milton_guard.authorization_binding where origin_user=$1 and client_id=$2 and state='pending'",
          [subject, shared.client_id],
        )
      ).rows.map((r) => r.reference);
    const userInfoStatus = async (accessToken: string) =>
      (
        await call("/oauth2/userinfo", undefined, {
          authorization: "Bearer " + accessToken,
        })
      ).status;
    const refresh = (
      c: typeof assistant,
      refreshToken: string,
      extra: Record<string, string> = {},
    ) =>
      service.handler(
        new Request(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: c.client_id,
            client_secret: c.client_secret,
            refresh_token: refreshToken,
            resource: mcp,
            ...extra,
          }),
        }),
        TEST_PEER,
      );
    // Another account's approval of the same client.
    await signUp("approvals-elsewhere@example.com");
    const elsewhere = await approve(shared);
    await call("/sign-out", {});
    await signUp("approvals@example.com");
    const otherClient = await approve(other);
    const subject = String(decodeJwt(otherClient.access_token).sub);
    const incarnation = String(
      decodeJwt(otherClient.access_token).miltonIdentityIncarnation,
    );
    // Two approvals of one client both stay active, and both refresh and
    // read UserInfo.
    const approvals = [await approve(shared), await approve(shared)];
    assert.deepEqual(
      await states(approvals.map((a) => a.binding)),
      ["active", "active"],
      "a second approval keeps the first",
    );
    for (const a of approvals) {
      const r = await refresh(shared, a.refresh_token!);
      assert.equal(r.status, 200, "each approval refreshes");
      const t = (await r.json()) as {
        access_token: string;
        refresh_token: string;
      };
      assert.equal(await userInfoStatus(t.access_token), 200);
      Object.assign(a, t);
    }
    // A pending approval survives another approval's consent, then is
    // approved itself.
    const pending = await begin(shared);
    const [pendingRef] = await pendingOf(subject);
    assert(pendingRef);
    approvals.push(await approve(shared));
    assert.deepEqual(
      await pendingOf(subject),
      [pendingRef],
      "another consent leaves a pending approval",
    );
    approvals.push(await accept(pending));
    assert.equal(approvals.at(-1)!.binding, pendingRef);
    await reset();
    while (approvals.length < 10) approvals.push(await approve(shared));
    assert.deepEqual(
      await states(approvals.map((a) => a.binding)),
      Array(10).fill("active"),
      "ten approvals stay active",
    );
    // An eleventh revokes exactly the oldest.
    approvals.push(await approve(shared));
    assert.deepEqual(
      await states(approvals.map((a) => a.binding)),
      ["revoked", ...Array(10).fill("active")],
      "an eleventh approval revokes exactly the oldest",
    );
    const [oldest, ...kept] = approvals as [
      (typeof approvals)[number],
      ...typeof approvals,
    ];
    assert.equal(await userInfoStatus(oldest.access_token), 401);
    assert.notEqual(
      (await refresh(shared, oldest.refresh_token!)).status,
      200,
      "a revoked approval's refresh token is refused",
    );
    assert.equal(await userInfoStatus(kept[0]!.access_token), 200);
    assert.deepEqual(
      await states([otherClient.binding, elsewhere.binding]),
      ["active", "active"],
      "another client's and another account's approvals are untouched",
    );
    // A disconnect revokes all ten, and only them.
    const operation = randomUUID();
    await appPool.query("select milton_guard.begin_operation($1,$2,$3,$4,$5)", [
      operation,
      subject,
      incarnation,
      shared.client_id,
      "disconnect",
    ]);
    assert.deepEqual(
      await states(kept.map((a) => a.binding)),
      Array(10).fill("revoked"),
      "a disconnect revokes every approval of the client",
    );
    for (const a of kept)
      assert.equal(await userInfoStatus(a.access_token), 401);
    assert.deepEqual(await states([otherClient.binding, elsewhere.binding]), [
      "active",
      "active",
    ]);
    for (let n = 0; n < 64; n++) {
      const r = await appPool.query(
        "select milton_guard.cleanup_operation($1,16) as progress",
        [operation],
      );
      if (r.rows[0].progress === "complete") break;
      if (n === 63) throw new Error("bounded_cleanup_did_not_finish");
    }
    group(
      "several approvals per account and client: up to 10 stay active, the oldest goes first, pending ones survive, a disconnect ends them all",
    );
    // Mixed access, a refresh replay and a security change, on a fresh
    // account. Under 008 each later consent revoked the earlier approval.
    await call("/sign-out", {});
    await signUp("approvals-cases@example.com");
    const readWrite = await accept(await begin(shared, writeScope));
    const readOnly = await approve(shared);
    const caseSubject = String(decodeJwt(readWrite.access_token).sub);
    const live = async (binding: string, scopes = ["milton:read"]) =>
      (
        await mcpPool.query(
          "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
          [binding, caseSubject, shared.client_id, scopes, [mcp]],
        )
      ).rows[0].binding !== null;
    // (b) A Read only approval leaves another machine's Read and write, and
    // its own refresh cannot gain milton:write.
    assert.deepEqual(
      [
        await live(readWrite.binding, ["milton:read", "milton:write"]),
        await live(readOnly.binding),
        await live(readOnly.binding, ["milton:read", "milton:write"]),
      ],
      [true, true, false],
      "Read only and Read and write approvals of one client coexist",
    );
    const widened = await refresh(shared, readOnly.refresh_token!, {
      scope: writeScope,
    });
    assert.deepEqual(
      [widened.status, ((await widened.json()) as { error?: string }).error],
      [400, "invalid_scope"],
      "a Read only approval's refresh cannot gain milton:write",
    );
    assert.equal(await live(readOnly.binding), true);
    // (c) A replayed refresh token retires its own approval only.
    assert.deepEqual(await states([readWrite.binding, readOnly.binding]), [
      "active",
      "active",
    ]);
    const rotated = await refresh(shared, readWrite.refresh_token!);
    assert.equal(rotated.status, 200);
    const replayed = await refresh(shared, readWrite.refresh_token!);
    assert.notEqual(
      replayed.status,
      200,
      "a replayed refresh token is refused",
    );
    assert.deepEqual(
      await states([readWrite.binding, readOnly.binding]),
      ["revoked", "active"],
      "a replay retires only its own approval",
    );
    const readOnlyRefreshed = await refresh(shared, readOnly.refresh_token!);
    assert.equal(readOnlyRefreshed.status, 200, "the other approval refreshes");
    Object.assign(readOnly, await readOnlyRefreshed.json());
    // (d) A security-generation change ends every approval of the client.
    const another = await approve(shared);
    assert.deepEqual(
      [await live(readOnly.binding), await live(another.binding)],
      [true, true],
    );
    assert.equal(
      (
        await call("/change-password", {
          currentPassword: secretWord,
          newPassword: "Fictional approvals changed password",
        })
      ).status,
      200,
    );
    for (const a of [readOnly, another]) {
      assert.equal(await live(a.binding), false, "a security change ends it");
      assert.equal(await userInfoStatus(a.access_token), 401);
      assert.notEqual((await refresh(shared, a.refresh_token!)).status, 200);
    }
    // (a) Two consents of one client at once, on two connections, with nine
    // approvals active and every expiry tied: the second waits for the first
    // (the account row lock), and exactly the smallest reference other than
    // the second's own is revoked, leaving 10 active.
    await call("/sign-out", {});
    await signUp("approvals-concurrent@example.com");
    await reset();
    const nine: string[] = [];
    while (nine.length < 9) nine.push((await approve(shared)).binding);
    const concurrentSubject = String(
      (
        await p.owner.query(
          "select origin_user from milton_guard.authorization_binding where reference=$1",
          [nine[0]],
        )
      ).rows[0].origin_user,
    );
    await begin(shared);
    await begin(shared);
    const [firstRef, secondRef] = (
      await p.owner.query<{ reference: string }>(
        "select reference from milton_guard.authorization_binding where origin_user=$1 and client_id=$2 and state='pending' order by reference",
        [concurrentSubject, shared.client_id],
      )
    ).rows.map((r) => r.reference) as [string, string];
    assert(firstRef && secondRef);
    await p.owner.query(
      "update milton_guard.authorization_binding set expires_at=date_trunc('second',now())+interval '30 days' where origin_user=$1 and client_id=$2",
      [concurrentSubject, shared.client_id],
    );
    const evicted = (
      await p.owner.query<{ reference: string }>(
        "select reference from unnest($1::text[]) reference order by reference limit 1",
        [[...nine, firstRef]],
      )
    ).rows[0]!.reference;
    // Two owner connections of their own (p.owner holds one), watched by
    // the cluster's superuser, who alone sees the owner sessions' waits.
    const racers = new pg.Pool({ ...p.configs.owner, max: 2 });
    const watcher = new pg.Pool({
      host: "127.0.0.1",
      port: p.configs.owner!.port,
      user: "disposable_cluster",
      database: p.configs.owner!.database,
      max: 1,
    });
    pools.push(racers, watcher);
    const one = await racers.connect(),
      two = await racers.connect();
    try {
      const consent = (connection: pg.PoolClient, reference: string) =>
        connection.query(
          `insert into milton_auth."oauthConsent"(id,"clientId","userId","referenceId",resources,scopes,"createdAt","updatedAt") values($1,$2,$3,$4,$5::jsonb,$6::jsonb,now(),now())`,
          [
            randomUUID(),
            shared.client_id,
            concurrentSubject,
            reference,
            JSON.stringify([mcp]),
            JSON.stringify(scope.split(" ")),
          ],
        );
      const twoPid = (await two.query("select pg_backend_pid() as pid")).rows[0]
        .pid;
      await one.query("begin");
      await two.query("begin");
      await consent(one, firstRef);
      const second = consent(two, secondRef);
      let waited = false;
      for (let n = 0; n < 400 && !waited; n++) {
        waited =
          (
            await watcher.query(
              "select count(*)::int n from pg_stat_activity where pid=$1 and wait_event_type='Lock'",
              [twoPid],
            )
          ).rows[0].n === 1;
        if (!waited) await new Promise((r) => setTimeout(r, 25));
      }
      assert(waited, "the second consent waits for the first");
      await one.query("commit");
      await second;
      await two.query("commit");
    } catch (error) {
      await one.query("rollback").catch(() => {});
      await two.query("rollback").catch(() => {});
      throw error;
    } finally {
      one.release();
      two.release();
    }
    const all = [...nine, firstRef, secondRef];
    assert.deepEqual(
      await states(all),
      all.map((r) => (r === evicted ? "revoked" : "active")),
      "two concurrent consents leave exactly 10 active, the tied oldest by reference revoked",
    );
    await call("/sign-out", {});
    cookies.clear();
    for (const [k, v] of jar) cookies.set(k, v);
    cookie = jarHeader;
  }
  group(
    "approvals of one client: Read only and Read and write coexist without widening, a replay retires only its own, a security change ends all, concurrent consents keep exactly 10",
  );
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  const freshStatus = () =>
    mcpPool.query(
      "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
      [
        fresh.payload.miltonBinding,
        fresh.payload.sub,
        assistant.client_id,
        ["milton:read"],
        ["https://mcp.meetmilton.com/mcp"],
      ],
    );
  assert((await freshStatus()).rows[0].binding);
  await call("/request-password-reset", { email });
  const grantReset = mail.findLast((v) => v.kind === "reset" && v.to === email);
  assert(grantReset);
  assert.equal(
    (
      await call("/reset-password", {
        token: tokenOf(grantReset.url),
        newPassword: "Final fictional recovered password 432",
      })
    ).status,
    200,
  );
  password = "Final fictional recovered password 432";
  assert.equal((await freshStatus()).rows[0].binding, null);
  const oldRefresh = await service.handler(
    new Request(ISSUER + "/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: assistant.client_id,
        client_secret: assistant.client_secret,
        refresh_token: reconnect.refresh_token!,
        resource: "https://mcp.meetmilton.com/mcp",
      }),
    }),
    TEST_PEER,
  );
  assert(oldRefresh.status >= 400);
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  const maintenanceGrant = await authorize(
    assistant,
    "openid offline_access milton:read",
    "https://mcp.meetmilton.com/mcp",
  );
  assert(maintenanceGrant.refresh_token);
  await p.owner.query(
    `update milton_auth.session set "expiresAt"=now()-interval '2 days' where "userId"=$1`,
    [session.user.id],
  );
  assert(
    (await p.owner.query("select milton_guard.cleanup_expired(16) as n"))
      .rows[0].n > 0,
  );
  await token({
    grant_type: "refresh_token",
    refresh_token: maintenanceGrant.refresh_token!,
    resource: "https://mcp.meetmilton.com/mcp",
  });
  group(
    "real password recovery invalidates existing native grants; bounded session expiry preserves independent offline refresh",
  );
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  assert.equal((await call("/sign-in/email", { email, password })).status, 200);
  const basicRegistration = await call("/oauth2/register", {
    client_name: "Fictional basic assistant",
    redirect_uris: ["https://assistant.example.invalid/callback"],
    token_endpoint_auth_method: "client_secret_basic",
    scope: "openid offline_access milton:read",
    grant_types: ["authorization_code", "refresh_token"],
  });
  assert.equal(basicRegistration.status, 201);
  const basic = {
    ...((await basicRegistration.json()) as {
      client_id: string;
      client_secret: string;
    }),
    basic: true,
  };
  const basicGrant = await authorize(
    basic,
    "openid offline_access milton:read",
    "https://mcp.meetmilton.com/mcp",
  );
  assert(basicGrant.refresh_token);
  await token(
    {
      grant_type: "refresh_token",
      refresh_token: basicGrant.refresh_token!,
      resource: "https://mcp.meetmilton.com/mcp",
    },
    basic,
  );
  group(
    "native Basic client authentication keeps original caller/reference across refresh without body client_id",
  );
  // A dynamic registration that leaves out application_type, as MCP clients
  // written before the 2026-07-28 revision do, is native when any redirect is
  // loopback http or a private-use scheme (Better Auth's "infer"), and every
  // redirect then meets native's rules. A sent application_type still decides.
  {
    await p.owner.query(
      'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
    );
    const mcp = "https://mcp.meetmilton.com/mcp";
    const scope = "openid offline_access milton:read";
    const register = (body: Record<string, unknown>) =>
      call("/oauth2/register", {
        client_name: "Fictional native assistant",
        token_endpoint_auth_method: "none",
        scope,
        grant_types: ["authorization_code", "refresh_token"],
        ...body,
      });
    const shapes: [string[], string][] = [
      [["http://localhost/callback"], "http://localhost:49231/callback"],
      [["http://127.0.0.1:33418/callback"], "http://127.0.0.1:50412/callback"],
      [
        ["cursor://anysphere.cursor-mcp/oauth/callback"],
        "cursor://anysphere.cursor-mcp/oauth/callback",
      ],
      [
        ["http://127.0.0.1:33418", "https://vscode.dev/redirect"],
        "http://127.0.0.1:61007",
      ],
    ];
    for (const [redirect_uris, redirect_uri] of shapes) {
      const r = await register({ redirect_uris });
      assert.equal(r.status, 201, redirect_uris.join(" "));
      const registered = (await r.json()) as {
        client_id: string;
        application_type?: string;
      };
      assert.equal(registered.application_type, "native");
      // Authorize with PKCE on a loopback port chosen now, consent, then
      // exchange the code as a public client: client_id and verifier only.
      const verifier = secret();
      const q = new URLSearchParams({
        client_id: registered.client_id,
        redirect_uri,
        response_type: "code",
        scope,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: secret(),
        resource: mcp,
      });
      const started = await call("/oauth2/authorize?" + q.toString());
      const consent = new URL(started.headers.get("location")!, AUTH_ORIGIN);
      assert.equal(consent.pathname, "/consent", redirect_uri);
      const chosen = await call("/oauth2/consent", {
        accept: true,
        scope,
        oauth_query: consent.searchParams.toString(),
      });
      assert.equal(chosen.status, 200);
      const back = new URL(((await chosen.json()) as { url: string }).url);
      const bare = (u: string) => {
        const url = new URL(u);
        url.search = "";
        return url.href;
      };
      assert.equal(bare(back.href), bare(redirect_uri));
      const code = back.searchParams.get("code");
      assert(code);
      const exchanged = await service.handler(
        new Request(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: registered.client_id,
            code,
            code_verifier: verifier,
            redirect_uri,
            resource: mcp,
          }),
        }),
        TEST_PEER,
      );
      assert.equal(exchanged.status, 200, redirect_uri);
      const issued = (await exchanged.json()) as {
        access_token: string;
        refresh_token?: string;
      };
      assert.equal(
        decodeJwt(issued.access_token).client_id,
        registered.client_id,
      );
      assert(issued.refresh_token);
      // Revocation takes the public client's ID alone.
      const revoke = await service.handler(
        new Request(ISSUER + "/oauth2/revoke", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: registered.client_id,
            token: issued.refresh_token,
            token_type_hint: "refresh_token",
          }),
        }),
        TEST_PEER,
      );
      assert.equal(revoke.status, 200);
      const refreshed = await service.handler(
        new Request(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: registered.client_id,
            refresh_token: issued.refresh_token,
            resource: mcp,
          }),
        }),
        TEST_PEER,
      );
      assert.equal(refreshed.status, 400);
    }
    // Refused as today: dangerous or non-domain schemes whether
    // application_type is left out or native, http off loopback, and
    // loopback for a client that says it is web.
    for (const uri of [
      "javascript://anysphere.cursor-mcp/%0aalert(1)",
      "data://anysphere.cursor-mcp/text",
      "file:///etc/passwd",
      "file://anysphere.cursor-mcp/callback",
      "vbscript://anysphere.cursor-mcp/callback",
      "blob://anysphere.cursor-mcp/callback",
      "about://anysphere.cursor-mcp/callback",
      "view-source://anysphere.cursor-mcp/callback",
      "ws://127.0.0.1:33418/callback",
      "myapp:/callback",
      "http://assistant.example.invalid/callback",
    ]) {
      // Registration allows 20 a minute per network; reset fixture windows.
      await p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
      for (const declared of [{}, { application_type: "native" }]) {
        const r = await register({ redirect_uris: [uri], ...declared });
        assert.deepEqual(
          [r.status, ((await r.json()) as { error?: string }).error],
          [400, "invalid_redirect_uri"],
          `${uri} ${JSON.stringify(declared)}`,
        );
      }
    }
    const web = await register({
      application_type: "web",
      redirect_uris: ["http://127.0.0.1:33418/callback"],
    });
    assert.equal(web.status, 400);
    // An https-only registration is web, byte for byte as before but for
    // its new client ID and issue time.
    const https = await register({
      redirect_uris: ["https://assistant.example.invalid/callback"],
    });
    assert.equal(https.status, 201);
    const { client_id, client_id_issued_at, ...rest } =
      (await https.json()) as {
        client_id: string;
        client_id_issued_at: number;
      };
    assert(client_id && client_id_issued_at);
    assert.equal(
      JSON.stringify(rest),
      JSON.stringify({
        scope: "openid offline_access milton:read profile email milton:write",
        client_name: "Fictional native assistant",
        redirect_uris: ["https://assistant.example.invalid/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        application_type: "web",
        disabled: false,
        dpop_bound_access_tokens: false,
        resources: [mcp],
      }),
    );
  }
  group(
    "dynamic registration without application_type: loopback and private-use redirects register native and complete a PKCE flow on a port chosen at authorize; dangerous schemes and web loopback stay refused",
  );
  // Independent session/social-only group uses real native state, with the external profile/token boundary mocked.
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  const github = context.socialProviders.find((v) => v.id === "github");
  assert(github);
  github.validateAuthorizationCode = async () => ({
    accessToken: "fictional-github-boundary",
    scopes: ["read:user", "user:email"],
  });
  github.getUserInfo = async () => ({
    user: {
      email: "social-only@example.com",
      emailVerified: true,
      name: "Fictional Social",
    },
    data: { id: 71001, login: "fictional-social" },
  });
  await call("/sign-out", {});
  const githubStart = await call("/sign-in/social", {
    provider: "github",
    callbackURL: AUTH_ORIGIN + "/security",
  });
  assert.equal(githubStart.status, 200);
  const githubState = new URL(
    ((await githubStart.json()) as { url: string }).url,
  ).searchParams.get("state");
  assert(githubState);
  assert.equal(
    (
      await call(
        "/callback/github?code=fictional-github-code&state=" +
          encodeURIComponent(githubState),
      )
    ).status,
    302,
  );
  const socialUser = (await (await call("/get-session")).json()) as {
    user: { id: string };
    session: { id: string };
  };
  assert(socialUser.user.id);
  await call("/request-password-reset", {
    email: "social-only@example.com",
  });
  const firstPasswordMail = mail.findLast(
    (v) => v.to === "social-only@example.com" && v.kind === "reset",
  );
  assert(firstPasswordMail);
  const firstPasswordToken = tokenOf(firstPasswordMail.url);
  assert(firstPasswordToken);
  assert.equal(
    (
      await call("/reset-password", {
        token: firstPasswordToken,
        newPassword: "First fictional social password 321",
      })
    ).status,
    200,
  );
  assert.equal(await (await call("/get-session")).json(), null);
  assert.equal(
    (
      await call("/sign-in/email", {
        email: "social-only@example.com",
        password: "First fictional social password 321",
      })
    ).status,
    200,
  );
  const firstNative = (await (await call("/get-session")).json()) as {
    user: { id: string };
    session: { id: string };
  };
  assert.equal(firstNative.user.id, socialUser.user.id);
  assert.equal(
    (
      await call("/sign-in/email", {
        email: "social-only@example.com",
        password: "First fictional social password 321",
      })
    ).status,
    200,
  );
  const listed = (await (await call("/list-sessions")).json()) as {
    id: string;
    token?: string;
  }[];
  assert(listed.length >= 2);
  assert(listed.every((v) => !v.token));
  assert.equal((await call("/revoke-other-sessions", {})).status, 200);
  assert.equal(
    ((await (await call("/list-sessions")).json()) as unknown[]).length,
    1,
  );
  const currentSocial = (await (await call("/get-session")).json()) as {
    session: { id: string };
  };
  await p.owner.query(
    `update milton_auth.session set "createdAt"=now()-interval '6 minutes' where id=$1`,
    [currentSocial.session.id],
  );
  assert.equal((await call("/revoke-other-sessions", {})).status, 403);
  group(
    "native GitHub callback, social first password, sanitized session inventory/revocation and stale freshness refusal",
  );
  const rateKey = secret();
  assert.equal(
    (
      await authPool.query(
        "select milton_guard.take_rate($1,60,2) as allowed",
        [rateKey],
      )
    ).rows[0].allowed,
    true,
  );
  assert.equal(
    (
      await authPool.query(
        "select milton_guard.take_rate($1,60,2) as allowed",
        [rateKey],
      )
    ).rows[0].allowed,
    true,
  );
  const secondPool = new pg.Pool(p.configs.auth);
  try {
    assert.equal(
      (
        await secondPool.query(
          "select milton_guard.take_rate($1,60,2) as allowed",
          [rateKey],
        )
      ).rows[0].allowed,
      false,
    );
  } finally {
    await secondPool.end();
  }
  for (const [pool, role] of [
    [authPool, "milton_auth_runtime"],
    [appPool, "milton_app_runtime"],
    [mcpPool, "milton_mcp_runtime"],
  ] as const)
    await checkRuntimeRole(pool, role);
  group(
    "shared atomic rate bucket across pools and effective runtime privilege audits",
  );
  {
    // Server-side callers put many people behind one address. Each reply is
    // "status error-or-code", and runs of equal replies are counted, so a
    // limit's refusal and native's own answer are both asserted exactly.
    await p.owner.query(
      'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
    );
    const send = (
      path: string,
      peer: string,
      body?: Record<string, unknown>,
      type = "application/x-www-form-urlencoded",
      authorization?: string,
    ) =>
      service.handler(
        new Request(ISSUER + path, {
          method: body ? "POST" : "GET",
          headers: {
            ...(body ? { "content-type": type } : {}),
            ...(["/sign-in/email", "/request-password-reset"].includes(path)
              ? { origin: AUTH_ORIGIN }
              : {}),
            ...(authorization ? { authorization } : {}),
          },
          ...(body
            ? {
                body:
                  type === "application/json"
                    ? JSON.stringify(body)
                    : new URLSearchParams(
                        body as Record<string, string>,
                      ).toString(),
              }
            : {}),
        }),
        peer,
      );
    const outcome = async (r: Response) => {
      const b = (await r.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
      };
      return `${r.status} ${b.error ?? b.code ?? ""}`.trim();
    };
    // Runs of equal outcomes: [outcome, count][].
    const runs = (v: string[]) =>
      v.reduce<[string, number][]>((out, x) => {
        const last = out.at(-1);
        if (last?.[0] === x) last[1]++;
        else out.push([x, 1]);
        return out;
      }, []);
    const refresh = (c: { client_id: string; client_secret: string }) => ({
      grant_type: "refresh_token",
      refresh_token: secret(),
      client_id: c.client_id,
      client_secret: c.client_secret,
    });
    // One connector backend registers six connections in a minute; the
    // rest come from their own addresses, so (a) has its clients.
    const registered: { client_id: string; client_secret: string }[] = [];
    const registrations: string[] = [];
    for (let i = 0; i < 37; i++) {
      const r = await send(
        "/oauth2/register",
        i < 6 ? "198.51.100.1" : `198.51.100.${i + 10}`,
        {
          client_name: "Fictional connector",
          redirect_uris: ["https://assistant.example.invalid/callback"],
          token_endpoint_auth_method: "client_secret_post",
          grant_types: ["authorization_code", "refresh_token"],
        },
        "application/json",
      );
      if (r.status === 201) {
        registered.push(
          (await r.json()) as { client_id: string; client_secret: string },
        );
        registrations.push("201");
      } else registrations.push(await outcome(r));
    }
    // (a) Twenty-one authenticated clients refresh from one address, and
    // thirty-one revoke from another.
    const distinct: string[] = [];
    for (const c of registered.slice(0, 21))
      distinct.push(
        await outcome(await send("/oauth2/token", "198.51.100.2", refresh(c))),
      );
    const revoked: string[] = [];
    for (const c of registered.slice(0, 31))
      revoked.push(
        await outcome(
          await send("/oauth2/revoke", "198.51.100.6", {
            token: secret(),
            client_id: c.client_id,
            client_secret: c.client_secret,
          }),
        ),
      );
    // (b) One client from one address past its own limit.
    const same: string[] = [];
    for (let i = 0; i < 61; i++)
      same.push(
        await outcome(
          await send("/oauth2/token", "198.51.100.3", refresh(registered[0]!)),
        ),
      );
    // (c) The app's egress address has spent its network bucket. The app
    // still exchanges, introspects and reads UserInfo when it proves itself
    // (its secret, or its own access token that native would still accept,
    // however the header spaces it); requests that only name it, carry
    // another client's real token, or carry an app token that is expired,
    // revoked or no longer current, do not.
    const mintApp = () =>
      authorize(
        {
          client_id: client.AUTH_APP_CLIENT_ID,
          client_secret: client.AUTH_APP_CLIENT_SECRET,
        },
        "openid profile email",
        undefined,
        false,
      );
    const appGrant = await mintApp();
    const expiredGrant = await mintApp();
    const revokedGrant = await mintApp();
    const assistantToken = (
      await authorize(
        assistant,
        "openid offline_access milton:read",
        "https://mcp.meetmilton.com/mcp",
      )
    ).access_token;
    // Another client's opaque token: a row in the same table as the app's.
    const assistantOpaque = (await authorize(assistant, "openid milton:read"))
      .access_token;
    assert(!assistantOpaque.includes("."));
    const tokenRow = (t: string) =>
      createHash("sha256").update(t).digest("base64url");
    // Token rows change only under their subject's parent lock (token_gate).
    const alterToken = async (t: string, change: string) => {
      const c = await p.owner.connect();
      try {
        await c.query("begin");
        await c.query(
          `select set_config('credential.locked',(select "userId" from milton_auth."oauthAccessToken" where token=$1),true)`,
          [tokenRow(t)],
        );
        await c.query(
          `update milton_auth."oauthAccessToken" set ${change} where token=$1`,
          [tokenRow(t)],
        );
        await c.query("commit");
      } finally {
        c.release();
      }
    };
    await alterToken(
      expiredGrant.access_token,
      `"expiresAt"=now()-interval '1 second'`,
    );
    await alterToken(revokedGrant.access_token, "revoked=now()");
    for (let i = 0; i < 120; i++) await send("/ok", "198.51.100.4");
    const userInfo = (authorization: string) =>
      send(
        "/oauth2/userinfo",
        "198.51.100.4",
        undefined,
        undefined,
        authorization,
      ).then(outcome);
    const app = {
      client_id: client.AUTH_APP_CLIENT_ID,
      client_secret: client.AUTH_APP_CLIENT_SECRET,
    };
    const firstParty: string[] = [];
    for (let i = 0; i < 25; i++)
      firstParty.push(
        await outcome(
          await send("/oauth2/token", "198.51.100.4", refresh(app)),
        ),
      );
    firstParty.push(
      await outcome(
        await send("/oauth2/introspect", "198.51.100.4", {
          token: secret(),
          ...app,
        }),
      ),
    );
    for (let i = 0; i < 3; i++)
      firstParty.push(await userInfo("Bearer " + appGrant.access_token));
    firstParty.push(await userInfo("Bearer\t" + appGrant.access_token));
    const named = [
      await outcome(
        await send("/oauth2/token", "198.51.100.4", {
          ...refresh(app),
          client_secret: secret(),
        }),
      ),
      await userInfo("Bearer " + secret()),
      await userInfo("Bearer " + assistantToken),
      await userInfo("Bearer " + assistantOpaque),
      await userInfo("Bearer " + expiredGrant.access_token),
      await userInfo("Bearer " + revokedGrant.access_token),
    ];
    // A password change advances the generation (002's credential gate);
    // the same app token then proves nothing. The generation is restored so
    // later groups keep their sessions.
    const subject = (
      await p.owner.query(
        `select "userId" as id from milton_auth."oauthAccessToken" where token=$1`,
        [tokenRow(appGrant.access_token)],
      )
    ).rows[0].id as string;
    const generation = (
      await p.owner.query(
        `select "miltonSecurityGeneration" as g from milton_auth."user" where id=$1`,
        [subject],
      )
    ).rows[0].g as string;
    await p.owner.query(
      `update milton_auth."user" set "miltonSecurityGeneration"=milton_credential.next_fence() where id=$1`,
      [subject],
    );
    named.push(await userInfo("Bearer " + appGrant.access_token));
    await p.owner.query(
      `update milton_auth."user" set "miltonSecurityGeneration"=$2 where id=$1`,
      [subject, generation],
    );
    // (e) Once the network bucket refuses, invented clients, tokens and
    // emails (and a targeted email's existing bucket) take nothing.
    const target = "targeted@example.com";
    await send(
      "/sign-in/email",
      "198.51.100.7",
      { email: target, password: "A fictional wrong password 000" },
      "application/json",
    );
    const buckets = async () =>
      (
        await p.owner.query(
          "select count(*)::int as n, sum(hits)::int as hits from milton_guard.rate_bucket",
        )
      ).rows[0];
    const before = await buckets();
    const spam: string[] = [];
    for (let i = 0; i < 10; i++) {
      spam.push(
        await outcome(
          await send("/oauth2/token", "198.51.100.4", {
            ...refresh({ client_id: secret(), client_secret: secret() }),
          }),
        ),
        await outcome(
          await send("/oauth2/revoke", "198.51.100.4", {
            token: secret(),
            client_id: secret(),
          }),
        ),
        await outcome(
          await send(
            "/oauth2/userinfo",
            "198.51.100.4",
            undefined,
            undefined,
            "Bearer " + secret(),
          ),
        ),
        await outcome(
          await send(
            "/sign-in/email",
            "198.51.100.4",
            {
              email: i % 2 ? target : `invented-${i}@example.com`,
              password: "A fictional wrong password 000",
            },
            "application/json",
          ),
        ),
      );
    }
    const after = await buckets();
    // (d) Native's per-path sign-in and mail limits, on the shared buckets.
    const signIn: string[] = [];
    for (let i = 0; i < 4; i++)
      signIn.push(
        await outcome(
          await send(
            "/sign-in/email",
            "198.51.100.5",
            {
              email: `limited-${i}@example.com`,
              password: "A fictional wrong password 000",
            },
            "application/json",
          ),
        ),
      );
    const resetMail: string[] = [];
    for (let i = 0; i < 4; i++)
      resetMail.push(
        await outcome(
          await send(
            "/request-password-reset",
            "198.51.100.5",
            { email: `limited-${i}@example.com` },
            "application/json",
          ),
        ),
      );
    await drain();
    const storage = (
      await p.owner.query(
        `select (select count(*)::int from milton_auth."rateLimit") as native, (select count(*)::int from milton_guard.rate_bucket where key !~ '^[0-9a-f]{64}$') as plain`,
      )
    ).rows[0];
    assert.deepEqual(
      {
        registrations: runs(registrations),
        distinct: runs(distinct),
        revoked: runs(revoked),
        same: runs(same),
        firstParty: runs(firstParty),
        named,
        spam: runs(spam),
        growth: { before, after },
        signIn: runs(signIn),
        resetMail: runs(resetMail),
        storage,
      },
      {
        registrations: [["201", 37]],
        // Native authenticated each client, then refused the unknown token.
        distinct: [["400 invalid_grant", 21]],
        revoked: [["400 invalid_request", 31]],
        same: [
          ["400 invalid_grant", 60],
          ["429 rate_limited", 1],
        ],
        firstParty: [
          ["400 invalid_grant", 25],
          ["200", 5],
        ],
        // Named app, invented token, another client's real JWT and opaque
        // tokens, expired, revoked, and no-longer-current app tokens.
        named: Array(7).fill("429 rate_limited"),
        spam: [["429 rate_limited", 40]],
        growth: { before, after: before },
        signIn: [
          ["401 INVALID_EMAIL_OR_PASSWORD", 3],
          ["429", 1],
        ],
        resetMail: [
          ["200", 3],
          ["429", 1],
        ],
        storage: { native: 0, plain: 0 },
      },
    );
  }
  group(
    "server-side callers keep per-client token, revoke and UserInfo buckets, the proven app skips the network bucket, refused requests take no other bucket, and native limits use hashed shared buckets",
  );
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  await httpFixture(service, {
    rateSecret: config.AUTH_RATE_SECRET,
    owner: p.owner,
  });
  group(
    "compiled Node HTTPS Hono mounting, canonical Host, local assets, escaped forms, Origin and host-only cookie/security handoff",
  );
  await bundleFixture(config, p.configs.auth!, p.caPath);
  group(
    "standalone Node production bundle starts with declared runtime closure behind TLS termination",
  );
  // PR-02: pause only the real native user lookup, after adapter provenance capture.
  await p.owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  await call("/sign-up/email", {
    email: "verification-race@example.com",
    password: "Fictional verification race password",
    name: "Fictional race",
  });
  const verificationMail = mail.findLast(
    (m) => m.kind === "verify" && m.to === "verification-race@example.com",
  );
  assert(verificationMail);
  const originalUser = (
    await authPool.query(
      'select id,"miltonIdentityIncarnation" as incarnation from milton_auth."user" where email=$1',
      ["verification-race@example.com"],
    )
  ).rows[0];
  assert(originalUser);
  let reached!: () => void, release!: () => void;
  const atRead = new Promise<void>((r) => {
      reached = r;
    }),
    continueRead = new Promise<void>((r) => {
      release = r;
    });
  const originalFind = context.internalAdapter.findUserByEmail;
  context.internalAdapter.findUserByEmail = async (...args) => {
    const result = await originalFind(...args);
    if (args[0] === "verification-race@example.com") {
      reached();
      await continueRead;
    }
    return result;
  };
  const pending = service.handler(new Request(verificationMail.url), TEST_PEER);
  await atRead;
  const deletion = randomUUID();
  await appPool.query("select milton_guard.begin_operation($1,$2,$3,null,$4)", [
    deletion,
    originalUser.id,
    originalUser.incarnation,
    "delete",
  ]);
  for (let n = 0; n < 8; n++) {
    const r = await appPool.query(
      "select milton_guard.cleanup_operation($1,2) as progress",
      [deletion],
    );
    if (r.rows[0].progress === "complete") break;
    if (n === 7) throw new Error("race_fixture_cleanup_bound");
  }
  await p.owner.query(
    `insert into milton_auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") values('replacement-race','Fictional replacement','verification-race@example.com',false,now(),now())`,
  );
  release();
  await pending;
  context.internalAdapter.findUserByEmail = originalFind;
  assert.equal(
    (
      await authPool.query(
        'select "emailVerified" as verified from milton_auth."user" where id=$1',
        ["replacement-race"],
      )
    ).rows[0].verified,
    false,
  );
  await service.handler(new Request(verificationMail.url), TEST_PEER);
  assert.equal(
    (
      await authPool.query(
        'select "emailVerified" as verified from milton_auth."user" where id=$1',
        ["replacement-race"],
      )
    ).rows[0].verified,
    false,
  );
  group(
    "verification read/delete/recreate race and retained old proof cannot verify replacement",
  );
  // PR-03: actual native requests; private barriers/faults wrap native methods only.
  {
    const target = "reset-fence@example.com";
    let current = "Fictional reset fence original password";
    const resetCall = async (
      path: string,
      body: Record<string, unknown>,
      attached = "",
    ) => {
      const response = await service.handler(
        new Request(ISSUER + path, {
          method: "POST",
          headers: {
            origin: AUTH_ORIGIN,
            "content-type": "application/json",
            cookie: attached,
          },
          body: JSON.stringify(body),
        }),
        TEST_PEER,
      );
      await drain();
      return response;
    };
    const clearRates = () =>
      p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
    const issue = async (address = target) => {
      assert.equal(
        (await resetCall("/request-password-reset", { email: address }, cookie))
          .status,
        200,
      );
      const message = mail.findLast(
        (m) => m.to === address && m.kind === "reset",
      );
      assert(message);
      return tokenOf(message.url);
    };
    const redeem = (
      token: string,
      next = "Fictional reset fence replacement password",
    ) => resetCall("/reset-password", { token, newPassword: next }, cookie);
    const signin = async () => {
      const response = await resetCall("/sign-in/email", {
        email: target,
        password: current,
      });
      assert.equal(response.status, 200);
      return response.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; ");
    };
    await clearRates();
    await resetCall("/sign-up/email", {
      email: target,
      password: current,
      name: "Fictional reset fence",
    });
    await service.handler(
      new Request(
        mail.findLast((m) => m.to === target && m.kind === "verify")!.url,
      ),
      TEST_PEER,
    );
    const targetId = (
      await authPool.query('select id from milton_auth."user" where email=$1', [
        target,
      ])
    ).rows[0].id;
    const first = await issue(),
      second = await issue();
    const attached = await signin();
    assert.equal(
      (
        await resetCall(
          "/change-password",
          {
            currentPassword: current,
            newPassword: "Fictional reset fence changed password",
          },
          attached,
        )
      ).status,
      200,
    );
    current = "Fictional reset fence changed password";
    assert.equal(
      (await redeem(first)).status,
      400,
      "older unused link must not undo a later native password change",
    );
    assert.equal((await redeem(second)).status, 400);
    await clearRates();
    const sibling = await issue(),
      winner = await issue();
    assert.equal((await redeem(winner)).status, 200);
    current = "Fictional reset fence replacement password";
    assert.equal(
      (await redeem(sibling)).status,
      400,
      "native reset invalidates sibling link",
    );
    // A request paused after the original native user read cannot restamp authority.
    await clearRates();
    const originalLookup = context.internalAdapter.findUserByEmail;
    let read!: () => void, resume!: () => void;
    const atRead = new Promise<void>((r) => {
      read = r;
    });
    const continued = new Promise<void>((r) => {
      resume = r;
    });
    context.internalAdapter.findUserByEmail = async (...args) => {
      const result = await originalLookup(...args);
      if (args[0] === target) {
        read();
        await continued;
      }
      return result;
    };
    const before = mail.length;
    const late = resetCall("/request-password-reset", { email: target });
    await atRead;
    context.internalAdapter.findUserByEmail = originalLookup;
    try {
      const freshCookie = await signin();
      assert.equal(
        (
          await resetCall(
            "/change-password",
            {
              currentPassword: current,
              newPassword: "Fictional reset fence latest password",
            },
            freshCookie,
          )
        ).status,
        200,
      );
      current = "Fictional reset fence latest password";
    } finally {
      resume();
    }
    const lateResult = await late;
    assert(lateResult.status >= 400, "late issuance must refuse");
    assert.equal(mail.length, before, "stale issuance sends no proof");
    // A redemption that already read its row must still consume under the parent lock.
    await clearRates();
    const racing = await issue();
    const originalVerification = context.internalAdapter.findVerificationValue;
    let proofRead!: () => void, proofResume!: () => void;
    const proofBarrier = new Promise<void>((r) => {
      proofRead = r;
    });
    const proofContinued = new Promise<void>((r) => {
      proofResume = r;
    });
    context.internalAdapter.findVerificationValue = async (...args) => {
      const result = await originalVerification(...args);
      if (args[0] === "reset-password:" + racing) {
        proofRead();
        await proofContinued;
      }
      return result;
    };
    const pausedRedemption = redeem(racing);
    await proofBarrier;
    context.internalAdapter.findVerificationValue = originalVerification;
    try {
      const latestCookie = await signin();
      assert.equal(
        (
          await resetCall(
            "/change-password",
            {
              currentPassword: current,
              newPassword: "Fictional reset race winning password",
            },
            latestCookie,
          )
        ).status,
        200,
      );
      current = "Fictional reset race winning password";
    } finally {
      proofResume();
    }
    assert.equal(
      (await pausedRedemption).status,
      400,
      "already-read proof is invalidated before consumption",
    );
    // Another user's proof survives; failed post-write transaction restores all state.
    await clearRates();
    const independent = await issue(email);
    const retry = await issue(),
      retained = await issue();
    await signin();
    const snapshot = async () =>
      (
        await p.owner.query(
          `select
      (select row_to_json(u) from milton_auth."user" u where id=$1) as u,
      (select jsonb_agg(to_jsonb(a) order by id) from milton_auth.account a where "userId"=$1) as a,
      (select jsonb_agg(to_jsonb(s) order by id) from milton_auth.session s where "userId"=$1) as s,
      (select jsonb_agg(to_jsonb(v) order by id) from milton_auth.verification v where value=$1) as v`,
          [targetId],
        )
      ).rows;
    const beforeRollback = digest(await snapshot());
    const updatePassword = context.internalAdapter.updatePassword;
    context.internalAdapter.updatePassword = async (...args) => {
      await updatePassword(...args);
      throw new Error("fictional_post_write_failure");
    };
    try {
      assert.equal((await redeem(retry)).status, 503);
    } finally {
      context.internalAdapter.updatePassword = updatePassword;
    }
    assert.equal(
      digest(await snapshot()),
      beforeRollback,
      "consumption/password/generation/sessions/siblings rollback together",
    );
    assert.equal((await redeem(retry)).status, 200);
    assert.equal((await redeem(retained)).status, 400);
    assert.equal(
      (await redeem(independent, "Fictional independent recovered password"))
        .status,
      200,
      "unrelated SSO cookie does not bind public recovery target",
    );
    // First password and unlink are real native handlers too.
    await clearRates();
    const firstEmail = "social-only@example.com";
    const login = await resetCall("/sign-in/email", {
      email: firstEmail,
      password: "First fictional social password 321",
    });
    assert.equal(login.status, 200);
    const socialCookie = login.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; ");
    const socialMethods = (
      await authPool.query(
        'select id,"providerId" as provider from milton_auth.account where "userId"=$1',
        [socialUser.user.id],
      )
    ).rows;
    const oldCredential = socialMethods.find(
      (v) => v.provider === "credential",
    );
    assert(oldCredential);
    const preUnlink = [await issue(firstEmail), await issue(firstEmail)];
    assert.equal(
      (
        await resetCall(
          "/unlink-account",
          { accountId: oldCredential.id },
          socialCookie,
        )
      ).status,
      200,
    );
    for (const token of preUnlink)
      assert.equal((await redeem(token)).status, 400);
    await clearRates();
    const preFirst = await issue(firstEmail),
      firstPassword = await issue(firstEmail);
    assert.equal(
      (await redeem(firstPassword, "Fictional fresh first social password"))
        .status,
      200,
    );
    assert.equal((await redeem(preFirst)).status, 400);
    await clearRates();
    const providerLogin = await resetCall("/sign-in/email", {
      email: firstEmail,
      password: "Fictional fresh first social password",
    });
    assert.equal(providerLogin.status, 200);
    const providerCookie = providerLogin.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; ");
    const githubMethod = (
      await authPool.query(
        `select id from milton_auth.account where "userId"=$1 and "providerId"='github'`,
        [socialUser.user.id],
      )
    ).rows[0];
    assert(githubMethod);
    const preProviderUnlink = [
      await issue(firstEmail),
      await issue(firstEmail),
    ];
    assert.equal(
      (
        await resetCall(
          "/unlink-account",
          { accountId: githubMethod.id },
          providerCookie,
        )
      ).status,
      200,
    );
    for (const token of preProviderUnlink)
      assert.equal(
        (await redeem(token)).status,
        400,
        "native provider unlink retires retained proofs",
      );
    await clearRates();
    const preGlobal = await issue();
    await p.owner.query(
      'update milton_auth."user" set "miltonSecurityGeneration"=milton_credential.next_fence() where id=$1',
      [targetId],
    );
    assert.equal(
      (await redeem(preGlobal)).status,
      400,
      "all global generation paths invalidate reset proof",
    );
    const preDelete = await issue();
    const inc = (
      await authPool.query(
        'select "miltonIdentityIncarnation" as i from milton_auth."user" where id=$1',
        [targetId],
      )
    ).rows[0].i;
    // Seventeen sessions and a grant binding, so bounded cleanup takes more
    // than one call: no call may leave the user without its binding.
    const fixture = await p.owner.connect();
    try {
      await fixture.query("begin");
      await fixture.query("select set_config('credential.locked',$1,true)", [
        targetId,
      ]);
      await fixture.query(
        `insert into milton_auth.session(id,"expiresAt",token,"createdAt","updatedAt","userId","miltonIdentityIncarnation","miltonSecurityGeneration") select 'fictional-cleanup-'||g,now()+interval '1 day','fictional-cleanup-'||g,now(),now(),u.id,u."miltonIdentityIncarnation",u."miltonSecurityGeneration" from milton_auth."user" u,generate_series(1,17) g where u.id=$1`,
        [targetId],
      );
      await fixture.query(
        `insert into milton_guard.authorization_binding(flow_key,origin_user,origin_session,"miltonIdentityIncarnation","miltonSecurityGeneration",client_id,resources,requested_scopes,state) select 'fictional-cleanup-flow',id,'fictional-cleanup-1',"miltonIdentityIncarnation","miltonSecurityGeneration",'fictional-cleanup-client','{}','{}','active' from milton_auth."user" where id=$1`,
        [targetId],
      );
      await fixture.query("commit");
    } finally {
      fixture.release();
    }
    const operation = randomUUID();
    await appPool.query(
      "select milton_guard.begin_operation($1,$2,$3,null,'delete')",
      [operation, targetId, inc],
    );
    const left = async () =>
      (
        await p.owner.query(
          `select exists(select 1 from milton_auth."user" where id=$1) as "user",(select count(*)::int from milton_guard.authorization_binding where origin_user=$1) as bindings`,
          [targetId],
        )
      ).rows[0] as { user: boolean; bindings: number };
    let calls = 0;
    for (let n = 0; n < 8; n++) {
      calls++;
      const done =
        (
          await appPool.query(
            "select milton_guard.cleanup_operation($1,16) as p",
            [operation],
          )
        ).rows[0].p === "complete";
      const state = await left();
      assert(
        state.user ? state.bindings >= 1 : state.bindings === 0,
        "bindings go only with the user",
      );
      if (done) break;
    }
    assert(calls > 1, "the cleanup ran in parts");
    assert.equal(
      (
        await authPool.query(
          "select count(*)::int as n from milton_auth.verification where value=$1",
          [targetId],
        )
      ).rows[0].n,
      0,
    );
    assert.equal((await redeem(preDelete)).status, 400);
    group(
      "reset issuance provenance, all generation advances, independence and atomic consumption rollback",
    );
  }
  // A callback at the mail step's link limit signs up, and its mail carries
  // the security page (every mailed link's callbackURL is rewritten to it);
  // one character more is refused before native, and no account is made.
  // Apostrophes, which the link carries encoded, then letters to the limit.
  {
    const base = AUTH_ORIGIN + "/security?" + "'".repeat(2600);
    const address = "callback-limit@example.com";
    let pad = 0;
    while (await verificationLinkFits(base + "a".repeat(pad + 1), address))
      pad++;
    const signUp = async (email: string, callbackURL: string) => {
      await p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
      return service.handler(
        new Request(ISSUER + "/sign-up/email", {
          method: "POST",
          headers: { origin: AUTH_ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({
            email,
            password: "Fictional callback limit password",
            name: "Fictional limit",
            callbackURL,
          }),
        }),
        TEST_PEER,
      );
    };
    const users = async (email: string) =>
      (
        await p.owner.query(
          'select count(*)::int n from milton_auth."user" where email=$1',
          [email],
        )
      ).rows[0].n;
    const over = await signUp(address, base + "a".repeat(pad + 1));
    assert.equal(over.status, 400);
    assert.deepEqual(await over.json(), { error: "invalid_body" });
    assert.equal(await users(address), 0);
    const fits = await signUp(address, base + "a".repeat(pad));
    assert.equal(fits.status, 200);
    assert.equal(await users(address), 1);
    await drain();
    const mailed = mail.findLast((m) => m.to === address);
    assert(mailed);
    assert.equal(
      new URL(mailed.url).searchParams.get("callbackURL"),
      AUTH_ORIGIN + "/security",
    );
  }
  // AR-01: one grouped real-native/PG regression; external provider only is fake.
  {
    const known = "mail-known@example.com",
      unverified = "mail-unverified@example.com";
    const probePassword = "Fictional mail acceptance password";
    const clearRates = () =>
      p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
    const post = async (
      handler: typeof service.handler,
      path: string,
      address: string,
    ) => {
      await clearRates();
      return handler(
        new Request(ISSUER + path, {
          method: "POST",
          headers: { origin: AUTH_ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({
            email: address,
            password: probePassword,
            name: "Fictional mail",
          }),
        }),
        TEST_PEER,
      );
    };
    let providerCalls = 0;
    const noNetwork = createProvider(config, {
      pool: authPool,
      boundaries: {
        mailDomain,
        fetch: async () => {
          providerCalls++;
          throw new Error("request_delivery_forbidden");
        },
      },
    });
    await post(noNetwork.handler, "/sign-up/email", known);
    await post(noNetwork.handler, "/sign-up/email", unverified);
    const last = async () =>
      (
        await p.owner.query<MailJob>(
          "select * from milton_guard.mail_job order by created_at desc,id desc limit 1",
        )
      ).rows[0]!;
    const knownJob = (
      await p.owner.query<MailJob>(
        'select j.* from milton_guard.mail_job j join milton_auth."user" u on u.id=j.origin_user where u.email=$1 order by j.created_at desc limit 1',
        [known],
      )
    ).rows[0]!;
    const knownMessage = await openMail(config.AUTH_SECRET, knownJob);
    const knownURL = knownMessage.text
      .split("\n")[0]!
      .split(": ")
      .slice(1)
      .join(": ");
    assert.equal(
      (await noNetwork.handler(new Request(knownURL), TEST_PEER)).status,
      302,
    );
    const states = (suffix: string) =>
      [
        ["reset-known", "/request-password-reset", known, true],
        [
          "reset-unknown",
          "/request-password-reset",
          "mail-unknown@example.com",
          false,
        ],
        ["reset-unverified", "/request-password-reset", unverified, true],
        [
          "reset-social",
          "/request-password-reset",
          "social-only@example.com",
          true,
        ],
        ["verify-known", "/send-verification-email", known, false],
        [
          "verify-unknown",
          "/send-verification-email",
          "mail-unknown@example.com",
          false,
        ],
        ["verify-unverified", "/send-verification-email", unverified, true],
        ["signup-duplicate-verified", "/sign-up/email", known, false],
        ["signup-duplicate-unverified", "/sign-up/email", unverified, false],
        [
          "signup-new",
          "/sign-up/email",
          `mail-new-${suffix}@example.com`,
          true,
        ],
      ] as const;
    let neutral = "";
    for (const [_label, path, address, real] of states("accepted")) {
      const before = (
        await p.owner.query("select count(*)::int n from milton_guard.mail_job")
      ).rows[0].n;
      const r = await post(noNetwork.handler, path, address);
      assert.equal(r.status, 200);
      const text = await r.text();
      if (!neutral) neutral = text;
      assert.equal(text, neutral);
      assert.equal(
        (
          await p.owner.query(
            "select count(*)::int n from milton_guard.mail_job",
          )
        ).rows[0].n,
        before + 1,
      );
      const job = await last();
      assert.equal(job.payload !== null, real);
      if (real) {
        assert(job.payload.startsWith("$ba$1$"));
        await openMail(config.AUTH_SECRET, job);
      } else {
        assert.equal(job.state, "noop");
        assert.equal(job.origin_user, null);
      }
    }
    assert.equal(providerCalls, 0);
    // Actual acceptance EXECUTE loss fails for all states, including native paths
    // that swallow callback exceptions and otherwise return generic success.
    const acceptSignature =
      "milton_guard.accept_mail(uuid,text,text,text,text,timestamptz,text)";
    await p.owner.query(
      `revoke execute on function ${acceptSignature} from milton_auth_runtime`,
    );
    try {
      const before = (
        await p.owner.query("select count(*)::int n from milton_guard.mail_job")
      ).rows[0].n;
      for (const [_label, path, address] of states("db-failure")) {
        const { result: r, wheres } = await requestWheres(() =>
          post(noNetwork.handler, path, address),
        );
        assert.deepEqual(wheres, ["mail_queue"]);
        assert.equal(r.status, 503);
        assert.deepEqual(await r.json(), {
          error: "retryable_dependency_failure",
        });
      }
      assert.equal(
        (
          await p.owner.query(
            "select count(*)::int n from milton_guard.mail_job",
          )
        ).rows[0].n,
        before,
      );
    } finally {
      await p.owner.query(
        `grant execute on function ${acceptSignature} to milton_auth_runtime`,
      );
    }
    for (const fault of ["missing", "duplicate", "invalid", "throw"] as const) {
      const faulty = createProvider(config, {
        pool: authPool,
        boundaries: {
          mailDomain,
          beforeMailStash: (s) => {
            if (fault === "missing") s.users.clear();
            else if (fault === "duplicate")
              s.mail = {} as NonNullable<typeof s.mail>;
            else if (fault === "invalid")
              s.resetMailProof = { identifier: "wrong", expiresAt: NaN };
            else throw new Error("fictional_swallowed_callback");
          },
        },
      });
      const { result: r, wheres } = await requestWheres(() =>
        post(faulty.handler, "/request-password-reset", known),
      );
      assert.equal(r.status, 503);
      assert.deepEqual(wheres, ["mail_capture"]);
    }
    const nativeContext = await noNetwork.provider.$context;
    const originalSend =
      nativeContext.options.emailVerification!.sendVerificationEmail;
    nativeContext.options.emailVerification!.sendVerificationEmail =
      async () => {};
    try {
      assert.equal(
        (
          await post(
            noNetwork.handler,
            "/sign-up/email",
            "mail-missing-callback@example.com",
          )
        ).status,
        503,
      );
    } finally {
      nativeContext.options.emailVerification!.sendVerificationEmail =
        originalSend;
    }
    assert.equal(providerCalls, 0);
    // Isolate delivery cases; all fictional earlier jobs become terminal.
    const clearJobs = () =>
      p.owner.query(
        "update milton_guard.mail_job set state='failed',payload=null,lease=null,lease_until=null where state='pending'; update milton_guard.mail_delivery set paused_until='-infinity'",
      );
    const issue = async (address = known) => {
      assert.equal(
        (await post(noNetwork.handler, "/request-password-reset", address))
          .status,
        200,
      );
      return last();
    };
    const due = async (id: string) =>
      p.owner.query(
        "update milton_guard.mail_job set next_at=clock_timestamp()-interval '1 second',lease_until=case when lease is null then null else clock_timestamp()-interval '1 second' end where id=$1",
        [id],
      );
    const worker = (
      send: (
        input: string | URL | Request,
        init?: RequestInit,
      ) => Promise<Response>,
    ) => deliverMail(authPool, config, send);
    // No mail ever goes to a reserved .invalid address, such as the end-to-end
    // test account: a reset for an existing verified one answers exactly as any
    // reset does but queues only the no-op receipt, so delivery sends nothing.
    await clearJobs();
    const reserved = "reserved-reset@milton-test.invalid";
    await p.owner.query(
      `insert into milton_auth."user"(id,name,email,"emailVerified") values('fictional-reserved-user','Fictional',$1,true)`,
      [reserved],
    );
    const reservedReply = await post(
      noNetwork.handler,
      "/request-password-reset",
      reserved,
    );
    assert.equal(reservedReply.status, 200);
    assert.equal(await reservedReply.text(), neutral);
    const reservedReceipt = await last();
    assert.deepEqual(
      [
        reservedReceipt.state,
        reservedReceipt.payload,
        reservedReceipt.origin_user,
      ],
      ["noop", null, null],
      "a reserved recipient's reset queues no message",
    );
    let reservedSends = 0;
    const reservedPass = await worker(async () => {
      reservedSends++;
      return new Response(null, { status: 200 });
    });
    assert.deepEqual([reservedPass.claimed, reservedSends], [0, 0]);
    // A sign-up, then a reset, at a domain DNS says takes no mail answer
    // exactly as any does and queue only the no-op receipt.
    for (const path of ["/sign-up/email", "/request-password-reset"]) {
      const reply = await post(
        noNetwork.handler,
        path,
        "mail-new@no-mail.example",
      );
      assert.equal(reply.status, 200);
      assert.equal(await reply.text(), neutral);
      const receipt = await last();
      assert.deepEqual(
        [receipt.state, receipt.payload],
        ["noop", null],
        `an undeliverable domain queues no message (${path})`,
      );
    }
    // The fourth reset in an hour for one address, each from its own network,
    // answers the same and queues only the no-op receipt.
    await clearRates();
    const queuedResets: boolean[] = [];
    for (const n of [1, 2, 3, 4]) {
      const reply = await noNetwork.handler(
        new Request(ISSUER + "/request-password-reset", {
          method: "POST",
          headers: { origin: AUTH_ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email: known }),
        }),
        `192.0.2.${n}`,
      );
      assert.equal(reply.status, 200);
      assert.equal(await reply.text(), neutral);
      queuedResets.push((await last()).payload !== null);
    }
    assert.deepEqual(queuedResets, [true, true, true, false]);
    // With Turnstile on, only a token siteverify (faked; no network) passes
    // creates the account and queues its verification.
    let verifications = 0;
    const guarded = createProvider(
      {
        ...config,
        AUTH_TURNSTILE_SITE_KEY: "fictional-site-key",
        AUTH_TURNSTILE_SECRET_KEY: "fictional-turnstile-secret",
      },
      {
        pool: authPool,
        boundaries: {
          mailDomain,
          fetch: async (input, init) => {
            assert.equal(
              String(input),
              "https://challenges.cloudflare.com/turnstile/v0/siteverify",
            );
            const { response } = JSON.parse(String(init?.body));
            verifications++;
            return Response.json(
              response === "fictional-pass"
                ? {
                    success: true,
                    hostname: "auth.meetmilton.com",
                    action: "signup",
                  }
                : { success: false, "error-codes": ["invalid-input-response"] },
            );
          },
        },
      },
    );
    {
      for (const [token, status, created] of [
        [undefined, 400, false],
        ["fictional-fail", 403, false],
        ["fictional-pass", 200, true],
      ] as const) {
        await clearRates();
        const address = `turnstile-${token ?? "none"}@example.com`;
        const reply = await guarded.handler(
          new Request(ISSUER + "/sign-up/email", {
            method: "POST",
            headers: {
              origin: AUTH_ORIGIN,
              "content-type": "application/json",
              ...(token ? { "x-captcha-response": token } : {}),
            },
            body: JSON.stringify({
              email: address,
              password: probePassword,
              name: "Fictional mail",
            }),
          }),
          TEST_PEER,
        );
        assert.equal(reply.status, status);
        if (created) assert.equal(await reply.text(), neutral);
        const users = await p.owner.query(
          'select id from milton_auth."user" where email=$1',
          [address],
        );
        assert.equal(users.rows.length, created ? 1 : 0);
        if (created) {
          const job = await last();
          assert.equal(job.origin_user, users.rows[0].id);
          assert.equal(job.state, "pending");
        }
      }
      // One network reaches siteverify at most 3 times in 10 s, whatever
      // addresses it names; the fourth is refused before Cloudflare.
      await clearRates();
      const before = verifications;
      const statuses: number[] = [];
      for (const n of [1, 2, 3, 4]) {
        const reply = await guarded.handler(
          new Request(ISSUER + "/sign-up/email", {
            method: "POST",
            headers: {
              origin: AUTH_ORIGIN,
              "content-type": "application/json",
              "x-captcha-response": "fictional-fail",
            },
            body: JSON.stringify({
              email: `turnstile-burst-${n}@example.com`,
              password: probePassword,
              name: "Fictional mail",
            }),
          }),
          "192.0.2.77",
        );
        statuses.push(reply.status);
      }
      assert.deepEqual(statuses, [403, 403, 403, 429]);
      assert.equal(verifications - before, 3);
      // One effective sign-up limit (round 3): three sign-ups enter at 0 s
      // and pass siteverify at 4 s, so a native bucket would open 4 s after
      // the wrapper's. At 10 s the wrapper's window has reopened, and nothing
      // else refuses: a fourth gets in, and only the wrapper's limit (3 a
      // window) refuses after that.
      await clearRates();
      const burst = (n: number) =>
        guarded.handler(
          new Request(ISSUER + "/sign-up/email", {
            method: "POST",
            headers: {
              origin: AUTH_ORIGIN,
              "content-type": "application/json",
              "x-captcha-response": "fictional-pass",
            },
            body: JSON.stringify({
              email: `turnstile-window-${n}@example.com`,
              password: probePassword,
              name: "Fictional mail",
            }),
          }),
          "192.0.2.78",
        );
      const at0: number[] = [];
      for (const n of [1, 2, 3]) at0.push((await burst(n)).status);
      assert.deepEqual(at0, [200, 200, 200]);
      const outer = createHmac("sha256", config.AUTH_RATE_SECRET)
        .update("turnstile:192.0.2.78")
        .digest("hex");
      await p.owner.query(
        "update milton_guard.rate_bucket set started_at=started_at-case when key=$1 then interval '10 seconds' else interval '6 seconds' end",
        [outer],
      );
      const at10: number[] = [];
      for (const n of [4, 5, 6, 7]) at10.push((await burst(n)).status);
      assert.deepEqual(at10, [200, 200, 200, 429]);
    }
    // L-1: issue and encrypt the original native proof on a clock 30s ahead
    // of PostgreSQL, without editing the proof, envelope or stored job later.
    await clearJobs();
    const dbNow = (
      await p.owner.query("select clock_timestamp() as t")
    ).rows[0].t.getTime();
    const nativeNow = Date.now;
    let skewed: MailJob;
    try {
      Date.now = () => dbNow + 30000;
      assert.equal(
        (
          await post(
            noNetwork.handler,
            "/request-password-reset",
            "skew-unknown@example.com",
          )
        ).status,
        200,
      );
      skewed = await issue();
    } finally {
      Date.now = nativeNow;
    }
    assert.equal(skewed.state, "pending");
    assert.equal(skewed.proof_expires_at.getTime(), dbNow + 3630000);
    assert.equal((await openMail(config.AUTH_SECRET, skewed)).to[0], known);
    assert(
      (
        await p.owner.query(
          "select expires_at<=created_at+interval '15 minutes' and expires_at<=proof_expires_at as bounded from milton_guard.mail_job where id=$1",
          [skewed.id],
        )
      ).rows[0].bounded,
    );
    await assert.rejects(
      authPool.query(
        "select milton_guard.accept_mail($1,$2,$3,$4,$5,'infinity',$6)",
        [
          randomUUID(),
          skewed.kind,
          skewed.origin_user,
          skewed.incarnation,
          skewed.generation,
          skewed.payload,
        ],
      ),
      /invalid mail acceptance/,
    );
    for (const failure of [
      "503",
      "timeout",
      "reject",
      "429",
      "429-anomalous",
    ] as const) {
      await clearJobs();
      const job = await issue();
      const throttled = failure.startsWith("429");
      const untouched = throttled ? await issue() : null;
      let originalBody = "",
        originalKey = "";
      const failed = await worker(async (input, init) => {
        assert.equal(String(input), "https://api.resend.com/emails");
        assert.equal(init?.redirect, "error");
        assert(init?.signal);
        originalBody = String(init.body);
        originalKey = new Headers(init.headers).get("idempotency-key")!;
        assert.equal(originalKey, job.id);
        // Visible committed lease, and no database lock over network I/O.
        await p.owner.query(
          "update milton_guard.mail_job set next_at=next_at where id=$1",
          [job.id],
        );
        if (failure === "timeout")
          await new Promise<never>((_, reject) =>
            init.signal!.addEventListener(
              "abort",
              () => reject(new Error("fictional_timeout")),
              { once: true },
            ),
          );
        if (failure === "reject") throw new Error("fictional_rejection");
        return new Response(null, {
          status: throttled ? 429 : Number(failure),
          headers: {
            "retry-after": failure === "429-anomalous" ? "2147483647" : "3000",
          },
        });
      });
      assert.equal(failed.claimed, 1);
      assert.equal(throttled ? failed.throttled : failed.retry, 1);
      if (untouched) {
        assert(
          (
            await p.owner.query(
              "select paused_until>clock_timestamp()+interval '2990 seconds' as paused from milton_guard.mail_delivery",
            )
          ).rows[0].paused,
          "Retry-After outlives a single payload's15-minute deadline",
        );
        const pause = (
          await p.owner.query(
            "select extract(epoch from paused_until-clock_timestamp())::float8 as seconds from milton_guard.mail_delivery",
          )
        ).rows[0].seconds;
        assert(
          pause <= (failure === "429-anomalous" ? 86400 : 3000),
          "an anomalous Retry-After must not store more than 24 hours",
        );
        assert.equal(
          (
            await p.owner.query(
              "select attempts from milton_guard.mail_job where id=$1",
              [untouched.id],
            )
          ).rows[0].attempts,
          0,
        );
        assert.equal(
          (
            await worker(async () => {
              throw new Error("throttled_claim_must_not_send");
            })
          ).claimed,
          0,
        );
        if (failure === "429-anomalous") {
          assert(pause > 86390, "worker caps an anomalous header at 24 hours");
          // The SQL boundary must independently cap an auth-runtime caller.
          await p.owner.query(
            "update milton_guard.mail_delivery set paused_until='-infinity'",
          );
          const direct = (
            await authPool.query<MailJob>(
              "select * from milton_guard.claim_mail(1)",
            )
          ).rows[0]!;
          assert.equal(direct.id, untouched!.id);
          assert.equal(
            (
              await authPool.query(
                "select milton_guard.finish_mail($1,$2,'throttled',2147483647) done",
                [direct.id, direct.lease],
              )
            ).rows[0].done,
            true,
          );
          assert(
            (
              await p.owner.query(
                "select paused_until>clock_timestamp()+interval '86390 seconds' and paused_until<=clock_timestamp()+interval '24 hours' as bounded from milton_guard.mail_delivery",
              )
            ).rows[0].bounded,
            "direct completion cannot persist an unbounded shared pause",
          );
        }
        await p.owner.query(
          "update milton_guard.mail_job set state='failed',payload=null where id=$1",
          [untouched.id],
        );
        await p.owner.query(
          "update milton_guard.mail_delivery set paused_until='-infinity'",
        );
      }
      await due(job.id);
      const success = await worker(async (_input, init) => {
        assert.equal(
          new Headers(init?.headers).get("idempotency-key"),
          originalKey,
        );
        assert.equal(String(init?.body), originalBody);
        return new Response(null, { status: 200 });
      });
      assert.equal(success.sent, 1);
      assert.equal(
        (
          await p.owner.query(
            "select payload from milton_guard.mail_job where id=$1",
            [job.id],
          )
        ).rows[0].payload,
        null,
      );
      assert.equal(
        (
          await worker(async () => {
            throw new Error("terminal_job_must_not_send");
          })
        ).claimed,
        0,
      );
    }
    // Crash after provider success but before local finish: lease and exact payload
    // survive; only the vendor's keyed semantics can deduplicate the retry.
    await clearJobs();
    const crash = await issue();
    const finishSignature = "milton_guard.finish_mail(uuid,uuid,text,integer)";
    let crashBody = "",
      crashKey = "";
    await p.owner.query(
      `revoke execute on function ${finishSignature} from milton_auth_runtime`,
    );
    try {
      await assert.rejects(
        worker(async (_input, init) => {
          crashBody = String(init?.body);
          crashKey = new Headers(init?.headers).get("idempotency-key")!;
          return new Response(null, { status: 200 });
        }),
      );
    } finally {
      await p.owner.query(
        `grant execute on function ${finishSignature} to milton_auth_runtime`,
      );
    }
    const oldLease = (
      await p.owner.query(
        "select lease from milton_guard.mail_job where id=$1",
        [crash.id],
      )
    ).rows[0].lease;
    assert.equal(
      (await authPool.query("select * from milton_guard.claim_mail(1)"))
        .rowCount,
      0,
    );
    await due(crash.id);
    assert.equal(
      (
        await worker(async (_input, init) => {
          assert.equal(String(init?.body), crashBody);
          assert.equal(
            new Headers(init?.headers).get("idempotency-key"),
            crashKey,
          );
          return new Response(null, { status: 200 });
        })
      ).sent,
      1,
    );
    assert.equal(
      (
        await authPool.query(
          "select milton_guard.finish_mail($1,$2,'failed',0) done",
          [crash.id, oldLease],
        )
      ).rows[0].done,
      false,
    );
    // Expiry, unreadable key and authenticated envelope/row binding failures.
    for (const failure of ["expiry", "key", "binding", "attempts"] as const) {
      await clearJobs();
      const job = await issue();
      if (failure === "expiry")
        await p.owner.query(
          "update milton_guard.mail_job set expires_at=clock_timestamp()-interval '1 second' where id=$1",
          [job.id],
        );
      if (failure === "attempts")
        await p.owner.query(
          "update milton_guard.mail_job set attempts=5 where id=$1",
          [job.id],
        );
      if (failure === "binding") {
        const different = await issue();
        await p.owner.query(
          "update milton_guard.mail_job set payload=$1 where id=$2",
          [different.payload, job.id],
        );
        await p.owner.query(
          "update milton_guard.mail_job set state='failed',payload=null where id=$1",
          [different.id],
        );
      }
      const result = await deliverMail(
        authPool,
        {
          ...config,
          AUTH_SECRET: failure === "key" ? secret() : config.AUTH_SECRET,
        },
        async () => {
          throw new Error("terminal_must_not_send");
        },
      );
      assert.equal(result.sent, 0);
      assert.equal(
        (
          await p.owner.query(
            "select payload from milton_guard.mail_job where id=$1",
            [job.id],
          )
        ).rows[0].payload,
        null,
      );
    }
    // Native password reset immediately retires sibling native proofs; queued
    // messages are fenced lazily, without a user FK/cascade or late re-binding.
    await clearJobs();
    const sibling = await issue(),
      redeemJob = await issue();
    const redeemBody = await openMail(config.AUTH_SECRET, redeemJob);
    const redeemURL = redeemBody.text
      .split("\n")[0]!
      .split(": ")
      .slice(1)
      .join(": ");
    const redemption = await noNetwork.handler(
      new Request(ISSUER + "/reset-password", {
        method: "POST",
        headers: { origin: AUTH_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          token: tokenOf(redeemURL),
          newPassword: "Fictional changed mail password",
        }),
      }),
      TEST_PEER,
    );
    assert.equal(redemption.status, 200);
    // deliverMail swallows a failed send as a retry, so count the attempts:
    // a fenced message is never handed to the provider at all.
    let fencedSends = 0;
    await worker(async () => {
      fencedSends++;
      throw new Error("fenced_generation_must_not_send");
    });
    await worker(async () => {
      fencedSends++;
      throw new Error("fenced_generation_must_not_send");
    });
    assert.equal(fencedSends, 0);
    assert.equal(
      (
        await p.owner.query(
          "select state from milton_guard.mail_job where id=$1",
          [sibling.id],
        )
      ).rows[0].state,
      "fenced",
    );
    await clearJobs();
    const recreated = "mail-recreated@example.com";
    await post(noNetwork.handler, "/sign-up/email", recreated);
    const oldJob = await last(),
      operation = randomUUID();
    await appPool.query(
      "select milton_guard.begin_operation($1,$2,$3,null,'delete')",
      [operation, oldJob.origin_user, oldJob.incarnation],
    );
    let complete = false;
    for (let n = 0; n < 16; n++)
      if (
        (
          await appPool.query(
            "select milton_guard.cleanup_operation($1,16) result",
            [operation],
          )
        ).rows[0].result === "complete"
      ) {
        complete = true;
        break;
      }
    assert(complete);
    assert.equal(
      (await post(noNetwork.handler, "/sign-up/email", recreated)).status,
      200,
    );
    const replacement = await last();
    assert.notEqual(replacement.origin_user, oldJob.origin_user);
    assert.equal(
      (
        await worker(async (_input, init) => {
          assert.equal(
            new Headers(init?.headers).get("idempotency-key"),
            replacement.id,
            "only the replacement native message may send",
          );
          return new Response(null, { status: 200 });
        })
      ).sent,
      1,
    );
    assert.equal(
      (
        await p.owner.query(
          "select state from milton_guard.mail_job where id=$1",
          [oldJob.id],
        )
      ).rows[0].state,
      "fenced",
    );
    // Actual native unverified social registration calls verification inside its
    // own swallow boundary; the outer callback still durably accepts it.
    await clearJobs();
    const google = (await noNetwork.provider.$context).socialProviders.find(
      (p) => p.id === "google",
    )!;
    google.validateAuthorizationCode = async () => ({
      accessToken: "fictional-social-access",
    });
    google.getUserInfo = async () => ({
      user: {
        email: "mail-social-unverified@example.com",
        emailVerified: false,
        name: "Fictional social",
      },
      data: {
        sub: "fictional-unverified-mail-subject",
        email: "mail-social-unverified@example.com",
        email_verified: false,
      },
    });
    const start = await noNetwork.handler(
      new Request(ISSUER + "/sign-in/social", {
        method: "POST",
        headers: { origin: AUTH_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "google",
          callbackURL: AUTH_ORIGIN + "/security",
        }),
      }),
      TEST_PEER,
    );
    const state = new URL(
      ((await start.json()) as { url: string }).url,
    ).searchParams.get("state")!;
    const callback = await noNetwork.handler(
      new Request(
        ISSUER +
          "/callback/google?code=fictional&state=" +
          encodeURIComponent(state),
        {
          headers: {
            cookie: start.headers
              .getSetCookie()
              .map((v) => v.split(";")[0])
              .join("; "),
          },
        },
      ),
      TEST_PEER,
    );
    assert.equal(callback.status, 302);
    const socialJob = await last();
    assert.equal(socialJob.state, "pending");
    assert.equal(socialJob.kind, "verify");
    const socialBody = await openMail(config.AUTH_SECRET, socialJob);
    assert.equal(socialBody.to[0], "mail-social-unverified@example.com");
    const serialized = JSON.stringify(
      (await p.owner.query("select * from milton_guard.mail_job")).rows,
    );
    for (const raw of [
      known,
      unverified,
      recreated,
      knownURL,
      "mail-social-unverified@example.com",
      "/verify-email?token=",
      "/reset-password/",
    ])
      assert(!serialized.includes(raw));
    for (const runtime of [authPool, appPool, mcpPool])
      for (const query of [
        "select * from milton_guard.mail_job",
        "delete from milton_guard.mail_job",
        "update milton_guard.mail_delivery set paused_until=now()",
        "select milton_guard.cleanup_expired(1)",
      ])
        await assert.rejects(runtime.query(query));
    for (const runtime of [appPool, mcpPool])
      for (const query of [
        "select * from milton_guard.claim_mail(1)",
        "select milton_guard.finish_mail(gen_random_uuid(),gen_random_uuid(),'sent',0)",
        "select milton_guard.accept_mail(gen_random_uuid(),null,null,null,null,null,null)",
      ])
        await assert.rejects(runtime.query(query));
    // Lock/skip behavior is real PostgreSQL, including competing claims.
    await clearJobs();
    const locked = await issue(),
      skipped = await issue();
    const lock = await p.owner.connect();
    try {
      await lock.query("begin");
      await lock.query(
        "select id from milton_guard.mail_job where id=$1 for update",
        [locked.id],
      );
      const picked = (
        await authPool.query<MailJob>(
          "select * from milton_guard.claim_mail(1)",
        )
      ).rows[0]!;
      assert.equal(picked.id, skipped.id);
      await authPool.query(
        "select milton_guard.finish_mail($1,$2,'failed',0)",
        [picked.id, picked.lease],
      );
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    // Expiry/fence and cleanup must LIMIT before mutations, even a large overdue
    // backlog or ciphertext that cannot match its copied job UUID.
    await p.owner.query(
      "insert into milton_guard.mail_job(id,kind,state,origin_user,incarnation,generation,proof_expires_at,payload,expires_at,next_at) select gen_random_uuid(),kind,'pending',origin_user,incarnation,generation,proof_expires_at,payload,clock_timestamp()-interval '1 second',clock_timestamp()-interval '10 minutes' from milton_guard.mail_job cross join generate_series(1,20) where id=$1",
      [locked.id],
    );
    const pendingBefore = (
      await p.owner.query(
        "select count(*)::int n from milton_guard.mail_job where state='pending'",
      )
    ).rows[0].n;
    assert.equal(
      (await authPool.query("select * from milton_guard.claim_mail(3)"))
        .rowCount,
      0,
    );
    assert.equal(
      (
        await p.owner.query(
          "select count(*)::int n from milton_guard.mail_job where state='pending'",
        )
      ).rows[0].n,
      pendingBefore - 3,
    );
    await p.owner.query("select milton_guard.cleanup_expired(3)");
    assert.equal(
      (
        await p.owner.query(
          "select count(*)::int n from milton_guard.mail_job where state='pending'",
        )
      ).rows[0].n,
      pendingBefore - 6,
    );
    for (const limit of [0, 17, null])
      await assert.rejects(
        authPool.query("select * from milton_guard.claim_mail($1)", [limit]),
      );
    await clearJobs();
    // Retention cleanup is bounded even with overdue/terminal receipt backlog.
    for (let n = 0; n < 20; n++)
      await authPool.query(
        "select milton_guard.accept_mail($1,null,null,null,null,null,null)",
        [randomUUID()],
      );
    await p.owner.query(
      "update milton_guard.mail_job set created_at=clock_timestamp()-interval '25 hours',expires_at=clock_timestamp()-interval '25 hours' where state<>'pending'",
    );
    const before = (
      await p.owner.query("select count(*)::int n from milton_guard.mail_job")
    ).rows[0].n;
    await p.owner.query("select milton_guard.cleanup_expired(3)");
    assert.equal(
      (await p.owner.query("select count(*)::int n from milton_guard.mail_job"))
        .rows[0].n,
      before - 3,
    );
    assert.equal(providerCalls, 0);
    group(
      "uniform durable native mail receipts, swallowed-callback/commit faults, social registration, bounded leased delivery/retry/fence/retention and real-role refusal",
    );
  }
  // The server chooses where a mailed link leads: whatever a request carried,
  // a verification link returns to account security, the destination the
  // app's own forms send, and a followed link, valid or not, goes only there.
  {
    const security = AUTH_ORIGIN + "/security";
    const hostile =
      "/api/auth/oauth2/authorize?client_id=fictional-client&response_type=code";
    const linkFor = (token: string) =>
      ISSUER +
      "/verify-email?token=" +
      token +
      "&callbackURL=" +
      encodeURIComponent(security);
    const guarded = createProvider(config, { pool: authPool, boundaries });
    const ask = async (path: string, body: Record<string, unknown>) => {
      await p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
      return guarded.handler(
        new Request(ISSUER + path, {
          method: "POST",
          headers: { origin: AUTH_ORIGIN, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        TEST_PEER,
      );
    };
    const seen = new Set<string>();
    const mailed = async (address: string) => {
      const job = (
        await p.owner.query<MailJob>(
          'select j.* from milton_guard.mail_job j join milton_auth."user" u on u.id=j.origin_user where u.email=$1 order by j.created_at desc,j.id desc limit 1',
          [address],
        )
      ).rows[0]!;
      // Each request queued its own message.
      assert(!seen.has(job.id), address);
      seen.add(job.id);
      const url = (await openMail(config.AUTH_SECRET, job)).text
        .split("\n")[0]!
        .split(": ")
        .slice(1)
        .join(": ");
      // The whole link, apart from its token, is the server's.
      assert.equal(url, linkFor(tokenOf(url)), address);
      return url;
    };
    const landing = async (url: string) => {
      const response = await guarded.handler(new Request(url), TEST_PEER);
      assert.equal(response.status, 302, url);
      return response.headers.get("location");
    };
    const person = {
      password: "Fictional callback password",
      name: "Fictional callback",
    };
    // The sign-up form's own request: the honest link.
    const honest = "callback-honest@example.com";
    assert.equal(
      (
        await ask("/sign-up/email", {
          ...person,
          email: honest,
          callbackURL: security,
        })
      ).status,
      200,
    );
    await mailed(honest);
    // A sign-up, a resend or a social registration carrying another
    // destination (a same-origin path, free text, or none) mails the same link.
    const other = "callback-other@example.com";
    assert.equal(
      (
        await ask("/sign-up/email", {
          ...person,
          email: other,
          callbackURL: hostile,
        })
      ).status,
      200,
    );
    const otherLink = await mailed(other);
    let resent = "";
    for (const [email, callbackURL] of [
      [honest, hostile],
      [honest, "/ACCOUNT-LOCKED-call-555-0100-now"],
      [other, undefined],
    ] as const) {
      assert.equal(
        (await ask("/send-verification-email", { email, callbackURL })).status,
        200,
      );
      const url = await mailed(email);
      if (email === honest) resent = url;
    }
    const social = "callback-social@example.com";
    const google = (await guarded.provider.$context).socialProviders.find(
      (v) => v.id === "google",
    )!;
    google.validateAuthorizationCode = async () => ({
      accessToken: "fictional-callback-access",
    });
    google.getUserInfo = async () => ({
      user: { email: social, emailVerified: false, name: "Fictional social" },
      data: {
        sub: "fictional-callback-subject",
        email: social,
        email_verified: false,
      },
    });
    const start = await ask("/sign-in/social", {
      provider: "google",
      callbackURL: hostile,
    });
    const state = new URL(
      ((await start.json()) as { url: string }).url,
    ).searchParams.get("state")!;
    const callback = await guarded.handler(
      new Request(
        ISSUER +
          "/callback/google?code=fictional&state=" +
          encodeURIComponent(state),
        {
          headers: {
            cookie: start.headers
              .getSetCookie()
              .map((v) => v.split(";")[0])
              .join("; "),
          },
        },
      ),
      TEST_PEER,
    );
    assert.equal(callback.status, 302);
    const socialLink = await mailed(social);
    // Each followed link verifies and lands on account security.
    for (const [url, email] of [
      [resent, honest],
      [otherLink, other],
      [socialLink, social],
    ] as const) {
      assert.equal(await landing(url), security);
      assert.equal(
        (
          await p.owner.query(
            'select "emailVerified" v from milton_auth."user" where email=$1',
            [email],
          )
        ).rows[0].v,
        true,
      );
    }
    // A social sign-in or link start's other destinations are the server's
    // too: native sends whoever follows its callback with a foreign state to
    // the start's error destination, so a start cannot name one.
    const signedIn = await ask("/sign-in/email", {
      email: other,
      password: person.password,
    });
    assert.equal(signedIn.status, 200);
    const session = signedIn.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; ");
    for (const [path, cookie] of [
      ["/sign-in/social", ""],
      ["/link-social", session],
    ] as const) {
      await p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
      const started = await guarded.handler(
        new Request(ISSUER + path, {
          method: "POST",
          headers: {
            origin: AUTH_ORIGIN,
            "content-type": "application/json",
            ...(cookie ? { cookie } : {}),
          },
          body: JSON.stringify({
            provider: "google",
            callbackURL: hostile,
            errorCallbackURL: hostile,
            newUserCallbackURL: hostile,
          }),
        }),
        TEST_PEER,
      );
      assert.equal(started.status, 200, path);
      const planted = new URL(
        ((await started.json()) as { url: string }).url,
      ).searchParams.get("state")!;
      // The stored start holds only the server's destination.
      const stored = (
        await p.owner.query<{ value: string }>(
          "select value from milton_auth.verification",
        )
      ).rows
        .map((r) => {
          try {
            return JSON.parse(r.value) as Record<string, unknown>;
          } catch {
            return {};
          }
        })
        .filter((v) => v.oauthState === planted);
      assert.equal(stored.length, 1, path);
      assert.equal(stored[0]!.callbackURL, security, path);
      assert.equal(stored[0]!.newUserURL, undefined, path);
      assert.equal(stored[0]!.errorURL, undefined, path);
      assert.equal(
        await landing(
          ISSUER + "/callback/google?state=" + encodeURIComponent(planted),
        ),
        ISSUER + "/error?error=state_mismatch",
        path,
      );
    }
    // A link with a dead token goes nowhere it names either.
    assert.equal(
      await landing(
        ISSUER +
          "/verify-email?token=fictional-dead&callbackURL=" +
          encodeURIComponent(hostile),
      ),
      security + "?error=INVALID_TOKEN",
    );
    assert.equal(
      await landing(
        ISSUER +
          "/reset-password/fictional-dead?callbackURL=" +
          encodeURIComponent(hostile),
      ),
      AUTH_ORIGIN + "/reset-password?error=INVALID_TOKEN",
    );
    group(
      "the server chooses where a mailed link leads: sign-up, resend and social registration mail one destination, and a followed link, live or dead, lands only there",
    );
  }
  for (const pool of [appPool, mcpPool])
    for (const query of [
      "select * from milton_auth.account",
      "select * from milton_auth.jwks",
      "select * from milton_auth.verification",
      "select * from neon_auth.retained",
      "select * from milton_guard.authorization_binding",
      "select * from milton_guard.client_link",
      "select nextval('milton_credential.fence_ids')",
      "set role milton_auth_owner",
      "create temp table credential_bypass(id int)",
    ])
      await assert.rejects(pool.query(query));
  await assert.rejects(authPool.query("select * from fictional_writing.saved"));
  await assert.rejects(
    mcpPool.query(
      "select milton_guard.begin_operation('00000000-0000-0000-0000-000000000000','x','x','x','disconnect')",
    ),
  );
  group("actual distinct role storage/DDL/owner/lifecycle denials");
  console.log(
    `PASS ${groups}/${groups} product integration groups (Node ${process.versions.node}, real disposable PostgreSQL; mail/admission mocked only)`,
  );
} catch (error) {
  console.error(
    "product_integration_failed",
    error instanceof assert.AssertionError ? error.message : safeError(error),
  );
  process.exitCode = 1;
} finally {
  for (const pool of pools) await endPool(pool);
  await p.stop();
}
