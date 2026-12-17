// Direct-TLS role audit. The selected CLI requires MILTON_SERVICE=app|mcp|voice,
// its own DATABASE_URL, distinct NOINHERIT roles, explicit authority grants and
// the role's own statement / 10 s lock timeouts in this database (app and MCP
// 20 s, migrations/007-role-timeouts.up.sql; voice 30 s, 018-voice-roles.sql;
// Neon drops the client's connect-time ones). Voice reads only the deletion a
// purge names (milton_app.lifecycle and voice_purge, column-scoped) and no
// connection key (neither the table nor connection_key_status), sets no
// voice_test_enabled and reads no Stripe customer; MCP writes no voice table and
// reads no upload session, speaker suggestion, usage, reservation, reaper cursor
// or purge record (found by catalog, as MCP has no USAGE on milton_app to name
// it); the app reads only
// voice_accounts.user_id, so deletion can fail closed.
// Only ok/fail is printed; no credentials or database errors reach the log.
import { sql } from "drizzle-orm";
import { postgresDatabase, type StoreDatabase } from "../src/store/database";

// Defined before the CLI block below, which reads it as the module loads.
const SERVICES = ["app", "mcp", "voice"] as const;
type Service = (typeof SERVICES)[number];

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  let ok = false;
  try {
    ok =
      url && SERVICES.includes(process.env.MILTON_SERVICE as Service)
        ? await checkProductRuntimeRole(
            postgresDatabase(url),
            process.env.MILTON_SERVICE as Service,
          )
        : false;
  } catch {
    ok = false;
  }
  console.log(ok ? "ok" : "fail");
  process.exitCode = ok ? 0 : 1;
}

/** Selected per-service runtime audit: app, MCP and voice. */
export async function checkProductRuntimeRole(
  db: StoreDatabase,
  service: Service,
) {
  const statementTimeout =
    service === "voice" ? "statement_timeout=30s" : "statement_timeout=20s";
  try {
    const row = (
      await db.query<{
        plain: boolean;
        scoped: boolean;
        bounded: boolean;
      }>(sql`SELECT
      r.rolname=${"milton_" + service + "_runtime"} AND NOT(r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
      AND NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=r.oid)
      AND NOT EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspowner=r.oid)
      AND NOT has_database_privilege(current_database(),'TEMP')
      AND NOT has_database_privilege(current_database(),'CREATE')
      AND NOT has_schema_privilege('public','CREATE') AS plain,
      NOT has_table_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='milton_auth' AND c.relname='account'),'SELECT')
      AND NOT has_table_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='milton_auth' AND c.relname='jwks'),'SELECT')
      AND NOT has_table_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='milton_auth' AND c.relname='verification'),'SELECT')
      AND NOT has_table_privilege('milton_guard.authorization_binding','SELECT')
      AND has_function_privilege('milton_guard.binding_status(text,text,text,text[],text[])','EXECUTE')
      AND has_function_privilege('milton_guard.connection_key_status(text,text,text)','EXECUTE')=${service !== "voice"}
      AND has_table_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='milton_app' AND c.relname='session'),'SELECT')=${service === "app"}
      AND has_function_privilege('milton_guard.app_status(text,text,text,text,text,text)','EXECUTE')=${service === "app"}
      AND has_function_privilege('milton_guard.begin_operation(text,text,text,text,text)','EXECUTE')=${service === "app"}
      AND (${service}<>'voice' OR (
        NOT has_any_column_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='memos'),'SELECT,INSERT,UPDATE,REFERENCES')
        AND has_column_privilege('milton_app.lifecycle','operation_id','SELECT')
        AND has_column_privilege('milton_app.lifecycle','user_id','SELECT')
        AND has_column_privilege('milton_app.lifecycle','kind','SELECT')
        AND has_column_privilege('milton_app.lifecycle','progress','SELECT')
        AND NOT has_column_privilege('milton_app.lifecycle','requester_hash','SELECT')
        AND NOT has_any_column_privilege('milton_app.lifecycle','INSERT,UPDATE,REFERENCES')
        AND has_column_privilege('milton_app.voice_purge','pre_erased_at','SELECT')
        AND has_column_privilege('milton_app.voice_purge','storage_purged_at','SELECT')
        AND NOT has_any_column_privilege('milton_app.voice_purge','INSERT,UPDATE,REFERENCES')
        AND NOT has_table_privilege('milton_app.voice_purge','DELETE')
        AND NOT has_table_privilege('milton_app.lifecycle','DELETE')
        AND NOT has_any_column_privilege('public.connection_keys','SELECT,INSERT,UPDATE,REFERENCES')
        AND NOT has_table_privilege('public.connection_keys','DELETE')
        AND has_column_privilege('public.voice_recordings','attempts','UPDATE')
        AND has_column_privilege('public.voice_recordings','next_attempt_at','UPDATE')
        AND has_column_privilege('public.voice_recordings','person_retries','UPDATE')
        AND has_column_privilege('public.voice_recordings','resummarize_requests','UPDATE')
        AND has_column_privilege('public.voice_recordings','status_changed_at','UPDATE')
        AND has_column_privilege('public.voice_accounts','writes_settle_at','UPDATE')
        AND NOT has_column_privilege('public.voice_accounts','voice_test_enabled','INSERT,UPDATE')
        AND NOT has_column_privilege('public.trial_accounts','stripe_customer_id','SELECT')
        AND has_column_privilege('public.voice_usage_reservations','period_key','UPDATE')
        AND has_table_privilege('public.voice_reaper','SELECT')
        AND has_column_privilege('public.voice_reaper','orphan_cursor','UPDATE')
        AND has_column_privilege('public.voice_reaper','updated_at','UPDATE')
        AND NOT has_table_privilege('public.voice_reaper','INSERT,DELETE')))
      AND (${service}<>'app' OR (
        has_column_privilege('public.voice_accounts','user_id','SELECT')
        AND NOT has_column_privilege('public.voice_accounts','deleting','SELECT')
        AND NOT has_any_column_privilege('public.voice_accounts','INSERT,UPDATE,REFERENCES')
        AND NOT has_table_privilege('public.voice_accounts','DELETE')
        AND NOT has_any_column_privilege('public.voice_recordings','SELECT,INSERT,UPDATE,REFERENCES')))
      AND coalesce(${service}<>'mcp' OR NOT has_any_column_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='voice_byok_keys'),'SELECT,INSERT,UPDATE,REFERENCES'),true)
      AND (${service}<>'mcp' OR (
        (SELECT count(*) FILTER (WHERE NOT has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES')
          AND NOT has_table_privilege(c.oid,'DELETE,TRUNCATE'))
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relname IN ('voice_accounts','voice_byok_keys',
            'voice_usage_periods','voice_usage_reservations','voice_recordings','voice_stt_jobs',
            'voice_people','voice_speakers','voice_segments','voice_chunks','voice_summaries','voice_reaper')
          OR n.nspname='milton_app' AND c.relname='voice_purge')=13
        AND NOT has_column_privilege('public.voice_recordings','upload_sessions','SELECT')
        AND NOT has_column_privilege('public.voice_speakers','suggested_name','SELECT')
        AND NOT has_any_column_privilege('public.voice_usage_periods','SELECT')
        AND NOT has_any_column_privilege('public.voice_usage_reservations','SELECT')
        AND NOT has_any_column_privilege('public.voice_reaper','SELECT')
        AND NOT has_any_column_privilege((SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='milton_app' AND c.relname='voice_purge'),'SELECT')))
      AS scoped,
      EXISTS(SELECT 1 FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase
        WHERE d.datname=current_database() AND s.setrole=r.oid
        AND s.setconfig @> ARRAY[${statementTimeout}::text,'lock_timeout=10s']) AS bounded
      FROM pg_roles r WHERE r.rolname=current_user`)
    )[0];
    return row?.plain === true && row.scoped === true && row.bounded === true;
  } catch {
    return false;
  }
}
