import { afterAll, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertJournalMatchesSqlFiles,
  DROP_OLD_WRITING_TAG,
  DROP_RETIRED_WRITING_TAG,
  DROP_VOICE_UNUSED_TAG,
  FIRST_VOICE_AUTH_MIGRATION,
  LAST_PRE_DROP_OWNER_FILE,
  LAST_PRE_RETIRED_DROP_OWNER_FILE,
  LAST_PRE_VOICE_DROP_OWNER_FILE,
  loadBootstrapManifest,
} from "./fresh-schema";
import { AUTH_MIGRATIONS } from "../../apps/auth/scripts/migrations";
import { pglite } from "./local-store";

const INVENTORY = "docs/deletion-inventory.txt";
const CLASSES = ["deleted", "hidden", "retained", "not-personal"];
const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

/** A fresh schema from all three tracks, applied in the shared 10-phase order
 * from fresh-schema.ts: Drizzle through 0012, native auth through 011, owner
 * files through 015, Drizzle 0013..0017, owner file 016, Drizzle 0018..0020,
 * owner files 017..020, Drizzle 0021+, owner files after 020, then native auth
 * from 012 onward (docs/database.md). */
async function freshSchema() {
  const manifest = loadBootstrapManifest(root);
  const pg = await pglite();
  const scratch = await mkdtemp(join(tmpdir(), "milton-inventory-"));
  try {
    await cp(manifest.drizzleDir, scratch, { recursive: true });
    const writeJournalThrough = (count: number) =>
      writeFile(
        join(scratch, "meta/_journal.json"),
        JSON.stringify({
          ...manifest.journal,
          entries: manifest.journal.entries.slice(0, count),
        }),
      );
    // Phase 1: Drizzle through 0012.
    await writeJournalThrough(manifest.preDropDrizzleTags.length);
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    // Phase 2: Native auth through 011. The audited inventory: this cluster has no other logins.
    await pg.query("SELECT set_config('milton.retained_logins','[]',false)");
    await pg.exec(
      readFileSync(
        join(manifest.authMigrationsDir, manifest.authPrerequisitesFile),
        "utf8",
      ),
    );
    for (const file of manifest.authMigrationFiles)
      await pg.exec(
        readFileSync(join(manifest.authMigrationsDir, file), "utf8"),
      );
    // Phase 3: Owner files through 015 (007-role-timeouts sets role options in database milton).
    await pg.exec("CREATE DATABASE milton");
    for (const file of manifest.preDropOwnerFiles)
      await pg.exec(readFileSync(join(manifest.migrationsDir, file), "utf8"));
    // Phase 4: Drizzle 0013 through 0017 (before 0018 drops tables 016 grants on).
    await writeJournalThrough(
      manifest.preDropDrizzleTags.length +
        manifest.preRetiredDropDrizzleTags.length,
    );
    await migrate(drizzle(pg), { migrationsFolder: scratch });
    // Phase 5: Owner file 016.
    for (const file of manifest.preRetiredDropOwnerFiles)
      await pg.exec(readFileSync(join(manifest.migrationsDir, file), "utf8"));
    // Phase 6: Drizzle 0018 through 0020 (before 0021 drops what 018 names).
    await writeJournalThrough(
      manifest.preDropDrizzleTags.length +
        manifest.preRetiredDropDrizzleTags.length +
        manifest.postRetiredDropDrizzleTags.length,
    );
    await migrate(drizzle(pg), { migrationsFolder: scratch });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  // Phase 7: Owner files 017 through 020.
  for (const file of manifest.postRetiredDropOwnerFiles)
    await pg.exec(readFileSync(join(manifest.migrationsDir, file), "utf8"));
  // Phase 8: Drizzle from 0021 onward.
  await migrate(drizzle(pg), { migrationsFolder: manifest.drizzleDir });
  // Phase 9: Owner files after 020.
  for (const file of manifest.postVoiceDropOwnerFiles)
    await pg.exec(readFileSync(join(manifest.migrationsDir, file), "utf8"));
  // Phase 10: Native auth from 012 onward (after 018 creates the voice login).
  for (const file of manifest.postVoiceAuthMigrationFiles)
    await pg.exec(readFileSync(join(manifest.authMigrationsDir, file), "utf8"));
  return pg;
}
const schema = freshSchema();
afterAll(async () => (await schema).close());

/** Every column of a table or materialized view the migrations create whose type
 * can hold text: string types (text, varchar, char, name), JSON, bytea, tsvector,
 * XML and enums, and arrays, domains and composites of them, resolved recursively. */
async function textColumns(pg: PGlite) {
  type Type = {
    oid: number;
    typtype: string;
    typcategory: string;
    typname: string;
    typbasetype: number;
    typelem: number;
    typrelid: number;
  };
  const types = new Map(
    (
      await pg.query<Type>(
        "SELECT oid::int,typtype,typcategory,typname,typbasetype::int,typelem::int,typrelid::int FROM pg_type",
      )
    ).rows.map((t) => [t.oid, t]),
  );
  const attributes = (
    await pg.query<{
      relid: number;
      typid: number;
      relkind: string;
      schema: string;
      table: string;
      column: string;
      type: string;
    }>(
      `SELECT a.attrelid::int AS relid, a.atttypid::int AS typid, c.relkind, n.nspname AS schema,
         n.nspname||'.'||c.relname AS table, a.attname AS column, format_type(a.atttypid,a.atttypmod) AS type
       FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE a.attnum>0 AND NOT a.attisdropped ORDER BY 5,6`,
    )
  ).rows;
  const fields = Map.groupBy(attributes, (a) => a.relid);
  const known = new Map<number, boolean>();
  const bearing = (oid: number): boolean => {
    const t = types.get(oid);
    if (!t || known.has(oid)) return known.get(oid) ?? false;
    known.set(oid, false); // a type cannot contain itself
    const result =
      t.typtype === "d"
        ? bearing(t.typbasetype)
        : t.typcategory === "A"
          ? bearing(t.typelem)
          : t.typtype === "c"
            ? (fields.get(t.typrelid) ?? []).some((a) => bearing(a.typid))
            : t.typtype === "e" ||
              t.typcategory === "S" ||
              ["json", "jsonb", "bytea", "tsvector", "xml"].includes(t.typname);
    known.set(oid, result);
    return result;
  };
  return attributes.filter(
    (a) =>
      ["r", "p", "m"].includes(a.relkind) &&
      !["pg_catalog", "information_schema", "drizzle"].includes(a.schema) &&
      !a.schema.startsWith("pg_") &&
      bearing(a.typid),
  );
}

/** Every column missing from, or listed in but absent from, the inventory. */
function unclassified(
  columns: { table: string; column: string; type: string }[],
  inventory: string,
) {
  const failures: string[] = [];
  const listed = new Set<string>();
  for (const [n, line] of inventory.split("\n").entries()) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [table, kind, names, reason, extra] = line
      .split("|")
      .map((s) => s.trim());
    if (
      !table ||
      !CLASSES.includes(kind ?? "") ||
      !names ||
      !reason ||
      extra !== undefined
    ) {
      failures.push(
        `${INVENTORY}:${n + 1}: expected "schema.table | ${CLASSES.join(" or ")} | columns | reason"`,
      );
      continue;
    }
    for (const column of names.split(/\s+/)) {
      const key = `${table}.${column}`;
      if (listed.has(key))
        failures.push(`${INVENTORY}:${n + 1}: ${key} is listed twice`);
      listed.add(key);
    }
  }
  for (const { table, column, type } of columns)
    if (!listed.delete(`${table}.${column}`))
      failures.push(
        `${table}.${column} (${type}) is not in ${INVENTORY}: add it to a ${table} line as ${CLASSES.join(", ")}, with the reason`,
      );
  for (const key of listed)
    failures.push(
      `${INVENTORY} lists ${key}, which a fresh schema does not have; remove it`,
    );
  return failures;
}

test(`every text-bearing column in a fresh schema is classified in ${INVENTORY}`, async () => {
  expect(
    unclassified(await textColumns(await schema), read(INVENTORY)),
  ).toEqual([]);
});

test("anonymous client registrations' free-text fields are classed retained, not not-personal", () => {
  const line = read(INVENTORY)
    .split("\n")
    .find((l) => l.startsWith("milton_auth.oauthClient | retained |"));
  expect(line?.split("|")[2]?.trim().split(/\s+/)).toEqual(
    expect.arrayContaining([
      "name",
      "contacts",
      "uri",
      "icon",
      "tos",
      "policy",
    ]),
  );
});

test("a domain, enum or composite over text, and a materialized view, count as text-bearing", async () => {
  const pg = await schema;
  await pg.exec(`BEGIN;
    CREATE DOMAIN public.memo_payload AS jsonb;
    CREATE DOMAIN public.memo_label AS public.memo_payload;
    CREATE TYPE public.mood AS ENUM ('plain');
    CREATE TYPE public.pair AS (label text, n integer);
    CREATE TYPE public.nest AS (inner_pair public.pair);
    CREATE TABLE public.fictional(id integer, payload public.memo_payload, label public.memo_label, mood public.mood, pair public.nest[]);
    CREATE MATERIALIZED VIEW public.fictional_view AS SELECT 'x'::text AS note;`);
  try {
    expect(unclassified(await textColumns(pg), read(INVENTORY))).toEqual([
      "public.fictional.label (memo_label) is not in docs/deletion-inventory.txt: add it to a public.fictional line as deleted, hidden, retained, not-personal, with the reason",
      "public.fictional.mood (mood) is not in docs/deletion-inventory.txt: add it to a public.fictional line as deleted, hidden, retained, not-personal, with the reason",
      "public.fictional.pair (nest[]) is not in docs/deletion-inventory.txt: add it to a public.fictional line as deleted, hidden, retained, not-personal, with the reason",
      "public.fictional.payload (memo_payload) is not in docs/deletion-inventory.txt: add it to a public.fictional line as deleted, hidden, retained, not-personal, with the reason",
      "public.fictional_view.note (text) is not in docs/deletion-inventory.txt: add it to a public.fictional_view line as deleted, hidden, retained, not-personal, with the reason",
    ]);
  } finally {
    await pg.exec("ROLLBACK");
  }
});

test("fresh-schema manifest stays CLI-safe, handles percent-encoded paths, ignores non-.sql files and checks the journal", async () => {
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(
    read("server/test/fresh-schema.ts"),
  );
  expect(imports.map((imp) => imp.path)).not.toContain("bun:test");

  const real = loadBootstrapManifest(root);
  const scratch = await mkdtemp(join(tmpdir(), "milton fresh schema "));
  try {
    await mkdir(join(scratch, "server"), { recursive: true });
    await cp(real.drizzleDir, join(scratch, "server", "drizzle"), {
      recursive: true,
    });
    await cp(real.migrationsDir, join(scratch, "server", "migrations"), {
      recursive: true,
    });
    await writeFile(join(scratch, "server", "drizzle", "README.md"), "note\n");
    await writeFile(join(scratch, "server", "migrations", ".DS_Store"), "x\n");
    await writeFile(
      join(scratch, "server", "migrations", "README.md"),
      "note\n",
    );

    const encodedUrl = pathToFileURL(scratch + "/");
    expect(encodedUrl.href).toContain("%20");
    const loaded = loadBootstrapManifest(encodedUrl);
    expect(loaded.preDropDrizzleTags).toEqual(real.preDropDrizzleTags);
    expect(loaded.preRetiredDropDrizzleTags).toEqual(
      real.preRetiredDropDrizzleTags,
    );
    expect(loaded.preRetiredDropDrizzleTags[0]).toBe(DROP_OLD_WRITING_TAG);
    expect(loaded.postRetiredDropDrizzleTags).toEqual(
      real.postRetiredDropDrizzleTags,
    );
    expect(loaded.postRetiredDropDrizzleTags[0]).toBe(DROP_RETIRED_WRITING_TAG);
    expect(loaded.postVoiceDropDrizzleTags).toEqual(
      real.postVoiceDropDrizzleTags,
    );
    expect(loaded.postVoiceDropDrizzleTags[0]).toBe(DROP_VOICE_UNUSED_TAG);
    expect(loaded.preDropOwnerFiles).toEqual(real.preDropOwnerFiles);
    expect(loaded.preDropOwnerFiles.at(-1)).toBe(LAST_PRE_DROP_OWNER_FILE);
    expect(loaded.preRetiredDropOwnerFiles).toEqual(
      real.preRetiredDropOwnerFiles,
    );
    expect(loaded.preRetiredDropOwnerFiles.at(-1)).toBe(
      LAST_PRE_RETIRED_DROP_OWNER_FILE,
    );
    expect(loaded.postRetiredDropOwnerFiles).toEqual(
      real.postRetiredDropOwnerFiles,
    );
    expect(loaded.postRetiredDropOwnerFiles.at(-1)).toBe(
      LAST_PRE_VOICE_DROP_OWNER_FILE,
    );
    expect(loaded.postVoiceDropOwnerFiles).toEqual(
      real.postVoiceDropOwnerFiles,
    );
    expect(loaded.postVoiceAuthMigrationFiles[0]).toBe(
      `${FIRST_VOICE_AUTH_MIGRATION}.up.sql`,
    );
    expect([
      ...loaded.authMigrationFiles,
      ...loaded.postVoiceAuthMigrationFiles,
    ]).toEqual(AUTH_MIGRATIONS.map((name) => `${name}.up.sql`));
    expect(loaded.preDropOwnerFiles).not.toContain(".DS_Store");
    expect(loaded.preRetiredDropOwnerFiles).not.toContain(".DS_Store");
    expect(loaded.postRetiredDropOwnerFiles).not.toContain("README.md");

    await writeFile(
      join(scratch, "server", "drizzle", "9999_extra.sql"),
      "SELECT 1;\n",
    );
    expect(() =>
      assertJournalMatchesSqlFiles(loaded.journal, loaded.drizzleDir),
    ).toThrow(/journal lists every writing migration file/);
    expect(() => loadBootstrapManifest(encodedUrl)).toThrow(
      /journal lists every writing migration file/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
