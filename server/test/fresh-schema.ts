import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AUTH_MIGRATIONS } from "../../apps/auth/scripts/migrations";

/** Drizzle migration that drops the legacy pre-memo tables referenced by
 * 005-app-roles.sql; pre-drop owner files (through 015) must run before it. */
export const DROP_OLD_WRITING_TAG = "0013_drop_old_writing";

/** Last owner migration in server/migrations/ applied before 0013_drop_old_writing.
 * 016-memo-evidence-roles.sql grants on 0015_memo_evidence's table (and retired
 * memo tables 0018 drops), so it runs between 0013..0017 and 0018. */
export const LAST_PRE_DROP_OWNER_FILE = "015-drop-guide-roles.sql";

/** Drizzle migration that drops the retired writing tables and columns
 * referenced by 014-memos-roles.sql and 016-memo-evidence-roles.sql; 016 must
 * run before it and 017-memo-roles.sql runs after it. */
export const DROP_RETIRED_WRITING_TAG = "0018_drop_retired_writing";

/** Last owner migration in server/migrations/ applied before 0018_drop_retired_writing. */
export const LAST_PRE_RETIRED_DROP_OWNER_FILE = "016-memo-evidence-roles.sql";

/** Drizzle migration that drops the voice tables and columns nothing used, which
 * 018-voice-roles.sql names; 018 to 020 run before it, and 018 is never rerun
 * after it. */
export const DROP_VOICE_UNUSED_TAG = "0021_voice_drop_unused";

/** Last owner migration in server/migrations/ applied before 0021_voice_drop_unused. */
export const LAST_PRE_VOICE_DROP_OWNER_FILE = "020-voice-retries-roles.sql";

export const AUTH_PREREQUISITES_FILE = "000-owner-prerequisites.sql";

/** First native auth migration that grants to milton_voice_runtime, which owner file
 * 018-voice-roles.sql creates (milton_auth_owner cannot create roles). It and every
 * later native migration run after the owner files (phase 8). */
export const FIRST_VOICE_AUTH_MIGRATION = "012-voice-auth-grants";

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
  readonly preRetiredDropDrizzleTags: readonly string[];
  readonly preRetiredDropOwnerFiles: readonly string[];
  readonly postRetiredDropDrizzleTags: readonly string[];
  readonly postRetiredDropOwnerFiles: readonly string[];
  readonly postVoiceDropDrizzleTags: readonly string[];
  readonly postVoiceDropOwnerFiles: readonly string[];
  readonly postVoiceAuthMigrationFiles: readonly string[];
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

/** Loads and verifies the 10-phase fresh-schema bootstrap manifest from `repoRoot`:
 * 1. Drizzle through 0012 (`preDropDrizzleTags`)
 * 2. Native auth through 011 (`authPrerequisitesFile` + `authMigrationFiles`)
 * 3. Owner files through 015 (`preDropOwnerFiles`)
 * 4. Drizzle 0013 through 0017 (`preRetiredDropDrizzleTags`)
 * 5. Owner file 016 (`preRetiredDropOwnerFiles`)
 * 6. Drizzle 0018 through 0020 (`postRetiredDropDrizzleTags`)
 * 7. Owner files 017 through 020 (`postRetiredDropOwnerFiles`)
 * 8. Drizzle from 0021 onward (`postVoiceDropDrizzleTags`)
 * 9. Owner files after 020 (`postVoiceDropOwnerFiles`)
 * 10. Native auth from 012 onward (`postVoiceAuthMigrationFiles`), which needs the
 *    voice login owner file 018 creates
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

  const retiredDropAt = journal.entries.findIndex(
    (entry) => entry.tag === DROP_RETIRED_WRITING_TAG,
  );
  assert.ok(
    retiredDropAt > dropAt,
    "the journal lists the retired writing tables' drop after 0013",
  );

  const voiceDropAt = journal.entries.findIndex(
    (entry) => entry.tag === DROP_VOICE_UNUSED_TAG,
  );
  assert.ok(
    voiceDropAt > retiredDropAt,
    "the journal lists the unused voice objects' drop after 0018",
  );

  const ownerFiles = listSqlFiles(migrationsDir);
  const lastPreDropAt = ownerFiles.indexOf(LAST_PRE_DROP_OWNER_FILE);
  assert.ok(
    lastPreDropAt >= 0,
    `server/migrations/ lists ${LAST_PRE_DROP_OWNER_FILE}`,
  );

  const lastPreRetiredDropAt = ownerFiles.indexOf(
    LAST_PRE_RETIRED_DROP_OWNER_FILE,
  );
  assert.ok(
    lastPreRetiredDropAt > lastPreDropAt,
    `server/migrations/ lists ${LAST_PRE_RETIRED_DROP_OWNER_FILE} after ${LAST_PRE_DROP_OWNER_FILE}`,
  );

  const lastPreVoiceDropAt = ownerFiles.indexOf(LAST_PRE_VOICE_DROP_OWNER_FILE);
  assert.ok(
    lastPreVoiceDropAt > lastPreRetiredDropAt,
    `server/migrations/ lists ${LAST_PRE_VOICE_DROP_OWNER_FILE} after ${LAST_PRE_RETIRED_DROP_OWNER_FILE}`,
  );

  const voiceAuthAt = AUTH_MIGRATIONS.indexOf(FIRST_VOICE_AUTH_MIGRATION);
  assert.ok(
    voiceAuthAt > 0,
    `AUTH_MIGRATIONS lists ${FIRST_VOICE_AUTH_MIGRATION}`,
  );
  const authFile = (name: string) => `${name}.up.sql`;

  return {
    drizzleDir,
    migrationsDir,
    authMigrationsDir,
    journal,
    preDropDrizzleTags: journal.entries
      .slice(0, dropAt)
      .map((entry) => entry.tag),
    authPrerequisitesFile: AUTH_PREREQUISITES_FILE,
    authMigrationFiles: AUTH_MIGRATIONS.slice(0, voiceAuthAt).map(authFile),
    preDropOwnerFiles: ownerFiles.slice(0, lastPreDropAt + 1),
    preRetiredDropDrizzleTags: journal.entries
      .slice(dropAt, retiredDropAt)
      .map((entry) => entry.tag),
    preRetiredDropOwnerFiles: ownerFiles.slice(
      lastPreDropAt + 1,
      lastPreRetiredDropAt + 1,
    ),
    postRetiredDropDrizzleTags: journal.entries
      .slice(retiredDropAt, voiceDropAt)
      .map((entry) => entry.tag),
    postRetiredDropOwnerFiles: ownerFiles.slice(
      lastPreRetiredDropAt + 1,
      lastPreVoiceDropAt + 1,
    ),
    postVoiceDropDrizzleTags: journal.entries
      .slice(voiceDropAt)
      .map((entry) => entry.tag),
    postVoiceDropOwnerFiles: ownerFiles.slice(lastPreVoiceDropAt + 1),
    postVoiceAuthMigrationFiles:
      AUTH_MIGRATIONS.slice(voiceAuthAt).map(authFile),
  };
}
