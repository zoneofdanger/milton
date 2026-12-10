import pg from "pg";
import { databaseOptions } from "../src/database.ts";
import { readConfig, safeError } from "../src/config.ts";
import { loadEnvironment } from "../src/environment.ts";
import { checkRuntimeRole } from "../src/roles.ts";
import { deliverMail } from "../src/mail.ts";
import { passLine } from "../src/mail-log.ts";
import { refusal } from "../src/refusal.ts";

// No argument is the dry run; exactly --apply delivers. Anything else is
// refused, so a mistyped job argument fails instead of passing as a dry run.
// In a Cloud Run job (which sets CLOUD_RUN_JOB) no argument is refused too: a
// job whose --apply was dropped would otherwise pass every minute and send
// nothing.
if (process.argv.length === 2 && !process.env.CLOUD_RUN_JOB) {
  console.log(
    "Dry run: no database or mail operation. Explicit --apply requires auth runtime environment.",
  );
} else {
  let pool: pg.Pool | undefined;
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "--apply")
      throw refusal("APPLY_ARGS_REQUIRED", "explicit_delivery_apply_required");
    const config = readConfig(loadEnvironment());
    pool = new pg.Pool({
      ...databaseOptions(config.AUTH_DATABASE_URL),
      max: 1,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
      query_timeout: 6000,
      idleTimeoutMillis: 1000,
    });
    await checkRuntimeRole(pool, "milton_auth_runtime");
    // One JSON line per pass (Cloud Logging's jsonPayload), after the
    // pass's own line per failed or throttled send (src/mail-log.ts).
    console.log(passLine(await deliverMail(pool, config)));
  } catch (error) {
    console.error("auth_mail_pass", safeError(error));
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
