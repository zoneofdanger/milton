-- Voice retries and retention (docs/voice.md): six voice_recordings columns, two partial
-- indexes for retention's scans and one check. transcribe_attempts and summarize_attempts
-- count a stage's automatic tries in its current round; retry_round and retry_at are the
-- slow rounds a retryable failure waits through before it fails; enqueued_at is when
-- Cloud Tasks last took the current stage version, so the reaper tells a stage waiting in
-- the queue from one whose enqueue was lost; person_retries and resummarize_requests count
-- the person's own Retry and re-summarize apart from automatic tries.
-- Additive: each new column is NULL or has a constant default, so no row is rewritten,
-- and code before this release never reads them; traffic may stay open. Apply this, then
-- owner file migrations/020-voice-retries-roles.sql, then release the code.
-- Locks: ADD COLUMN and ADD CONSTRAINT take ACCESS EXCLUSIVE on voice_recordings alone
-- until commit; the check scans the table once (every row passes: the counters start at
-- 0) and CREATE INDEX reads it twice, all small. The 5 s lock_timeout and 30 s
-- statement_timeout are set inside the migration's transaction, because Neon drops the
-- limits a client passes at connect. A lock not free in time fails this migration and its
-- journal row together. Grants: none here (owner file 020 grants the voice login its new
-- columns). Rollback is the pre-migration snapshot; there is no down script. Nothing
-- touches neon_auth.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "transcribe_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "retry_round" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "enqueued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "person_retries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "resummarize_requests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "voice_recordings_paused" ON "voice_recordings" USING btree ("finalized_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."status" = 'quota_paused';--> statement-breakpoint
CREATE INDEX "voice_recordings_delete_after_stt" ON "voice_recordings" USING btree ("updated_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."audio_tracks" IS NOT NULL AND "voice_recordings"."storage_cleared_at" IS NULL AND "voice_recordings"."audio_retention" = 'delete_after_stt';--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD CONSTRAINT "voice_recordings_retries" CHECK ("voice_recordings"."transcribe_attempts" >= 0 AND "voice_recordings"."retry_round" >= 0 AND "voice_recordings"."person_retries" >= 0 AND "voice_recordings"."resummarize_requests" >= 0);