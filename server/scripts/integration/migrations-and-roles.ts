import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { ISSUER } from "../../../apps/auth/src/config";
import { createProvider } from "../../../apps/auth/src/provider";
import {
  CLEANUP_BATCH,
  cleanupExpired,
} from "../../../apps/auth/scripts/cleanup-expired";
import { AUTH_MIGRATIONS } from "../../../apps/auth/scripts/migrations";
import { database, lockActiveAccount, StoreError } from "../../src/store";
import {
  authenticateConnectionKey,
  createConnectionKey,
  parseConnectionKey,
} from "../../src/store/connection-keys";
import { POOL_IDLE_MS, postgresDatabase } from "../../src/store/database";
import { compareRequestRules } from "../../test/request-rules";
import { checkProductRuntimeRole } from "../check-runtime-role";
import type { ServerIntegrationContext } from "./context";
import type { IntegrationStage } from "../../../scripts/integration-runner.mts";

export const migrationsAndRolesStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "app-migration-preserves",
      description:
        "app migration preserves writing IDs, trial history and managed rows",
      run: async (ctx) => {
        const { owner, personId } = ctx;
        assert.equal(
          (await owner.query("SELECT value FROM neon_auth.retained")).rows[0]
            .value,
          "fictional retained metadata",
        );
        assert.equal(
          (
            await owner.query(
              "SELECT subscription_status FROM trial_accounts WHERE user_id=$1",
              [personId],
            )
          ).rows[0].subscription_status,
          "canceled",
        );
      },
    },
    {
      name: "trial-table-drops",
      description:
        "0005 and 008 drop the unread trial tables, leaving no grants behind",
      run: async (ctx) => {
        const { owner, appOwner, sourceFile } = ctx;
        const trialTableGrants = async () =>
          (
            await owner.query(
              "SELECT c.oid::regclass::text tbl,a.grantee::regrole::text grantee,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) privileges FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid IN (to_regclass('public.deleted_identities'),to_regclass('milton_app.legacy_mapping')) AND a.grantee<>c.relowner GROUP BY 1,2 ORDER BY 1,2",
            )
          ).rows;
        assert.deepEqual(await trialTableGrants(), []);
        await appOwner.query(
          sourceFile("./migrations/008-drop-legacy-mapping.up.sql"),
        );
        assert.deepEqual(await trialTableGrants(), []);
      },
    },
    {
      name: "migration-0016-locks",
      description:
        "0016 takes save_requests then memos first, so a save under way commits before it; a held table fails it in 5 s with the old checks and journal; its statements run under 30 s and 5 s limits",
      run: async (ctx) => {
        const { admin, root, port, sourceRoot, journal } = ctx;
        {
          await admin.query("CREATE DATABASE milton_0016");
          const folder = join(root, "drizzle-0016");
          cpSync(new URL("./drizzle/", sourceRoot), folder, {
            recursive: true,
          });
          const entries = journal.entries;
          const at = entries.findIndex((e) => e.tag.startsWith("0016_"));
          assert.ok(at > 0, "the journal lists 0016");
          const through = (count: number) =>
            writeFileSync(
              join(folder, "meta/_journal.json"),
              JSON.stringify({ ...journal, entries: entries.slice(0, count) }),
            );
          // The runner's connection: its 20 s statement limit at connect, which
          // the migration's own limits must undercut.
          const connect = async (statement_timeout?: number) => {
            const c = new pg.Client({
              host: root,
              port,
              user: "disposable_cluster",
              database: "milton_0016",
              ...(statement_timeout ? { statement_timeout } : {}),
            });
            await c.connect();
            return c;
          };
          const runner = await connect(20000),
            other = await connect();
          const run = () =>
            migrate(drizzle(runner), { migrationsFolder: folder }).then(
              () => ({ ok: true as const }),
              (e: { cause?: { code?: string } }) => ({
                ok: false as const,
                code: e.cause?.code,
              }),
            );
          try {
            through(at);
            assert.deepEqual(await run(), { ok: true });
            const person = "m_00000000-0000-4000-8000-000000000016";
            await other.query("INSERT INTO users(id) VALUES($1)", [person]);
            // Records the limits each later DDL statement runs under.
            await other.query(
              `CREATE TABLE ddl_limits(command text, statement_limit text, lock_limit text);
         CREATE FUNCTION ddl_limits() RETURNS event_trigger LANGUAGE plpgsql AS $$
         BEGIN
           INSERT INTO ddl_limits SELECT tg_tag, current_setting('statement_timeout'), current_setting('lock_timeout');
         END $$;
         CREATE EVENT TRIGGER ddl_limits ON ddl_command_end EXECUTE FUNCTION ddl_limits();`,
            );
            const checks = async () =>
              (
                await other.query(
                  "SELECT conname,pg_get_constraintdef(oid) def FROM pg_constraint WHERE conname IN ('memos_first_draft','memos_request_id','save_request_id') ORDER BY 1",
                )
              ).rows;
            const applied = async () =>
              (
                await other.query(
                  "SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id",
                )
              ).rows;
            const oldChecks = await checks(),
              oldJournal = await applied();
            assert.equal(oldJournal.length, at);
            const runnerPid = (
              await runner.query("SELECT pg_backend_pid() pid")
            ).rows[0].pid;
            // The runner's locks on the two tables, once it waits for one.
            const waiting = async () => {
              for (let n = 0; n < 500; n++) {
                const rows = (
                  await other.query(
                    "SELECT relation::regclass::text tbl,mode,granted FROM pg_locks WHERE pid=$1 AND relation IN ('memos'::regclass,'save_requests'::regclass) ORDER BY 1",
                    [runnerPid],
                  )
                ).rows;
                if (rows.some((r) => !r.granted)) return rows;
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
              throw new Error("0016_never_waited");
            };
            through(at + 1);
            for (const [held, locks] of [
              [
                "save_requests",
                [
                  {
                    tbl: "save_requests",
                    mode: "AccessExclusiveLock",
                    granted: false,
                  },
                ],
              ],
              [
                "memos",
                [
                  { tbl: "memos", mode: "AccessExclusiveLock", granted: false },
                  {
                    tbl: "save_requests",
                    mode: "AccessExclusiveLock",
                    granted: true,
                  },
                ],
              ],
            ] as const) {
              // An open write transaction on one table.
              await other.query(
                `BEGIN; LOCK TABLE ${held} IN ROW EXCLUSIVE MODE`,
              );
              const started = Date.now();
              const failed = run();
              assert.deepEqual(await waiting(), locks, `0016 waits on ${held}`);
              const result = await failed;
              const elapsed = Date.now() - started;
              await other.query("ROLLBACK");
              assert.deepEqual(result, { ok: false, code: "55P03" });
              assert.ok(
                elapsed >= 4500 && elapsed < 10000,
                `0016's lock limit fired at ${elapsed} ms`,
              );
              assert.deepEqual(await checks(), oldChecks);
              assert.deepEqual(await applied(), oldJournal);
            }
            // A save under way: its receipt lookup, then, while 0016 waits, its
            // memo and receipt inserts. It commits, then 0016 does.
            const request = randomUUID();
            await other.query("BEGIN; SET LOCAL lock_timeout = '10s'");
            await other.query(
              "SELECT 1 FROM save_requests WHERE user_id=$1 AND request_id=$2",
              [person, request],
            );
            const migrated = run();
            await waiting();
            await other.query(
              "INSERT INTO memos(user_id,id,medium,summary,first_draft_state,final,tier,client_json,request_id) VALUES ($1,$2,'email','a fictional note','none','Fictional final.','own','{}',$3)",
              [person, randomUUID(), request],
            );
            await other.query(
              `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ($1,$2,repeat('a',64),'{"status":"saved"}')`,
              [person, request],
            );
            await other.query("COMMIT");
            assert.deepEqual(await migrated, { ok: true });
            assert.equal((await applied()).length, at + 1);
            assert.notDeepEqual(await checks(), oldChecks);
            assert.deepEqual(
              (
                await other.query(
                  "SELECT command,statement_limit,lock_limit,count(*)::int n FROM ddl_limits WHERE command='ALTER TABLE' GROUP BY 1,2,3",
                )
              ).rows,
              [
                {
                  command: "ALTER TABLE",
                  statement_limit: "30s",
                  lock_limit: "5s",
                  n: 6,
                },
              ],
              "every 0016 statement runs under its 30 s statement and 5 s lock limits",
            );
          } finally {
            await other.query("ROLLBACK").catch(() => {});
            await Promise.allSettled([runner.end(), other.end()]);
          }
          await admin.query("DROP DATABASE milton_0016");
        }
        {
          // 0018 takes ACCESS EXCLUSIVE locks in users -> store_config -> memos ->
          // memo_changes -> retired tables order under 5 s lock_timeout and 30 s
          // statement_timeout: a held store_config (as trialStatus() reads it)
          // fails 0018 in 5 s with 55P03, leaving all five tables and the journal
          // intact; once released, 0018 drops them cleanly under those limits.
          await admin.query("CREATE DATABASE milton_0018");
          const folder = join(root, "drizzle-0018");
          cpSync(new URL("./drizzle/", sourceRoot), folder, {
            recursive: true,
          });
          const entries = journal.entries;
          const at = entries.findIndex((e) => e.tag.startsWith("0018_"));
          assert.ok(at > 0, "the journal lists 0018");
          const through = (count: number) =>
            writeFileSync(
              join(folder, "meta/_journal.json"),
              JSON.stringify({ ...journal, entries: entries.slice(0, count) }),
            );
          const connect = async (statement_timeout?: number) => {
            const c = new pg.Client({
              host: root,
              port,
              user: "disposable_cluster",
              database: "milton_0018",
              ...(statement_timeout ? { statement_timeout } : {}),
            });
            await c.connect();
            return c;
          };
          const runner = await connect(20000),
            other = await connect();
          const run = () =>
            migrate(drizzle(runner), { migrationsFolder: folder }).then(
              () => ({ ok: true as const }),
              (e: { cause?: { code?: string } }) => ({
                ok: false as const,
                code: e.cause?.code,
              }),
            );
          try {
            through(at);
            assert.deepEqual(await run(), { ok: true });
            const person = "m_00000000-0000-4000-8000-000000000018";
            await other.query("INSERT INTO users(id) VALUES($1)", [person]);
            await other.query(
              `INSERT INTO cover_sheets(user_id,version,text,actor_json) VALUES ($1,1,'Fictional retired.','{"kind":"ai"}')`,
              [person],
            );
            await other.query(
              `CREATE TABLE ddl_limits(command text, statement_limit text, lock_limit text);
               CREATE FUNCTION ddl_limits() RETURNS event_trigger LANGUAGE plpgsql AS $$
               BEGIN
                 INSERT INTO ddl_limits SELECT tg_tag, current_setting('statement_timeout'), current_setting('lock_timeout');
               END $$;
               CREATE EVENT TRIGGER ddl_limits ON ddl_command_end EXECUTE FUNCTION ddl_limits();`,
            );
            const retiredTables = [
              "assistant_disconnects",
              "cover_sheets",
              "served_reports",
              "tweak_citations",
              "tweaks",
            ];
            const presentRetired = async () =>
              (
                await other.query<{ relname: string }>(
                  "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1) ORDER BY 1",
                  [retiredTables],
                )
              ).rows.map((r) => r.relname);
            const applied = async () =>
              (
                await other.query(
                  "SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id",
                )
              ).rows;
            const oldJournal = await applied();
            assert.equal(oldJournal.length, at);
            assert.deepEqual(await presentRetired(), retiredTables);
            const runnerPid = (
              await runner.query("SELECT pg_backend_pid() pid")
            ).rows[0].pid;
            through(at + 1);
            // Hold store_config in ACCESS SHARE (as trialStatus() reads it);
            // 0018 locks users first, then waits on store_config and times out.
            await other.query(
              "BEGIN; SELECT trials_enabled FROM store_config WHERE singleton=1",
            );
            const started = Date.now();
            const failed = run();
            let waited = false;
            for (let n = 0; n < 500; n++) {
              const rows = (
                await other.query(
                  "SELECT relation::regclass::text tbl,mode,granted FROM pg_locks WHERE pid=$1 AND relation IN ('users'::regclass,'store_config'::regclass) ORDER BY 1",
                  [runnerPid],
                )
              ).rows;
              if (
                rows.some(
                  (r) =>
                    r.tbl === "store_config" &&
                    r.mode === "AccessExclusiveLock" &&
                    !r.granted,
                )
              ) {
                assert.deepEqual(rows, [
                  {
                    tbl: "store_config",
                    mode: "AccessExclusiveLock",
                    granted: false,
                  },
                  {
                    tbl: "users",
                    mode: "AccessExclusiveLock",
                    granted: true,
                  },
                ]);
                waited = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.ok(
              waited,
              "0018 waited on store_config after locking users",
            );
            const result = await failed;
            const elapsed = Date.now() - started;
            await other.query("ROLLBACK");
            assert.deepEqual(result, { ok: false, code: "55P03" });
            assert.ok(
              elapsed >= 4500 && elapsed < 10000,
              `0018's lock limit fired at ${elapsed} ms`,
            );
            assert.deepEqual(await presentRetired(), retiredTables);
            assert.deepEqual(await applied(), oldJournal);
            // Once released, 0018 succeeds atomically under 30 s / 5 s limits.
            assert.deepEqual(await run(), { ok: true });
            assert.equal((await applied()).length, at + 1);
            assert.deepEqual(await presentRetired(), []);
            assert.deepEqual(
              (
                await other.query(
                  "SELECT command,statement_limit,lock_limit,count(*)::int n FROM ddl_limits WHERE command IN ('ALTER TABLE','DROP TABLE') GROUP BY 1,2,3 ORDER BY 1",
                )
              ).rows,
              [
                {
                  command: "ALTER TABLE",
                  statement_limit: "30s",
                  lock_limit: "5s",
                  n: 15,
                },
                {
                  command: "DROP TABLE",
                  statement_limit: "30s",
                  lock_limit: "5s",
                  n: 5,
                },
              ],
              "every 0018 DDL statement runs under its 30 s statement and 5 s lock limits",
            );
          } finally {
            await other.query("ROLLBACK").catch(() => {});
            await Promise.allSettled([runner.end(), other.end()]);
          }
          await admin.query("DROP DATABASE milton_0018");
        }
      },
    },
    {
      name: "request-rules-parity",
      description:
        "the request's line and paste checks take every request the code accepts and refuse every one it refuses, case by case and on generated requests",
      run: async (ctx) => {
        const { owner } = ctx;
        {
          const compared = await compareRequestRules((text, params) =>
            owner.query(text, params),
          );
          assert.deepEqual(
            compared.cases.filter(
              (c) => JSON.stringify(c.actual) !== JSON.stringify(c.expected),
            ),
            [],
          );
          assert.deepEqual(compared.differ, []);
        }
      },
    },
    {
      name: "roles-grants-error-mapping",
      description:
        "real TLS login roles separate native secrets, app credentials and writing with no DDL/TEMP path; connection-key grants hold on real roles; production DB errors map safely and preserve callbacks/rollback",
      run: async (ctx) => {
        const {
          owner,
          authOwner,
          appOwner,
          authPool,
          appPool,
          mcpPool,
          ownerDb,
          personId,
          url,
          sourceRoot,
          sourceFile,
          keyStatus,
          keyStatusShape,
          keyStatusGrants,
        } = ctx;
        // 012 then 013: sessions no longer store the native access token, and the
        // column is gone. Rerunning each converges.
        const tokenColumn = async () =>
          (
            await owner.query(
              "SELECT is_nullable FROM information_schema.columns WHERE table_schema='milton_app' AND table_name='session' AND column_name='access_token'",
            )
          ).rows;
        for (let n = 0; n < 2; n++)
          await appOwner.query(
            sourceFile("./migrations/012-session-token-nullable.up.sql"),
          );
        assert.deepEqual(await tokenColumn(), [{ is_nullable: "YES" }]);
        for (let n = 0; n < 2; n++)
          await appOwner.query(
            sourceFile("./migrations/013-drop-session-access-token.up.sql"),
          );
        assert.deepEqual(await tokenColumn(), []);
        for (const [pool, statement] of [
          [authPool, "SELECT * FROM public.users"],
          [authPool, "SELECT * FROM milton_app.session"],
          [mcpPool, "SELECT * FROM milton_app.session"],
          [appPool, "SELECT * FROM milton_auth.account"],
          [mcpPool, "SELECT * FROM milton_auth.jwks"],
          [appPool, "SELECT * FROM neon_auth.retained"],
        ] as const)
          await assert.rejects(
            pool.query(statement),
            (e) => (e as { code?: string }).code === "42501",
          );
        for (const pool of [authPool, appPool, mcpPool]) {
          assert.equal(
            (
              await pool.query(
                "SELECT rolinherit FROM pg_roles WHERE rolname=current_user",
              )
            ).rows[0].rolinherit,
            false,
          );
          await assert.rejects(
            pool.query("CREATE TEMP TABLE forbidden(id int)"),
          );
          await assert.rejects(
            pool.query("CREATE TABLE public.forbidden(id int)"),
          );
        }
        // One real-driver regression for the production factory's error boundary.
        {
          const db = database({ DATABASE_URL: url("app") });
          const logs: string[] = [];
          const originalError = console.error;
          console.error = (...args) => {
            assert.equal(args.length, 1);
            logs.push(String(args[0]));
          };
          const mapped =
            (code: string, status: number, message: string) =>
            (error: unknown) => {
              assert(
                error instanceof StoreError,
                `expected StoreError ${code}; got ${error instanceof Error ? error.constructor.name : typeof error}/${(error as { code?: string })?.code}`,
              );
              assert.deepEqual(
                {
                  code: error.code,
                  status: error.status,
                  message: error.message,
                },
                { code, status, message },
              );
              return true;
            };
          const unavailable = mapped(
            "store_unavailable",
            503,
            "The memo store is unavailable. Try again.",
          );
          const safeLog = (codes: (string | undefined)[]) => {
            assert.equal(
              logs.length,
              1,
              "one sanitized log per driver failure",
            );
            const entry = JSON.parse(logs.pop()!);
            assert.deepEqual(
              Object.keys(entry).sort(),
              (entry.code === undefined
                ? ["event", "where", "class"]
                : ["event", "where", "class", "code"]
              ).sort(),
            );
            assert.equal(entry.event, "unexpected_error");
            assert.equal(entry.where, "store");
            assert(["Error", "DatabaseError"].includes(entry.class));
            assert(codes.includes(entry.code));
          };
          const absent = async (id: string) => {
            assert.equal(
              (
                await owner.query(
                  "SELECT count(*)::int n FROM users WHERE id=$1",
                  [id],
                )
              ).rows[0].n,
              0,
              "failed transaction left no committed user",
            );
          };
          try {
            const id = personId;
            const cases = [
              [
                sql`UPDATE users SET id='fictional_changed_id' WHERE id=${id}`,
                "user_id_is_immutable",
                409,
                "The Milton user id cannot be changed.",
              ],
              [
                sql`INSERT INTO users(id) VALUES(${id})`,
                "unique_violation",
                409,
                "A record with these identifiers already exists.",
              ],
              [
                sql`INSERT INTO users(id,status) VALUES('fictional_check','fictional_invalid_status')`,
                "check_violation",
                422,
                "The record does not meet the store requirements.",
              ],
            ] as const;
            for (const mode of ["query", "transaction"] as const) {
              for (const [statement, code, status, message] of cases) {
                const marker = `m_${randomUUID()}`;
                await assert.rejects(
                  mode === "query"
                    ? db.query(statement)
                    : db.transaction(async (tx) => {
                        await tx.query(
                          sql`INSERT INTO users(id) VALUES(${marker})`,
                        );
                        await tx.query(statement);
                      }),
                  mapped(code, status, message),
                );
                await absent(marker);
              }
            }
            assert.deepEqual(
              logs,
              [],
              "recognized failures are not unexpected",
            );
            for (const mode of ["query", "transaction"] as const) {
              await assert.rejects(
                mode === "query"
                  ? db.query(sql`SELECT 1 / 0 AS fictional_private_sql`)
                  : db.withConnection((connection) =>
                      connection.transaction((tx) =>
                        tx.query(sql`SELECT 1 / 0 AS fictional_private_sql`),
                      ),
                    ),
                unavailable,
              );
              safeLog(["22012"]);
            }
            const disconnected = new URL(url("app"));
            disconnected.port = "20204"; // Preflighted, not started until later groups.
            await assert.rejects(
              database({ DATABASE_URL: disconnected.href }).query(
                sql`SELECT 1`,
              ),
              unavailable,
            );
            safeLog(["ECONNREFUSED"]);
            const defaultTlsUrl = new URL(url("app"));
            defaultTlsUrl.searchParams.delete("sslmode");
            defaultTlsUrl.searchParams.delete("sslrootcert");
            await assert.rejects(
              database({ DATABASE_URL: defaultTlsUrl.href }).query(
                sql`SELECT 1`,
              ),
              unavailable,
              "missing sslmode still negotiates verified TLS and refuses an untrusted fixture CA",
            );
            safeLog([
              "DEPTH_ZERO_SELF_SIGNED_CERT",
              "SELF_SIGNED_CERT_IN_CHAIN",
            ]);

            for (const method of ["withConnection", "transaction"] as const) {
              for (const primary of [
                new StoreError(
                  "fixture_domain",
                  "Fictional domain refusal.",
                  409,
                ),
                Object.assign(new Error("Fictional callback error."), {
                  code: "23505",
                }),
                "fictional_callback",
                null,
                undefined,
              ]) {
                const marker = `m_${randomUUID()}`;
                await assert.rejects(
                  db[method](async (session) => {
                    if (method === "transaction")
                      await session.query(
                        sql`INSERT INTO users(id) VALUES(${marker})`,
                      );
                    throw primary;
                  }),
                  (error) => {
                    assert.strictEqual(
                      error,
                      primary,
                      "callback rejection identity",
                    );
                    return true;
                  },
                );
                await absent(marker);
              }
            }
            assert.deepEqual(
              logs,
              [],
              "callback errors are never remapped or logged",
            );
            const commitMarker = `m_${randomUUID()}`;
            let reachedCommit = false,
              commitPid = 0;
            await assert.rejects(
              ownerDb.transaction(async (tx) => {
                commitPid = (
                  await tx.query<{ pid: number }>(
                    sql`SELECT pg_backend_pid() pid`,
                  )
                )[0]!.pid;
                await tx.query(
                  sql`INSERT INTO users(id) VALUES(${commitMarker})`,
                );
                await tx.query(sql`CREATE TEMP TABLE fictional_commit_check
          (id int UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP`);
                await tx.query(
                  sql`INSERT INTO fictional_commit_check VALUES(1),(1)`,
                );
                reachedCommit = true;
              }),
              mapped(
                "unique_violation",
                409,
                "A record with these identifiers already exists.",
              ),
            );
            assert(
              reachedCommit,
              "deferred constraint fails at COMMIT, after callback",
            );
            await absent(commitMarker);
            assert.notEqual(
              (
                await ownerDb.query<{ pid: number }>(
                  sql`SELECT pg_backend_pid() pid`,
                )
              )[0]!.pid,
              commitPid,
              "a connection whose COMMIT failed is not reused",
            );
            assert.deepEqual(
              logs,
              [],
              "COMMIT constraint failures keep their mapping",
            );

            const primary = new StoreError(
              "fixture_domain",
              "Fictional domain refusal.",
              409,
            );
            const rollbackMarker = `m_${randomUUID()}`;
            await assert.rejects(
              db.transaction(async (tx) => {
                await tx.query(
                  sql`INSERT INTO users(id) VALUES(${rollbackMarker})`,
                );
                const [backend] = await tx.query<{ pid: number }>(
                  sql`SELECT pg_backend_pid() pid`,
                );
                assert(backend);
                assert.equal(
                  (
                    await owner.query(
                      "SELECT pg_terminate_backend($1,1000) ended",
                      [backend.pid],
                    )
                  ).rows[0].ended,
                  true,
                );
                throw primary;
              }),
              (error) => {
                assert.strictEqual(
                  error,
                  primary,
                  "failed rollback must preserve the callback error",
                );
                return true;
              },
            );
            safeLog([undefined, "57P01"]);
            await absent(rollbackMarker);
            assert.equal(
              await db.withConnection(async (connection) => {
                const [before] = await connection.query<{
                  pid: number;
                  ssl: boolean;
                  statement: string;
                  lock: string;
                }>(sql`
          SELECT pg_backend_pid() pid, ssl,
            current_setting('statement_timeout') statement, current_setting('lock_timeout') lock
          FROM pg_stat_ssl WHERE pid=pg_backend_pid()`);
                assert.equal(before!.ssl, true);
                assert.equal(before!.statement, "20s");
                assert.equal(before!.lock, "10s");
                return connection.transaction(async (tx) => {
                  const [inside] = await tx.query<{ pid: number }>(
                    sql`SELECT pg_backend_pid() pid`,
                  );
                  assert.equal(
                    inside!.pid,
                    before!.pid,
                    "one connection across nested operations",
                  );
                  return 42;
                });
              }),
              42,
            );
            let clock = Date.now();
            const timed = postgresDatabase(url("app"), { now: () => clock });
            const backend = async () =>
              (
                await timed.query<{ pid: number }>(
                  sql`SELECT pg_backend_pid() pid`,
                )
              )[0]!.pid;
            const pooled = await backend();
            assert.equal(
              await backend(),
              pooled,
              "sequential operations share a connection",
            );
            clock += POOL_IDLE_MS + 1;
            assert.notEqual(
              await backend(),
              pooled,
              "a connection idle past the bound is not reused",
            );
            // A callback that rejects with its transaction still open.
            let opened!: () => void,
              resume!: () => void,
              openPid = 0;
            const open = new Promise<void>((resolve) => (opened = resolve));
            const held = new Promise<void>((resolve) => (resume = resolve));
            let leftover: Promise<unknown> | undefined;
            const early = new Error("Fictional early failure.");
            await assert.rejects(
              timed.withConnection(async (connection) => {
                leftover = connection.transaction(async (tx) => {
                  openPid = (
                    await tx.query<{ pid: number }>(
                      sql`SELECT pg_backend_pid() pid`,
                    )
                  )[0]!.pid;
                  opened();
                  await held;
                  return tx.query(sql`SELECT 1`);
                });
                await open;
                throw early;
              }),
              (error) => error === early,
            );
            assert.notEqual(
              await backend(),
              openPid,
              "a connection with an open transaction is not reused",
            );
            resume();
            await assert.rejects(leftover!, unavailable);
            assert.deepEqual(logs, []);
          } finally {
            console.error = originalError;
          }
        }
        assert(
          await checkProductRuntimeRole(postgresDatabase(url("app")), "app"),
        );
        assert(
          await checkProductRuntimeRole(postgresDatabase(url("mcp")), "mcp"),
        );
        assert(
          await checkProductRuntimeRole(
            postgresDatabase(url("voice")),
            "voice",
          ),
        );
        assert.equal(
          await checkProductRuntimeRole(postgresDatabase(url("voice")), "mcp"),
          false,
          "the voice login fails another service's audit",
        );
        // 018 and 019: voice reads no writing, and of app storage only the
        // deletion a purge names (read only); MCP reads transcripts but no
        // operational column; the app reads only which accounts touched
        // voice and records the purge in milton_app.voice_purge; and no
        // runtime sets the owner's voice_test_enabled switch.
        assert.deepEqual(
          (
            await owner.query(
              `SELECT
                has_any_column_privilege('milton_voice_runtime','public.memos','SELECT') voice_memos,
                has_table_privilege('milton_voice_runtime','milton_app.voice_purge','SELECT') voice_purge_row,
                has_column_privilege('milton_voice_runtime','milton_app.voice_purge','pre_erased_at','SELECT') voice_purge_read,
                has_any_column_privilege('milton_voice_runtime','milton_app.voice_purge','INSERT,UPDATE') voice_purge_write,
                has_column_privilege('milton_voice_runtime','milton_app.lifecycle','progress','SELECT') voice_lifecycle_read,
                has_column_privilege('milton_voice_runtime','milton_app.lifecycle','requester_hash','SELECT') voice_lifecycle_requester,
                has_any_column_privilege('milton_voice_runtime','milton_app.lifecycle','INSERT,UPDATE') voice_lifecycle_write,
                has_column_privilege('milton_app_runtime','public.voice_accounts','user_id','SELECT') app_voice_accounts,
                has_column_privilege('milton_app_runtime','public.voice_accounts','deleting','SELECT') app_voice_deleting,
                has_column_privilege('milton_voice_runtime','public.voice_recordings','storage_cleared_at','UPDATE') voice_storage_cleared,
                has_column_privilege('milton_voice_runtime','public.voice_accounts','voice_test_enabled','UPDATE') voice_test_switch,
                has_column_privilege('milton_voice_runtime','public.users','test_account','UPDATE') voice_test_account,
                has_column_privilege('milton_mcp_runtime','public.voice_recordings','upload_sessions','SELECT') mcp_uploads,
                has_column_privilege('milton_mcp_runtime','public.voice_segments','text','SELECT') mcp_segments,
                has_any_column_privilege('milton_mcp_runtime','public.voice_recordings','UPDATE') mcp_writes,
                has_any_column_privilege('milton_app_runtime','public.voice_recordings','SELECT') app_recordings,
                has_column_privilege('milton_app_runtime','milton_app.voice_purge','storage_purged_at','UPDATE') app_purge,
                has_function_privilege('milton_voice_runtime','milton_guard.binding_status(text,text,text,text[],text[])','EXECUTE') voice_binding,
                has_function_privilege('milton_voice_runtime','milton_guard.begin_operation(text,text,text,text,text)','EXECUTE') voice_lifecycle,
                has_table_privilege('milton_voice_runtime','public.identities','SELECT') voice_identities,
                has_table_privilege('milton_voice_runtime','public.store_config','SELECT') voice_store_config,
                has_any_column_privilege('milton_voice_runtime','public.connection_keys','SELECT') voice_keys_read,
                has_column_privilege('milton_voice_runtime','public.connection_keys','last_used_at','UPDATE') voice_keys_used,
                has_function_privilege('milton_voice_runtime','milton_guard.connection_key_status(text,text,text)','EXECUTE') voice_key_status,
                has_column_privilege('milton_voice_runtime','public.connection_keys','revoked_at','UPDATE') voice_keys_revoke,
                has_table_privilege('milton_voice_runtime','public.identities','INSERT') voice_identities_insert,
                (SELECT c.relowner::regrole::text FROM pg_class c WHERE c.oid='milton_app.voice_purge'::regclass) purge_owner`,
            )
          ).rows[0],
          {
            voice_memos: false,
            voice_purge_row: false,
            voice_purge_read: true,
            voice_purge_write: false,
            voice_lifecycle_read: true,
            voice_lifecycle_requester: false,
            voice_lifecycle_write: false,
            app_voice_accounts: true,
            app_voice_deleting: false,
            voice_storage_cleared: true,
            voice_test_switch: false,
            voice_test_account: false,
            mcp_uploads: false,
            mcp_segments: true,
            mcp_writes: false,
            app_recordings: false,
            app_purge: true,
            voice_binding: true,
            voice_lifecycle: false,
            voice_identities: true,
            voice_store_config: true,
            voice_keys_read: false,
            voice_keys_used: false,
            voice_key_status: false,
            voice_keys_revoke: false,
            voice_identities_insert: false,
            purge_owner: "milton_app_owner",
          },
        );
        // 0018 dropped the five retired tables and six retired columns.
        assert.deepEqual(
          (
            await owner.query(
              "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('assistant_disconnects','cover_sheets','served_reports','tweak_citations','tweaks')",
            )
          ).rows,
          [],
          "0018 dropped all five retired tables",
        );
        assert.deepEqual(
          (
            await owner.query(
              `SELECT table_name||'.'||column_name col FROM information_schema.columns
               WHERE table_schema='public'
                 AND table_name||'.'||column_name IN ('memo_changes.by','memo_changes.tweak_id','memos.rounds','memos.report_id','memos.served_tweak_ids','store_config.limits_json')`,
            )
          ).rows,
          [],
          "0018 dropped all six retired columns",
        );
        // 0021 dropped the voice objects nothing used, after 018 to 020.
        assert.deepEqual(
          (
            await owner.query(
              `SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace
               AND relname IN ('voice_byok_keys','voice_people','voice_stt_jobs','voice_chunks_speaker_names','voice_summaries_current','voice_summaries_version')
               UNION ALL SELECT table_name||'.'||column_name FROM information_schema.columns
               WHERE table_schema='public' AND table_name||'.'||column_name IN ('voice_accounts.byok_stt_provider','voice_accounts.byok_stt_model','voice_recordings.requested_template_id','voice_recordings.language_mode','voice_recordings.used_byok','voice_recordings.time_anchors','voice_speakers.person_id','voice_summaries.template_id','voice_summaries.is_current','voice_usage_periods.byok_seconds')`,
            )
          ).rows,
          [],
          "0021 dropped three tables, ten columns and three indexes",
        );
        // Memos (017-memo-roles.sql after 0018): exactly the privileges 017
        // grants on the four surviving memo tables, and no runtime can change
        // a memo's words or a stored change.
        const memoTables = [
          "memo_changes",
          "memos",
          "memo_kinds",
          "memo_settings",
        ];
        const privileges = async (role: string) =>
          (
            await owner.query<{ p: string }>(
              `SELECT t||':'||p p FROM unnest($2::text[]) t,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
          WHERE has_table_privilege($1,'public.'||t,p) ORDER BY 1`,
              [role, memoTables],
            )
          ).rows.map((r) => r.p);
        const columnUpdates = async (role: string) =>
          (
            await owner.query<{ c: string }>(
              `SELECT t||'.'||a.attname c FROM unnest($2::text[]) t
          JOIN pg_attribute a ON a.attrelid=('public.'||t)::regclass AND a.attnum>0 AND NOT a.attisdropped
          WHERE has_column_privilege($1,'public.'||t,a.attname,'UPDATE') ORDER BY 1`,
              [role, memoTables],
            )
          ).rows.map((r) => r.c);
        assert.deepEqual(await privileges("milton_mcp_runtime"), [
          "memo_changes:INSERT",
          "memo_changes:SELECT",
          "memo_kinds:INSERT",
          "memo_kinds:SELECT",
          "memo_settings:SELECT",
          "memos:DELETE",
          "memos:INSERT",
          "memos:SELECT",
        ]);
        assert.deepEqual(await columnUpdates("milton_mcp_runtime"), [
          "memos.audience",
          "memos.context_updated_at",
          "memos.kind_id",
          "memos.medium",
          "memos.purpose",
          "memos.summary",
        ]);
        assert.deepEqual(await privileges("milton_app_runtime"), [
          "memo_changes:SELECT",
          "memo_kinds:DELETE",
          "memo_kinds:SELECT",
          "memo_settings:INSERT",
          "memo_settings:SELECT",
          "memos:DELETE",
          "memos:SELECT",
        ]);
        assert.deepEqual(await columnUpdates("milton_app_runtime"), [
          "memo_settings.keep_memos",
          "memo_settings.updated_at",
          "memos.request",
        ]);
        for (const role of ["milton_auth_runtime", "milton_runtime"])
          assert.deepEqual(await privileges(role), [], role);
        // Connection keys (006): app creates, lists and revokes without reading a
        // hash; MCP reads and records last use only; auth gets nothing.
        const keyPrivileges = async (role: string) =>
          (
            await owner.query<{ p: string }>(
              `SELECT p FROM (
          SELECT 'table:'||p p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
            WHERE has_table_privilege($1,'public.connection_keys',p)
          UNION ALL SELECT a.attname||':'||p FROM pg_attribute a CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) p
            WHERE a.attrelid='public.connection_keys'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND has_column_privilege($1,'public.connection_keys',a.attname,p)) x ORDER BY 1`,
              [role],
            )
          ).rows.map((r) => r.p);
        const keyColumns = [
          "created_at",
          "expires_at",
          "generation",
          "id",
          "incarnation",
          "issuer",
          "last_used_at",
          "name",
          "revoked_at",
          "scope",
          "subject",
          "user_id",
        ];
        assert.deepEqual(
          await keyPrivileges("milton_app_runtime"),
          [
            ...keyColumns.map((c) => c + ":INSERT"),
            ...keyColumns.map((c) => c + ":SELECT"),
            "revoked_at:UPDATE",
            "secret_hash:INSERT",
            "table:INSERT",
          ].sort(),
        );
        assert.deepEqual(
          await keyPrivileges("milton_mcp_runtime"),
          [
            ...[...keyColumns, "secret_hash"].map((c) => c + ":SELECT"),
            "last_used_at:UPDATE",
            "table:SELECT",
          ].sort(),
        );
        for (const role of ["milton_auth_runtime", "milton_runtime"])
          assert.deepEqual(await keyPrivileges(role), [], role);
        // 0009 and 011: only the owner marks a test account. No runtime login can
        // set users.test_account, by UPDATE or at INSERT; app still creates accounts.
        for (const role of [
          "milton_app_runtime",
          "milton_mcp_runtime",
          "milton_auth_runtime",
        ])
          assert.deepEqual(
            (
              await owner.query(
                "SELECT has_column_privilege($1,'public.users','test_account','INSERT') i,has_column_privilege($1,'public.users','test_account','UPDATE') u",
                [role],
              )
            ).rows[0],
            { i: false, u: false },
            role,
          );
        for (const [pool, statement] of [
          [appPool, "UPDATE users SET test_account=true WHERE false"],
          [mcpPool, "UPDATE users SET test_account=true WHERE false"],
          [
            appPool,
            "INSERT INTO users(id,test_account) VALUES('m_fictional_flagged',true)",
          ],
        ] as const)
          await assert.rejects(
            pool.query(statement),
            (e) => (e as { code?: string }).code === "42501",
            statement,
          );
        {
          const created = `m_${randomUUID()}`;
          await appPool.query("INSERT INTO users(id) VALUES($1)", [created]);
          assert.equal(
            (
              await owner.query("SELECT test_account FROM users WHERE id=$1", [
                created,
              ])
            ).rows[0].test_account,
            false,
          );
          await appPool.query("DELETE FROM users WHERE id=$1", [created]);
        }
        // Native 007: one narrow SECURITY DEFINER status function with a fixed path,
        // EXECUTE for MCP and app only, never PUBLIC or auth.
        assert.deepEqual(await keyStatusShape(), keyStatusGrants);
        {
          const keyUser = "m_00000000-0000-4000-8000-0000000000c0";
          await owner.query("INSERT INTO users(id) VALUES($1)", [keyUser]);
          // A real native subject maps to the account; keys bind to its snapshot.
          const nativeKeyUser = (
            await authOwner.query<{
              id: string;
              incarnation: string;
              generation: string;
            }>(
              `INSERT INTO milton_auth."user"(id,name,email,"emailVerified") VALUES('fictional-key-subject','Fictional','keys@example.com',true) RETURNING id,"miltonIdentityIncarnation" incarnation,"miltonSecurityGeneration" generation`,
            )
          ).rows[0]!;
          await owner.query(
            "INSERT INTO identities(provider,subject,user_id) VALUES($1,$2,$3)",
            [ISSUER, nativeKeyUser.id, keyUser],
          );
          const keyBinding = {
            issuer: ISSUER,
            subject: nativeKeyUser.id,
            incarnation: nativeKeyUser.incarnation,
            generation: nativeKeyUser.generation,
          };
          const appDb = postgresDatabase(url("app")),
            mcpDb = postgresDatabase(url("mcp"));
          const keyCheck = (key: string) =>
            authenticateConnectionKey(mcpDb, ISSUER, parseConnectionKey(key)!);
          const made = await createConnectionKey(appDb, keyUser, keyBinding, {
            name: "Fictional nightly job",
            scope: "read",
            expiry: 30,
          });
          // A key presented for another issuer is refused.
          assert.equal(
            (
              await authenticateConnectionKey(
                mcpDb,
                "https://other.example/auth",
                parseConnectionKey(made.key)!,
              )
            ).ok,
            false,
          );
          for (const [pool, statement] of [
            [
              mcpPool,
              `INSERT INTO connection_keys(id,user_id,issuer,subject,incarnation,generation,secret_hash,name,scope) VALUES('${"B".repeat(22)}','${keyUser}','${ISSUER}','${nativeKeyUser.id}','${nativeKeyUser.incarnation}','${nativeKeyUser.generation}','${"0".repeat(64)}','Forged','read_write')`,
            ],
            [mcpPool, "UPDATE connection_keys SET revoked_at=NULL"],
            [mcpPool, "UPDATE connection_keys SET scope='read_write'"],
            [mcpPool, "UPDATE connection_keys SET generation='f:999999'"],
            [mcpPool, "DELETE FROM connection_keys"],
            [appPool, "UPDATE connection_keys SET last_used_at=now()"],
            [appPool, "UPDATE connection_keys SET scope='read_write'"],
            [appPool, "UPDATE connection_keys SET generation='f:999999'"],
            [appPool, "UPDATE connection_keys SET incarnation='f:999999'"],
            [appPool, "UPDATE connection_keys SET subject='other'"],
            [appPool, "SELECT secret_hash FROM connection_keys"],
            [appPool, "SELECT * FROM connection_keys"],
            [appPool, "DELETE FROM connection_keys"],
            [authPool, "SELECT id FROM connection_keys"],
            [
              authPool,
              `SELECT milton_guard.connection_key_status('a','b','c')`,
            ],
          ] as const)
            await assert.rejects(
              pool.query(statement),
              (e: { code?: string }) => e.code === "42501",
              statement,
            );
          // Without the native 007 function (a database restored from before it),
          // every key is refused as an outage (fail closed), with nothing stored.
          await authOwner.query(`DROP FUNCTION ${keyStatus}`);
          assert.equal(await keyStatusShape(), undefined);
          await assert.rejects(
            keyCheck(made.key),
            (e) => e instanceof StoreError,
          );
          await assert.rejects(
            createConnectionKey(appDb, keyUser, keyBinding, {
              name: "Fictional refused",
              scope: "read",
              expiry: 30,
            }),
            (e) => e instanceof StoreError,
          );
          // Restoring 007 drops the grants 012 makes and 013 narrows; they run
          // after it, as scripts/migrate.ts would.
          for (const file of [
            "007-connection-key-status",
            "012-voice-auth-grants",
            "013-voice-drop-key-status",
          ])
            await authOwner.query(
              readFileSync(
                new URL(`../apps/auth/migrations/${file}.up.sql`, sourceRoot),
                "utf8",
              ),
            );
          assert.deepEqual(await keyStatusShape(), keyStatusGrants);
          assert.equal((await keyCheck(made.key)).ok, true);
          await appPool.query("DELETE FROM users WHERE id=$1", [keyUser]);
          await authOwner.query(`DELETE FROM milton_auth."user" WHERE id=$1`, [
            nativeKeyUser.id,
          ]);
        }
        ctx.sessionSchemaMigrated = true;
      },
    },
    {
      name: "maintenance-job-pruning",
      description:
        "the maintenance job, as milton_auth_owner, removes every expired auth row past one batch until it catches up or its budget is spent, keeping rows inside the grace, and prunes usage rows past 90 days, skipping locked rows; no runtime may prune",
      run: async (ctx) => {
        const {
          owner,
          authOwner,
          authPool,
          appPool,
          mcpPool,
          sourceRoot,
          child,
          ownerEnv,
        } = ctx;
        // Usage retention through the real maintenance job and role: rows past 90
        // days go, newer ones stay. The prune skips a row an erasure has locked
        // instead of waiting on it, and no runtime may run it.
        const retainedUser = "m_00000000-0000-4000-8000-000000000001";
        await owner.query(
          "INSERT INTO usage_calls(user_id,at,tool) VALUES ($1,now()-interval '91 days','get_report'),($1,now()-interval '90 days 1 minute','list_reports'),($1,now()-interval '89 days','get_cover_sheet')",
          [retainedUser],
        );
        for (const pool of [authPool, appPool, mcpPool])
          await assert.rejects(
            pool.query("SELECT public.prune_usage_calls(1)"),
            (e) => (e as { code?: string }).code === "42501",
          );
        {
          const erasure = await owner.connect();
          try {
            await erasure.query("BEGIN");
            await erasure.query(
              "SELECT 1 FROM usage_calls WHERE tool='list_reports' FOR UPDATE",
            );
            const skipped = await Promise.race([
              authOwner.query("SELECT public.prune_usage_calls(10) AS removed"),
              new Promise<"waited">((resolve) =>
                setTimeout(() => resolve("waited"), 2000),
              ),
            ]);
            assert.notEqual(
              skipped,
              "waited",
              "prune never waits on a row lock",
            );
            assert.equal((skipped as pg.QueryResult).rows[0].removed, 1);
          } finally {
            await erasure.query("ROLLBACK");
            erasure.release();
          }
        }
        // Expired auth rows, more than one cleanup batch (64) in each rate table and
        // in verification, all go in one run; rows inside the day's grace, unexpired
        // rows and other tables' rows stay.
        const seedExpired = async (count: number) => {
          await authOwner.query(
            "INSERT INTO milton_guard.rate_bucket(key,started_at,hits) SELECT 'fictional-expired-'||n,now()-interval '25 hours',1 FROM generate_series(1,$1) n",
            [count],
          );
          await authOwner.query(
            `INSERT INTO milton_auth."rateLimit"(id,key,count,"lastRequest") SELECT 'fictional-expired-'||n,'fictional-expired-'||n,1,(extract(epoch from now()-interval '25 hours')*1000)::bigint FROM generate_series(1,$1) n`,
            [count],
          );
          await authOwner.query(
            `INSERT INTO milton_auth.verification(id,identifier,value,"expiresAt") SELECT 'fictional-expired-'||n,'fictional-maintenance','fictional',now()-interval '25 hours' FROM generate_series(1,$1) n`,
            [count],
          );
        };
        const expiredLeft = async () =>
          (
            await authOwner.query(
              `SELECT (SELECT count(*)::int FROM milton_guard.rate_bucket WHERE key LIKE 'fictional-expired-%') buckets,
          (SELECT count(*)::int FROM milton_auth."rateLimit" WHERE id LIKE 'fictional-expired-%') limits,
          (SELECT count(*)::int FROM milton_auth.verification WHERE id LIKE 'fictional-expired-%') codes`,
            )
          ).rows[0];
        // Every row the cleanup may not remove: inside the grace or unexpired in
        // the tables it cleans, and every user and live session.
        const notEligible = async () =>
          (
            await authOwner.query<{ k: string }>(
              `SELECT 'bucket:'||key k FROM milton_guard.rate_bucket WHERE started_at>=now()-interval '1 day'
         UNION ALL SELECT 'limit:'||id FROM milton_auth."rateLimit" WHERE "lastRequest">=extract(epoch from now()-interval '1 day')*1000
         UNION ALL SELECT 'code:'||id FROM milton_auth.verification WHERE "expiresAt">=now()-interval '1 day'
         UNION ALL SELECT 'session:'||id FROM milton_auth.session WHERE "expiresAt">=now()-interval '1 day'
         UNION ALL SELECT 'user:'||id FROM milton_auth."user" ORDER BY 1`,
            )
          ).rows.map((r) => r.k);
        const seeded = 150;
        await seedExpired(seeded);
        await authOwner.query(
          "INSERT INTO milton_guard.rate_bucket(key,started_at,hits) VALUES('fictional-grace',now()-interval '23 hours',1),('fictional-live',now(),1)",
        );
        await authOwner.query(
          `INSERT INTO milton_auth."rateLimit"(id,key,count,"lastRequest") VALUES('fictional-grace','fictional-grace',1,(extract(epoch from now()-interval '23 hours')*1000)::bigint),('fictional-live','fictional-live',1,(extract(epoch from now())*1000)::bigint)`,
        );
        await authOwner.query(
          `INSERT INTO milton_auth.verification(id,identifier,value,"expiresAt") VALUES('fictional-grace','fictional-maintenance','fictional',now()-interval '23 hours'),('fictional-live','fictional-maintenance','fictional',now()+interval '1 hour')`,
        );
        const keptBefore = await notEligible();
        for (const k of ["bucket", "limit", "code"])
          for (const id of ["fictional-grace", "fictional-live"])
            assert(keptBefore.includes(`${k}:${id}`));
        const maintained = child(
          [
            new URL("../apps/auth/scripts/maintain.ts", sourceRoot).pathname,
            "--apply",
          ],
          ownerEnv,
        );
        assert.deepEqual(
          await expiredLeft(),
          { buckets: 0, limits: 0, codes: 0 },
          "one maintenance run removes every expired row, past one batch",
        );
        assert.deepEqual(await notEligible(), keptBefore);
        const runLine = JSON.parse(
          maintained.stdout
            .split("\n")
            .find((line) => line.includes('"auth_expiry_cleanup"'))!,
        );
        assert.equal(runLine.budget_exhausted, false);
        assert(
          runLine.removed >= 3 * seeded,
          "the run reports what it removed",
        );
        assert(runLine.passes >= Math.ceil(seeded / CLEANUP_BATCH) + 1);
        assert(Number.isInteger(runLine.elapsed_ms));
        // A spent budget stops after the pass in flight and says so; the rest is
        // left for the next run.
        await seedExpired(seeded);
        {
          const ownerClient = await authOwner.connect();
          try {
            const cut = await cleanupExpired(
              (text, values) => ownerClient.query(text, values),
              0,
            );
            assert.equal(cut.passes, 1);
            assert.equal(cut.budget_exhausted, true);
            assert(cut.removed >= 3 * CLEANUP_BATCH);
            // While another run holds the cleanup's lock, a run stops at once and
            // says it overlapped, not that it caught up; the rows stay for the
            // holder (counted below).
            const holder = await authOwner.connect();
            try {
              await holder.query("BEGIN");
              await holder.query(
                "SELECT pg_advisory_xact_lock(hashtext('milton_auth_expiry'))",
              );
              const overlapped = await cleanupExpired((text, values) =>
                ownerClient.query(text, values),
              );
              assert.deepEqual(
                { ...overlapped, elapsed_ms: 0 },
                {
                  removed: 0,
                  passes: 1,
                  elapsed_ms: 0,
                  budget_exhausted: false,
                  overlapped: true,
                },
              );
            } finally {
              await holder.query("ROLLBACK");
              holder.release();
            }
          } finally {
            ownerClient.release();
          }
        }
        assert.deepEqual(await expiredLeft(), {
          buckets: seeded - CLEANUP_BATCH,
          limits: seeded - CLEANUP_BATCH,
          codes: seeded - CLEANUP_BATCH,
        });
        await authOwner.query(
          "DELETE FROM milton_guard.rate_bucket WHERE key LIKE 'fictional-%'",
        );
        await authOwner.query(
          `DELETE FROM milton_auth."rateLimit" WHERE id LIKE 'fictional-%'`,
        );
        await authOwner.query(
          "DELETE FROM milton_auth.verification WHERE identifier='fictional-maintenance'",
        );
        assert.deepEqual(
          (await owner.query("SELECT tool FROM usage_calls ORDER BY at")).rows,
          [{ tool: "get_cover_sheet" }],
        );
        await owner.query("DELETE FROM usage_calls");
      },
    },
    {
      name: "native-tls-owner-cli",
      description:
        "native default and owner CLI pools use verified TLS with omitted mode; unsafe/duplicate options and untrusted CA refuse",
      run: async (ctx) => {
        const {
          owner,
          authOwner,
          root,
          sourceRoot,
          nativeConfig,
          omitted,
          child,
          ownerEnv,
          keyStatus,
          keyStatusShape,
          keyStatusGrants,
        } = ctx;
        // TLS regression uses production defaults, never the injected fixture pool.
        const defaults = createProvider({
          ...nativeConfig,
          AUTH_DATABASE_URL: omitted.href,
        });
        try {
          await assert.rejects(
            defaults.pool.query("SELECT 1"),
            (error) =>
              [
                "DEPTH_ZERO_SELF_SIGNED_CERT",
                "SELF_SIGNED_CERT_IN_CHAIN",
              ].includes(String((error as { code?: string }).code)),
            "native default pool must negotiate TLS and reject an untrusted CA when mode is omitted",
          );
        } finally {
          await defaults.pool.end();
        }
        for (const query of [
          "sslmode=disable",
          "sslmode=prefer",
          "sslmode=verify-ca",
          "sslmode=no-verify",
          "ssl=false",
          "ssl=true",
          "uselibpqcompat=true",
          "sslmode=verify-full&sslmode=disable",
          "sslmode=require&sslrootcert=a&sslrootcert=b",
          "SSLMODE=disable",
          "sslcert=a",
          "options=a&options=b",
        ])
          assert.throws(
            () =>
              createProvider({
                ...nativeConfig,
                AUTH_DATABASE_URL: omitted.href + "?" + query,
              }),
            /verified_auth_database_tls_required/,
          );
        child([
          "--input-type=module",
          "-e",
          `import assert from 'node:assert/strict'; import { createProvider } from ${JSON.stringify(new URL("../apps/auth/src/provider.ts", sourceRoot).href)}; import { readConfig } from ${JSON.stringify(new URL("../apps/auth/src/config.ts", sourceRoot).href)}; const service=createProvider(readConfig(process.env)); try { const r=await service.pool.query('select ssl from pg_stat_ssl where pid=pg_backend_pid()'); assert.equal(r.rows[0].ssl,true); } finally { await service.pool.end(); }`,
        ]);
        // A ledger from before native 007: the owner CLI applies only 007, and
        // 012 and 013, which grant the voice login on the restored function
        // and take the key check back.
        await authOwner.query(
          `DROP FUNCTION ${keyStatus}; create table milton_credential.migration_ledger(name text primary key)`,
        );
        for (const name of AUTH_MIGRATIONS.filter(
          (n) =>
            n !== "007-connection-key-status" &&
            n !== "012-voice-auth-grants" &&
            n !== "013-voice-drop-key-status",
        ))
          await authOwner.query(
            "insert into milton_credential.migration_ledger values($1)",
            [name],
          );
        child(
          [
            new URL("../apps/auth/scripts/migrate.ts", sourceRoot).pathname,
            "up",
            "--apply",
          ],
          ownerEnv,
        );
        const ledger = async () =>
          (
            await owner.query<{ name: string }>(
              "SELECT name FROM milton_credential.migration_ledger ORDER BY name",
            )
          ).rows.map((r) => r.name);
        assert.deepEqual(await keyStatusShape(), keyStatusGrants);
        assert.deepEqual(await ledger(), AUTH_MIGRATIONS);
        // Provision writes only into a private (0700) owner output directory.
        const ownerOutput = join(root, "owner-output");
        mkdirSync(ownerOutput, { mode: 0o700 });
        const provisionOutput = join(
          ownerOutput,
          "fictional-fixed-client.json",
        );
        child(
          [
            new URL("../apps/auth/scripts/provision.ts", sourceRoot).pathname,
            "--apply",
            provisionOutput,
          ],
          { ...ownerEnv, MILTON_OWNER_OUTPUT_DIR: ownerOutput },
        );
        const fixed = JSON.parse(readFileSync(provisionOutput, "utf8")) as {
          AUTH_APP_CLIENT_ID: string;
          AUTH_APP_CLIENT_SECRET: string;
        };
        ctx.fixed = fixed;
        nativeConfig.AUTH_APP_CLIENT_ID = fixed.AUTH_APP_CLIENT_ID;
      },
    },
  ];
