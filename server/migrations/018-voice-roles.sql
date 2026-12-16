-- OWNER REVIEWED PREPARATION, as neondb_owner (owner of the public voice tables and
-- creator of the runtime logins): psql -X -v ON_ERROR_STOP=1 -f this file, after Drizzle
-- 0019_voice. Then 019-voice-purge.up.sql (as milton_app_owner) and native auth
-- 012-voice-auth-grants (as milton_auth_owner, which cannot create roles and refuses
-- until this one exists). One transaction; rerunning converges to exactly these
-- privileges (docs/database.md).
-- milton_voice_runtime is the voice API's and voice worker's login: NOLOGIN until the
-- operator gives it a password, like the other runtime logins. An existing role is
-- audited, never widened or narrowed: any superuser, inherit, create, replication or
-- bypass attribute, or any membership, refuses the whole file.
-- no-drop-or-rename: the DO block creates the role only when absent and checks an existing one; nothing is dropped or renamed.
BEGIN;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'milton_voice_runtime') THEN
  CREATE ROLE milton_voice_runtime NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 ELSIF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = 'milton_voice_runtime'
   AND (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
     OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))) THEN
  RAISE EXCEPTION 'milton_voice_runtime_is_not_a_plain_runtime_login';
 END IF;
END $$;
GRANT CONNECT ON DATABASE milton TO milton_voice_runtime;
-- Neon drops the limits a client passes at connect, so the login carries them, as owner
-- file 007 does for app and MCP. 30 s: the worker's longest statement is a batch insert
-- of one recording's segments or chunks; 10 s lock, as app and MCP.
ALTER ROLE milton_voice_runtime IN DATABASE milton SET statement_timeout = '30s';
ALTER ROLE milton_voice_runtime IN DATABASE milton SET lock_timeout = '10s';
REVOKE ALL ON public.voice_accounts, public.voice_byok_keys, public.voice_usage_periods,
 public.voice_usage_reservations, public.voice_recordings, public.voice_stt_jobs,
 public.voice_people, public.voice_speakers, public.voice_segments, public.voice_chunks,
 public.voice_summaries
 FROM milton_voice_runtime, milton_mcp_runtime, milton_app_runtime;
REVOKE ALL ON SEQUENCE public.voice_segments_id_seq, public.voice_chunks_id_seq
 FROM milton_voice_runtime, milton_mcp_runtime, milton_app_runtime;
REVOKE ALL ON public.users, public.trial_accounts, public.identities, public.store_config,
 public.connection_keys FROM milton_voice_runtime;
GRANT USAGE ON SCHEMA public TO milton_voice_runtime;
-- Voice locks the account (users FOR NO KEY UPDATE, then voice_accounts FOR UPDATE) and
-- reads its quota inputs. Row locks need UPDATE on one column; the immutable-ID trigger
-- refuses any change to users.id. No billing writes, and no Stripe identifiers.
GRANT SELECT(id, status, test_account), UPDATE(id) ON public.users TO milton_voice_runtime;
GRANT SELECT(user_id, started_at, subscription_status, trial_end, current_period_start, current_period_end)
 ON public.trial_accounts TO milton_voice_runtime;
-- The voice API verifies callers as MCP does: a sign-in token's identity
-- (lookupIdentityAccount) and a connection key (authenticateConnectionKey, which
-- stamps last_used_at), and reads whether trials are on for the quota.
GRANT SELECT ON public.identities, public.store_config TO milton_voice_runtime;
GRANT SELECT, UPDATE(last_used_at) ON public.connection_keys TO milton_voice_runtime;
-- voice_test_enabled is the owner's switch: no runtime inserts or updates it.
GRANT SELECT,
 INSERT(user_id, last_sync_seq, default_audio_retention, byok_stt_provider, byok_stt_model, mcp_transcripts_enabled, deleting, updated_at),
 UPDATE(last_sync_seq, default_audio_retention, byok_stt_provider, byok_stt_model, mcp_transcripts_enabled, deleting, updated_at)
 ON public.voice_accounts TO milton_voice_runtime;
-- A stored key is never rewritten: a new key is a new key_version; revoking sets revoked_at.
GRANT SELECT, INSERT, DELETE, UPDATE(revoked_at) ON public.voice_byok_keys TO milton_voice_runtime;
GRANT SELECT, INSERT, UPDATE(billed_seconds, byok_seconds, gemini_seconds)
 ON public.voice_usage_periods TO milton_voice_runtime;
GRANT SELECT, INSERT, UPDATE(reserved_seconds, settled_at)
 ON public.voice_usage_reservations TO milton_voice_runtime;
-- id, user_id, capture_mode, recorded_at and created_at never change.
GRANT SELECT, INSERT, DELETE,
 UPDATE(sync_seq, title, title_source, requested_template_id, space, language_mode, audio_retention,
  used_byok, status, stage_version, lease_id, lease_expires_at, summarize_attempts, audio_tracks,
  upload_sessions, time_anchors, duration_ms, error_code, deleted_at, finalized_at,
  storage_cleared_at, updated_at)
 ON public.voice_recordings TO milton_voice_runtime;
GRANT SELECT, INSERT, DELETE,
 UPDATE(external_job_id, raw_output_gcs_uri, status, stage_version, lease_id, lease_expires_at, attempts, error_code, updated_at)
 ON public.voice_stt_jobs TO milton_voice_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE(canonical_name, aliases) ON public.voice_people TO milton_voice_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE(display_name, suggested_name, suggestion_evidence, role, person_id)
 ON public.voice_speakers TO milton_voice_runtime;
-- Segments and chunks are rebuilt, never edited: a rename re-indexes by delete and insert.
GRANT SELECT, INSERT, DELETE ON public.voice_segments, public.voice_chunks TO milton_voice_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE(is_current) ON public.voice_summaries TO milton_voice_runtime;
GRANT USAGE ON SEQUENCE public.voice_segments_id_seq, public.voice_chunks_id_seq TO milton_voice_runtime;
-- MCP reads transcripts for list_transcripts, search_transcripts and get_transcript:
-- column-scoped SELECT only, never a write, a lock, voice_byok_keys, usage, reservations,
-- jobs or any operational column (leases, upload sessions, audio tracks, errors, raw
-- output locations, unconfirmed speaker suggestions).
GRANT SELECT(user_id, mcp_transcripts_enabled) ON public.voice_accounts TO milton_mcp_runtime;
GRANT SELECT(id, user_id, title, space, recorded_at, duration_ms, status, deleted_at)
 ON public.voice_recordings TO milton_mcp_runtime;
GRANT SELECT(id, user_id, canonical_name, aliases) ON public.voice_people TO milton_mcp_runtime;
GRANT SELECT(id, user_id, recording_id, raw_label, display_name, role, person_id)
 ON public.voice_speakers TO milton_mcp_runtime;
GRANT SELECT(user_id, recording_id, speaker_id, seq, start_ms, end_ms, text, bleed_suppressed)
 ON public.voice_segments TO milton_mcp_runtime;
GRANT SELECT(user_id, recording_id, chunk_index, kind, start_ms, end_ms, speaker_ids, speaker_names, content, tsv)
 ON public.voice_chunks TO milton_mcp_runtime;
GRANT SELECT(user_id, recording_id, version, is_current, markdown, created_at)
 ON public.voice_summaries TO milton_mcp_runtime;
-- The app reads only which accounts have a voice_accounts row, so account deletion fails
-- closed (requires the voice purge) for any account that touched voice. Erasure (DELETE
-- FROM users) cascades to the voice tables as their owner, and the app tracks the purge
-- in milton_app.voice_purge (019-voice-purge.up.sql).
GRANT SELECT(user_id) ON public.voice_accounts TO milton_app_runtime;
COMMIT;
