-- As the milton_app owner (milton_app_owner, the role migrate.ts --app-auth runs as),
-- through the direct host: psql -X -v ON_ERROR_STOP=1 -f this file, after
-- 018-voice-roles.sql. Rerunning converges.
-- One row per account deletion that has voice storage to purge, beside the lifecycle
-- operation it belongs to (lifecycle.progress and its five states are unchanged). The app
-- (and milton-finish, which uses its login) records the voice worker's pre-erase before
-- erasing writing and its post-erase storage sweep after, so a retry resumes where it
-- stopped. user_id has no foreign key to users: the row must outlive the account so the
-- post-erase sweep can find the account's storage prefixes. It cascades from lifecycle.
-- Creating the table takes a brief SHARE ROW EXCLUSIVE lock on lifecycle for the foreign
-- key; a lock not free within 5 s fails this file, set here because Neon drops the limits
-- a client passes at connect. Rollback is the pre-migration snapshot; no down script.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS milton_app.voice_purge (
 operation_id uuid PRIMARY KEY REFERENCES milton_app.lifecycle(operation_id) ON DELETE CASCADE,
 user_id text NOT NULL CHECK (user_id <> '' AND position(':' in user_id) = 0),
 pre_erased_at timestamptz,
 storage_purged_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (storage_purged_at IS NULL OR pre_erased_at IS NOT NULL)
);
REVOKE ALL ON milton_app.voice_purge FROM PUBLIC, milton_auth_runtime, milton_mcp_runtime, milton_app_runtime;
GRANT SELECT, INSERT(operation_id, user_id, pre_erased_at, storage_purged_at),
 UPDATE(pre_erased_at, storage_purged_at) ON milton_app.voice_purge TO milton_app_runtime;
-- The voice worker checks a purge request against the deletion it names (kind, account,
-- progress and purge state) before touching storage: column-scoped reads, never a write.
GRANT USAGE ON SCHEMA milton_app TO milton_voice_runtime;
REVOKE ALL ON milton_app.lifecycle, milton_app.voice_purge FROM milton_voice_runtime;
GRANT SELECT(operation_id, user_id, kind, progress) ON milton_app.lifecycle TO milton_voice_runtime;
GRANT SELECT(operation_id, user_id, pre_erased_at, storage_purged_at)
 ON milton_app.voice_purge TO milton_voice_runtime;
COMMIT;
