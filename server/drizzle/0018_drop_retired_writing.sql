-- code-stopped-by: #235, #249
-- Drops the five retired legacy tables (tweak_citations, tweaks, cover_sheets,
-- served_reports, assistant_disconnects) and six retired columns
-- (memo_changes.{by,tweak_id}, memos.{rounds,report_id,served_tweak_ids},
-- store_config.limits_json), explicitly rewriting memos_first_draft and
-- memo_changes_labels in deadlock-free runtime lock order.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
LOCK TABLE "users", "store_config", "memos", "memo_changes", "tweak_citations", "tweaks", "cover_sheets", "served_reports", "assistant_disconnects" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE "memo_changes" DROP CONSTRAINT "memo_changes_citation_fk";
--> statement-breakpoint
ALTER TABLE "memo_changes" DROP CONSTRAINT "memo_changes_tweak";
--> statement-breakpoint
ALTER TABLE "memo_changes" DROP CONSTRAINT "memo_changes_labels";
--> statement-breakpoint
ALTER TABLE "memo_changes" DROP COLUMN "by";
--> statement-breakpoint
ALTER TABLE "memo_changes" DROP COLUMN "tweak_id";
--> statement-breakpoint
ALTER TABLE "memo_changes" ADD CONSTRAINT "memo_changes_labels" CHECK ("memo_changes"."about" IS NULL OR "memo_changes"."about" = 'format');
--> statement-breakpoint
DROP TABLE "tweak_citations";
--> statement-breakpoint
DROP TABLE "tweaks";
--> statement-breakpoint
DROP TABLE "cover_sheets";
--> statement-breakpoint
DROP TABLE "served_reports";
--> statement-breakpoint
DROP TABLE "assistant_disconnects";
--> statement-breakpoint
ALTER TABLE "memos" DROP CONSTRAINT "memos_first_draft";
--> statement-breakpoint
ALTER TABLE "memos" DROP CONSTRAINT "memos_rounds";
--> statement-breakpoint
ALTER TABLE "memos" DROP CONSTRAINT "memos_served";
--> statement-breakpoint
ALTER TABLE "memos" DROP COLUMN "rounds";
--> statement-breakpoint
ALTER TABLE "memos" DROP COLUMN "report_id";
--> statement-breakpoint
ALTER TABLE "memos" DROP COLUMN "served_tweak_ids";
--> statement-breakpoint
ALTER TABLE "memos" ADD CONSTRAINT "memos_first_draft" CHECK ("memos"."first_draft_state" IN ('kept','missing','none') AND ("memos"."first_draft" IS NOT NULL) = ("memos"."first_draft_state" = 'kept') AND ("memos"."mode" IS NULL) = ("memos"."first_draft_state" = 'none') AND ("memos"."change" IS NULL OR "memos"."first_draft_state" = 'kept'));
--> statement-breakpoint
ALTER TABLE "store_config" DROP CONSTRAINT "config_limits_object";
--> statement-breakpoint
ALTER TABLE "store_config" DROP COLUMN "limits_json";
