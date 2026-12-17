-- Voice retries, retention and scale (docs/voice.md): five voice_recordings columns, one
-- voice_accounts column, one check, seven indexes, the one-row voice_reaper table,
-- voice_chunks' search index replaced by one per account (the btree_gin extension), and
-- a default (true) for voice_summaries.is_current, so code that no longer names it
-- still inserts a summary until 0021 drops it.
-- voice_accounts.writes_settle_at is when no write that passed its check before an
-- account was marked deleting can still land; the purge's first pre-erase sets it once.
-- attempts and next_attempt_at are a stage's one retry schedule: the failed tries that
-- made no progress, and when its next try is due; nothing else decides when a stage
-- runs, and the reaper requeues a stage overdue with no live lease (voice_recordings_due
-- serves that scan). next_attempt_at's default stamps every existing row with this
-- migration's time, so a stage already running when it is applied is seen as due.
-- person_retries and resummarize_requests count the person's own Retry and re-summarize
-- apart from automatic tries. status_changed_at is when a recording entered its current
-- status, the clock of the 7-day failed and 60-day paused rules, moved only by a status
-- change; its default stamps existing rows with this migration's time, so their clocks
-- start then and no audio goes sooner than before. Three indexes serve retention's scans
-- (paused audio, delete_after_stt audio, and audio claimed but not yet confirmed gone);
-- voice_usage_reservations_open serves the quota's sum of an account's open reservations
-- in a period, since settled rows are kept; voice_recordings_pending serves the count of
-- an account's uploads and paused recordings that create and finalize take under its
-- lock. voice_segments_speaker covers the columns of the voice_segments_speaker_fk
-- foreign key (0019), which had no index, so a speaker deleted (or cascaded from its
-- recording or account) no longer scans its recording's segments; the constraint
-- itself is unchanged. voice_reaper holds where the orphan sweep
-- resumes; its one row is made here.
-- Additive: each new column has a constant or stable default (now() is evaluated once
-- for the existing rows), so no row is rewritten, and code before this release never
-- reads them; traffic may stay open. Apply this, then owner file
-- migrations/020-voice-retries-roles.sql, then release the code.
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on voice_accounts and voice_recordings, ADD
-- CONSTRAINT on voice_recordings, SET DEFAULT on voice_summaries (no row rewritten), and
-- DROP INDEX on voice_chunks, until commit; the check scans the table once (every row
-- passes: the counters start at 0) and CREATE INDEX reads voice_recordings five times,
-- voice_segments, voice_usage_reservations and voice_chunks once each (SHARE lock:
-- writes to them wait until commit), all small at v0 volume; the new table is empty but
-- for its row. It takes its tables in the order every voice query and transaction does
-- (users, voice_accounts, voice_recordings, then the tables under a recording;
-- docs/database.md), so it waits behind them rather than in a cycle with one; if a
-- deadlock still happens, Postgres ends one of them. The 5 s lock_timeout and 30 s statement_timeout are set
-- inside the migration's transaction, because Neon drops the limits a client passes at
-- connect. A lock not free in time, or a deadlock, fails this migration and its journal
-- row together, and it is run again. Grants: only the legacy group's default
-- grants on the new table are revoked here; owner file 020 grants the voice login its
-- new columns and the table. Rollback is the pre-migration snapshot; there is no down
-- script. Nothing touches neon_auth.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE TABLE "voice_reaper" (
	"singleton" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"orphan_cursor" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_reaper_singleton" CHECK ("voice_reaper"."singleton" = 1)
);
--> statement-breakpoint
ALTER TABLE "voice_accounts" ADD COLUMN "writes_settle_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "person_retries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "resummarize_requests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD COLUMN "status_changed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "voice_recordings_due" ON "voice_recordings" USING btree ("next_attempt_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."status" IN ('transcribing','transcript_ready','summarizing');--> statement-breakpoint
CREATE INDEX "voice_recordings_paused" ON "voice_recordings" USING btree ("status_changed_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."status" = 'quota_paused';--> statement-breakpoint
CREATE INDEX "voice_recordings_delete_after_stt" ON "voice_recordings" USING btree ("status_changed_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."audio_tracks" IS NOT NULL AND "voice_recordings"."storage_cleared_at" IS NULL AND "voice_recordings"."audio_retention" = 'delete_after_stt';--> statement-breakpoint
CREATE INDEX "voice_recordings_audio_claimed" ON "voice_recordings" USING btree ("updated_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."audio_tracks" IS NULL AND "voice_recordings"."storage_cleared_at" IS NULL AND "voice_recordings"."status" <> 'uploading';--> statement-breakpoint
CREATE INDEX "voice_segments_speaker" ON "voice_segments" USING btree ("user_id","recording_id","speaker_id");--> statement-breakpoint
ALTER TABLE "voice_summaries" ALTER COLUMN "is_current" SET DEFAULT true;--> statement-breakpoint
CREATE INDEX "voice_usage_reservations_open" ON "voice_usage_reservations" USING btree ("user_id","period_key") WHERE "voice_usage_reservations"."settled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "voice_recordings_pending" ON "voice_recordings" USING btree ("user_id","status") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."status" IN ('uploading','quota_paused');--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD CONSTRAINT "voice_recordings_retries" CHECK ("voice_recordings"."attempts" >= 0 AND "voice_recordings"."person_retries" >= 0 AND "voice_recordings"."resummarize_requests" >= 0);
--> statement-breakpoint
-- The sweep's one row, starting at the top.
INSERT INTO "voice_reaper" DEFAULT VALUES;
--> statement-breakpoint
-- Search reads only its own account's rows: user_id joins tsv in one GIN index through
-- btree_gin, which keeps no per-account postings but intersects the user_id entry with
-- each word's entry before the table is read. btree_gin is a contrib extension (Neon
-- lists it; the release checks it is available before migrating,
-- docs/deploy/migrations.md). The old tsv-only index goes in the same transaction;
-- no code names an index, and the search query is the same before and after.
CREATE EXTENSION IF NOT EXISTS btree_gin;
--> statement-breakpoint
DROP INDEX "voice_chunks_tsv";--> statement-breakpoint
CREATE INDEX "voice_chunks_user_tsv" ON "voice_chunks" USING gin ("user_id","tsv");--> statement-breakpoint
-- Only the voice login (owner file 020) reaches this table; the legacy writing group's
-- default privileges (0000) never do, as 0019 did for the other voice tables.
REVOKE ALL ON voice_reaper FROM milton_runtime;
