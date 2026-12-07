import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AUTH_MIGRATIONS } from "../../apps/auth/scripts/migrations";

/** Drizzle migration that drops the legacy pre-memo tables referenced by
 * 005-app-roles.sql; pre-drop owner files (through 015) must run before it. */
export const DROP_OLD_WRITING_TAG = "0013_drop_old_writing";

/** Last owner migration in server/migrations/ applied before 0013_drop_old_writing.
 * 016-memo-evidence-roles.sql grants on 0015_memo_evidence's table, so it and all
 * later owner files run after the post-drop Drizzle migrations. */
export const LAST_PRE_DROP_OWNER_FILE = "015-drop-guide-roles.sql";

export const AUTH_PREREQUISITES_FILE = "000-owner-prerequisites.sql";

export interface DrizzleJournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

export interface DrizzleJournal {
  version: string;
  dialect: string;
  entries: DrizzleJournalEntry[];
}

export interface BootstrapManifest {
  readonly drizzleDir: string;
  readonly migrationsDir: string;
  readonly authMigrationsDir: string;
  readonly journal: DrizzleJournal;
  readonly preDropDrizzleTags: readonly string[];
  readonly authPrerequisitesFile: string;
  readonly authMigrationFiles: readonly string[];
  readonly preDropOwnerFiles: readonly string[];
  readonly postDropDrizzleTags: readonly string[];
  readonly postDropOwnerFiles: readonly string[];
}

function listSqlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
}

/** Verifies that server/drizzle/meta/_journal.json lists every server/drizzle/*.sql
 * file in sorted order, ignoring directories (such as meta/) and non-.sql files. */
export function assertJournalMatchesSqlFiles(
  journal: Pick<DrizzleJournal, "entries">,
  drizzleDir: string,
): void {
  assert.deepEqual(
    journal.entries.map((entry) => `${entry.tag}.sql`),
    listSqlFiles(drizzleDir),
    "the journal lists every writing migration file",
  );
}

/** Loads and verifies the 5-phase fresh-schema bootstrap manifest from `repoRoot`:
 * 1. Drizzle through 0012 (`preDropDrizzleTags`)
 * 2. Native auth (`authPrerequisitesFile` + `authMigrationFiles`)
 * 3. Owner files through 015 (`preDropOwnerFiles`)
 * 4. Drizzle from 0013 onward (`postDropDrizzleTags`)
 * 5. Owner files after 015 (`postDropOwnerFiles`)
 *
 * Pure filesystem read on call — no bun:test imports, no top-level side effects,
 * and safe on percent-encoded file:// URLs (uses fileURLToPath). */
export function loadBootstrapManifest(repoRoot: URL): BootstrapManifest {
  const rootDir = fileURLToPath(repoRoot);
  const drizzleDir = join(rootDir, "server", "drizzle");
  const migrationsDir = join(rootDir, "server", "migrations");
  const authMigrationsDir = join(rootDir, "apps", "auth", "migrations");

  const journal = JSON.parse(
    readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
  ) as DrizzleJournal;
  assertJournalMatchesSqlFiles(journal, drizzleDir);

  const dropAt = journal.entries.findIndex(
    (entry) => entry.tag === DROP_OLD_WRITING_TAG,
  );
  assert.ok(dropAt > 0, "the journal lists the old writing tables' drop");

  const ownerFiles = listSqlFiles(migrationsDir);
  const lastPreDropAt = ownerFiles.indexOf(LAST_PRE_DROP_OWNER_FILE);
  assert.ok(
    lastPreDropAt >= 0,
    `server/migrations/ lists ${LAST_PRE_DROP_OWNER_FILE}`,
  );

  return {
    drizzleDir,
    migrationsDir,
    authMigrationsDir,
    journal,
    preDropDrizzleTags: journal.entries
      .slice(0, dropAt)
      .map((entry) => entry.tag),
    authPrerequisitesFile: AUTH_PREREQUISITES_FILE,
    authMigrationFiles: AUTH_MIGRATIONS.map((name) => `${name}.up.sql`),
    preDropOwnerFiles: ownerFiles.slice(0, lastPreDropAt + 1),
    postDropDrizzleTags: journal.entries
      .slice(dropAt)
      .map((entry) => entry.tag),
    postDropOwnerFiles: ownerFiles.slice(lastPreDropAt + 1),
  };
}
