---
name: database
description: The one shared Postgres: tenancy, runtime roles and their grants and timeouts, what the schema enforces, migrations and backups
type: behaviour
covers:
  - server/drizzle/**
  - server/drizzle.config.ts
  - server/migrations/**
  - apps/auth/migrations/**
  - server/src/store/schema.ts
  - server/src/store/database.ts
  - packages/runtime/src/database-url.ts
  - server/src/store/errors.ts
  - server/scripts/migrate.ts
  - server/scripts/check-runtime-role.ts
  - apps/auth/scripts/migrate.ts
  - scripts/check-migrations.ts
  - server/test/fresh-schema.ts
  - server/src/auth-assistants.tsx
---

# Database

How to run migrations locally is in [server/README.md](../server/README.md); the
production order and snapshots are in [migrations](deploy/migrations.md).

## One shared database

- One shared Postgres database on Neon, named `milton`, holds every account, with the
  user id on every row behind a mandatory tenant access layer. Every service validates
  its PostgreSQL URL through `@milton/runtime/database-url`: it requires `postgres:` or
  `postgresql:` with a hostname, rejects control characters, duplicate query parameters,
  `sslmode=verify-ca` and weaker modes, and `ssl*`/`uselibpqcompat*` overrides other than
  `sslmode` (`require` or `verify-full`) and `sslrootcert`; upgrades `require` to full
  certificate and hostname verification (`rejectUnauthorized: true`); and preserves the
  URL verbatim when `sslmode` is omitted. The writing store additionally requires the
  database pathname `/milton`.
- The services use distinct auth, app, MCP and voice login roles that own nothing, so
  the triggers that guard the data hold against them; only migrations run as the owner.
- Neon's point-in-time history for the whole branch is the backup (the retention is a
  project setting). Product rehearsals use a disposable PostgreSQL database and
  fictional identities; build work does not read private writing. Verified production
  source-schema and metadata reconciliation remains a separate owner gate.

## Runtime roles

- App and MCP have explicit writing grants, no inherited owner, group, DDL or TEMP
  privileges and no native secret reads; app-only session, flow, lifecycle and
  eligibility storage (`milton_app`) is denied to MCP and auth. App cannot read native
  credentials or keys; MCP cannot read native secrets or app credentials. Auth cannot read
  writing, billing or app storage.
- The immutable user-id column permits the UPDATE privilege PostgreSQL requires for row
  locks without permitting ownership changes. User IDs cannot change.
- The baseline's legacy `milton_runtime` group grants remain; its `milton_app` login is
  unused. `migrations/005-app-roles.sql` is owner-reviewed preparation, not a blanket
  production revocation.
- Owner role files, each rerunnable to the same privileges:
  - `006-connection-keys-roles.sql` (after 005): app may read every `connection_keys`
    column except `secret_hash`, insert, and set `revoked_at`; MCP may read and set
    `last_used_at` only. No runtime can change a key's binding columns.
  - `009-usage-calls-roles.sql` (after `0007`): MCP may only insert `usage_calls`; app
    gets nothing.
  - `010-usage-retention-roles.sql` (after `0008`): only `milton_auth_owner`, the auth
    maintenance job's role, may execute `public.prune_usage_calls`, with USAGE on
    `public` to resolve its name and no privilege on any writing table. No runtime may
    run it.
  - `011-test-account-roles.sql` (right after `0009`): app's INSERT on `users` covers
    only `id`, `status` and `created_at`, so with app and MCP UPDATE on `id` only (005)
    and nothing for auth, no runtime login can set `test_account`; the owner alone marks
    an account. Rerun 011 after any rerun of 005, which restores table-wide INSERT.
  - `014-memos-roles.sql` (after `0012` and 005) and `016-memo-evidence-roles.sql`
    (after `0015`): pre-`0018` memo grant sets that also named tables `0018` dropped;
    neither is rerun after `0018`.
  - `015-drop-guide-roles.sql` dropped the guide roles; none exists.
  - `017-memo-roles.sql` (after `0018`): rerunnable grant set on the four surviving memo
    tables (`memos`, `memo_kinds`, `memo_settings`, `memo_changes`), revoking first. MCP
    may insert, read and delete memos and update only their context columns; insert and
    read kinds and `memo_changes`; and read the Keep memos switch. App may read and
    delete memos and kinds, update only `memos.request` (the TPS page's Remove), read
    `memo_changes`, and read and set the Keep memos switch (`UPDATE(keep_memos,
updated_at)`). Neither runtime can update a memo's words (a replace deletes the memo
    and inserts its successor under the same id, with these grants;
    [saves](saves.md#replacing-a-final)) or change or delete a stored change; forgetting
    a memo and account erasure cascade through foreign keys as the table owner.
  - `018-voice-roles.sql` (as `neondb_owner`, after `0019`): creates
    `milton_voice_runtime` (NOLOGIN, NOINHERIT, no other attribute; the operator gives
    it a password as for the other logins) when absent, and refuses the whole file when
    an existing one has any superuser, inherit, create, replication or bypass attribute
    or any membership. It grants CONNECT on `milton`, sets the voice login's timeouts
    ([below](#timeouts-and-pools)) and, revoking first, the voice grants: on `users`
    only `SELECT(id,status,test_account)` and `UPDATE(id)` (for the account lock); on
    `trial_accounts` only the quota inputs (start, status, trial end, period start and
    end); SELECT on `identities` and `store_config`, so the voice API finds the
    account a voice token names and reads whether trials are on; `SELECT,
UPDATE(last_used_at)` on `connection_keys`, which owner file `020` revokes; on the eleven voice tables SELECT, INSERT and DELETE plus UPDATE on each
    table's mutable columns (never `user_id`, a recording's id, capture mode or times,
    a stored key's ciphertext, or `voice_accounts.voice_test_enabled`, which only the
    owner sets); segments and chunks are rebuilt, never updated; USAGE on the two voice
    sequences. MCP gets column-scoped SELECT on the transcript columns only (accounts'
    `mcp_transcripts_enabled`; recordings' id, title, space, time, duration, status and
    tombstone; people; speakers without suggestions; segments; chunks; summaries'
    Markdown), and nothing on keys, usage, reservations, jobs or operational columns.
    The app gets only `SELECT(user_id)` on `voice_accounts`, so deletion knows which
    accounts touched voice; account erasure cascades to the voice tables as their
    owner. The rehearsal's `voice-api-real-roles` stage runs the voice API and
    worker on this login and the transcript tools on MCP's, and checks each refusal
    in fact, not only by privilege ([voice](voice.md#checks)). `0021` later dropped
    three of the tables and nine of the columns it names, and their grants with them,
    so 018 is never rerun after `0021`: it would fail whole in its one transaction and
    change nothing.
  - `019-voice-purge.up.sql` (as `milton_app_owner`, after 018): creates
    `milton_app.voice_purge` (operation, account, pre-erase and storage-purge times),
    which cascades from `milton_app.lifecycle` and has no foreign key to `users`, so it
    outlives the account for the post-erase sweep. The app may read it, insert it and
    set its two times. The voice login gets USAGE on `milton_app` and, revoking first,
    only SELECT on `lifecycle`'s operation, account, kind and progress and on
    `voice_purge`'s operation, account and two times, so the worker can check that a
    purge names a real deletion; it can write neither. `lifecycle.progress` keeps its
    five states.
  - `020-voice-retries-roles.sql` (as `neondb_owner`, after `0020` and after 018, and
    rerun whenever 018 is, which stops at `0021`; 020 itself stays rerunnable): grants
    only, adding to 018's voice grants `UPDATE` on the `0020` columns of
    `voice_recordings` (a stage's retry schedule, `attempts` and `next_attempt_at`, and
    the person's Retry and re-summarize counts) and on
    `voice_usage_reservations.period_key`, which a person's Retry
    reserves against the period current then, and SELECT plus `UPDATE` of
    `orphan_cursor` and `updated_at` on the one-row `voice_reaper` (no INSERT or
    DELETE: `0020` inserts its row and revokes the legacy login). MCP and the app get
    nothing new. It also revokes everything on `connection_keys` from the voice login
    (018's `SELECT` and `UPDATE(last_used_at)`; the table holds each key's
    `secret_hash`), as the voice API refuses connection keys. Before the voice release
    that stopped accepting them, only a request with an `mk_` bearer read the table,
    and no released client sends one to the voice API.
  - After `020` and native `013`, the voice login reaches: on `users` the account lock
    and its status and test flag, the quota inputs of `trial_accounts`, `identities`
    and `store_config` (read only), the voice tables as above, the deletion a purge
    names (019), and in `milton_guard` only `binding_status`. No memo, app session,
    connection key or native table.
  - No owner file follows `0021`: dropping a table or column drops its grants. A later
    change to the voice grants comes in a new owner file.
- `trial_accounts.stripe_revision` (Drizzle `0011`) needs no grant file: app's
  table-wide grant on `trial_accounts` (005) covers it, and MCP's column list leaves it
  out.
- Native `007-connection-key-status` adds only `milton_guard.connection_key_status`:
  SECURITY DEFINER, fixed `pg_catalog, pg_temp` path, false on NULL or any mismatch, no
  PUBLIC or auth EXECUTE and no table grants; MCP and app may execute it. Without it,
  every key is refused.
- Native `012-voice-auth-grants` grants `milton_voice_runtime` USAGE on `milton_guard`
  and EXECUTE on `binding_status` and `connection_key_status` only, as MCP has. It runs
  as `milton_auth_owner`, which cannot create roles, so it refuses (and records
  nothing) until owner file 018 has created the login.
- Native `013-voice-drop-key-status` revokes the voice login's EXECUTE on
  `connection_key_status`, which the voice API no longer calls, leaving it
  `binding_status` only; like `012` it refuses until the login exists. Restoring native
  `007` (which drops the function's grants) is followed by `012` and `013`, in ledger
  order. `server/scripts/check-runtime-role.ts` with `MILTON_SERVICE=voice` fails while
  the voice login can still execute it or touch `connection_keys`, or lacks any grant
  owner file 020 makes (UPDATE on `voice_recordings`' `attempts`, `next_attempt_at`,
  `person_retries`, `resummarize_requests` and `status_changed_at`, on
  `voice_accounts.writes_settle_at` and `voice_usage_reservations.period_key`, and
  SELECT and UPDATE of `orphan_cursor` and `updated_at` on `voice_reaper`). It also fails
  while the voice login can set `voice_accounts.voice_test_enabled` or read
  `trial_accounts.stripe_customer_id`; with `MILTON_SERVICE=mcp`, while the MCP login can
  write any voice table or `milton_app.voice_purge`, or read
  `voice_recordings.upload_sessions`, `voice_speakers.suggested_name` or
  `voice_usage_periods`.
- `public.prune_usage_calls(batch)` (Drizzle `0008`) is SECURITY DEFINER, owned by the
  table owner, with a fixed `pg_catalog, pg_temp` search path and EXECUTE revoked from
  PUBLIC.

## Timeouts and pools

- Server timeouts live on the runtime logins, because Neon's proxy and pooler drop the
  `statement_timeout` and `lock_timeout` a client passes at connect (the pools still
  pass them, which plain PostgreSQL applies). Owner file `007-role-timeouts.up.sql` sets,
  in database `milton` only, 20 s statement and 10 s lock limits for
  `milton_app_runtime` and `milton_mcp_runtime` and a 5 s statement limit for
  `milton_auth_runtime` (no lock limit); owner file 018 sets 30 s statement and 10 s
  lock limits for `milton_voice_runtime` (its longest statement is one recording's
  batch of segments or chunks). Owner, delegate and legacy roles get none. A setting
  reaches only sessions that start after it; `check-runtime-role.ts` requires the app,
  MCP and voice settings, and with `MILTON_SERVICE=voice` also that the voice login can
  read no memo, reads only those lifecycle and purge columns (never the requester) and
  writes neither table; for the app, that it reads only `voice_accounts.user_id` and
  nothing of recordings; for MCP, that it writes no voice table or
  `milton_app.voice_purge`, and reads no upload session, suggested name, usage,
  reservation, reaper cursor or purge record.
- Runtime queries borrow bounded direct PostgreSQL TLS connections from one process pool
  per URL and statement timeout (at most 40, waiting at most 5 s for one). The pools
  pass 20 s, or 30 s for the voice services, matching their logins. A connection idle over 30 s by the
  wall clock, whose last command, BEGIN, COMMIT or ROLLBACK failed, or with a query or
  transaction unfinished when its operation ends, is closed instead of reused, and that
  operation's later calls refuse. Transactions keep one connection. App, MCP, admit and
  auth close their pools on `SIGTERM`/`SIGINT` after in-flight requests, with an 8 s
  force-exit deadline; the `milton-finish` job, which connects as the app's login with
  admission's payload, closes its pools when its run ends.
- A database error the store does not map (`databaseFailure`) is logged once as
  `unexpected_error` (class and code) and answered as unavailable. One exception: a
  statement cancelled (SQLSTATE 57014) at or past a deadline its caller set as that
  statement's timeout (`withStatementDeadline`; only the voice purge's bounded
  statements, [voice](voice.md#deletion)) is not logged, as that caller answers it.
  The same cancel with time left is. An unmapped data exception or integrity error
  (SQLSTATE class 22 or 23) is still answered as unavailable, but marked
  (`dataRejected`) so the voice worker fails a publish it would refuse on every try.
- Starting a deletion or disconnect holds the app's account lock (`users`, `FOR UPDATE`)
  and then native refusal's user lock (`milton_auth."user"`, inside
  `milton_guard.begin_operation`) in one transaction. No path takes them in the other
  order: native functions never touch app tables, and sign-in reads its identity and
  releases it before admission locks the account. A start that waits past the 10 s lock
  limit is refused with nothing written ([deletion](deletion.md#account-deletion)).
- Voice takes its tables in one order: `users`, then `voice_accounts`, then
  `voice_recordings`, then the tables under a recording (`voice_speakers`,
  `voice_segments`, `voice_summaries`, `voice_chunks`, `voice_usage_reservations`);
  `voice_usage_periods` is touched only under the account lock.
  Every transaction locks the account (`users`, then its `voice_accounts` row) before a
  recording and a recording before its rows, and every read joining them names them in
  that order in its `FROM`, since PostgreSQL takes a query's table locks in the order it
  reads them. A migration that locks voice tables (`0020`, `0021`) takes them in the
  same order, so it waits behind running work instead of deadlocking with it.
- A signed-in page runs its independent reads at once, each borrowing its own
  connection (at most 5 per request, on `/assistants`); no operation borrows while
  holding one, so a full pool makes reads wait, never deadlock.
- PostgreSQL connection, query, transaction-control and close failures become store
  errors: known triggers and constraints get clean coded responses, unknown failures log
  only class and code, and callback errors survive rollback and close unchanged.

## What the schema enforces

- The memo tables (`0012`, retired objects dropped in `0018`) check each column's shape
  against the memo bounds in [memos](memos.md#bounds): the first-draft state matching the
  first draft, mode and change score, and the tier. Kind labels are unique per account in
  any letter case.
- A memo's search vector (summary, purpose, audience and final, English) is a generated
  column ([reports](reports.md)); the request is not in it.
- `0015` checks a memo's `request` (only on a drafted memo, 1 to 600 characters, trimmed
  of spaces and line breaks, no control characters but line breaks) and
  `changes_state` (`itemized` or `too_large`, only with a kept first draft).
  `memo_changes` rows (key: account, memo, `n` from 0 to 119) cascade from their memo;
  each side is at most 300 characters and not both empty, offsets come in start/end
  pairs with start at most end, and `memo_changes_labels` (tightened in `0018`) enforces
  `about IS NULL OR about = 'format'`.
- `0016` loosened `memos_request_id` and `save_request_id` to take any `request_id` of 1
  to 64 ASCII letters, digits and `.`, `_`, `:`, `-` (`^[A-Za-z0-9._:-]{1,64}$`) instead
  of exactly 36 characters (and loosened `memos_first_draft` for `rounds`, which `0018`
  later dropped).
- `0017` adds `memos_request_typed`, the request's line and paste rules that the save
  checks first ([memos](memos.md#the-request)): at most 11 line breaks (12 lines), and
  no line starting with `>`, an "On … wrote:" line or a `From:` or `Subject:` header,
  after leading spaces, in any letter case. Its patterns follow the code's JavaScript
  regexes character by character, and it is never stricter: every request the code
  accepts passes, which one shared case list and generated requests check against both
  (`server/test/request-rules.ts`, in the tests and the integration suite). Its one
  deliberate looseness: a space character a later Unicode version adds to JavaScript's
  `\s` passes the check while the code refuses its line (`schema.ts`).
- The save writes only code's change rows: offsets, the two cut sides, `truncated`, and
  `about` = `format` for a Markdown-only spot, else NULL ([memos](memos.md#changes)).
- Account erasure cascades every memo, change, kind and switch row
  ([deletion](deletion.md)).
- A receipt is written once with its outcome and cannot change; `save_request_hashes`
  checks the input hash's form ([saves](saves.md)).
- `users.test_account` (`0009`, default false) marks the fictional end-to-end check
  account ([billing](billing.md)).
- `trial_accounts.stripe_revision` (`0011`, bigint, default 0) advances on every write of
  the Stripe state columns by Milton's code.
- The voice tables (`0019`, less what `0021` dropped; [voice](voice.md)) each carry
  `user_id NOT NULL` and cascade from `users`, directly or through composite
  `(user_id, …)` foreign keys to their parent recording or speaker, so no row can name
  another account's parent. Checks fix each status, mode, role and retention value;
  lease id and expiry come in pairs; times, counters and seconds are non-negative.
  `voice_chunks.tsv` is a generated `simple` search vector with a GIN index on
  `(user_id, tsv)` through the `btree_gin` extension (`0020` creates it and drops
  `0019`'s index on `tsv` alone), and a recording keeps one summary (`0021` makes
  `(user_id, recording_id)` unique). Recordings carry `finalized_at`,
  `status_changed_at` (`0020`) and `storage_cleared_at`, with partial indexes for the
  reaper's scans (three left from `0019`, `0021` dropping the unused
  `voice_recordings_active_stage`; five more in `0020`: overdue stages by due time,
  paused audio by when it was paused, `delete_after_stt` audio not yet cleared by when
  it entered its status, audio claimed for deletion but not yet confirmed gone, and an
  account's uploads and paused recordings by status, which create and finalize count);
  `0020` also indexes an account's open reservations by period
  (`voice_usage_reservations_open`, `settled_at IS NULL`), which the quota sums, since
  settled rows are kept, and the segments' speaker foreign key
  (`voice_segments_speaker`), which a speaker's delete or cascade needs; and
  `store_config.voice_enabled` (default false) is the voice purge's activation switch,
  which only revisions before the voice hardening release read
  ([voice](voice.md#tables)).
  `0019` also widened `usage_calls_tool` to
  the three transcript tools and revoked the legacy group's default grants on every
  voice table and sequence.
- `connection_keys` (`0004`) cascades from users and from its (issuer, subject)
  identity, requires the native binding (issuer, subject, incarnation, generation),
  checks id, hash, name, scope, binding lengths and dates, and grants nothing to the
  legacy writing group.
- `usage_calls` (`0007`) cascades from users. `0007` also moved the six writer guard
  triggers' account lock from `FOR UPDATE` to `FOR NO KEY UPDATE`, so no save waits on a
  usage row's foreign-key check.
- The native auth migrator applies each migration file and its ledger row in one
  transaction under an advisory lock, so a crash leaves both or neither. A file with a line that
  is only `BEGIN;`, `COMMIT;` or `ROLLBACK;` is refused before it runs; one that ends
  the transaction any other way fails after running. Neither gets a ledger row.

## Migrations

- There are three tracks: Drizzle (`server/drizzle/`, `0000` to `0021`), owner files
  (`server/migrations/`, numbered up to `020`) and native auth (`apps/auth/migrations/`,
  `000` to `013`).
- Fresh installs use one Drizzle baseline (`0000_baseline.sql`: the original 14 tables,
  seven guard functions and triggers, the `milton_runtime` role and its grants, and the
  singleton `store_config` seed); a populated older database refuses it. Older revisions
  are unsupported.
- Fresh installs apply every migration in `drizzle/` in order across 10 phases: Drizzle
  `0000`–`0012`, native auth through `011`, owner files through `015` (`005` grants on
  tables `0013` drops; `015` runs before `0013`), Drizzle `0013`–`0017`, owner file `016`
  (`016` grants on `0015`'s `memo_changes` and on retired tables `0018` drops), Drizzle
  `0018`–`0020`, owner files `017`–`020` (`018` names voice objects `0021` drops), Drizzle
  `0021` onward, owner files after `020`, and native auth from `012` onward (`012`
  grants to the voice login `018` creates). After `0013`, `005-app-roles.sql` is never rerun;
  after `0018`, `014-memos-roles.sql` and `016-memo-evidence-roles.sql` are never rerun
  (use `017-memo-roles.sql`); after `0021`, `018-voice-roles.sql` is never rerun.
  `server/test/fresh-schema.ts` defines this 10-phase
  bootstrap manifest in one place (verifying `server/drizzle/meta/_journal.json` matches
  every `server/drizzle/*.sql` file and filtering `server/migrations/` to `.sql` files)
  for both the single-session PGlite test (`server/test/deletion-inventory.test.ts`) and
  the multi-role PostgreSQL 19 integration suite (`server/scripts/integration/context.ts`).
- **PGlite role-guard contract:** `server/drizzle/` migrations must not contain unguarded
  grants to Cloud Run login roles (`milton_app_runtime`, `milton_mcp_runtime`,
  `milton_auth_runtime`). `server/test/local-store.ts` and standalone Drizzle tests
  (`server/test/store-migrations.test.ts`) apply `server/drizzle/` directly onto fresh
  PGlite without running `server/migrations/` or
  `apps/auth/migrations/000-owner-prerequisites.sql`, so those roles do not exist in those
  tests. Keep production runtime grants in `server/migrations/` owner files; if a Drizzle
  migration ever needs a conditional role grant, guard it with valid PL/pgSQL
  (`BEGIN ... END;`) and carry `-- no-drop-or-rename: <reason>` for the migration guard
  ([checks](checks.md#migration-guards)):

  ```sql
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'milton_app_runtime') THEN
      GRANT ...;
    END IF;
  END $$;
  ```

- `0012_memos` adds the memo, kind, tweak, citation, served-report, cover sheet and Keep
  memos tables. `0013_drop_old_writing` dropped the writing tables memos replaced
  (cards, card versions, accepted changes, sample kinds, samples, sample versions and the
  guide tables), their guards, sequence and the eight functions only they used, and
  deleted the old store's save receipts; every receipt the memo code wrote stays, so a
  replay still returns its stored outcome. `0014_drop_source_hash` dropped
  `save_requests.source_hash`. `0015_memo_evidence` added `memo_changes`,
  `memos.request`, `memos.changes_state` and `tweaks.text_changed_at`, additive.
  `0016_loosen_checks` replaced the three checks above, validating rows without
  rewriting them; it runs with traffic open after the request-id preflight in
  [migrations](deploy/migrations.md#additive-and-incompatible-changes).
  `0017_request_rules` added one check, validating every memo without rewriting it,
  after the request preflight in the same section. `0018_drop_retired_writing` dropped
  the five retired legacy tables (`tweak_citations`, `tweaks`, `cover_sheets`,
  `served_reports`, `assistant_disconnects`) and six retired columns
  (`memo_changes.{by,tweak_id}`, `memos.{rounds,report_id,served_tweak_ids}`,
  `store_config.limits_json`), explicitly rewrote `memos_first_draft` and tightened
  `memo_changes_labels` to `about IS NULL OR about = 'format'`, taking upfront
  `ACCESS EXCLUSIVE` locks in runtime lock order (`users`, `store_config`, `memos`,
  `memo_changes`, then the five retired tables) under 5 s lock and 30 s statement limits;
  owner file `017-memo-roles.sql` restates the surviving memo table grants afterwards.
- The voice release runs Drizzle `0019`, owner files `018` and `019`, then native
  `012`, in the order in [migrations](deploy/migrations.md#the-voice-release).
- `0020_voice_retries` adds five `voice_recordings` columns with constant or stable
  defaults, so no row is rewritten: `attempts` and `next_attempt_at` (a stage's one
  retry schedule: failed tries without progress, and when the next try is due; the
  default stamps existing rows with the migration's time), `person_retries` and
  `resummarize_requests` (the person's own requests), `status_changed_at` (retention's
  clock, stamped with the migration's time), and `voice_accounts.writes_settle_at` (the
  deletion purge's settle time); a check that the three counters
  are non-negative, the reaper's `voice_recordings_due` index, the three retention
  indexes above, the open-reservations index and `voice_segments_speaker` (on
  `voice_segments`, a SHARE lock while it builds), and creates the one-row
  `voice_reaper` table (where the orphan sweep stopped; it holds no account). It also
  gives `voice_summaries.is_current` a default (true), as the code no longer names it.
  Then owner file `020`, then the code
  ([releases](deploy/releases.md#the-voice-hardening-release-0020), [voice](voice.md)).
- `0021_voice_drop_unused` drops the voice objects no code used (listed in
  [voice](voice.md#tables)) after the code that stopped using them serves, in the order
  in [migrations](deploy/migrations.md#the-voice-cleanup); it re-adds the recording
  status and usage-seconds checks without the dropped value and column, and makes
  `voice_summaries` unique on `(user_id, recording_id)` after deleting any older
  summary of a recording.
- The unread `deleted_identities` table (`0005`), the legacy mapping table
  `milton_app.legacy_mapping` (owner file `008`), the generated `payload_bytes` columns (`0006`), the daily allowance's
  `usage_daily` table and `daily_calls` key (`0008`) and the app session's stored native
  access token (owner file `013`) are gone. Saves reserve nothing and no runtime reads
  model or spend settings.
- Every change is a new migration: never edit, rename or remove one on main. Use
  `bun run db:generate` for schema changes and add any required guard SQL to the
  generated migration. The guards CI runs on them are in [checks](checks.md).
- Snapshot before every migration; the snapshot is the rollback, with no down scripts or
  reverse SQL. When a migration drops something the running code reads, release the
  code first: a drop names the merged PR that stopped the code (`code-stopped-by`). Until
  Milton officially launches, there are no compatibility shims or rollback scripts. The
  record of the deferred schema cleanup (`#235`, `#249`, `0018`) is in
  [migrations](deploy/migrations.md#deferred-schema-cleanup).
- Run one migrator at a time. DDL and journal writes commit together; for an uncertain
  command outcome inspect the actual schema and journal before retrying.
- Migrations that lock a busy table set their own short lock limits inside the
  migration's transaction (a lock not free within 5 s fails the migration instead of
  queueing requests), because Neon drops the limits a client passes at connect.
