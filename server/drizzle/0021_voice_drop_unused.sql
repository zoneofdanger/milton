-- code-stopped-by: (the merged PR of agent/voice-hardening-server; set before this lands)
-- Drops what no code uses (docs/voice.md): own-provider keys (voice_byok_keys,
-- voice_accounts.byok_stt_provider and byok_stt_model, voice_recordings.used_byok,
-- voice_usage_periods.byok_seconds and the byok_key_error status), named people
-- (voice_people and voice_speakers.person_id), per-track jobs (voice_stt_jobs), the
-- never-read voice_recordings.time_anchors, language_mode and requested_template_id and
-- voice_summaries.template_id, voice_recordings.summarize_attempts (replaced in 0020 by
-- attempts, and with it its term in the voice_recordings_counters check), the
-- never-read voice_chunks.speaker_ids, the GIN index voice_chunks_speaker_names, which
-- the speaker filter (lower() of each name) cannot use, the index
-- voice_recordings_active_stage, which no query uses since 0020 (voice_recordings_due
-- serves the reaper), and the summary versioning nothing needs:
-- voice_summaries.is_current (code reads the newest version and inserts without it
-- since 0020 gave it a default), its partial unique index voice_summaries_current and
-- the unique constraint voice_summaries_version on (user_id, recording_id, version). A
-- recording keeps one summary, so voice_summaries_recording, unique on (user_id,
-- recording_id), replaces both; version stays, as the voice API serves it as
-- summary.version.
-- Release order, fixed: Drizzle 0020 and owner file 020; then the voice API and worker
-- from the release that stopped using these; then this, in a migrate run of its own:
-- 0020 and 0021 are never applied by one run, since this file merges only after that
-- release's code (its code-stopped-by line names that merged PR). The voice release
-- before that reads or writes them (the own-provider settings in every account lock,
-- voice_stt_jobs in every stage, time_anchors at create, summarize_attempts,
-- speaker_ids and is_current), so applying this first breaks the code that serves. Once
-- this is applied that release is no longer a rollback target: the voice API and worker
-- never roll back below the release that stopped using these
-- (docs/deploy/migrations.md, "The voice cleanup"). App, MCP and auth read none of it.
-- Data destroyed, none of it read by any code: every row of voice_byok_keys (none can
-- exist: no Cloud KMS key was ever configured, so storing one answered 503), of
-- voice_people (none can exist: nothing inserts one) and of voice_stt_jobs (one per
-- finalized track: provider 'gemini', a status, a try count and an error code, which
-- voice_recordings also holds for the stage); voice_speakers.person_id (NULL: no person
-- exists to link); byok_stt_provider (NULL: every provider was refused) and
-- byok_stt_model (a model name a client could set, used by nothing); used_byok (false)
-- and byok_seconds (0), never written; voice_recordings.time_anchors (the Mac app's
-- mic-clock anchors, stored at create and never read); language_mode,
-- requested_template_id and template_id (never written: NULL); summarize_attempts (a
-- count of summary tries); voice_chunks.speaker_ids (the speaker ids of a chunk, which
-- speaker_names and voice_segments also hold); voice_summaries.is_current (true on
-- every row the code reads); and every summary of a recording older than its newest
-- version (the release before the voice hardening release kept a replaced summary with
-- is_current false; since that release publishing deletes them, and no code reads one:
-- the newest version is the one every release served). No transcript, served summary,
-- speaker name, audio location or usage count is touched.
-- Preflight, read only, must return 0 (the status check is re-added without
-- byok_key_error, and a row holding it would fail this migration whole):
--   SELECT count(*) FROM voice_recordings WHERE status = 'byok_key_error';
-- Grants: dropping a table or column drops its grants, so no owner file follows. After
-- this, owner file 018-voice-roles.sql is never rerun: it names voice_byok_keys,
-- voice_stt_jobs, voice_people and dropped columns (summarize_attempts, speaker_ids
-- among them), so it fails in its one transaction and changes nothing. 019 and 020 stay
-- rerunnable; a later change to the voice grants comes in a new owner file. A fresh
-- install runs 018 to 020 before this (server/test/fresh-schema.ts).
-- Locks: every lock is taken up front, ACCESS EXCLUSIVE, in voice's one lock order
-- (docs/database.md, "Timeouts and pools"): users, voice_accounts, voice_recordings,
-- then the tables under a recording this changes (voice_speakers, voice_summaries,
-- voice_chunks), then voice_usage_periods, which code touches only under the account
-- lock, then the three tables no serving code touches. users is locked because DROP
-- TABLE takes it for the foreign keys of voice_byok_keys and voice_people. Every voice
-- transaction takes the account lock (users, then voice_accounts) before a recording
-- and a recording before its rows, and every read names them in that order, so this
-- waits behind running work instead of crossing it. The 5 s lock and 30 s statement
-- limits are set inside the transaction (Neon drops the limits a client passes at
-- connect). A lock not free in time, or a deadlock with work that broke the order,
-- fails this migration and its journal row together, changing nothing; it is run again.
-- The re-added checks scan voice_recordings and voice_usage_periods once, and the new
-- unique constraint voice_summaries once. Rollback is the pre-migration snapshot; there
-- is no down script. Nothing touches neon_auth.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
LOCK TABLE "users", "voice_accounts", "voice_recordings", "voice_speakers", "voice_summaries", "voice_chunks", "voice_usage_periods", "voice_stt_jobs", "voice_people", "voice_byok_keys" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DROP INDEX "voice_chunks_speaker_names";
--> statement-breakpoint
DROP INDEX "voice_recordings_active_stage";
--> statement-breakpoint
ALTER TABLE "voice_chunks" DROP COLUMN "speaker_ids";
--> statement-breakpoint
ALTER TABLE "voice_speakers" DROP CONSTRAINT "voice_speakers_person_fk";
--> statement-breakpoint
ALTER TABLE "voice_speakers" DROP COLUMN "person_id";
--> statement-breakpoint
DROP TABLE "voice_people";
--> statement-breakpoint
DROP TABLE "voice_stt_jobs";
--> statement-breakpoint
DROP TABLE "voice_byok_keys";
--> statement-breakpoint
ALTER TABLE "voice_accounts" DROP CONSTRAINT "voice_accounts_byok";
--> statement-breakpoint
ALTER TABLE "voice_accounts" DROP COLUMN "byok_stt_provider";
--> statement-breakpoint
ALTER TABLE "voice_accounts" DROP COLUMN "byok_stt_model";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP CONSTRAINT "voice_recordings_status";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP CONSTRAINT "voice_recordings_counters";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "requested_template_id";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "language_mode";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "used_byok";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "summarize_attempts";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "time_anchors";
--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD CONSTRAINT "voice_recordings_status" CHECK ("voice_recordings"."status" IN ('uploading','quota_paused','transcribing','transcript_ready','summarizing','ready','summary_failed','failed'));
--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD CONSTRAINT "voice_recordings_counters" CHECK ("voice_recordings"."sync_seq" >= 1 AND "voice_recordings"."stage_version" >= 0 AND ("voice_recordings"."duration_ms" IS NULL OR "voice_recordings"."duration_ms" >= 0));
--> statement-breakpoint
ALTER TABLE "voice_summaries" DROP COLUMN "template_id";
--> statement-breakpoint
ALTER TABLE "voice_summaries" DROP CONSTRAINT "voice_summaries_version";
--> statement-breakpoint
DROP INDEX "voice_summaries_current";
--> statement-breakpoint
ALTER TABLE "voice_summaries" DROP COLUMN "is_current";
--> statement-breakpoint
DELETE FROM "voice_summaries" AS "older" USING "voice_summaries" AS "newer" WHERE "newer"."user_id" = "older"."user_id" AND "newer"."recording_id" = "older"."recording_id" AND "newer"."version" > "older"."version";
--> statement-breakpoint
ALTER TABLE "voice_summaries" ADD CONSTRAINT "voice_summaries_recording" UNIQUE("user_id","recording_id");
--> statement-breakpoint
ALTER TABLE "voice_usage_periods" DROP CONSTRAINT "voice_usage_periods_seconds";
--> statement-breakpoint
ALTER TABLE "voice_usage_periods" DROP COLUMN "byok_seconds";
--> statement-breakpoint
ALTER TABLE "voice_usage_periods" ADD CONSTRAINT "voice_usage_periods_seconds" CHECK ("voice_usage_periods"."billed_seconds" >= 0 AND "voice_usage_periods"."gemini_seconds" >= 0);
