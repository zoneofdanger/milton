import { expect, test } from "bun:test";
import { localStore, pglite, storeDatabase } from "./local-store";
import { fixtureStore, memoSave, seedUsers } from "./store-fixtures";
import { migrationUrl, resultLine } from "../scripts/migrate";
import { Client } from "pg";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import * as schema from "../src/store/schema";
import {
  pruneUsage,
  USAGE_PRUNE_BATCH,
  USAGE_PRUNE_BATCHES,
  USAGE_PRUNE_LOCK_TIMEOUT,
  USAGE_PRUNE_STATEMENT_TIMEOUT,
} from "../../apps/auth/scripts/prune-usage";
import { AUTH_MIGRATIONS } from "../../apps/auth/scripts/migrations";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRequestRules } from "./request-rules";

// An approved sample in the pre-memo tables, as plain SQL.
async function seedSample(
  pg: PGlite,
  userId: string,
  id: string,
  report: string,
  kindId: string,
  context: Record<string, unknown>,
  body: string,
) {
  await pg.query(
    "INSERT INTO samples(user_id,id,client_json) VALUES ($1,$2,'{}')",
    [userId, id],
  );
  await pg.query(
    `INSERT INTO sample_versions(user_id,sample_id,version,report,kind_id,context,body,actor_json,request_id)
    VALUES ($1,$2,1,$3,$4,$5::jsonb,$6,'{}',$7)`,
    [
      userId,
      id,
      report,
      kindId,
      JSON.stringify(context),
      body,
      crypto.randomUUID(),
    ],
  );
}

// Pre-0018 retired tables (cover_sheets, tweaks, tweak_citations), seeded as
// plain SQL for historical 0012/0015/0018 migration rehearsals.
async function seedLegacy(
  pg: PGlite,
  userId: string,
  legacy: { cover?: string[]; notes?: string[]; citedBy?: string },
) {
  for (const [i, text] of (legacy.cover ?? []).entries())
    await pg.query(
      `INSERT INTO cover_sheets(user_id,version,text,actor_json) VALUES ($1,$2,$3,'{"kind":"ai","issuer":"fixture","client_id":"fixture"}')`,
      [userId, i + 1, text],
    );
  const ids: string[] = [];
  for (const text of legacy.notes ?? []) {
    const id = crypto.randomUUID();
    ids.push(id);
    await pg.query(
      `INSERT INTO tweaks(user_id,id,text,norm,client_json) VALUES ($1,$2,$3,lower($3),'{"issuer":"fixture","client_id":"fixture"}')`,
      [userId, id, text],
    );
    if (legacy.citedBy)
      await pg.query(
        "INSERT INTO tweak_citations(user_id,memo_id,tweak_id) VALUES ($1,$2,$3)",
        [userId, legacy.citedBy, id],
      );
  }
  return ids;
}

// The current memo code names 0015's table and columns. A test that saves
// with it on an older schema adds them for its saves and drops them after,
// so the schema it then migrates is that older one again.
const memoEvidenceSql = () =>
  Bun.file(
    new URL("../drizzle/0015_memo_evidence.sql", import.meta.url),
  ).text();
const addMemoEvidence = async (pg: PGlite) =>
  pg.exec(`BEGIN; ${await memoEvidenceSql()}; COMMIT;`);
const dropMemoEvidence = (pg: PGlite) =>
  pg.exec(
    "DROP TABLE memo_changes; ALTER TABLE memos DROP COLUMN request, DROP COLUMN changes_state; ALTER TABLE tweaks DROP COLUMN text_changed_at",
  );

const publicTables = async (pg: PGlite) =>
  (
    await pg.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
    )
  ).rows.map((row) => row.tablename);

// The public schema's shape, for migration tests. Columns sort by name: a drop
// and re-add moves a column, not its definition.
const schemaCatalog = async (pg: PGlite) => {
  const rows = async (statement: string) =>
    (await pg.query<Record<string, unknown>>(statement)).rows;
  return {
    tables: await publicTables(pg),
    columns: await rows(
      `SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default,generation_expression FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,column_name`,
    ),
    constraints: await rows(
      "SELECT conrelid::regclass::text AS tbl,conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY tbl,conname",
    ),
    indexes: await rows(
      "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY indexname",
    ),
    triggers: await rows(
      "SELECT tgname,pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname",
    ),
    functions: await rows(
      "SELECT proname,pg_get_functiondef(oid) AS definition FROM pg_proc WHERE pronamespace='public'::regnamespace AND (proname LIKE 'milton_%' OR proname LIKE 'guard_%') ORDER BY proname",
    ),
    extensions: await rows(
      "SELECT extname FROM pg_extension WHERE extname<>'plpgsql' ORDER BY extname",
    ),
  };
};

// The 0005, 0006, 0007, 0013, 0014 and 0016 tests get 30 s. Loading dumps
// (below) cut their worst case from 4.9 s to 2.0 s with eight copies of their
// files at once, but with sixteen copies on twelve cores (load 25 to 46) they
// still took up to 9.3 s; 30 s is about three times that.
//
// A database of the test's own with the migrations through `number` (as
// "0005") applied. Each install is migrated once per file, one step on from
// the nearest earlier one, as production reached it, and kept as a dump: a
// test loads its copy in about 0.07 s where installing from zero took about
// 0.4 s idle and, twice per test, up to 10.6 s with eight suites at once.
const installs = new Map<number, Promise<Blob | File>>();
const installed = async (number: string) => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const journal = await Bun.file(join(folder, "meta/_journal.json")).json();
  const count =
    (journal.entries as { tag: string }[]).findIndex((e) =>
      e.tag.startsWith(`${number}_`),
    ) + 1;
  if (count === 0) throw new Error(`No migration ${number}`);
  let dump = installs.get(count);
  if (!dump) {
    const from = installs.get(
      Math.max(0, ...[...installs.keys()].filter((k) => k < count)),
    );
    dump = (async () => {
      const pg = from
        ? await pglite({ loadDataDir: await from })
        : await pglite();
      const scratch = await mkdtemp(join(tmpdir(), `milton-${number}-`));
      try {
        await cp(folder, scratch, { recursive: true });
        await writeFile(
          join(scratch, "meta/_journal.json"),
          JSON.stringify({
            ...journal,
            entries: journal.entries.slice(0, count),
          }),
        );
        await migrate(drizzle(pg), { migrationsFolder: scratch });
        return await pg.dumpDataDir("none");
      } finally {
        await pg.close();
        await rm(scratch, { recursive: true, force: true });
      }
    })();
    installs.set(count, dump);
  }
  return pglite({ loadDataDir: await dump });
};

test("a release passes the owner URL in its own variable, checked, and an empty one is refused", async () => {
  const url = "postgresql://owner:fixture@db.example.invalid/milton";
  expect(await migrationUrl({ MILTON_OWNER_DATABASE_URL: url })).toBe(url);
  const withOptions =
    "postgresql://owner:fixture@db.example.invalid/milton?options=-c%20role=neondb_owner";
  expect(await migrationUrl({ MILTON_OWNER_DATABASE_URL: withOptions })).toBe(
    withOptions,
  );
  for (const bad of [
    "",
    "postgresql://owner:fixture@db.example.invalid/other",
    "postgresql://owner:fixture@db.example.invalid/milton?ssl=false",
    "postgresql://owner:fixture@db.example.invalid/milton?sslmode=verify-ca",
    "postgresql://owner:fixture@db.example.invalid/milton?sslmode=require&sslmode=disable",
    "postgresql://owner:fixture@db.example.invalid/milton?sslmode=require&uselibpqcompat=true",
    "postgresql://owner:fixture@db.example.invalid/milton?options=a&options=b",
  ]) {
    const refused = migrationUrl({ MILTON_OWNER_DATABASE_URL: bad });
    await expect(refused).rejects.toMatchObject({ code: "configuration" });
    expect(String(await refused.catch((error) => error.message))).not.toContain(
      "fixture",
    );
  }
});

test("db:migrate refuses an argument it does not define before any connection", () => {
  // The URL names a closed loopback port: had the script connected first, it
  // would fail there with exit 1 instead.
  const run = Bun.spawnSync(
    [
      "bun",
      "--no-env-file",
      new URL("../scripts/migrate.ts", import.meta.url).pathname,
      "--dry-run",
    ],
    {
      env: {
        PATH: process.env.PATH,
        MILTON_OWNER_DATABASE_URL:
          "postgresql://owner:fixture@127.0.0.1:9/milton",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect([run.exitCode, run.stdout.toString(), run.stderr.toString()]).toEqual([
    2,
    "",
    "Usage: bun run --cwd server db:migrate [--app-auth] (it applies; there is no dry run)\n",
  ]);
});

test("db:migrate's result line names only the host and port dialed and the database", () => {
  // A password holding @:/?#, and a decoy host and port that the host= and
  // port= parameters override: the driver dials 127.0.0.1:5433.
  const client = new Client({
    connectionString:
      "postgresql://owner:p%40ss%3A%2F%3F%23word@decoy.invalid:1111/milton?host=127.0.0.1&port=5433&sslmode=verify-full",
  });
  expect([
    resultLine(client, "milton", "MILTON_OWNER_DATABASE_URL", 18),
    resultLine(client, "milton", "MILTON_OWNER_DATABASE_URL", undefined),
  ]).toEqual([
    "PASS: milton schema and Drizzle migration journal are current. Database milton on 127.0.0.1:5433 (from MILTON_OWNER_DATABASE_URL); the journal holds 18 entries.",
    "APPLIED: the migrations committed, but the journal could not be read afterwards, so nothing was checked. Database milton on 127.0.0.1:5433 (from MILTON_OWNER_DATABASE_URL). Read it yourself: SELECT count(*) FROM drizzle.__drizzle_migrations;",
  ]);
});

test("the fresh baseline installs once and refuses populated pre-baseline databases atomically", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const pg = await pglite();
  try {
    const journal = (await Bun.file(folder + "meta/_journal.json").json()) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const baseline = journal.entries[0]!;
    expect(baseline).toMatchObject({
      idx: 0,
      tag: "0000_baseline",
      when: 1793815543500,
    });
    expect(
      journal.entries.filter((entry) => entry.tag.endsWith("_baseline")),
    ).toHaveLength(1);
    await migrate(drizzle(pg), { migrationsFolder: folder });
    expect(
      (await pg.query("SELECT * FROM drizzle.__drizzle_migrations")).rows,
    ).toHaveLength(journal.entries.length);
    await pg.exec(
      "DELETE FROM drizzle.__drizzle_migrations; INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('pre-baseline',1793779058436); INSERT INTO users(id) VALUES ('kept')",
    );
    const before = await schemaCatalog(pg);
    await expect(
      migrate(drizzle(pg), { migrationsFolder: folder }),
    ).rejects.toMatchObject({
      cause: { message: "baseline_requires_empty_database" },
    });
    expect(await schemaCatalog(pg)).toEqual(before);
    expect((await pg.query("SELECT id FROM users")).rows).toEqual([
      { id: "kept" },
    ]);
    expect(
      (
        await pg.query(
          "SELECT hash,created_at FROM drizzle.__drizzle_migrations",
        )
      ).rows,
    ).toEqual([{ hash: "pre-baseline", created_at: 1793779058436 }]);
    await pg.exec("DELETE FROM drizzle.__drizzle_migrations");
    await expect(
      migrate(drizzle(pg), { migrationsFolder: folder }),
    ).rejects.toMatchObject({
      cause: { message: "baseline_requires_empty_database" },
    });
    expect(await schemaCatalog(pg)).toEqual(before);
  } finally {
    await pg.close();
  }
});

test("schema declarations generate the same surviving tables, constraints and indexes as the baseline", async () => {
  const local = await localStore();
  const generated = await pglite();
  try {
    const statements = await generateMigration(
      generateDrizzleJson({}),
      generateDrizzleJson(schema),
    );
    // Drizzle declares no extension; 0020 creates the one its index uses.
    await generated.exec(
      ["CREATE EXTENSION btree_gin;", ...statements].join("\n"),
    );
    const actual = await schemaCatalog(local.pg),
      expected = await schemaCatalog(generated);
    for (const key of ["tables", "columns", "constraints", "indexes"] as const)
      expect(actual[key]).toEqual(expected[key]);
  } finally {
    await generated.close();
    await local.dispose();
  }
});

test("the runtime has only current grants, its guards hold, and later tables inherit limited privileges", async () => {
  const local = await localStore();
  const pg = local.pg;
  try {
    const roles = async (db: PGlite) =>
      (
        await db.query(
          "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname LIKE 'milton_%' ORDER BY rolname",
        )
      ).rows;
    // What the role may do: object privileges in public and drizzle, the
    // schema and database grants, and default privileges for later objects.
    const grants = async (db: PGlite) => ({
      objects: (
        await db.query(
          `SELECT c.relname,c.relkind::text,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
           FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
           WHERE a.grantee='milton_runtime'::regrole AND c.relnamespace IN ('public'::regnamespace,'drizzle'::regnamespace)
           GROUP BY 1,2 ORDER BY 1`,
        )
      ).rows,
      columns: (
        await db.query(
          `SELECT c.relname,t.attname,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
           FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid CROSS JOIN LATERAL aclexplode(t.attacl) a
           WHERE a.grantee='milton_runtime'::regrole AND c.relnamespace IN ('public'::regnamespace,'drizzle'::regnamespace)
           GROUP BY 1,2 ORDER BY 1,2`,
        )
      ).rows,
      schemas: (
        await db.query(
          `SELECT nspname,has_schema_privilege('milton_runtime',oid,'USAGE') AS usage,has_schema_privilege('milton_runtime',oid,'CREATE') AS create
           FROM pg_namespace WHERE nspname IN ('public','drizzle') ORDER BY 1`,
        )
      ).rows,
      connect: (
        await db.query(
          "SELECT has_database_privilege('milton_runtime',current_database(),'CONNECT') AS connect",
        )
      ).rows,
      defaults: (
        await db.query(
          `SELECT d.defaclobjtype::text AS kind,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
           FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
           WHERE a.grantee='milton_runtime'::regrole AND d.defaclnamespace='public'::regnamespace
           GROUP BY 1 ORDER BY 1`,
        )
      ).rows,
    });
    // What the runtime and the triggers it fires run on each table. DELETE
    // only where the runtime deletes; store_config is read-only.
    const used: Record<string, string> = {
      connection_keys: "",
      identities: "INSERT,SELECT",
      memo_changes: "",
      memo_kinds: "",
      memo_settings: "",
      memos: "",
      save_requests: "INSERT,SELECT,UPDATE",
      store_config: "SELECT",
      stripe_events: "INSERT,SELECT,UPDATE",
      trial_accounts: "INSERT,SELECT,UPDATE",
      usage_calls: "",
      users: "DELETE,INSERT,SELECT,UPDATE",
      // 0019 revokes the legacy group's default grants on every voice table.
      voice_accounts: "",
      voice_chunks: "",
      voice_reaper: "",
      voice_recordings: "",
      voice_segments: "",
      voice_speakers: "",
      voice_summaries: "",
      voice_usage_periods: "",
      voice_usage_reservations: "",
    };
    expect(await roles(pg)).toEqual([
      {
        rolname: "milton_guide_worker",
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      },
      {
        rolname: "milton_runtime",
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      },
    ]);
    const granted = await grants(pg);
    // Every application table is listed; no sequence; nothing in drizzle; no
    // CREATE anywhere.
    expect(Object.keys(used)).toEqual(await publicTables(pg));
    expect(granted.objects).toEqual(
      Object.entries(used)
        .filter(([, privileges]) => privileges)
        .map(([relname, privileges]) => ({
          relname,
          relkind: "r",
          privileges,
        })),
    );
    expect(granted.columns).toEqual([]);
    expect(granted.schemas).toEqual([
      { nspname: "drizzle", usage: false, create: false },
      { nspname: "public", usage: true, create: false },
    ]);
    expect(granted.connect).toEqual([{ connect: true }]);
    expect(granted.defaults).toEqual([
      { kind: "S", privileges: "USAGE" },
      { kind: "r", privileges: "INSERT,SELECT,UPDATE" },
    ]);
    await seedUsers(pg, "runtime");
    // A login role in the group, as milton_app is in Neon. Membership
    // inherits: the session needs no SET ROLE milton_runtime. PGlite's session
    // user is a superuser, so SET ROLE stands in for logging in; what is checked
    // here is the current role's privileges, not the login itself.
    await pg.exec(
      "CREATE ROLE milton_app_fixture LOGIN IN ROLE milton_runtime; SET ROLE milton_app_fixture",
    );
    try {
      expect((await pg.query("SELECT current_user AS role")).rows).toEqual([
        { role: "milton_app_fixture" },
      ]);
      // The legacy group still writes save receipts through their guard; it
      // reaches no memo table (see 0012).
      await pg.query(
        "INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('runtime',$1,repeat('a',64),'{\"status\":\"saved\"}')",
        [crypto.randomUUID()],
      );
      // Owner-only statements are refused.
      for (const statement of [
        "ALTER TABLE save_requests DISABLE TRIGGER save_request_guard",
        "ALTER TABLE save_requests DISABLE TRIGGER ALL",
        "ALTER TABLE users DROP COLUMN status",
        "DROP TABLE save_requests",
        "DROP FUNCTION milton_save_request_guard()",
        "TRUNCATE save_requests",
        "CREATE TABLE public.runtime_made (id int)",
        "SELECT * FROM drizzle.__drizzle_migrations",
        "SET session_replication_role = replica",
        "GRANT milton_runtime TO milton_app_fixture",
        // Deletes and updates no trigger guards, outside the runtime's grants.
        "DELETE FROM save_requests",
        "DELETE FROM usage_calls",
        "DELETE FROM trial_accounts",
        "DELETE FROM identities",
        "UPDATE identities SET user_id=user_id",
        "UPDATE store_config SET trials_enabled=true",
        "SELECT * FROM usage_calls",
      ])
        await expect(pg.query(statement)).rejects.toThrow(
          /must be owner|permission denied/,
        );
      // A receipt never changes, for the runtime or the owner.
      const edit =
        "UPDATE save_requests SET result_json='{\"status\":\"failed\"}' WHERE user_id='runtime'";
      await expect(pg.query(edit)).rejects.toThrow("save_receipt_is_immutable");
      await pg.exec("RESET ROLE");
      await expect(pg.query(edit)).rejects.toThrow("save_receipt_is_immutable");
      expect(
        (
          await pg.query(
            "SELECT result_json->>'status' AS status FROM save_requests WHERE user_id='runtime'",
          )
        ).rows,
      ).toEqual([{ status: "saved" }]);
      // A table a later migration creates gets SELECT, INSERT and UPDATE by
      // default; DELETE only if that migration grants it.
      await pg.exec(
        "CREATE TABLE later_table (id int); SET ROLE milton_app_fixture; INSERT INTO later_table VALUES (1); UPDATE later_table SET id=2",
      );
      await expect(pg.query("DELETE FROM later_table")).rejects.toThrow(
        "permission denied",
      );
      await pg.exec("RESET ROLE; DROP TABLE later_table");
    } finally {
      await pg.exec("RESET ROLE");
    }
  } finally {
    await local.dispose();
  }
});

test("0005 drops the unread deleted_identities table", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0005-"));
  const pg = await installed("0004");
  // A fresh install through 0005, so later migrations leave this test alone.
  const current = await installed("0005");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (idx: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((e: { idx: number }) => e.idx <= idx),
        }),
      );
    await seedUsers(pg, "kept");
    await pg.exec(
      `INSERT INTO deleted_identities(identity_hash) VALUES ('${"a".repeat(64)}')`,
    );
    await through(5);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    expect(after.tables).not.toContain("deleted_identities");
    expect((await pg.query("SELECT id FROM users")).rows).toEqual([
      { id: "kept" },
    ]);
  } finally {
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("0006 drops payload_bytes and source_hash's NOT NULL", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0006-"));
  const pg = await installed("0005");
  // A fresh install through 0006, so later migrations leave this test alone.
  const current = await installed("0006");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (idx: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((e: { idx: number }) => e.idx <= idx),
        }),
      );
    // A receipt as every recorded revision writes it.
    await seedUsers(pg, "kept");
    await pg.query(
      "INSERT INTO save_requests(user_id,request_id,input_hash,source_hash,result_json) VALUES ('kept',$1,repeat('a',64),repeat('b',64),'{\"status\":\"saved\"}')",
      [crypto.randomUUID()],
    );
    await through(6);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    expect(
      after.columns.filter((c) => c.column_name === "payload_bytes"),
    ).toEqual([]);
    expect(
      after.columns.find(
        (c) =>
          c.table_name === "save_requests" && c.column_name === "source_hash",
      ),
    ).toMatchObject({ is_nullable: "YES" });
    // A receipt without source_hash, as code from this release writes it.
    await pg.query(
      "INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('kept',$1,repeat('a',64),'{\"status\":\"saved\"}')",
      [crypto.randomUUID()],
    );
    expect(
      (await pg.query("SELECT count(*)::int AS n FROM save_requests")).rows,
    ).toEqual([{ n: 2 }]);
  } finally {
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("0007 adds an empty usage_calls table the legacy group cannot reach and moves the writer guards to FOR NO KEY UPDATE", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0007-"));
  const pg = await installed("0006");
  // A fresh install through 0007, so later migrations leave this test alone.
  const current = await installed("0007");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (idx: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((e: { idx: number }) => e.idx <= idx),
        }),
      );
    const before = await schemaCatalog(pg);
    const fns = async () =>
      (
        await pg.query(
          "SELECT proname,proowner::regrole::text AS owner,proacl::text AS acl,prosecdef,proconfig::text AS config FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'milton_%' ORDER BY proname",
        )
      ).rows;
    const fnsBefore = await fns();
    await seedUsers(pg, "kept");
    await pg.exec(
      "INSERT INTO usage_daily(user_id,day_utc,tool_calls) VALUES ('kept','2026-11-07',3)",
    );
    await through(7);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    expect(
      (
        await pg.query(
          "SELECT count(*)::int AS n,has_table_privilege('milton_runtime','public.usage_calls','SELECT,INSERT,UPDATE,DELETE') AS reachable FROM usage_calls",
        )
      ).rows,
    ).toEqual([{ n: 0, reachable: false }]);
    // Each guard changed only its account lock; owner, privileges, security
    // and settings are as they were.
    const guards = before.functions as {
      proname: string;
      definition: string;
    }[];
    const lock = "status='active' FOR UPDATE;";
    const moved = guards.filter((g) => g.definition.includes(lock));
    expect(moved.map((g) => g.proname)).toEqual([
      "milton_accepted_change_guard",
      "milton_card_guard",
      "milton_card_version_guard",
      "milton_sample_guard",
      "milton_sample_kind_guard",
      "milton_sample_version_guard",
    ]);
    expect((after.functions as typeof guards).map((g) => g.definition)).toEqual(
      guards.map((g) =>
        g.definition.replace(lock, "status='active' FOR NO KEY UPDATE;"),
      ),
    );
    expect(
      (after.functions as typeof guards).some((g) =>
        / FOR (UPDATE|SHARE)\b/.test(g.definition),
      ),
    ).toBe(false);
    expect(await fns()).toEqual(fnsBefore);
    expect(
      (await pg.query("SELECT user_id,tool_calls FROM usage_daily")).rows,
    ).toEqual([{ user_id: "kept", tool_calls: 3 }]);
  } finally {
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("0008 drops usage_daily and the stored daily_calls; the maintenance job deletes usage rows past 90 days in bounded batches", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0008-"));
  const pg = await pglite();
  // A fresh install through 0008, so later migrations leave this test alone.
  const current = await pglite();
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (idx: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((e: { idx: number }) => e.idx <= idx),
        }),
      );
    await through(7);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    // Production's shape before 0008: a usage_daily row, the stored
    // daily_calls key and usage rows on both sides of 90 days.
    await seedUsers(pg, "kept", "other");
    await pg.exec(
      "INSERT INTO usage_daily(user_id,day_utc,tool_calls) VALUES ('kept','2026-11-07',3)",
    );
    const limits = async () =>
      (await pg.query<{ l: unknown }>("SELECT limits_json l FROM store_config"))
        .rows;
    expect(await limits()).toEqual([
      {
        l: {
          body_bytes: 131072,
          description_bytes: 500,
          reason_bytes: 500,
          report_body_bytes: 262144,
          daily_calls: 10000,
        },
      },
    ]);
    const old = 20005;
    await pg.query(
      `INSERT INTO usage_calls(user_id,at,tool)
       SELECT CASE WHEN n%2=0 THEN 'kept' ELSE 'other' END,now()-interval '91 days'-n*interval '1 second','get_report'
       FROM generate_series(1,$1) n`,
      [old],
    );
    await pg.exec(
      "INSERT INTO usage_calls(user_id,at,tool) VALUES ('kept',now()-interval '89 days','get_cover_sheet'),('other',now(),'create_memo')",
    );
    await through(8);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    await migrate(drizzle(current), { migrationsFolder: scratch });
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    expect(after.tables).not.toContain("usage_daily");
    expect(await limits()).toEqual([
      {
        l: {
          body_bytes: 131072,
          description_bytes: 500,
          reason_bytes: 500,
          report_body_bytes: 262144,
        },
      },
    ]);
    expect(
      (await current.query("SELECT limits_json l FROM store_config")).rows,
    ).toEqual(await limits());
    expect(
      (await pg.query("SELECT count(*)::int n FROM usage_calls")).rows,
    ).toEqual([{ n: old + 2 }]);
    // The owner grant file, twice: rerunning converges. Only the
    // maintenance job's role may run the prune, and nothing else on the table.
    await pg.exec(
      "CREATE ROLE milton_auth_owner NOLOGIN NOINHERIT; CREATE ROLE milton_app_runtime NOLOGIN NOINHERIT; CREATE ROLE milton_mcp_runtime NOLOGIN NOINHERIT",
    );
    const grantFile = await Bun.file(
      new URL("../migrations/010-usage-retention-roles.sql", import.meta.url),
    ).text();
    await pg.exec(grantFile);
    await pg.exec(grantFile);
    const prune = "public.prune_usage_calls(integer)";
    expect(
      (
        await pg.query(
          `SELECT r.rolname,has_function_privilege(r.rolname,'${prune}','EXECUTE') AS run FROM pg_roles r WHERE r.rolname IN ('milton_auth_owner','milton_app_runtime','milton_mcp_runtime','milton_runtime','milton_guide_worker') ORDER BY 1`,
        )
      ).rows,
    ).toEqual([
      { rolname: "milton_app_runtime", run: false },
      { rolname: "milton_auth_owner", run: true },
      { rolname: "milton_guide_worker", run: false },
      { rolname: "milton_mcp_runtime", run: false },
      { rolname: "milton_runtime", run: false },
    ]);
    expect(
      (
        await pg.query(
          `SELECT prosecdef,proconfig::text config FROM pg_proc WHERE oid='${prune}'::regprocedure`,
        )
      ).rows,
    ).toEqual([
      { prosecdef: true, config: '{"search_path=pg_catalog, pg_temp"}' },
    ]);
    await pg.exec("SET ROLE milton_mcp_runtime");
    await expect(
      pg.query("SELECT public.prune_usage_calls(1)"),
    ).rejects.toThrow("permission denied");
    await pg.exec("RESET ROLE; SET ROLE milton_auth_owner");
    for (const statement of [
      "SELECT * FROM usage_calls",
      "DELETE FROM usage_calls",
    ])
      await expect(pg.query(statement)).rejects.toThrow("permission denied");
    for (const batch of [0, -1, 10001])
      await expect(
        pg.query("SELECT public.prune_usage_calls($1)", [batch]),
      ).rejects.toThrow("usage_prune_batch_invalid");
    // The maintenance job's prune, as its role: one run stops at its bound,
    // the next finishes; rows from the last 90 days stay.
    // Each batch's server-side limits, read inside its transaction right
    // before its delete.
    const seen: Record<string, unknown>[] = [];
    const run = () =>
      pruneUsage(async (text, values) => {
        const result = await pg.query<Record<string, unknown>>(text, values);
        if (text.startsWith("select public.prune_usage_calls"))
          seen.push(
            (
              await pg.query<Record<string, unknown>>(
                "SELECT current_setting('statement_timeout') s,current_setting('lock_timeout') l",
              )
            ).rows[0]!,
          );
        return result;
      });
    // A connection that drops the settings (as Neon drops connect-time ones)
    // refuses before deleting anything.
    await expect(
      pruneUsage((text, values) =>
        pg.query<Record<string, unknown>>(
          text.startsWith("set local") ? "SELECT 1" : text,
          text.startsWith("set local") ? [] : values,
        ),
      ),
    ).rejects.toMatchObject({
      message: "usage_prune_timeouts_unset",
      code: "PRUNE_TIMEOUTS_UNSET",
    });
    expect(await run()).toBe(USAGE_PRUNE_BATCH * USAGE_PRUNE_BATCHES);
    expect(seen).toEqual(
      Array.from({ length: USAGE_PRUNE_BATCHES }, () => ({
        s: USAGE_PRUNE_STATEMENT_TIMEOUT,
        l: USAGE_PRUNE_LOCK_TIMEOUT,
      })),
    );
    // Session settings are untouched between batches.
    expect(
      (await pg.query("SELECT current_setting('lock_timeout') l")).rows,
    ).toEqual([{ l: "0" }]);
    expect(await run()).toBe(old - USAGE_PRUNE_BATCH * USAGE_PRUNE_BATCHES);
    expect(await run()).toBe(0);
    await pg.exec("RESET ROLE");
    expect(
      (await pg.query("SELECT user_id,tool FROM usage_calls ORDER BY at")).rows,
    ).toEqual([
      { user_id: "kept", tool: "get_cover_sheet" },
      { user_id: "other", tool: "create_memo" },
    ]);
  } finally {
    await pg.exec("RESET ROLE").catch(() => {});
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 60000);

test("no request path deletes usage rows: only the maintenance job's prune does", async () => {
  // Request-serving code (server/src, apps/auth/src) never deletes from
  // usage_calls and never calls the prune; account erasure removes rows only
  // through the foreign key's cascade.
  const roots = ["../src/", "../../apps/auth/src/"].map(
    (path) => new URL(path, import.meta.url).pathname,
  );
  const deletes =
    /\bDELETE\s+FROM\s+(?:ONLY\s+)?(?:"?public"?\.)?"?usage_calls\b|prune_usage_calls|prune-usage/i;
  const offenders: string[] = [];
  let scanned = 0;
  for (const root of roots)
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(root)) {
      scanned++;
      if (deletes.test(await Bun.file(root + file).text()))
        offenders.push(root + file);
    }
  expect(scanned).toBeGreaterThan(20);
  expect(offenders).toEqual([]);
  // The one caller is the maintenance entry point.
  expect(
    await Bun.file(
      new URL("../../apps/auth/scripts/maintain.ts", import.meta.url),
    ).text(),
  ).toContain("pruneUsage(");
});

test("0011 adds stripe_revision; existing trial rows keep their state and start at 0", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0011-"));
  const pg = await pglite();
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (tag: string) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.slice(
            0,
            journal.entries.findIndex((e: { tag: string }) => e.tag === tag) +
              1,
          ),
        }),
      );
    await through("0009_test_account");
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    // Production's shape before 0010: one row waiting on its trial, one paid.
    await seedUsers(pg, "waiting", "paid");
    await pg.exec(
      "INSERT INTO trial_accounts(user_id,started_at) VALUES ('waiting',now()); INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,stripe_subscription_id,subscription_status) VALUES ('paid',now()-interval '40 days','cus_kept','sub_kept','active')",
    );
    const rows = async () =>
      (
        await pg.query(
          "SELECT user_id,stripe_customer_id,stripe_subscription_id,subscription_status FROM trial_accounts ORDER BY user_id",
        )
      ).rows;
    const before = await rows();
    await through("0011_stripe_revision");
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    expect(await rows()).toEqual(before);
    expect(
      (
        await pg.query(
          "SELECT data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name='trial_accounts' AND column_name='stripe_revision'",
        )
      ).rows,
    ).toEqual([
      { data_type: "bigint", is_nullable: "NO", column_default: "0" },
    ]);
    expect(
      (
        await pg.query(
          "SELECT count(*)::int AS n FROM trial_accounts WHERE stripe_revision=0",
        )
      ).rows,
    ).toEqual([{ n: 2 }]);
  } finally {
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("0012 adds empty memo tables the legacy group cannot reach; 014 grants the app and MCP runtimes exactly their privileges", async () => {
  const pg = await installed("0017");
  const tables = [
    "cover_sheets",
    "memo_kinds",
    "memo_settings",
    "memos",
    "served_reports",
    "tweak_citations",
    "tweaks",
  ];
  // Each role's table and column privileges on the memo tables.
  const privileges = async (role: string) => ({
    tables: (
      await pg.query(
        `SELECT c.relname,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE a.grantee=$1::regrole AND c.relname=ANY($2) AND c.relnamespace='public'::regnamespace
         GROUP BY 1 ORDER BY 1`,
        [role, tables],
      )
    ).rows,
    columns: (
      await pg.query(
        `SELECT c.relname,t.attname,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
         FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid CROSS JOIN LATERAL aclexplode(t.attacl) a
         WHERE a.grantee=$1::regrole AND c.relname=ANY($2) AND c.relnamespace='public'::regnamespace
         GROUP BY 1,2 ORDER BY 1,2`,
        [role, tables],
      )
    ).rows,
  });
  try {
    for (const table of tables)
      expect([
        table,
        (await pg.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows,
      ]).toEqual([table, [{ n: 0 }]]);
    expect(await privileges("milton_runtime")).toEqual({
      tables: [],
      columns: [],
    });
    await pg.exec(
      "CREATE ROLE milton_app_runtime NOLOGIN NOINHERIT; CREATE ROLE milton_mcp_runtime NOLOGIN NOINHERIT",
    );
    const grantFile = await Bun.file(
      new URL("../migrations/014-memos-roles.sql", import.meta.url),
    ).text();
    await pg.exec(grantFile);
    // Rerunning converges, dropping a stray grant.
    await pg.exec("GRANT UPDATE ON memos TO milton_mcp_runtime");
    await pg.exec(grantFile);
    const table = (relname: string, privileges: string) => ({
      relname,
      privileges,
    });
    const column = (relname: string, attname: string) => ({
      relname,
      attname,
      privileges: "UPDATE",
    });
    expect(await privileges("milton_mcp_runtime")).toEqual({
      tables: [
        table("cover_sheets", "INSERT,SELECT"),
        table("memo_kinds", "INSERT,SELECT"),
        table("memo_settings", "SELECT"),
        table("memos", "DELETE,INSERT,SELECT"),
        table("served_reports", "INSERT,SELECT"),
        table("tweak_citations", "INSERT,SELECT"),
        table("tweaks", "DELETE,INSERT,SELECT"),
      ],
      // Context only: never final or first_draft.
      columns: [
        "audience",
        "context_updated_at",
        "kind_id",
        "medium",
        "purpose",
        "summary",
      ].map((attname) => column("memos", attname)),
    });
    expect(await privileges("milton_app_runtime")).toEqual({
      tables: [
        table("cover_sheets", "INSERT,SELECT"),
        table("memo_kinds", "DELETE,SELECT"),
        table("memo_settings", "INSERT,SELECT"),
        table("memos", "DELETE,SELECT"),
        table("tweak_citations", "SELECT"),
        table("tweaks", "DELETE,SELECT"),
      ],
      columns: [
        column("memo_settings", "keep_memos"),
        column("memo_settings", "updated_at"),
        column("tweaks", "norm"),
        column("tweaks", "text"),
      ],
    });
    expect(await privileges("milton_runtime")).toEqual({
      tables: [],
      columns: [],
    });
    // Neither runtime deletes citations itself: forgetting a memo (MCP) or
    // deleting a tweak (app) removes them through the owner's cascades.
    await seedUsers(pg, "cascade");
    const store = fixtureStore(storeDatabase(pg), "cascade");
    // A memo with a legacy note citing it, as earlier versions wrote them.
    const cited = async (n: number) => {
      const saved = await store.saveMemo(
        memoSave({
          first_draft: `Hi! Fictional first draft ${n}.`,
          final: `Fictional final ${n}.`,
          mode: "draft",
        }),
      );
      const [tweak_id] = await seedLegacy(pg, "cascade", {
        notes: [`fictional tweak ${n}`],
        citedBy: saved.memo!.memo_id,
      });
      return { ...saved.memo!, tweak_id: tweak_id! };
    };
    const citations = async () =>
      (
        await pg.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM tweak_citations WHERE user_id='cascade'",
        )
      ).rows[0]!.n;
    const forgotten = await cited(1);
    const deleted = await cited(2);
    expect(await citations()).toBe(2);
    for (const [role, statement] of [
      [
        "milton_mcp_runtime",
        `DELETE FROM memos WHERE user_id='cascade' AND id='${forgotten.memo_id}'`,
      ],
      [
        "milton_app_runtime",
        `DELETE FROM tweaks WHERE user_id='cascade' AND id='${deleted.tweak_id}'`,
      ],
    ] as const) {
      await pg.exec(`SET ROLE ${role}`);
      await expect(
        pg.query("DELETE FROM tweak_citations WHERE user_id='cascade'"),
      ).rejects.toThrow("permission denied");
      await pg.exec(statement);
      await pg.exec("RESET ROLE");
    }
    expect(await citations()).toBe(0);
  } finally {
    await pg.exec("RESET ROLE").catch(() => {});
    await pg.close();
  }
});

test("0015 adds memo_changes and the request, changes state and reword columns, checked; 016 restates 014 with their grants; deleting a tweak keeps its changes", async () => {
  const pg = await installed("0017");
  const tables = [
    "cover_sheets",
    "memo_changes",
    "memo_kinds",
    "memo_settings",
    "memos",
    "served_reports",
    "tweak_citations",
    "tweaks",
  ];
  const privileges = async (role: string) => ({
    tables: (
      await pg.query<{ relname: string; privileges: string }>(
        `SELECT c.relname,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE a.grantee=$1::regrole AND c.relname=ANY($2) AND c.relnamespace='public'::regnamespace
         GROUP BY 1 ORDER BY 1`,
        [role, tables],
      )
    ).rows.map((r) => `${r.relname}:${r.privileges}`),
    columns: (
      await pg.query<{ c: string }>(
        `SELECT c.relname||'.'||t.attname||':'||string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS c
         FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid CROSS JOIN LATERAL aclexplode(t.attacl) a
         WHERE a.grantee=$1::regrole AND c.relname=ANY($2) AND c.relnamespace='public'::regnamespace
         GROUP BY c.relname,t.attname ORDER BY 1`,
        [role, tables],
      )
    ).rows.map((r) => r.c),
  });
  try {
    expect(
      (await pg.query("SELECT count(*)::int AS n FROM memo_changes")).rows,
    ).toEqual([{ n: 0 }]);
    expect(await privileges("milton_runtime")).toEqual({
      tables: [],
      columns: [],
    });
    await pg.exec(
      "CREATE ROLE milton_app_runtime NOLOGIN NOINHERIT; CREATE ROLE milton_mcp_runtime NOLOGIN NOINHERIT",
    );
    const file = (name: string) =>
      Bun.file(new URL(`../migrations/${name}`, import.meta.url)).text();
    // 014 then 016, as a release that reran 014 would; rerunning converges,
    // dropping a stray grant.
    await pg.exec(await file("014-memos-roles.sql"));
    await pg.exec(await file("016-memo-evidence-roles.sql"));
    await pg.exec("GRANT UPDATE,DELETE ON memo_changes TO milton_mcp_runtime");
    await pg.exec(await file("016-memo-evidence-roles.sql"));
    const contextColumns = [
      "audience",
      "context_updated_at",
      "kind_id",
      "medium",
      "purpose",
      "summary",
    ].map((c) => `memos.${c}:UPDATE`);
    expect(await privileges("milton_mcp_runtime")).toEqual({
      tables: [
        "cover_sheets:INSERT,SELECT",
        "memo_changes:INSERT,SELECT",
        "memo_kinds:INSERT,SELECT",
        "memo_settings:SELECT",
        "memos:DELETE,INSERT,SELECT",
        "served_reports:INSERT,SELECT",
        "tweak_citations:INSERT,SELECT",
        "tweaks:DELETE,INSERT,SELECT",
      ],
      columns: contextColumns,
    });
    expect(await privileges("milton_app_runtime")).toEqual({
      tables: [
        "cover_sheets:INSERT,SELECT",
        "memo_changes:SELECT",
        "memo_kinds:DELETE,SELECT",
        "memo_settings:INSERT,SELECT",
        "memos:DELETE,SELECT",
        "tweak_citations:SELECT",
        "tweaks:DELETE,SELECT",
      ],
      columns: [
        "memo_settings.keep_memos:UPDATE",
        "memo_settings.updated_at:UPDATE",
        "memos.request:UPDATE",
        "tweaks.norm:UPDATE",
        "tweaks.text:UPDATE",
        "tweaks.text_changed_at:UPDATE",
      ],
    });
    // A drafted memo teaching a tweak, with its request: code stores its one
    // spot unlabelled.
    await seedUsers(pg, "evidence");
    const store = fixtureStore(storeDatabase(pg), "evidence");
    const saved = (
      await store.saveMemo(
        memoSave({
          first_draft: "Hi! Fictional first draft, long and warm.",
          final: "Fictional final, short.",
          mode: "draft",
          request: "Write a short fictional note.",
        }),
      )
    ).memo!;
    const [tweak] = await seedLegacy(pg, "evidence", {
      notes: ["no warm-up opener"],
      citedBy: saved.memo_id,
    });
    const rows = () =>
      pg.query<{
        n: number;
        about: string | null;
        by: string | null;
        tweak_id: string | null;
      }>(
        `SELECT n,about,"by",tweak_id FROM memo_changes WHERE user_id='evidence' ORDER BY n`,
      );
    expect((await rows()).rows).toEqual([
      { n: 0, about: null, by: null, tweak_id: null },
    ]);
    // The label and tweak columns stay unused in this release; the schema
    // still takes a labelled row whose tweak its memo cites.
    await pg.query(
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about,"by",tweak_id) VALUES ('evidence','${saved.memo_id}',1,'Hi!','','voice','person','${tweak}')`,
    );
    // The schema refuses what the save path refuses.
    for (const bad of [
      // A tweak on a content change, or on a change it doesn't cite.
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about,"by",tweak_id) VALUES ('evidence','${saved.memo_id}',5,'a','b','content','person','${tweak}')`,
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about,"by",tweak_id) VALUES ('evidence','${saved.memo_id}',5,'a','b','voice','person','not-cited')`,
      // A cited tweak on a row with no labels: NULL labels must not pass.
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",tweak_id) VALUES ('evidence','${saved.memo_id}',5,'a','b','${tweak}')`,
      // A format spot labelled by someone; a label without its other half.
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about,"by") VALUES ('evidence','${saved.memo_id}',5,'','**','format','person')`,
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about) VALUES ('evidence','${saved.memo_id}',5,'a','b','voice')`,
      // Past the row cap, both sides empty, an offset pair half set.
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after") VALUES ('evidence','${saved.memo_id}',120,'a','b')`,
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after") VALUES ('evidence','${saved.memo_id}',5,'','')`,
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",draft_start) VALUES ('evidence','${saved.memo_id}',5,'a','b',1)`,
      // A request untrimmed or holding a tab; an unknown changes state.
      `UPDATE memos SET request=E'\\nindented' WHERE id='${saved.memo_id}'`,
      `UPDATE memos SET request=E'tab\\there' WHERE id='${saved.memo_id}'`,
      `UPDATE memos SET changes_state='listed' WHERE id='${saved.memo_id}'`,
    ])
      await expect(pg.query(bad)).rejects.toThrow();
    await pg.query(
      `UPDATE memos SET request=E'two\\nlines' WHERE id='${saved.memo_id}'`,
    );
    const final = (await store.saveMemo(memoSave({ final: "Mine." }))).memo!;
    await expect(
      pg.query(`UPDATE memos SET request='x' WHERE id='${final.memo_id}'`),
    ).rejects.toThrow(/memos_request/);
    // Deleting the tweak (the app's TPS action) keeps both changes and clears
    // the link, through the owner's foreign-key action.
    await pg.exec("SET ROLE milton_app_runtime");
    await pg.exec(
      `DELETE FROM tweaks WHERE user_id='evidence' AND id='${tweak}'`,
    );
    await expect(
      pg.query("UPDATE memo_changes SET about='content'"),
    ).rejects.toThrow("permission denied");
    await pg.exec(
      `UPDATE memos SET request=NULL WHERE user_id='evidence' AND id='${saved.memo_id}'`,
    );
    await pg.exec("RESET ROLE");
    expect((await rows()).rows).toEqual([
      { n: 0, about: null, by: null, tweak_id: null },
      { n: 1, about: "voice", by: "person", tweak_id: null },
    ]);
    // Forgetting the memo (MCP) removes its changes through the cascade.
    await pg.exec("SET ROLE milton_mcp_runtime");
    await pg.exec(
      `DELETE FROM memos WHERE user_id='evidence' AND id='${saved.memo_id}'`,
    );
    await pg.exec("RESET ROLE");
    expect((await rows()).rows).toEqual([]);
  } finally {
    await pg.exec("RESET ROLE").catch(() => {});
    await pg.close();
  }
});

test("0013 drops the old writing tables, their sequence and functions, and the old store's receipts; memo receipts stay, so replays never undo a forget or a later correction", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0013-"));
  const pg = await installed("0012");
  // A fresh install through 0013, so later migrations leave this test alone.
  const current = await installed("0013");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (tag: string) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.slice(
            0,
            journal.entries.findIndex((e: { tag: string }) => e.tag === tag) +
              1,
          ),
        }),
      );
    // Production's shape before 0013: rows in the old tables and the old
    // store's receipts, as save.ts before #76 wrote them.
    await seedUsers(pg, "kept");
    await pg.exec(
      "INSERT INTO sample_kinds(user_id,id,report,label) VALUES ('kept','kind','email','Fictional kind'); INSERT INTO instruction_cards(user_id,id) VALUES ('kept','card'); INSERT INTO guide_accounts(user_id) VALUES ('kept')",
    );
    await seedSample(
      pg,
      "kept",
      "sample",
      "email",
      "kind",
      { version: 1, summary: "Fictional note" },
      "Fictional sample.",
    );
    const oldReceipt = async (outcome: Record<string, unknown>) => {
      const id = crypto.randomUUID();
      await pg.query(
        "INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('kept',$1,repeat('a',64),$2::jsonb)",
        [id, JSON.stringify({ request_id: id, ...outcome })],
      );
      return id;
    };
    for (const outcome of [
      { status: "saved", version: "v2" },
      {
        status: "saved",
        version: "v3",
        samples_retired: [{ id: "s", reason: "replaced" }],
      },
      { status: "unchanged", version: "v3" },
      { status: "conflict", version: "v3" },
      {
        status: "failed",
        error: "baseline_unknown",
        message: '"Fictional rule" in email starts with "Baseline: "',
      },
      { status: "failed", error: "sample_conflict", message: "Fictional." },
    ])
      await oldReceipt(outcome);
    // An old refusal with a code the memo code also stores is indistinguishable
    // from a memo-era one, and stays.
    const shared = await oldReceipt({
      status: "failed",
      error: "request_too_large",
      message: "The save request is too large. Nothing was changed.",
    });
    // The memo code's receipts: a memo saved then forgotten, a memo whose
    // context was corrected twice, and two refusals.
    await addMemoEvidence(pg);
    const store = fixtureStore(storeDatabase(pg), "kept");
    const forgottenSave = memoSave({ final: "Fictional forgotten final." });
    const forgottenMemo = (await store.saveMemo(forgottenSave)).memo!.memo_id;
    const forget = {
      request_id: crypto.randomUUID(),
      forget_memos: [forgottenMemo],
    };
    expect((await store.saveMemo(forget)).status).toBe("saved");
    const correctedSave = memoSave();
    const corrected = (await store.saveMemo(correctedSave)).memo!.memo_id;
    const correction = (summary: string) => ({
      request_id: crypto.randomUUID(),
      memo_context: {
        memo_id: corrected,
        context: { summary, medium: "chat" as const },
      },
    });
    const first = correction("first fictional correction");
    const second = correction("second fictional correction");
    expect((await store.saveMemo(first)).status).toBe("saved");
    expect((await store.saveMemo(second)).status).toBe("saved");
    const refused = memoSave({ kind_id: "not-a-kind" });
    expect((await store.saveMemo(refused)).status).toBe("failed");
    const line = {
      request_id: crypto.randomUUID(),
      forget_memos: ["not-a-memo"],
    };
    expect((await store.saveMemo(line)).status).toBe("failed");
    const receipts = async () =>
      (
        await pg.query<{ request_id: string }>(
          "SELECT request_id FROM save_requests ORDER BY request_id",
        )
      ).rows.map((r) => r.request_id);
    const memoEra = [
      forgottenSave.request_id,
      forget.request_id,
      correctedSave.request_id,
      first.request_id,
      second.request_id,
      refused.request_id,
      line.request_id,
    ];
    // What their replays return before 0013.
    const replays = async () => [
      await store.saveMemo(forgottenSave),
      await store.saveMemo(first),
    ];
    const replayed = await replays();
    // Six old-store receipts, the shared refusal and the memo-era ones.
    expect(await receipts()).toHaveLength(6 + 1 + memoEra.length);
    await dropMemoEvidence(pg);
    await through("0013_drop_old_writing");
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    for (const table of [
      "accepted_changes",
      "instruction_card_versions",
      "instruction_cards",
      "sample_versions",
      "samples",
      "sample_kinds",
      "report_guides",
      "guide_accounts",
      "guide_spend",
      "guide_budget_lock",
    ])
      expect(after.tables).not.toContain(table);
    expect(
      (
        await pg.query(
          "SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace ORDER BY 1",
        )
      ).rows,
    ).toEqual([
      { proname: "milton_save_request_guard" },
      { proname: "milton_user_id_guard" },
      { proname: "prune_usage_calls" },
    ]);
    expect(
      (
        await pg.query(
          "SELECT relname FROM pg_class WHERE relkind='S' AND relnamespace='public'::regnamespace",
        )
      ).rows,
    ).toEqual([]);
    // The old store's receipts are gone; every memo-era one and the shared
    // refusal stay.
    expect(await receipts()).toEqual([...memoEra, shared].sort());
    // Replays return the stored outcomes: the forgotten memo is not saved
    // again, and the first correction does not undo the second.
    expect(await replays()).toEqual(replayed);
    expect(
      (
        await pg.query(
          "SELECT id,summary FROM memos WHERE user_id='kept' ORDER BY id",
        )
      ).rows,
    ).toEqual([{ id: corrected, summary: "second fictional correction" }]);
  } finally {
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("0014 drops source_hash; save_request_hashes checks input_hash alone, every receipt stays and replays", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0014-"));
  const pg = await installed("0013");
  // A fresh install through 0014, so later migrations leave this test alone.
  const current = await installed("0014");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const through = async (tag: string) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...journal,
          entries: journal.entries.slice(
            0,
            journal.entries.findIndex((e: { tag: string }) => e.tag === tag) +
              1,
          ),
        }),
      );
    // A receipt as code before 0006 wrote it, with source_hash, and one the
    // memo code writes, without.
    await seedUsers(pg, "kept");
    const old = crypto.randomUUID();
    await pg.query(
      "INSERT INTO save_requests(user_id,request_id,input_hash,source_hash,result_json) VALUES ('kept',$1,repeat('a',64),repeat('b',64),'{\"status\":\"failed\",\"error\":\"request_too_large\"}')",
      [old],
    );
    const store = fixtureStore(storeDatabase(pg), "kept");
    const save = memoSave();
    await addMemoEvidence(pg);
    const saved = await store.saveMemo(save);
    expect(saved.status).toBe("saved");
    await dropMemoEvidence(pg);
    await through("0014_drop_source_hash");
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    expect(
      after.columns
        .filter((c) => c.table_name === "save_requests")
        .map((c) => c.column_name),
    ).toEqual([
      "created_at",
      "input_hash",
      "request_id",
      "result_json",
      "user_id",
    ]);
    expect(
      after.constraints.find((c) => c.conname === "save_request_hashes"),
    ).toMatchObject({
      definition: "CHECK ((input_hash ~ '^[a-f0-9]{64}$'::text))",
    });
    expect(
      (
        await pg.query(
          "SELECT request_id,input_hash FROM save_requests ORDER BY request_id",
        )
      ).rows,
    ).toEqual(
      [
        { request_id: old, input_hash: "a".repeat(64) },
        { request_id: save.request_id, input_hash: expect.any(String) },
      ].sort((a, b) => (a.request_id < b.request_id ? -1 : 1)),
    );
    // The replay returns the stored outcome, and the check still refuses a
    // malformed input_hash.
    expect(await store.saveMemo(save)).toEqual({
      ...saved,
      replayed: expect.any(String),
    });
    await expect(
      pg.query(
        "INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('kept',$1,'not-a-hash','{\"status\":\"saved\"}')",
        [crypto.randomUUID()],
      ),
    ).rejects.toThrow(/save_request_hashes/);
  } finally {
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

// The read-only check run on production before 0016; its header and
// docs/deploy/migrations.md carry the same text.
const REQUEST_ID_PREFLIGHT =
  "SELECT (SELECT count(*) FROM memos WHERE request_id !~ '^[A-Za-z0-9._:-]{1,64}$') AS memos, (SELECT count(*) FROM save_requests WHERE request_id !~ '^[A-Za-z0-9._:-]{1,64}$') AS save_requests;";

test("0016 loosens the rounds and request id checks: today's rows stay as they are, today's writes pass, and a retained id outside the alphabet fails it whole", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0016-"));
  const pg = await installed("0015");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const entries = journal.entries as { tag: string }[];
    const at = entries.findIndex((e) => e.tag.startsWith("0016_"));
    expect(at).toBeGreaterThan(0);
    const sqlFile = await Bun.file(
      join(scratch, `${entries[at]!.tag}.sql`),
    ).text();
    expect(sqlFile).toContain(REQUEST_ID_PREFLIGHT);
    const through = async (count: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({ ...journal, entries: entries.slice(0, count) }),
      );
    // Rows as SQL: the shapes the code before this release wrote, and ones
    // no code writes.
    let n = 0;
    const memo = (columns: Record<string, string | number | null>) => {
      const row = {
        user_id: "kept",
        id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
        medium: "email",
        summary: "a fictional note",
        final: "Fictional final.",
        tier: "own",
        client_json: "{}",
        request_id: crypto.randomUUID(),
        first_draft_state: "none",
        ...columns,
      };
      const names = Object.keys(row);
      return pg.query(
        `INSERT INTO memos(${names.join(",")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(",")})`,
        Object.values(row),
      );
    };
    const receipt = (requestId: string) =>
      pg.query(
        `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('kept',$1,repeat('a',64),'{"status":"saved"}')`,
        [requestId],
      );
    // A memo in each first-draft state as the code before this release saved
    // them: rounds with a first draft, kept or missing.
    await seedUsers(pg, "kept");
    const store = fixtureStore(storeDatabase(pg), "kept");
    expect((await store.saveMemo(memoSave())).status).toBe("saved");
    await memo({
      first_draft_state: "kept",
      first_draft: "Fictional first draft, warm.",
      mode: "draft",
      tier: "steered",
      rounds: 2,
    });
    await memo({
      first_draft_state: "missing",
      mode: "draft",
      tier: "steered",
      rounds: 2,
    });
    // This release's code saves drafted memos without rounds, which the old
    // check refuses: 0016 runs first.
    const drafted = { mode: "draft" as const };
    expect(
      await store.saveMemo(
        memoSave({ ...drafted, first_draft: "Too early, fictional." }),
      ),
    ).toMatchObject({ status: "failed", error: "check_violation" });
    const definitions = () =>
      pg.query<{ conname: string; definition: string }>(
        "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname IN ('memos_first_draft','memos_request_id','save_request_id') ORDER BY conname",
      );
    const rows = async () => ({
      memos: (await pg.query("SELECT * FROM memos ORDER BY id")).rows,
      receipts: (
        await pg.query("SELECT * FROM save_requests ORDER BY request_id")
      ).rows,
    });
    const before = await rows();
    expect(
      (before.memos as { first_draft_state: string }[])
        .map((m) => m.first_draft_state)
        .sort(),
    ).toEqual(["kept", "missing", "none"]);
    const oldChecks = (await definitions()).rows;
    const applied = async () =>
      (await pg.query("SELECT hash FROM drizzle.__drizzle_migrations")).rows
        .length;
    // A retained 36-character id holding "/" passes the old check and fails
    // the new one, in either table: the preflight counts it, and 0016 fails
    // whole, leaving the old checks and the journal as they were.
    const slash = "fictional/" + "x".repeat(26);
    expect(slash).toHaveLength(36);
    await through(at + 1);
    for (const table of ["memos", "save_requests"]) {
      await (table === "memos" ? memo({ request_id: slash }) : receipt(slash));
      expect((await pg.query(REQUEST_ID_PREFLIGHT)).rows).toEqual([
        {
          memos: table === "memos" ? 1 : 0,
          save_requests: table === "memos" ? 0 : 1,
        },
      ]);
      await expect(
        migrate(drizzle(pg), { migrationsFolder: scratch }),
      ).rejects.toMatchObject({
        cause: {
          message: `check constraint "${table === "memos" ? "memos_request_id" : "save_request_id"}" of relation "${table}" is violated by some row`,
        },
      });
      expect((await definitions()).rows).toEqual(oldChecks);
      expect(await applied()).toBe(at);
      await pg.query(`DELETE FROM ${table} WHERE request_id=$1`, [slash]);
    }
    expect(await rows()).toEqual(before);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    expect(await applied()).toBe(at + 1);
    expect(await rows()).toEqual(before);
    const alphabet = "'^[A-Za-z0-9._:-]{1,64}$'::text";
    expect((await definitions()).rows).toEqual([
      {
        conname: "memos_first_draft",
        definition:
          "CHECK (((first_draft_state = ANY (ARRAY['kept'::text, 'missing'::text, 'none'::text])) AND ((first_draft IS NOT NULL) = (first_draft_state = 'kept'::text)) AND ((mode IS NULL) = (first_draft_state = 'none'::text)) AND ((first_draft_state <> 'none'::text) OR (rounds IS NULL)) AND ((change IS NULL) OR (first_draft_state = 'kept'::text))))",
      },
      {
        conname: "memos_request_id",
        definition: `CHECK ((request_id ~ ${alphabet}))`,
      },
      {
        conname: "save_request_id",
        definition: `CHECK ((request_id ~ ${alphabet}))`,
      },
    ]);
    // A row as the code before this release writes it still passes, and
    // this release's code saves without rounds and replays.
    await memo({
      first_draft_state: "kept",
      first_draft: "Old code's fictional draft.",
      mode: "draft",
      tier: "steered",
      rounds: 1,
    });
    const save = memoSave({ ...drafted, first_draft: "Another fictional." });
    const saved = await store.saveMemo(save);
    expect(saved.status).toBe("saved");
    expect(await store.saveMemo(save)).toEqual({
      ...saved,
      replayed: expect.any(String),
    });
    // A kept or missing first draft may now lack rounds; a final alone still
    // may not have them.
    await memo({
      first_draft_state: "kept",
      first_draft: "Fictional draft.",
      mode: "draft",
      tier: "steered",
      rounds: null,
    });
    await memo({
      first_draft_state: "missing",
      mode: "edit",
      tier: "steered",
      rounds: null,
    });
    await expect(memo({ rounds: 0 })).rejects.toThrow(/memos_first_draft/);
    // Any id of 1 to 64 letters, digits and . _ : - is taken in both tables;
    // anything else is refused, checked one character at a time.
    for (const id of [
      "save-vendor-decline-1",
      "a",
      "A.b_c:d-9".repeat(7).slice(0, 64),
    ]) {
      await memo({ request_id: id });
      await receipt(id);
    }
    const bad = [
      "x".repeat(65),
      "",
      "save vendor",
      "save/vendor",
      "café",
      "save-1\n",
      "save-1\u0001",
    ];
    for (let c = 1; c < 128; c++) {
      const id = `a${String.fromCharCode(c)}b`;
      if (/^[A-Za-z0-9._:-]{3}$/.test(id)) await receipt(id);
      else bad.push(id);
    }
    // Non-ASCII look-alikes and invisible spaces.
    bad.push(
      ..."\u00e9\uff21\u0430\u200b\u2028\u00a0".split("").map((c) => `a${c}b`),
    );
    for (const id of bad) {
      await expect(memo({ request_id: id })).rejects.toThrow(
        /memos_request_id/,
      );
      await expect(receipt(id)).rejects.toThrow(/save_request_id/);
    }
  } finally {
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("0017 adds the request's line and paste rules: stored requests stay, a refused one fails it whole, and the database refuses no request the code accepts", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0017-"));
  const pg = await pglite();
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const entries = journal.entries as { tag: string }[];
    const at = entries.findIndex((e) => e.tag.startsWith("0017_"));
    expect(at).toBeGreaterThan(0);
    const sqlFile = await Bun.file(
      join(scratch, `${entries[at]!.tag}.sql`),
    ).text();
    // The header's read-only preflight counts exactly the rows the check
    // refuses: its condition is the check's own.
    const added = sqlFile.match(
      /ADD CONSTRAINT "memos_request_typed" CHECK \((.*)\);$/m,
    );
    const preflight = `SELECT count(*) AS refused FROM memos WHERE NOT (${added![1]});`;
    expect(sqlFile).toContain(`--   ${preflight}\n`);
    expect(sqlFile).toContain("SET LOCAL lock_timeout = '5s';");
    const through = async (count: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({ ...journal, entries: entries.slice(0, count) }),
      );
    await through(at);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    // Requests as the code saves them, and none.
    await seedUsers(pg, "asker");
    const store = fixtureStore(storeDatabase(pg), "asker");
    for (const request of [
      undefined,
      "Decline their call, short.",
      "Two lines,\nboth typed. On reflection we wrote: none.",
    ])
      expect(
        (
          await store.saveMemo(
            memoSave({
              final: `A fictional final, ${request ?? "no request"}.`,
              first_draft: "A fictional first draft.",
              mode: "draft",
              ...(request === undefined ? {} : { request }),
            }),
          )
        ).status,
      ).toBe("saved");
    const rows = async () =>
      (await pg.query("SELECT * FROM memos ORDER BY id")).rows;
    const before = await rows();
    const applied = async () =>
      (await pg.query("SELECT hash FROM drizzle.__drizzle_migrations")).rows
        .length;
    // A stored request the code refuses but the old checks took: the
    // preflight counts it, and 0017 fails whole, leaving the journal.
    const { id, request } = (
      before as { id: string; request: string | null }[]
    )[0]!;
    await through(at + 1);
    for (const pasted of ["Reply:\n> Can we meet?", "x\n".repeat(12) + "x"]) {
      await pg.query("UPDATE memos SET request=$1 WHERE id=$2", [pasted, id]);
      expect((await pg.query(preflight)).rows).toEqual([{ refused: 1 }]);
      await expect(
        migrate(drizzle(pg), { migrationsFolder: scratch }),
      ).rejects.toMatchObject({
        cause: {
          message:
            'check constraint "memos_request_typed" of relation "memos" is violated by some row',
        },
      });
      expect(await applied()).toBe(at);
    }
    await pg.query("UPDATE memos SET request=$1 WHERE id=$2", [request, id]);
    expect(await rows()).toEqual(before);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    expect(await applied()).toBe(at + 1);
    expect(await rows()).toEqual(before);
    expect((await pg.query(preflight)).rows).toEqual([{ refused: 0 }]);
    await expect(
      pg.query("UPDATE memos SET request=$1 WHERE id=$2", [
        "Answer it.\nOn Tue, Sam wrote:",
        id,
      ]),
    ).rejects.toThrow(/memos_request_typed/);
    // One case list against both rules (test/request-rules.ts): each case's
    // two verdicts as listed, and no generated request the two judge apart.
    const compared = await compareRequestRules((text, params) =>
      pg.query(text, params),
    );
    expect(
      compared.cases.filter((c) => !Bun.deepEquals(c.actual, c.expected)),
    ).toEqual([]);
    expect(compared.differ).toEqual([]);
    // The generator reaches both verdicts.
    expect(compared.accepted).toBeGreaterThan(compared.generated / 10);
    expect(compared.accepted).toBeLessThan(compared.generated * 0.9);
  } finally {
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("0018 drops the five retired tables and six columns, tightens memo_changes_labels, preserves surviving data, and 017 grants exact privileges on surviving memo tables", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0018-"));
  const pg = await installed("0017");
  const current = await installed("0018");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const entries = journal.entries as { tag: string }[];
    const at = entries.findIndex((e) => e.tag.startsWith("0018_"));
    expect(at).toBe(18);
    const sqlFile = await Bun.file(
      join(scratch, `${entries[at]!.tag}.sql`),
    ).text();
    expect(sqlFile).toContain("-- code-stopped-by: #235, #249");
    expect(sqlFile).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sqlFile).toContain("SET LOCAL statement_timeout = '30s';");
    expect(sqlFile).toContain(
      'LOCK TABLE "users", "store_config", "memos", "memo_changes", "tweak_citations", "tweaks", "cover_sheets", "served_reports", "assistant_disconnects" IN ACCESS EXCLUSIVE MODE;',
    );
    expect(sqlFile).not.toMatch(/\bCASCADE\b/i);
    await writeFile(
      join(scratch, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: entries.slice(0, at + 1) }),
    );
    // Pre-0018 state: active memos (drafted with code & format changes,
    // missing first draft, final-only), trials_enabled on store_config, a
    // historical save receipt, and legacy rows in all five retired tables and
    // retired memos columns.
    await pg.exec("UPDATE store_config SET trials_enabled = true");
    await seedUsers(pg, "kept");
    const store = fixtureStore(storeDatabase(pg), "kept");
    const drafted = (
      await store.saveMemo(
        memoSave({
          first_draft: "Hi Dana, I hope you're well!\n\nSee you Thursday.",
          final: "Dana —\n\nSee you **Thursday**.",
          mode: "draft",
          request: "Keep it short.",
          new_kind: "vendor decline",
        }),
      )
    ).memo!;
    const missing = (
      await store.saveMemo(
        memoSave({
          final: "Missing draft final.",
          first_draft_missing: true,
          mode: "draft",
        }),
      )
    ).memo!;
    const own = (await store.saveMemo(memoSave({ final: "Own words final." })))
      .memo!;
    const [legacyTweak] = await seedLegacy(pg, "kept", {
      cover: ["Legacy cover line"],
      notes: ["legacy tweak note"],
      citedBy: drafted.memo_id,
    });
    const legacyReportId = crypto.randomUUID();
    await pg.query(
      "INSERT INTO served_reports(user_id,id,tweak_ids) VALUES ('kept',$1,ARRAY[$2])",
      [legacyReportId, legacyTweak!],
    );
    await pg.exec(
      "INSERT INTO assistant_disconnects(provider,subject,client_id) VALUES ('neon','legacy-sub','legacy-client')",
    );
    await pg.query(
      "UPDATE memos SET rounds=2, report_id=$1, served_tweak_ids=ARRAY[$2] WHERE user_id='kept' AND id=$3",
      [legacyReportId, legacyTweak!, drafted.memo_id],
    );
    const oldReceiptId = crypto.randomUUID();
    await pg.query(
      `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('kept',$1,repeat('a',64),'{"status":"saved","memo":{"memo_id":"m","tier":"steered","rounds":2,"tweaks":[]},"receipt":"Kept memo: email, 2 rounds."}')`,
      [oldReceiptId],
    );
    const surviving = async () => ({
      memos: (
        await pg.query(
          "SELECT id,kind_id,medium,summary,audience,purpose,mode,first_draft,first_draft_state,final,change,tier,client_json,request_id,request,changes_state FROM memos ORDER BY id",
        )
      ).rows,
      changes: (
        await pg.query(
          'SELECT memo_id,n,draft_start,draft_end,final_start,final_end,"before","after",truncated,about FROM memo_changes ORDER BY memo_id,n',
        )
      ).rows,
      receipts: (
        await pg.query(
          "SELECT request_id,input_hash,result_json FROM save_requests ORDER BY request_id",
        )
      ).rows,
      config: (
        await pg.query(
          "SELECT singleton,trials_enabled FROM store_config ORDER BY singleton",
        )
      ).rows,
    });
    const before = await surviving();
    expect(before.memos).toHaveLength(3);
    expect(
      (before.changes as { about: string | null }[]).map((c) => c.about).sort(),
    ).toEqual(["format", null]);
    expect(before.config).toEqual([{ singleton: 1, trials_enabled: true }]);
    const catalogBefore = await schemaCatalog(pg);
    const applied = async () =>
      (await pg.query("SELECT hash FROM drizzle.__drizzle_migrations")).rows
        .length;
    expect(await applied()).toBe(at);
    // A memo_changes row with about='voice' fails 0018 whole: all tables,
    // columns, constraints and the journal stay as they were.
    await pg.query(
      `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about,"by") VALUES ('kept',$1,99,'Hi!','','voice','person')`,
      [drafted.memo_id],
    );
    await expect(
      migrate(drizzle(pg), { migrationsFolder: scratch }),
    ).rejects.toMatchObject({
      cause: {
        message:
          'check constraint "memo_changes_labels" of relation "memo_changes" is violated by some row',
      },
    });
    expect(await schemaCatalog(pg)).toEqual(catalogBefore);
    expect(await applied()).toBe(at);
    await pg.query("DELETE FROM memo_changes WHERE memo_id=$1 AND n=99", [
      drafted.memo_id,
    ]);
    // Apply 0018 cleanly.
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    expect(await applied()).toBe(at + 1);
    const after = await schemaCatalog(current);
    expect(await schemaCatalog(pg)).toEqual(after);
    for (const dropped of [
      "assistant_disconnects",
      "cover_sheets",
      "served_reports",
      "tweak_citations",
      "tweaks",
    ])
      expect(after.tables).not.toContain(dropped);
    const cols = new Set(
      (after.columns as { table_name: string; column_name: string }[]).map(
        (c) => `${c.table_name}.${c.column_name}`,
      ),
    );
    for (const dropped of [
      "memo_changes.by",
      "memo_changes.tweak_id",
      "memos.rounds",
      "memos.report_id",
      "memos.served_tweak_ids",
      "store_config.limits_json",
    ])
      expect(cols.has(dropped)).toBe(false);
    expect(await surviving()).toEqual(before);
    const constraintNames = new Set(
      (after.constraints as { conname: string }[]).map((c) => c.conname),
    );
    for (const gone of [
      "config_limits_object",
      "memo_changes_citation_fk",
      "memo_changes_tweak",
      "memos_rounds",
      "memos_served",
    ])
      expect(constraintNames.has(gone)).toBe(false);
    expect(
      (
        await pg.query<{ conname: string; definition: string }>(
          "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname IN ('memo_changes_labels','memos_first_draft') ORDER BY conname",
        )
      ).rows,
    ).toEqual([
      {
        conname: "memo_changes_labels",
        definition: "CHECK (((about IS NULL) OR (about = 'format'::text)))",
      },
      {
        conname: "memos_first_draft",
        definition:
          "CHECK (((first_draft_state = ANY (ARRAY['kept'::text, 'missing'::text, 'none'::text])) AND ((first_draft IS NOT NULL) = (first_draft_state = 'kept'::text)) AND ((mode IS NULL) = (first_draft_state = 'none'::text)) AND ((change IS NULL) OR (first_draft_state = 'kept'::text))))",
      },
    ]);
    // Post-0018 checks: memo_changes_labels refuses 'voice' and 'content' and
    // takes NULL and 'format'; memos_first_draft still enforces its 4 rules.
    for (const badAbout of ["voice", "content"])
      await expect(
        pg.query(
          `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about) VALUES ('kept',$1,90,'a','b',$2)`,
          [drafted.memo_id, badAbout],
        ),
      ).rejects.toThrow(/memo_changes_labels/);
    for (const [n, okAbout] of [
      [91, null],
      [92, "format"],
    ] as const)
      await pg.query(
        `INSERT INTO memo_changes(user_id,memo_id,n,"before","after",about) VALUES ('kept',$1,$2,'a','b',$3)`,
        [drafted.memo_id, n, okAbout],
      );
    for (const badMemo of [
      `INSERT INTO memos(user_id,id,medium,summary,mode,first_draft,first_draft_state,final,tier,client_json,request_id) VALUES ('kept','${crypto.randomUUID()}','email','s','draft',NULL,'kept','Final.','steered','{}','r1')`,
      `INSERT INTO memos(user_id,id,medium,summary,mode,first_draft,first_draft_state,final,tier,client_json,request_id) VALUES ('kept','${crypto.randomUUID()}','email','s','draft',NULL,'none','Final.','own','{}','r2')`,
      `INSERT INTO memos(user_id,id,medium,summary,mode,first_draft,first_draft_state,final,change,tier,client_json,request_id) VALUES ('kept','${crypto.randomUUID()}','email','s','draft',NULL,'missing','Final.',0.5,'steered','{}','r3')`,
      `INSERT INTO memos(user_id,id,medium,summary,mode,first_draft,first_draft_state,final,tier,client_json,request_id) VALUES ('kept','${crypto.randomUUID()}','email','s',NULL,'Draft.','none','Final.','own','{}','r4')`,
    ])
      await expect(pg.query(badMemo)).rejects.toThrow(/memos_first_draft/);
    // 017-memo-roles.sql converges cleanly on repeated runs and grants exact
    // table and column privileges on the four surviving memo tables.
    await pg.exec(
      "CREATE ROLE milton_app_runtime NOLOGIN NOINHERIT; CREATE ROLE milton_mcp_runtime NOLOGIN NOINHERIT",
    );
    const grant017 = await Bun.file(
      new URL("../migrations/017-memo-roles.sql", import.meta.url),
    ).text();
    await pg.exec(grant017);
    await pg.exec(
      "GRANT UPDATE,DELETE ON memo_changes TO milton_mcp_runtime; GRANT UPDATE ON memos TO milton_app_runtime",
    );
    await pg.exec(grant017);
    const survivingTables = [
      "memo_changes",
      "memo_kinds",
      "memo_settings",
      "memos",
    ];
    const privileges = async (role: string) => ({
      tables: (
        await pg.query<{ relname: string; privileges: string }>(
          `SELECT c.relname,string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS privileges
           FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
           WHERE a.grantee=$1::regrole AND c.relname=ANY($2) AND c.relnamespace='public'::regnamespace
           GROUP BY 1 ORDER BY 1`,
          [role, survivingTables],
        )
      ).rows.map((r) => `${r.relname}:${r.privileges}`),
      columns: (
        await pg.query<{ c: string }>(
          `SELECT c.relname||'.'||t.attname||':'||string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS c
           FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid CROSS JOIN LATERAL aclexplode(t.attacl) a
           WHERE a.grantee=$1::regrole AND c.relname=ANY($2) AND c.relnamespace='public'::regnamespace
           GROUP BY c.relname,t.attname ORDER BY 1`,
          [role, survivingTables],
        )
      ).rows.map((r) => r.c),
    });
    expect(await privileges("milton_mcp_runtime")).toEqual({
      tables: [
        "memo_changes:INSERT,SELECT",
        "memo_kinds:INSERT,SELECT",
        "memo_settings:SELECT",
        "memos:DELETE,INSERT,SELECT",
      ],
      columns: [
        "memos.audience:UPDATE",
        "memos.context_updated_at:UPDATE",
        "memos.kind_id:UPDATE",
        "memos.medium:UPDATE",
        "memos.purpose:UPDATE",
        "memos.summary:UPDATE",
      ],
    });
    expect(await privileges("milton_app_runtime")).toEqual({
      tables: [
        "memo_changes:SELECT",
        "memo_kinds:DELETE,SELECT",
        "memo_settings:INSERT,SELECT",
        "memos:DELETE,SELECT",
      ],
      columns: [
        "memo_settings.keep_memos:UPDATE",
        "memo_settings.updated_at:UPDATE",
        "memos.request:UPDATE",
      ],
    });
    expect(await privileges("milton_runtime")).toEqual({
      tables: [],
      columns: [],
    });
    // App clears request but cannot touch memo words or memo_changes; MCP
    // updates context and deletes memos (cascading memo_changes) but cannot
    // touch memo words or delete memo_changes directly.
    await pg.exec("SET ROLE milton_app_runtime");
    await pg.query(
      "UPDATE memos SET request=NULL WHERE user_id='kept' AND id=$1",
      [drafted.memo_id],
    );
    for (const denied of [
      `UPDATE memos SET final='rewritten' WHERE user_id='kept' AND id='${own.memo_id}'`,
      "UPDATE memo_changes SET about='format'",
      "DELETE FROM memo_changes",
    ])
      await expect(pg.query(denied)).rejects.toThrow("permission denied");
    await pg.exec("RESET ROLE; SET ROLE milton_mcp_runtime");
    await pg.query(
      "UPDATE memos SET summary='updated summary' WHERE user_id='kept' AND id=$1",
      [missing.memo_id],
    );
    for (const denied of [
      `UPDATE memos SET final='rewritten' WHERE user_id='kept' AND id='${own.memo_id}'`,
      "DELETE FROM memo_changes",
    ])
      await expect(pg.query(denied)).rejects.toThrow("permission denied");
    await pg.query("DELETE FROM memos WHERE user_id='kept' AND id=$1", [
      drafted.memo_id,
    ]);
    await pg.exec("RESET ROLE");
    expect(
      (
        await pg.query(
          "SELECT count(*)::int AS n FROM memo_changes WHERE user_id='kept' AND memo_id=$1",
          [drafted.memo_id],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  } finally {
    await pg.exec("RESET ROLE").catch(() => {});
    await current.close();
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("0020 adds the retry columns to voice rows as 0019 left them: every row keeps its data, starts a fresh schedule and passes the new check and indexes; 0021 keeps each recording's newest summary, drops what nothing reads, and fails whole on a byok_key_error row", async () => {
  const folder = new URL("../drizzle/", import.meta.url).pathname;
  const scratch = await mkdtemp(join(tmpdir(), "milton-0020-"));
  const pg = await installed("0019");
  try {
    await cp(folder, scratch, { recursive: true });
    const journal = await Bun.file(join(scratch, "meta/_journal.json")).json();
    const entries = journal.entries as { tag: string }[];
    const at = entries.findIndex((e) => e.tag.startsWith("0020_"));
    expect(at).toBe(20);
    const through = (count: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({ ...journal, entries: entries.slice(0, count) }),
      );
    // Voice rows as 0019 leaves them: recordings in each kind of state, the
    // old retry counters set (summarize_attempts, voice_stt_jobs.attempts),
    // one leased, one deleted, with speakers, segments, a summary, a chunk
    // and a reservation.
    await seedUsers(pg, "voice-a", "voice-b");
    await pg.exec(`
      INSERT INTO voice_accounts(user_id,last_sync_seq) VALUES ('voice-a',6),('voice-b',1);
      INSERT INTO voice_recordings(id,user_id,sync_seq,capture_mode,audio_retention,status,stage_version,lease_id,lease_expires_at,summarize_attempts,audio_tracks,recorded_at,error_code,deleted_at,finalized_at,updated_at) VALUES
        ('00000000-0000-4000-8000-000000000001','voice-a',1,'mic_only','keep','failed',3,NULL,NULL,0,'[]','2026-12-01T17:00:00Z','http_error',NULL,'2026-12-01T18:00:00Z','2026-12-02T00:00:00Z'),
        ('00000000-0000-4000-8000-000000000002','voice-a',2,'dual_track','30d','quota_paused',0,NULL,NULL,0,'[]','2026-12-01T17:00:00Z',NULL,NULL,'2026-12-01T18:00:00Z','2026-12-02T00:00:00Z'),
        ('00000000-0000-4000-8000-000000000003','voice-a',3,'mic_only','delete_after_stt','transcribing',2,'00000000-0000-4000-8000-0000000000aa','2026-12-02T00:10:00Z',0,'[]','2026-12-01T17:00:00Z',NULL,NULL,'2026-12-01T18:00:00Z','2026-12-02T00:00:00Z'),
        ('00000000-0000-4000-8000-000000000004','voice-a',4,'mic_only','keep','summarizing',5,NULL,NULL,2,NULL,'2026-12-01T17:00:00Z','summarize_http_error',NULL,'2026-12-01T18:00:00Z','2026-12-02T00:00:00Z'),
        ('00000000-0000-4000-8000-000000000005','voice-a',5,'mic_only','keep','summary_failed',6,NULL,NULL,3,NULL,'2026-12-01T17:00:00Z','summarize_truncated',NULL,'2026-12-01T18:00:00Z','2026-12-02T00:00:00Z'),
        ('00000000-0000-4000-8000-000000000006','voice-a',6,'mic_only','keep','ready',4,NULL,NULL,1,NULL,'2026-12-01T17:00:00Z',NULL,'2026-12-03T00:00:00Z','2026-12-01T18:00:00Z','2026-12-02T00:00:00Z'),
        ('00000000-0000-4000-8000-000000000007','voice-b',1,'mic_only','keep','uploading',0,NULL,NULL,0,NULL,'2026-12-01T17:00:00Z',NULL,NULL,NULL,'2026-12-02T00:00:00Z');
      INSERT INTO voice_stt_jobs(user_id,recording_id,track_role,provider,status,stage_version,attempts,error_code) VALUES
        ('voice-a','00000000-0000-4000-8000-000000000001','mic','gemini','failed',3,3,'http_error'),
        ('voice-a','00000000-0000-4000-8000-000000000003','mic','gemini','processing',2,1,NULL);
      INSERT INTO voice_speakers(id,user_id,recording_id,raw_label,role) VALUES
        ('00000000-0000-4000-8000-0000000000b1','voice-a','00000000-0000-4000-8000-000000000004','self','self');
      INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text) VALUES
        ('voice-a','00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-0000000000b1',0,0,1000,'Fictional words about the Ridgeway budget.');
      INSERT INTO voice_summaries(user_id,recording_id,version,model,is_current,markdown,structured_json) VALUES
        ('voice-a','00000000-0000-4000-8000-000000000005',1,'fixture','true','- The Ridgeway budget moved.','{"tldr":"It moved."}');
      INSERT INTO voice_chunks(user_id,recording_id,chunk_index,kind,start_ms,end_ms,content) VALUES
        ('voice-a','00000000-0000-4000-8000-000000000004',0,'transcript',0,1000,'Fictional words about the Ridgeway budget.');
      INSERT INTO voice_usage_reservations(recording_id,user_id,period_key,reserved_seconds,settled_at) VALUES
        ('00000000-0000-4000-8000-000000000002','voice-a','early:2026-12',600,NULL),
        ('00000000-0000-4000-8000-000000000004','voice-a','early:2026-12',60,'2026-12-01T18:30:00Z');
    `);
    const tables = [
      "voice_accounts",
      "voice_recordings",
      "voice_stt_jobs",
      "voice_speakers",
      "voice_segments",
      "voice_summaries",
      "voice_chunks",
      "voice_usage_reservations",
    ];
    const snapshot = async () =>
      Object.fromEntries(
        await Promise.all(
          tables.map(async (t) => [
            t,
            (await pg.query(`SELECT * FROM ${t} ORDER BY 1, 2`)).rows,
          ]),
        ),
      );
    const before = await snapshot();
    const startedAt = (await pg.query<{ now: Date }>("SELECT now() AS now"))
      .rows[0]!.now;
    await through(at + 1);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    // Every row and every column 0019 had is unchanged.
    const after = await snapshot();
    const added = {
      voice_accounts: ["writes_settle_at"],
      voice_recordings: [
        "attempts",
        "next_attempt_at",
        "person_retries",
        "resummarize_requests",
        "status_changed_at",
      ],
    } as Record<string, string[]>;
    for (const t of tables)
      expect(
        (after[t] as Record<string, unknown>[]).map((row) =>
          Object.fromEntries(
            Object.entries(row).filter(([k]) => !added[t]?.includes(k)),
          ),
        ),
      ).toEqual(before[t]);
    // The new columns: every recording starts a fresh schedule (no attempts
    // carried from the old counters, its next try due now, so the reaper
    // takes up a stage that was running), the person's counters at 0, and
    // its status clock started now, so no audio goes sooner than before.
    const recordings = (
      await pg.query<{
        attempts: number;
        next_attempt_at: Date;
        person_retries: number;
        resummarize_requests: number;
        status_changed_at: Date;
      }>(
        "SELECT attempts,next_attempt_at,person_retries,resummarize_requests,status_changed_at FROM voice_recordings ORDER BY id",
      )
    ).rows;
    expect(recordings).toHaveLength(7);
    for (const row of recordings) {
      expect([
        row.attempts,
        row.person_retries,
        row.resummarize_requests,
      ]).toEqual([0, 0, 0]);
      expect(row.next_attempt_at.getTime()).toBe(
        row.status_changed_at.getTime(),
      );
      expect(row.status_changed_at.getTime()).toBeGreaterThanOrEqual(
        startedAt.getTime(),
      );
    }
    expect(
      (await pg.query("SELECT writes_settle_at FROM voice_accounts")).rows,
    ).toEqual([{ writes_settle_at: null }, { writes_settle_at: null }]);
    expect(
      (await pg.query("SELECT singleton,orphan_cursor FROM voice_reaper")).rows,
    ).toEqual([{ singleton: 1, orphan_cursor: null }]);
    // The check holds for every row, validated as it was added; the indexes
    // are built and valid, and the partial ones hold exactly the rows their
    // scans want.
    expect(
      (
        await pg.query(
          "SELECT convalidated FROM pg_constraint WHERE conname='voice_recordings_retries'",
        )
      ).rows,
    ).toEqual([{ convalidated: true }]);
    const indexes = [
      "voice_recordings_due",
      "voice_recordings_paused",
      "voice_recordings_delete_after_stt",
      "voice_recordings_audio_claimed",
      "voice_recordings_pending",
      "voice_segments_speaker",
      "voice_usage_reservations_open",
      "voice_chunks_user_tsv",
    ];
    expect(
      (
        await pg.query<{ name: string }>(
          `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname = ANY($1) AND i.indisvalid AND i.indisready ORDER BY 1`,
          [indexes],
        )
      ).rows.map((r) => r.name),
    ).toEqual([...indexes].sort());
    await pg.exec("SET enable_seqscan = off");
    /** The recordings a query finds (the last digit of each id), read
     * through the index named. */
    const ids = async (query: string, index: string) => {
      const plan = (
        await pg.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query}`)
      ).rows
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(plan).toContain(index);
      return (await pg.query<{ id: string }>(query)).rows.map((r) =>
        r.id.slice(-1),
      );
    };
    expect(
      await ids(
        "SELECT id FROM voice_recordings WHERE deleted_at IS NULL AND status IN ('transcribing','transcript_ready','summarizing') ORDER BY next_attempt_at, id",
        "voice_recordings_due",
      ),
    ).toEqual(["3", "4"]);
    expect(
      await ids(
        "SELECT id FROM voice_recordings WHERE deleted_at IS NULL AND status='quota_paused' ORDER BY status_changed_at",
        "voice_recordings_paused",
      ),
    ).toEqual(["2"]);
    expect(
      await ids(
        "SELECT id FROM voice_recordings WHERE deleted_at IS NULL AND status IN ('uploading','quota_paused') ORDER BY id",
        "voice_recordings_pending",
      ),
    ).toEqual(["2", "7"]);
    expect(
      (
        await pg.query(
          "SELECT recording_id FROM voice_chunks WHERE user_id='voice-a' AND tsv @@ to_tsquery('simple','ridgeway')",
        )
      ).rows,
    ).toHaveLength(1);
    await pg.exec("RESET enable_seqscan");
    // No 0019 row can break the new check (its columns are new, every one
    // 0); a row that would is refused from now on, never changed.
    await expect(
      pg.query(
        "UPDATE voice_recordings SET attempts=-1 WHERE id='00000000-0000-4000-8000-000000000001'",
      ),
    ).rejects.toThrow(/voice_recordings_retries/);

    // 0021 on rows as the release before it leaves them: a recording's
    // replaced summaries kept beside its newest (is_current false), and data
    // in every table and column 0021 drops.
    const at21 = entries.findIndex((e) => e.tag.startsWith("0021_"));
    expect(at21).toBe(at + 1);
    await pg.exec(`
      UPDATE voice_summaries SET is_current=false;
      INSERT INTO voice_summaries(user_id,recording_id,version,template_id,model,is_current,markdown) VALUES
        ('voice-a','00000000-0000-4000-8000-000000000005',2,'fixture','fixture',false,'- Second.'),
        ('voice-a','00000000-0000-4000-8000-000000000005',3,'fixture','fixture',true,'- Third, the newest.'),
        ('voice-a','00000000-0000-4000-8000-000000000004',1,NULL,'fixture',true,'- The only one.');
      INSERT INTO voice_byok_keys(user_id,provider,key_version,wrapped_dek,ciphertext,nonce,last4) VALUES
        ('voice-a','gemini',1,'\\x00','\\x00','\\x000000000000000000000000','abcd');
      INSERT INTO voice_people(id,user_id,canonical_name) VALUES
        ('00000000-0000-4000-8000-0000000000c1','voice-a','Dana Ortiz');
      UPDATE voice_speakers SET person_id='00000000-0000-4000-8000-0000000000c1';
      UPDATE voice_accounts SET byok_stt_provider='gemini',byok_stt_model='fixture-model' WHERE user_id='voice-a';
      UPDATE voice_recordings SET used_byok=true,time_anchors='{"mic":0}',language_mode='en',requested_template_id='fixture' WHERE id='00000000-0000-4000-8000-000000000004';
      UPDATE voice_chunks SET speaker_ids=ARRAY['00000000-0000-4000-8000-0000000000b1'::uuid];
      INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds,byok_seconds,gemini_seconds) VALUES
        ('voice-a','early:2026-12',60,5,120);
    `);
    const dropped = {
      voice_accounts: ["byok_stt_provider", "byok_stt_model"],
      voice_recordings: [
        "requested_template_id",
        "language_mode",
        "used_byok",
        "summarize_attempts",
        "time_anchors",
      ],
      voice_speakers: ["person_id"],
      voice_summaries: ["template_id", "is_current"],
      voice_chunks: ["speaker_ids"],
      voice_usage_periods: ["byok_seconds"],
    } as Record<string, string[]>;
    const kept = [
      "voice_accounts",
      "voice_recordings",
      "voice_speakers",
      "voice_segments",
      "voice_chunks",
      "voice_usage_reservations",
      "voice_usage_periods",
    ];
    /** Each kept table's rows, without the columns 0021 drops. */
    const survivors = async () =>
      Object.fromEntries(
        await Promise.all(
          kept.map(async (t) => [
            t,
            (await pg.query(`SELECT * FROM ${t} ORDER BY 1, 2`)).rows.map(
              (row) =>
                Object.fromEntries(
                  Object.entries(row as Record<string, unknown>).filter(
                    ([k]) => !dropped[t]?.includes(k),
                  ),
                ),
            ),
          ]),
        ),
      );
    const summaries = async () =>
      (
        await pg.query(
          "SELECT recording_id,version,markdown FROM voice_summaries ORDER BY recording_id,version",
        )
      ).rows;
    const tablesLeft = async () =>
      (
        await pg.query<{ t: string }>(
          "SELECT relname AS t FROM pg_class WHERE relname = ANY($1) ORDER BY 1",
          [
            [
              "voice_byok_keys",
              "voice_people",
              "voice_stt_jobs",
              "voice_chunks_speaker_names",
              "voice_recordings_active_stage",
              "voice_summaries_current",
            ],
          ],
        )
      ).rows.map((r) => r.t);
    const columnsLeft = async () =>
      (
        await pg.query<{ c: string }>(
          "SELECT table_name||'.'||column_name AS c FROM information_schema.columns WHERE table_schema='public' AND table_name||'.'||column_name = ANY($1) ORDER BY 1",
          [
            Object.entries(dropped).flatMap(([t, cs]) =>
              cs.map((c) => `${t}.${c}`),
            ),
          ],
        )
      ).rows.map((r) => r.c);
    const beforeDrop = {
      rows: await survivors(),
      summaries: await summaries(),
      tables: await tablesLeft(),
      columns: await columnsLeft(),
    };
    expect(beforeDrop.summaries).toHaveLength(4);
    expect(beforeDrop.tables).toHaveLength(6);
    expect(beforeDrop.columns).toHaveLength(12);
    const applied = async () =>
      (await pg.query("SELECT hash FROM drizzle.__drizzle_migrations")).rows
        .length;
    expect(await applied()).toBe(at + 1);
    await through(at21 + 1);
    // A row still holding the status the new check refuses: the migration
    // fails whole, dropping and deleting nothing.
    await pg.exec(
      "UPDATE voice_recordings SET status='byok_key_error' WHERE id='00000000-0000-4000-8000-000000000007'",
    );
    await expect(
      migrate(drizzle(pg), { migrationsFolder: scratch }),
    ).rejects.toMatchObject({
      cause: {
        message:
          'check constraint "voice_recordings_status" of relation "voice_recordings" is violated by some row',
      },
    });
    expect(await applied()).toBe(at + 1);
    await pg.exec(
      "UPDATE voice_recordings SET status='uploading' WHERE id='00000000-0000-4000-8000-000000000007'",
    );
    expect({
      rows: await survivors(),
      summaries: await summaries(),
      tables: await tablesLeft(),
      columns: await columnsLeft(),
    }).toEqual(beforeDrop);
    // Without it: each recording keeps only its newest summary, the dropped
    // tables, indexes and columns are gone, and every other row and column
    // is as it was.
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    expect(await applied()).toBe(at21 + 1);
    expect(await summaries()).toEqual([
      {
        recording_id: "00000000-0000-4000-8000-000000000004",
        version: 1,
        markdown: "- The only one.",
      },
      {
        recording_id: "00000000-0000-4000-8000-000000000005",
        version: 3,
        markdown: "- Third, the newest.",
      },
    ]);
    expect(await tablesLeft()).toEqual([]);
    expect(await columnsLeft()).toEqual([]);
    expect(await survivors()).toEqual(beforeDrop.rows);
    // One summary a recording from now on.
    await expect(
      pg.query(
        "INSERT INTO voice_summaries(user_id,recording_id,version,model,markdown) VALUES ('voice-a','00000000-0000-4000-8000-000000000004',2,'fixture','- Another.')",
      ),
    ).rejects.toThrow(/voice_summaries_recording/);
  } finally {
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("native 008 links each authorized registration from what survives, by identity incarnation, and applies deletion's rule to deleted identities' registrations", async () => {
  const native = (name: string) =>
    Bun.file(
      new URL(`../../apps/auth/migrations/${name}`, import.meta.url),
    ).text();
  const pg = await pglite();
  try {
    await migrate(drizzle(pg), {
      migrationsFolder: new URL("../drizzle/", import.meta.url).pathname,
    });
    await pg.query("SELECT set_config('milton.retained_logins','[]',false)");
    await pg.exec(await native("000-owner-prerequisites.sql"));
    for (const name of AUTH_MIGRATIONS.filter((n) => n < "008"))
      await pg.exec(await native(`${name}.up.sql`));
    // Rows 001-007 left behind, written directly (the gates are bypassed): two
    // live accounts; one deleted before 008, whose consents and tokens went
    // with it; and an earlier identity under u1's ID (incarnation "old"),
    // deleted before u1 was made. Each client's name says what 008 should do.
    await pg.exec(`SET session_replication_role=replica;
      INSERT INTO milton_auth."user"(id,name,email,"emailVerified","createdAt","updatedAt","miltonIdentityIncarnation") VALUES
        ('u1','A','a@example.invalid',true,now(),now(),'i1'),('u2','B','b@example.invalid',true,now(),now(),'i2');
      INSERT INTO milton_auth."oauthClient"(id,"clientId","redirectUris",name,contacts) VALUES
        ('c1','consented','[]','keep','["c@example.invalid"]'),('c2','bound','[]','keep',NULL),
        ('c3','disconnected','[]','keep',NULL),('c4','app','[]','keep',NULL),('c5','pending','[]','keep',NULL),
        ('c6','gone-bound','[]','delete',NULL),('c7','gone-disconnected','[]','delete',NULL),
        ('c8','gone-shared','[]','clear','["s@example.invalid"]'),('c9','earlier-identity','[]','delete',NULL);
      INSERT INTO milton_guard.first_party_policy VALUES('app');
      INSERT INTO milton_auth."oauthConsent"(id,"clientId","userId",scopes,"createdAt","updatedAt") VALUES('k1','consented','u1','[]',now(),now());
      INSERT INTO milton_guard.authorization_binding(reference,flow_key,origin_user,origin_session,"miltonIdentityIncarnation","miltonSecurityGeneration",client_id,resources,requested_scopes,final_scopes,state) VALUES
        ('r1','f1','u2','s','i2','g','bound','{}','{}','{milton:read}','revoked'),
        ('r2','f2','u1','s','i1','g','app','{}','{}','{openid}','active'),
        ('r3','f3','u1','s','i1','g','pending','{}','{}',NULL,'pending'),
        ('r4','f4','gone','s','i','g','gone-bound','{}','{}','{milton:read}','revoked'),
        ('r5','f5','gone','s','i','g','pending','{}','{}',NULL,'revoked'),
        ('r6','f6','u1','s','old','g','pending','{}','{}',NULL,'revoked');
      INSERT INTO milton_guard.security_operation(operation_id,origin_user,incarnation,client_id,kind,targets,progress) VALUES
        ('o1','u1','i1','disconnected','disconnect','{}','complete'),
        ('o2','gone','i','gone-disconnected','disconnect','{}','complete'),
        ('o3','gone','i','gone-shared','disconnect','{}','complete'),
        ('o4','u2','i2','gone-shared','disconnect','{}','complete'),
        ('o5','gone','i',NULL,'delete','{r5}','tokens-cleaned'),
        ('o6','u1','old','earlier-identity','disconnect','{}','complete');
      SET session_replication_role=origin;`);
    await pg.exec(await native("008-deletion-links.up.sql"));
    // Even a disconnected registration whose binding and consent are gone is
    // linked; Milton's app, an unconsented flow and an earlier identity's
    // registration are not.
    expect(
      (
        await pg.query(
          "SELECT origin_user,client_id FROM milton_guard.client_link ORDER BY 1,2",
        )
      ).rows,
    ).toEqual([
      { origin_user: "u1", client_id: "consented" },
      { origin_user: "u1", client_id: "disconnected" },
      { origin_user: "u2", client_id: "bound" },
      { origin_user: "u2", client_id: "gone-shared" },
    ]);
    // A refresh cannot restore what was cleared.
    await pg.exec(
      `UPDATE milton_auth."oauthClient" SET name='restored',contacts='["r@example.invalid"]' WHERE "clientId"='gone-shared'`,
    );
    expect(
      (
        await pg.query(
          `SELECT "clientId",name,contacts FROM milton_auth."oauthClient" ORDER BY 1`,
        )
      ).rows,
    ).toEqual([
      { clientId: "app", name: "keep", contacts: null },
      { clientId: "bound", name: "keep", contacts: null },
      { clientId: "consented", name: "keep", contacts: ["c@example.invalid"] },
      { clientId: "disconnected", name: "keep", contacts: null },
      { clientId: "gone-shared", name: null, contacts: null },
      { clientId: "pending", name: "keep", contacts: null },
    ]);
    // The deleted account's bindings go, except one an unfinished operation names.
    expect(
      (
        await pg.query(
          "SELECT reference FROM milton_guard.authorization_binding ORDER BY 1",
        )
      ).rows,
    ).toEqual([
      { reference: "r1" },
      { reference: "r2" },
      { reference: "r3" },
      { reference: "r5" },
    ]);
  } finally {
    await pg.close();
  }
});

test("native 012 refuses until owner file 018 creates the voice login, then grants it the two status checks, and 013 leaves only the binding check", async () => {
  const native = (name: string) =>
    Bun.file(
      new URL(`../../apps/auth/migrations/${name}`, import.meta.url),
    ).text();
  const pg = await pglite();
  try {
    await pg.query("SELECT set_config('milton.retained_logins','[]',false)");
    await pg.exec(await native("000-owner-prerequisites.sql"));
    await pg.exec("SET ROLE milton_auth_owner");
    const at = AUTH_MIGRATIONS.indexOf("012-voice-auth-grants");
    for (const name of AUTH_MIGRATIONS.slice(0, at))
      await pg.exec(await native(`${name}.up.sql`));
    const grants = await native("012-voice-auth-grants.up.sql");
    await expect(pg.exec(grants)).rejects.toThrow(/018-voice-roles\.sql first/);
    await pg.exec(
      "RESET ROLE; CREATE ROLE milton_voice_runtime NOLOGIN NOINHERIT; SET ROLE milton_auth_owner",
    );
    await pg.exec(grants);
    const granted = async () =>
      (
        await pg.query<Record<string, boolean>>(
          `SELECT has_function_privilege('milton_voice_runtime','milton_guard.binding_status(text,text,text,text[],text[])','EXECUTE') binding,
            has_function_privilege('milton_voice_runtime','milton_guard.connection_key_status(text,text,text)','EXECUTE') key,
            has_function_privilege('milton_voice_runtime','milton_guard.begin_operation(text,text,text,text,text)','EXECUTE') lifecycle,
            has_function_privilege('milton_voice_runtime','milton_guard.bind_flow(text,text,text,text,text[],text[],boolean)','EXECUTE') bind,
            has_table_privilege('milton_voice_runtime','milton_guard.authorization_binding','SELECT') bindings`,
        )
      ).rows[0];
    expect(await granted()).toEqual({
      binding: true,
      key: true,
      lifecycle: false,
      bind: false,
      bindings: false,
    });
    // 013, run twice: the voice API refuses connection keys, so the key
    // check goes and the binding check stays.
    for (let n = 0; n < 2; n++)
      await pg.exec(await native("013-voice-drop-key-status.up.sql"));
    expect(await granted()).toEqual({
      binding: true,
      key: false,
      lifecycle: false,
      bind: false,
      bindings: false,
    });
  } finally {
    await pg.close();
  }
});

test("native 010 skips malformed verification values in cleanup_operation while keeping its security metadata and privileges", async () => {
  const native = (name: string) =>
    Bun.file(
      new URL(`../../apps/auth/migrations/${name}`, import.meta.url),
    ).text();
  const pg = await pglite();
  try {
    await pg.query("SELECT set_config('milton.retained_logins','[]',false)");
    await pg.exec(await native("000-owner-prerequisites.sql"));
    // Native 012 needs the voice login owner file 018 creates.
    await pg.exec("CREATE ROLE milton_voice_runtime NOLOGIN NOINHERIT");
    await pg.exec("SET ROLE milton_auth_owner");
    const procMeta = async () =>
      (
        await pg.query<{
          owner: string;
          definer: boolean;
          search_path_ok: boolean;
          acl: string | null;
          public_acl: boolean;
          public_exec: boolean;
          app_exec: boolean;
          auth_exec: boolean;
          mcp_exec: boolean;
        }>(
          `SELECT p.proowner::regrole::text AS owner,
            p.prosecdef AS definer,
            p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'] AS search_path_ok,
            p.proacl::text AS acl,
            p.proacl IS NULL OR EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_acl,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
            has_function_privilege('milton_app_runtime', p.oid, 'EXECUTE') AS app_exec,
            has_function_privilege('milton_auth_runtime', p.oid, 'EXECUTE') AS auth_exec,
            has_function_privilege('milton_mcp_runtime', p.oid, 'EXECUTE') AS mcp_exec
           FROM pg_proc p
           WHERE p.oid = 'milton_guard.cleanup_operation(text,integer)'::regprocedure`,
        )
      ).rows[0];
    let before010: Awaited<ReturnType<typeof procMeta>> | undefined;
    for (const name of AUTH_MIGRATIONS) {
      if (name === "010-safe-cleanup-json") before010 = await procMeta();
      await pg.exec(await native(`${name}.up.sql`));
    }
    const expectedMeta = {
      owner: "milton_auth_owner",
      definer: true,
      search_path_ok: true,
      acl: before010?.acl ?? null,
      public_acl: false,
      public_exec: false,
      app_exec: true,
      auth_exec: false,
      mcp_exec: false,
    };
    expect(before010).toEqual(expectedMeta);
    expect(await procMeta()).toEqual(before010);

    const opId = "00000000-0000-4000-8000-000000000010";
    await pg.exec(`
      INSERT INTO milton_auth."user"(id,name,email,"emailVerified","createdAt","updatedAt","miltonIdentityIncarnation")
      VALUES ('u1','A','a@example.invalid',true,now(),now(),'i1');
      INSERT INTO milton_guard.authorization_binding(reference,flow_key,origin_user,origin_session,"miltonIdentityIncarnation","miltonSecurityGeneration",client_id,resources,requested_scopes,final_scopes,state)
      VALUES ('ref-1','f1','u1','s1','i1','g1','c1','{}','{}','{milton:read}','active');
      INSERT INTO milton_auth.verification(id,identifier,value,"expiresAt","createdAt","updatedAt") VALUES
        ('bad-brace','id-1','{',now()+interval '1 hour',now(),now()),
        ('bad-nul','id-2','placeholder',now()+interval '1 hour',now(),now()),
        ('bad-overflow','id-3','placeholder',now()+interval '1 hour',now(),now()),
        ('valid-match','id-4','{"referenceId":"ref-1"}',now()+interval '1 hour',now(),now());
      UPDATE milton_auth.verification SET value = '{"referenceId":"\\u0000"}' WHERE id = 'bad-nul';
      UPDATE milton_auth.verification SET value = '{"n":1e200000}' WHERE id = 'bad-overflow';
    `);
    await pg.exec("SET ROLE milton_app_runtime");
    await pg.query("SELECT milton_guard.begin_operation($1,$2,$3,$4,$5)", [
      opId,
      "u1",
      "i1",
      "c1",
      "disconnect",
    ]);
    const res = await pg.query<{ progress: string }>(
      "SELECT milton_guard.cleanup_operation($1,16) AS progress",
      [opId],
    );
    expect(res.rows[0]?.progress).toBe("complete");

    await pg.exec("RESET ROLE");
    await pg.exec("SET ROLE milton_auth_owner");
    expect(
      (
        await pg.query<{ id: string; value: string }>(
          "SELECT id, value FROM milton_auth.verification ORDER BY id",
        )
      ).rows,
    ).toEqual([
      { id: "bad-brace", value: "{" },
      { id: "bad-nul", value: String.raw`{"referenceId":"\u0000"}` },
      { id: "bad-overflow", value: '{"n":1e200000}' },
    ]);
  } finally {
    await pg.close();
  }
});
