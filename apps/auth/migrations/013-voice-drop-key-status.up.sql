-- scripts/migrate.ts runs this file and its ledger row in one transaction, as
-- milton_auth_owner, after 012 (which granted it). The voice API refuses connection
-- keys, so the voice login checks none: it keeps EXECUTE on binding_status only, and
-- owner file 020 revokes its connection_keys grants. Rerunning converges.
-- no-drop-or-rename: the DO block only checks that the voice login exists.
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'milton_voice_runtime') THEN
  RAISE EXCEPTION 'milton_voice_runtime is missing: apply server/migrations/018-voice-roles.sql first' USING ERRCODE = '55000';
 END IF;
END $$;
REVOKE EXECUTE ON FUNCTION milton_guard.connection_key_status(text,text,text) FROM milton_voice_runtime;
