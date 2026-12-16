-- scripts/migrate.ts runs this file and its ledger row in one transaction, as
-- milton_auth_owner, which owns milton_guard but cannot create roles. So the voice login
-- comes first, from server/migrations/018-voice-roles.sql (as neondb_owner); without it
-- this file refuses, nothing is recorded, and it applies on the next run after 018.
-- The voice API checks OAuth bindings and connection keys as MCP does: it may execute
-- binding_status and connection_key_status and nothing else in milton_guard, and reads
-- no native table.
-- no-drop-or-rename: the DO block only checks that the voice login exists.
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'milton_voice_runtime') THEN
  RAISE EXCEPTION 'milton_voice_runtime is missing: apply server/migrations/018-voice-roles.sql first' USING ERRCODE = '55000';
 END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA milton_guard FROM milton_voice_runtime;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA milton_guard FROM milton_voice_runtime;
GRANT USAGE ON SCHEMA milton_guard TO milton_voice_runtime;
GRANT EXECUTE ON FUNCTION milton_guard.binding_status(text,text,text,text[],text[]),
 milton_guard.connection_key_status(text,text,text) TO milton_voice_runtime;
