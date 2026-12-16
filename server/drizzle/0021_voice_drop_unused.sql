-- code-stopped-by: (the merged PR of agent/voice-hardening-server; set before this lands)
-- Drops what no code uses (docs/voice.md): own-provider keys (voice_byok_keys,
-- voice_accounts.byok_stt_provider and byok_stt_model, voice_recordings.used_byok,
-- voice_usage_periods.byok_seconds and the byok_key_error status), named people
-- (voice_people and voice_speakers.person_id), per-track jobs (voice_stt_jobs), the
-- never-read voice_recordings.time_anchors, language_mode and requested_template_id
-- and voice_summaries.template_id, and the GIN index voice_chunks_speaker_names, which
-- the speaker filter (lower() of each name) cannot use.
-- Release order, fixed: Drizzle 0020 and owner file 020; then the voice API and worker
-- from the release that stopped using these; then this. The voice release before that
-- reads or writes them (the own-provider settings in every account lock, voice_stt_jobs
-- in every stage, time_anchors at create), so applying this first breaks the code that
-- serves. Once this is applied that release is no longer a rollback target: the voice
-- API and worker never roll back below the release that stopped using these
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
-- requested_template_id and template_id (never written: NULL). No transcript, summary, speaker name, audio
-- location or usage count is touched.
-- Preflight, read only, must return 0 (the status check is re-added without
-- byok_key_error, and a row holding it would fail this migration whole):
--   SELECT count(*) FROM voice_recordings WHERE status = 'byok_key_error';
-- Grants: dropping a table or column drops its grants, so no owner file follows. After
-- this, owner file 018-voice-roles.sql is never rerun: it names voice_byok_keys,
-- voice_stt_jobs, voice_people and dropped columns, so it fails in its one transaction
-- and changes nothing. 019 and 020 stay rerunnable; a later change to the voice grants
-- comes in a new owner file. A fresh install runs 018 to 020 before this
-- (server/test/fresh-schema.ts).
-- Locks: DROP TABLE takes ACCESS EXCLUSIVE on the table a dropped foreign key names
-- (users for voice_byok_keys and voice_people), so every lock is taken up front in the
-- voice writers' order (users, voice_accounts, then the voice tables), under the 5 s
-- lock and 30 s statement limits set inside the transaction (Neon drops the limits a
-- client passes at connect). The re-added checks scan voice_recordings and
-- voice_usage_periods once. A lock not free in time fails this migration and its
-- journal row together; rerun it. Rollback is the pre-migration snapshot; there is no
-- down script. Nothing touches neon_auth.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
LOCK TABLE "users", "voice_accounts", "voice_recordings", "voice_usage_periods", "voice_stt_jobs", "voice_speakers", "voice_people", "voice_chunks", "voice_summaries", "voice_byok_keys" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DROP INDEX "voice_chunks_speaker_names";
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
ALTER TABLE "voice_recordings" DROP COLUMN "requested_template_id";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "language_mode";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "used_byok";
--> statement-breakpoint
ALTER TABLE "voice_recordings" DROP COLUMN "time_anchors";
--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD CONSTRAINT "voice_recordings_status" CHECK ("voice_recordings"."status" IN ('uploading','quota_paused','transcribing','transcript_ready','summarizing','ready','summary_failed','failed'));
--> statement-breakpoint
ALTER TABLE "voice_summaries" DROP COLUMN "template_id";
--> statement-breakpoint
ALTER TABLE "voice_usage_periods" DROP CONSTRAINT "voice_usage_periods_seconds";
--> statement-breakpoint
ALTER TABLE "voice_usage_periods" DROP COLUMN "byok_seconds";
--> statement-breakpoint
ALTER TABLE "voice_usage_periods" ADD CONSTRAINT "voice_usage_periods_seconds" CHECK ("voice_usage_periods"."billed_seconds" >= 0 AND "voice_usage_periods"."gemini_seconds" >= 0);
