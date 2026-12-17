-- OWNER REVIEWED PREPARATION, as neondb_owner: psql -X -v ON_ERROR_STOP=1 -f this file,
-- after Drizzle 0020_voice_retries and after 018-voice-roles.sql (rerun this whenever 018
-- is rerun: 018 revokes all on the voice tables first, and these grants come after it).
-- Rerunning converges. Rollback is the pre-migration snapshot; no down script.
-- The voice API and worker write the 0020 columns: a stage's retry schedule (its failed
-- tries and when the next is due), the person's own Retry and re-summarize counts, when
-- a recording entered its status (retention's clock), and when a deleting account's
-- writes in flight have landed. A
-- person's Retry reserves a recording's seconds again against the period current then,
-- so a reservation's period_key may now change too. The worker's reaper reads and moves
-- where its orphan sweep resumes (voice_reaper's one row, which 0020 made; never
-- inserted or deleted here). MCP and the app get nothing here: none of
-- these is a transcript, and MCP's column-scoped reads (018) leave operational columns
-- out.
BEGIN;
-- The voice API refuses connection keys, so the voice login reads none: 018's SELECT
-- and UPDATE(last_used_at) on connection_keys (which holds each key's secret_hash) go.
-- A table-wide REVOKE also revokes its column grants. Native 013 revokes its
-- connection_key_status EXECUTE.
REVOKE ALL ON public.connection_keys FROM milton_voice_runtime;
GRANT UPDATE(attempts, next_attempt_at, person_retries, resummarize_requests,
 status_changed_at) ON public.voice_recordings TO milton_voice_runtime;
-- The purge's first pre-erase records when writes in flight have landed.
GRANT UPDATE(writes_settle_at) ON public.voice_accounts TO milton_voice_runtime;
GRANT UPDATE(period_key) ON public.voice_usage_reservations TO milton_voice_runtime;
GRANT SELECT, UPDATE(orphan_cursor, updated_at) ON public.voice_reaper TO milton_voice_runtime;
COMMIT;
