-- OWNER REVIEWED PREPARATION. Apply after Drizzle 0018_drop_retired_writing.
-- Grants only; rerunning converges to exactly these privileges on the four
-- surviving memo tables (014-memos-roles.sql and 016-memo-evidence-roles.sql
-- name tables 0018 dropped and are never rerun after 0018).
BEGIN;
REVOKE ALL ON public.memos,public.memo_kinds,public.memo_settings,public.memo_changes
 FROM milton_app_runtime,milton_mcp_runtime;
GRANT SELECT,INSERT,DELETE,UPDATE(kind_id,medium,summary,audience,purpose,context_updated_at)
 ON public.memos TO milton_mcp_runtime;
GRANT SELECT,INSERT ON public.memo_kinds,public.memo_changes TO milton_mcp_runtime;
GRANT SELECT ON public.memo_settings TO milton_mcp_runtime;
GRANT SELECT,DELETE,UPDATE(request) ON public.memos TO milton_app_runtime;
GRANT SELECT,DELETE ON public.memo_kinds TO milton_app_runtime;
GRANT SELECT ON public.memo_changes TO milton_app_runtime;
GRANT SELECT,INSERT,UPDATE(keep_memos,updated_at) ON public.memo_settings TO milton_app_runtime;
COMMIT;
