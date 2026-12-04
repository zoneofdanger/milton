import { databaseOptions } from "../src/database.ts";
import pg from "pg";
import { safeError } from "../src/config.ts";
import { refusal } from "../src/refusal.ts";
import { pruneUsage } from "./prune-usage.ts";
import { cleanupExpired } from "./cleanup-expired.ts";
// Every refusal prints its code through safeError (docs/accounts.md).
let pool: pg.Pool | undefined;
try {
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== "--apply" ||
    !process.env.AUTH_OWNER_DATABASE_URL
  )
    throw refusal("APPLY_ARGS_REQUIRED", "explicit_owner_maintenance_required");
  pool = new pg.Pool({
    ...databaseOptions(process.env.AUTH_OWNER_DATABASE_URL),
    max: 1,
    connectionTimeoutMillis: 3000,
    statement_timeout: 10000,
  });
  const role = await pool.query("select current_user");
  if (role.rows[0].current_user !== "milton_auth_owner")
    throw refusal("OWNER_ROLE_REQUIRED", "owner_required");
  // One checked-out connection: each expiry pass and each prune batch is a
  // transaction on it.
  const client = await pool.connect();
  // A dropped connection fails the query in flight and reaches the catch
  // below; without a listener the client's error event crashes the run.
  client.on("error", () => {});
  try {
    // One JSON line per run (Cloud Logging's jsonPayload), counts only.
    const expired = await cleanupExpired((text, values) =>
      client.query(text, values),
    );
    console.log(JSON.stringify({ message: "auth_expiry_cleanup", ...expired }));
    const pruned = await pruneUsage((text, values) =>
      client.query(text, values),
    );
    console.log("Usage rows past retention removed:", pruned);
  } finally {
    client.release();
  }
} catch (error) {
  console.error("auth_maintenance", safeError(error));
  process.exitCode = 1;
} finally {
  await pool?.end();
}
