-- Voice (docs/voice.md): eleven empty voice_* tables, the reaper's four partial indexes on
-- voice_recordings, store_config.voice_enabled and a looser usage_calls tool check.
-- Additive: no existing row is rewritten, and code before this release never touches the
-- new tables, so it runs unchanged beside them; traffic may stay open.
-- Every table carries user_id NOT NULL and cascades from users, directly or through a
-- composite (user_id, ...) foreign key to its parent, so no row can point at another
-- account's recording, speaker or person, and account erasure removes them all.
-- voice_speakers' person link is ON DELETE SET NULL (person_id) only: deleting a person
-- clears that column and keeps the speaker (a plain SET NULL would also null user_id).
-- usage_calls_tool gains the three transcript tools. Dropping and re-adding it takes
-- ACCESS EXCLUSIVE on usage_calls until commit and scans the table once to validate it,
-- without a rewrite; every existing row passes, since the new list contains the old. It
-- comes last, after the foreign keys' SHARE ROW EXCLUSIVE locks on users, so MCP usage
-- appends (users, then usage_calls) never wait on it while it waits on users.
-- The 5 s lock_timeout and 30 s statement_timeout are set inside the migration's
-- transaction, because Neon drops the limits a client passes at connect. A lock not free
-- in time fails this migration and its journal row together.
-- Grants: none to a runtime login here (they may not exist, as in PGlite tests); owner file
-- migrations/018-voice-roles.sql grants them. The legacy writing group's default
-- privileges are revoked, as 0012 does. Rollback is the pre-migration snapshot; there is
-- no down script. Nothing touches neon_auth.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE TABLE "voice_accounts" (
	"user_id" text PRIMARY KEY NOT NULL,
	"last_sync_seq" bigint DEFAULT 0 NOT NULL,
	"default_audio_retention" text DEFAULT 'keep' NOT NULL,
	"byok_stt_provider" text,
	"byok_stt_model" text,
	"mcp_transcripts_enabled" boolean DEFAULT true NOT NULL,
	"voice_test_enabled" boolean DEFAULT false NOT NULL,
	"deleting" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_accounts_retention" CHECK ("voice_accounts"."default_audio_retention" IN ('keep','30d','delete_after_stt')),
	CONSTRAINT "voice_accounts_sync_seq" CHECK ("voice_accounts"."last_sync_seq" >= 0),
	CONSTRAINT "voice_accounts_byok" CHECK (("voice_accounts"."byok_stt_provider" IS NULL OR "voice_accounts"."byok_stt_provider" ~ '^[a-z0-9_-]{2,32}$') AND ("voice_accounts"."byok_stt_model" IS NULL OR char_length("voice_accounts"."byok_stt_model") BETWEEN 1 AND 128))
);
--> statement-breakpoint
CREATE TABLE "voice_byok_keys" (
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"key_version" integer NOT NULL,
	"wrapped_dek" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"nonce" "bytea" NOT NULL,
	"last4" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "voice_byok_keys_user_id_provider_key_version_pk" PRIMARY KEY("user_id","provider","key_version"),
	CONSTRAINT "voice_byok_keys_provider" CHECK ("voice_byok_keys"."provider" ~ '^[a-z0-9_-]{2,32}$'),
	CONSTRAINT "voice_byok_keys_version" CHECK ("voice_byok_keys"."key_version" >= 1),
	CONSTRAINT "voice_byok_keys_last4" CHECK (char_length("voice_byok_keys"."last4") BETWEEN 1 AND 8),
	CONSTRAINT "voice_byok_keys_nonce" CHECK (octet_length("voice_byok_keys"."nonce") = 12)
);
--> statement-breakpoint
CREATE TABLE "voice_chunks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" uuid NOT NULL,
	"chunk_index" integer NOT NULL,
	"kind" text NOT NULL,
	"start_ms" integer,
	"end_ms" integer,
	"speaker_ids" uuid[],
	"speaker_names" text[],
	"content" text NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, content)) STORED,
	CONSTRAINT "voice_chunks_index" UNIQUE("user_id","recording_id","kind","chunk_index"),
	CONSTRAINT "voice_chunks_kind" CHECK ("voice_chunks"."kind" IN ('transcript','summary')),
	CONSTRAINT "voice_chunks_times" CHECK ("voice_chunks"."chunk_index" >= 0 AND ("voice_chunks"."start_ms" IS NULL) = ("voice_chunks"."end_ms" IS NULL) AND ("voice_chunks"."start_ms" IS NULL OR ("voice_chunks"."start_ms" >= 0 AND "voice_chunks"."end_ms" >= "voice_chunks"."start_ms"))),
	CONSTRAINT "voice_chunks_content" CHECK (char_length("voice_chunks"."content") BETWEEN 1 AND 8000)
);
--> statement-breakpoint
CREATE TABLE "voice_people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"canonical_name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_people_user_id_id" UNIQUE("user_id","id"),
	CONSTRAINT "voice_people_name" CHECK (char_length("voice_people"."canonical_name") BETWEEN 1 AND 100 AND "voice_people"."canonical_name" = btrim("voice_people"."canonical_name") AND "voice_people"."canonical_name" !~ '[[:cntrl:]]')
);
--> statement-breakpoint
CREATE TABLE "voice_recordings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"sync_seq" bigint NOT NULL,
	"title" text,
	"title_source" text,
	"capture_mode" text NOT NULL,
	"requested_template_id" text,
	"space" text,
	"language_mode" text,
	"audio_retention" text NOT NULL,
	"used_byok" boolean DEFAULT false NOT NULL,
	"status" text NOT NULL,
	"stage_version" integer DEFAULT 0 NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone,
	"summarize_attempts" integer DEFAULT 0 NOT NULL,
	"audio_tracks" jsonb,
	"upload_sessions" jsonb,
	"time_anchors" jsonb,
	"duration_ms" integer,
	"recorded_at" timestamp with time zone NOT NULL,
	"error_code" text,
	"deleted_at" timestamp with time zone,
	"finalized_at" timestamp with time zone,
	"storage_cleared_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_recordings_user_id_id" UNIQUE("user_id","id"),
	CONSTRAINT "voice_recordings_user_sync_seq" UNIQUE("user_id","sync_seq"),
	CONSTRAINT "voice_recordings_title" CHECK (("voice_recordings"."title" IS NULL OR char_length("voice_recordings"."title") BETWEEN 1 AND 200) AND ("voice_recordings"."title_source" IS NULL OR "voice_recordings"."title_source" IN ('ai','user'))),
	CONSTRAINT "voice_recordings_capture_mode" CHECK ("voice_recordings"."capture_mode" IN ('dual_track','mic_only')),
	CONSTRAINT "voice_recordings_retention" CHECK ("voice_recordings"."audio_retention" IN ('keep','30d','delete_after_stt')),
	CONSTRAINT "voice_recordings_status" CHECK ("voice_recordings"."status" IN ('uploading','quota_paused','byok_key_error','transcribing','transcript_ready','summarizing','ready','summary_failed','failed')),
	CONSTRAINT "voice_recordings_counters" CHECK ("voice_recordings"."sync_seq" >= 1 AND "voice_recordings"."stage_version" >= 0 AND "voice_recordings"."summarize_attempts" >= 0 AND ("voice_recordings"."duration_ms" IS NULL OR "voice_recordings"."duration_ms" >= 0)),
	CONSTRAINT "voice_recordings_lease" CHECK (("voice_recordings"."lease_id" IS NULL) = ("voice_recordings"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "voice_segments" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" uuid NOT NULL,
	"speaker_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"start_ms" integer NOT NULL,
	"end_ms" integer NOT NULL,
	"text" text NOT NULL,
	"bleed_suppressed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "voice_segments_seq" UNIQUE("user_id","recording_id","seq"),
	CONSTRAINT "voice_segments_times" CHECK ("voice_segments"."seq" >= 0 AND "voice_segments"."start_ms" >= 0 AND "voice_segments"."end_ms" >= "voice_segments"."start_ms")
);
--> statement-breakpoint
CREATE TABLE "voice_speakers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" uuid NOT NULL,
	"raw_label" text NOT NULL,
	"display_name" text,
	"suggested_name" text,
	"suggestion_evidence" text,
	"role" text NOT NULL,
	"person_id" uuid,
	CONSTRAINT "voice_speakers_user_recording_id" UNIQUE("user_id","recording_id","id"),
	CONSTRAINT "voice_speakers_raw_label" UNIQUE("user_id","recording_id","raw_label"),
	CONSTRAINT "voice_speakers_role" CHECK ("voice_speakers"."role" IN ('self','remote','unknown')),
	CONSTRAINT "voice_speakers_names" CHECK (char_length("voice_speakers"."raw_label") BETWEEN 1 AND 64 AND ("voice_speakers"."display_name" IS NULL OR char_length("voice_speakers"."display_name") BETWEEN 1 AND 100) AND ("voice_speakers"."suggested_name" IS NULL OR char_length("voice_speakers"."suggested_name") BETWEEN 1 AND 100) AND ("voice_speakers"."suggestion_evidence" IS NULL OR char_length("voice_speakers"."suggestion_evidence") <= 500))
);
--> statement-breakpoint
CREATE TABLE "voice_stt_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" uuid NOT NULL,
	"track_role" text NOT NULL,
	"provider" text NOT NULL,
	"external_job_id" text,
	"raw_output_gcs_uri" text,
	"status" text NOT NULL,
	"stage_version" integer DEFAULT 0 NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_stt_jobs_track" UNIQUE("user_id","recording_id","track_role"),
	CONSTRAINT "voice_stt_jobs_track_role" CHECK ("voice_stt_jobs"."track_role" IN ('mic','system')),
	CONSTRAINT "voice_stt_jobs_provider" CHECK ("voice_stt_jobs"."provider" ~ '^[a-z0-9_-]{2,32}$'),
	CONSTRAINT "voice_stt_jobs_status" CHECK ("voice_stt_jobs"."status" IN ('queued','submitting','ambiguous','processing','completed','deleted','failed')),
	CONSTRAINT "voice_stt_jobs_counters" CHECK ("voice_stt_jobs"."stage_version" >= 0 AND "voice_stt_jobs"."attempts" >= 0),
	CONSTRAINT "voice_stt_jobs_lease" CHECK (("voice_stt_jobs"."lease_id" IS NULL) = ("voice_stt_jobs"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "voice_summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"template_id" text,
	"model" text,
	"is_current" boolean NOT NULL,
	"markdown" text NOT NULL,
	"structured_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_summaries_version" UNIQUE("user_id","recording_id","version"),
	CONSTRAINT "voice_summaries_version_check" CHECK ("voice_summaries"."version" >= 1),
	CONSTRAINT "voice_summaries_markdown" CHECK (octet_length("voice_summaries"."markdown") <= 262144)
);
--> statement-breakpoint
CREATE TABLE "voice_usage_periods" (
	"user_id" text NOT NULL,
	"period_key" text NOT NULL,
	"billed_seconds" integer DEFAULT 0 NOT NULL,
	"byok_seconds" integer DEFAULT 0 NOT NULL,
	"gemini_seconds" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "voice_usage_periods_user_id_period_key_pk" PRIMARY KEY("user_id","period_key"),
	CONSTRAINT "voice_usage_periods_key" CHECK ("voice_usage_periods"."period_key" ~ '^[A-Za-z0-9:._-]{1,64}$'),
	CONSTRAINT "voice_usage_periods_seconds" CHECK ("voice_usage_periods"."billed_seconds" >= 0 AND "voice_usage_periods"."byok_seconds" >= 0 AND "voice_usage_periods"."gemini_seconds" >= 0)
);
--> statement-breakpoint
CREATE TABLE "voice_usage_reservations" (
	"recording_id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"period_key" text NOT NULL,
	"reserved_seconds" integer NOT NULL,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_usage_reservations_seconds" CHECK ("voice_usage_reservations"."reserved_seconds" >= 0),
	CONSTRAINT "voice_usage_reservations_key" CHECK ("voice_usage_reservations"."period_key" ~ '^[A-Za-z0-9:._-]{1,64}$')
);
--> statement-breakpoint
ALTER TABLE "voice_accounts" ADD CONSTRAINT "voice_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_byok_keys" ADD CONSTRAINT "voice_byok_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_chunks" ADD CONSTRAINT "voice_chunks_recording_fk" FOREIGN KEY ("user_id","recording_id") REFERENCES "public"."voice_recordings"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_people" ADD CONSTRAINT "voice_people_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_recordings" ADD CONSTRAINT "voice_recordings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_segments" ADD CONSTRAINT "voice_segments_speaker_fk" FOREIGN KEY ("user_id","recording_id","speaker_id") REFERENCES "public"."voice_speakers"("user_id","recording_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_speakers" ADD CONSTRAINT "voice_speakers_recording_fk" FOREIGN KEY ("user_id","recording_id") REFERENCES "public"."voice_recordings"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_speakers" ADD CONSTRAINT "voice_speakers_person_fk" FOREIGN KEY ("user_id","person_id") REFERENCES "public"."voice_people"("user_id","id") ON DELETE SET NULL ("person_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_stt_jobs" ADD CONSTRAINT "voice_stt_jobs_recording_fk" FOREIGN KEY ("user_id","recording_id") REFERENCES "public"."voice_recordings"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_summaries" ADD CONSTRAINT "voice_summaries_recording_fk" FOREIGN KEY ("user_id","recording_id") REFERENCES "public"."voice_recordings"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_usage_periods" ADD CONSTRAINT "voice_usage_periods_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_usage_reservations" ADD CONSTRAINT "voice_usage_reservations_recording_fk" FOREIGN KEY ("user_id","recording_id") REFERENCES "public"."voice_recordings"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "voice_chunks_tsv" ON "voice_chunks" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "voice_chunks_speaker_names" ON "voice_chunks" USING gin ("speaker_names");--> statement-breakpoint
CREATE INDEX "voice_people_by_name" ON "voice_people" USING btree ("user_id",lower("canonical_name"));--> statement-breakpoint
CREATE INDEX "voice_recordings_by_user" ON "voice_recordings" USING btree ("user_id","recorded_at");--> statement-breakpoint
CREATE INDEX "voice_recordings_active_stage" ON "voice_recordings" USING btree ("updated_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."status" IN ('transcribing','transcript_ready','summarizing');--> statement-breakpoint
CREATE INDEX "voice_recordings_pending_clear" ON "voice_recordings" USING btree ("deleted_at") WHERE "voice_recordings"."deleted_at" IS NOT NULL AND "voice_recordings"."storage_cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX "voice_recordings_retention_due" ON "voice_recordings" USING btree ("finalized_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."audio_tracks" IS NOT NULL AND "voice_recordings"."storage_cleared_at" IS NULL AND "voice_recordings"."audio_retention" IN ('delete_after_stt','30d');--> statement-breakpoint
CREATE INDEX "voice_recordings_stale_upload" ON "voice_recordings" USING btree ("updated_at") WHERE "voice_recordings"."deleted_at" IS NULL AND "voice_recordings"."status" = 'uploading';--> statement-breakpoint
CREATE UNIQUE INDEX "voice_summaries_current" ON "voice_summaries" USING btree ("user_id","recording_id") WHERE "voice_summaries"."is_current";
--> statement-breakpoint
-- Only the runtimes owner file 018 names reach these tables; the legacy writing group's
-- default privileges (0000) never do.
REVOKE ALL ON voice_accounts, voice_byok_keys, voice_chunks, voice_people, voice_recordings, voice_segments, voice_speakers, voice_stt_jobs, voice_summaries, voice_usage_periods, voice_usage_reservations FROM milton_runtime;
--> statement-breakpoint
REVOKE ALL ON SEQUENCE voice_chunks_id_seq, voice_segments_id_seq FROM milton_runtime;
--> statement-breakpoint
-- The owner sets voice_enabled when the voice services first serve; account deletion then
-- requires the voice purge even without its configuration. A constant default: no rewrite.
ALTER TABLE "store_config" ADD COLUMN "voice_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "usage_calls" DROP CONSTRAINT "usage_calls_tool";--> statement-breakpoint
ALTER TABLE "usage_calls" ADD CONSTRAINT "usage_calls_tool" CHECK ("usage_calls"."tool" IN ('get_cover_sheet','get_report','list_reports','create_memo','list_transcripts','search_transcripts','get_transcript'));
