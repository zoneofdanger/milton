import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { ISSUER, safeError } from "../../src/config.ts";
import { AUTH_MIGRATIONS } from "../migrations.ts";
import {
  allowOutput,
  openOutput,
  provisionFixedApp,
  provisionToOutput,
  type OutputFs,
} from "../provision.ts";
import { secret, TEST_PEER, type AuthIntegrationContext } from "./context.ts";
import type { IntegrationStage } from "../../../../scripts/integration-runner.mts";

export const migrationAndProvisioningStages: readonly IntegrationStage<AuthIntegrationContext>[] =
  [
    {
      name: "additive-migrations-preserve-rows",
      description:
        "additive migrations preserve native rows and retire pre-upgrade reset proofs",
      run: async (ctx) => {
        const { p } = ctx;
        const nativeUrl = new URL(
          "../migrations/001-native.up.sql",
          ctx.scriptsDir,
        );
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
        // 011 replaces token_gate's body only: its owner, SECURITY DEFINER,
        // search path, privileges and both triggers stay as 003 left them.
        const tokenGate = async () =>
          (
            await p.owner.query(
              `select p.proowner::regrole::text owner,p.prosecdef definer,p.proconfig config,p.proacl::text acl,
          p.proacl is not null and not exists(select 1 from aclexplode(p.proacl) a where a.grantee=0) and not has_function_privilege('milton_auth_runtime',p.oid,'EXECUTE')
           and not has_function_privilege('milton_app_runtime',p.oid,'EXECUTE') and not has_function_privilege('milton_mcp_runtime',p.oid,'EXECUTE') owner_only,
          array(select t.tgrelid::regclass::text||':'||t.tgname from pg_trigger t where t.tgfoid=p.oid order by 1) triggers
          from pg_proc p where p.oid='milton_guard.token_gate()'::regprocedure`,
            )
          ).rows[0];
        let before009: unknown, before010: unknown, before011: unknown;
        // The rest over rows 001 left; this suite never needs 007, nor 012
        // and 013, which grant and revoke the voice login 007's function.
        for (const n of AUTH_MIGRATIONS.filter(
          (n) =>
            n !== "001-native" &&
            n !== "007-connection-key-status" &&
            n !== "012-voice-auth-grants" &&
            n !== "013-voice-drop-key-status",
        )) {
          if (n === "009-approvals-per-client") before009 = await consentGate();
          if (n === "010-safe-cleanup-json")
            before010 = await cleanupOperation();
          if (n === "011-sliding-approval") before011 = await tokenGate();
          await p.owner.query(
            readFileSync(
              new URL(`../migrations/${n}.up.sql`, ctx.scriptsDir),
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
        assert.deepEqual(await tokenGate(), before011);
        assert.deepEqual(before011, {
          owner: "milton_auth_owner",
          definer: true,
          config: ["search_path=pg_catalog, pg_temp"],
          acl: (before011 as { acl: string }).acl,
          owner_only: true,
          triggers: [
            'milton_auth."oauthAccessToken":access_binding',
            'milton_auth."oauthRefreshToken":refresh_binding',
          ],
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
          (
            await p.owner.query(
              'select count(*)::int as n from milton_auth."user"',
            )
          ).rows[0].n,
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
          (await p.owner.query("select body from fictional_writing.saved"))
            .rows[0].body,
          "fictional writing",
        );
        assert.equal(
          (await p.owner.query("select value from neon_auth.retained")).rows[0]
            .value,
          "fictional",
        );
        ctx.migrated = true;
      },
    },
    {
      name: "migrator-ledger-crash-atomicity",
      description:
        "native migrator killed at its ledger write leaves schema and ledger agreeing; a file ending its own transaction gets no ledger row",
      run: async (ctx) => {
        await ctx.ensureMigrated();
        const { p, pools } = ctx;
        {
          // The real migrator, killed at its ledger write after 007's work: the
          // schema and the ledger must agree (both applied or neither).
          const o = p.configs.owner!;
          const ownerUrl = new URL(
            `postgresql://127.0.0.1:${o.port}/${o.database}`,
          );
          ownerUrl.username = String(o.user);
          ownerUrl.password = String(o.password);
          ownerUrl.searchParams.set("options", "-c role=milton_auth_owner");
          let stderr = "";
          const migrate = (
            runner = new URL("./migrate.ts", ctx.scriptsDir).pathname,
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
            assert.equal(
              r.schema,
              r.ledger,
              "native 007 schema and ledger disagree",
            );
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
          const fixture = mkdtempSync(
            join(tmpdir(), "milton-migrate-fixture-"),
          );
          try {
            mkdirSync(join(fixture, "scripts"));
            mkdirSync(join(fixture, "migrations"));
            const runner = readFileSync(
              new URL("./migrate.ts", ctx.scriptsDir),
              "utf8",
            );
            const fixtureRunner = runner
              .replaceAll(
                '"../src/',
                `"${new URL("../src/", ctx.scriptsDir).href}`,
              )
              .replace('from "pg"', `from "${import.meta.resolve("pg")}"`)
              .replace(
                '"./migrations.ts"',
                `"${new URL("./migrations.ts", ctx.scriptsDir).href}"`,
              );
            assert(
              !/"\.\.\/src\/|from "pg"|"\.\/migrations\.ts"/.test(
                fixtureRunner,
              ),
            );
            writeFileSync(
              join(fixture, "scripts", "migrate.ts"),
              fixtureRunner,
            );
            for (const file of readdirSync(
              new URL("../migrations/", ctx.scriptsDir),
            ))
              writeFileSync(
                join(fixture, "migrations", file),
                readFileSync(
                  new URL(`../migrations/${file}`, ctx.scriptsDir),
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
        }
      },
    },
    {
      name: "owner-refusals-runtime-not-owner",
      description:
        "owner refusals print their codes: a runtime login is not the owner",
      run: async (ctx) => {
        await ctx.ensureMigrated();
        const { p, authPool, config } = ctx;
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
                  new URL(`./${script}`, ctx.scriptsDir).pathname,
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
            assert.match(
              stderr,
              new RegExp(`${label}.*OWNER_ROLE_REQUIRED`),
              script,
            );
            assert(!stderr.includes(String(a.password)), script);
          }
        }
      },
    },
    {
      name: "provision-output-file-safety",
      description:
        "provisioning leaves its output file on every failure: a lost race, a full disk or a failed file or directory sync promote nothing, a lost COMMIT answer leaves the secret on disk, and the script refuses a second app",
      run: async (ctx) => {
        await ctx.ensureMigrated();
        const { p, config } = ctx;
        let client:
          | { AUTH_APP_CLIENT_ID: string; AUTH_APP_CLIENT_SECRET: string }
          | undefined;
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
                  (
                    target.query as (...a: unknown[]) => Promise<pg.QueryResult>
                  )(...args),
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
            const result = await provisionToOutput(
              output,
              fd,
              pool,
              config,
              fs,
            );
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
              if (
                !raced &&
                text.includes("from milton_guard.first_party_policy")
              ) {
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
            assert.deepEqual(await promoted(), {
              policy: [racer],
              promoted: 0,
            });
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
            ctx.client = JSON.parse(
              readFileSync(join(outDir, "lost.json"), "utf8"),
            );
            ctx.config.AUTH_APP_CLIENT_ID = ctx.client!.AUTH_APP_CLIENT_ID;
            assert.equal(
              statSync(join(outDir, "lost.json")).mode & 0o777,
              0o600,
            );
            assert.deepEqual(await promoted(), {
              policy: [ctx.client!.AUTH_APP_CLIENT_ID],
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
            const again = await new Promise<{
              exit: number | null;
              stderr: string;
            }>((resolve) => {
              let stderr = "";
              const child = spawn(
                process.execPath,
                [
                  "--experimental-strip-types",
                  new URL("./provision.ts", ctx.scriptsDir).pathname,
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
            });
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
        }
        if (client && !ctx.client) {
          ctx.client = client;
          ctx.config.AUTH_APP_CLIENT_ID = client.AUTH_APP_CLIENT_ID;
        }
      },
    },
    {
      name: "discovery-metadata-client-auth",
      description:
        "discovery metadata advertises only supported client authentication",
      run: async (ctx) => {
        const service = await ctx.ensureService();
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
          assert.deepEqual(
            metadata.introspection_endpoint_auth_methods_supported,
            ["client_secret_post"],
          );
          // A public client revokes its own refresh token with its client ID.
          assert.deepEqual(
            metadata.revocation_endpoint_auth_methods_supported,
            ["none", "client_secret_basic", "client_secret_post"],
          );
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
      },
    },
  ];
