-- OWNER REVIEWED PREPARATION, as neondb_owner: psql -X -v ON_ERROR_STOP=1 -f this file,
-- after Drizzle 0020_voice_retries and after 018-voice-roles.sql (rerun this whenever 018
-- is rerun: 018 revokes all on the voice tables first, and these grants come after it).
-- Grants only, never a revoke; rerunning converges. Rollback is the pre-migration
-- snapshot; no down script.
-- The voice API and worker write the 0020 columns: the automatic try counter and slow
-- retry rounds of a stage, when Cloud Tasks last took it, and the person's own Retry and
-- re-summarize counts. A person's Retry reserves a recording's seconds again against the
-- period current then, so a reservation's period_key may now change too. The worker's
-- reaper reads and moves where its orphan sweep resumes (voice_reaper's one row, which
-- 0020 made; never inserted or deleted here). MCP and the app get nothing here: none of
-- these is a transcript, and MCP's column-scoped reads (018) leave operational columns
-- out.
BEGIN;
GRANT UPDATE(transcribe_attempts, retry_round, retry_at, enqueued_at, person_retries,
 resummarize_requests) ON public.voice_recordings TO milton_voice_runtime;
GRANT UPDATE(period_key) ON public.voice_usage_reservations TO milton_voice_runtime;
GRANT SELECT, UPDATE(orphan_cursor, updated_at) ON public.voice_reaper TO milton_voice_runtime;
COMMIT;
