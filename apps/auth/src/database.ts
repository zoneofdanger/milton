import type pg from "pg";
import { verifiedDatabaseOptions } from "@milton/runtime/database-url";
import { refusal } from "./refusal.ts";

// URL TLS options must not replace pg's verified defaults or select libpq's
// weaker modes.
export function databaseOptions(value: string): pg.PoolConfig {
  return verifiedDatabaseOptions(value, {
    onInvalid: () => {
      throw refusal(
        "DATABASE_TLS_REQUIRED",
        "verified_auth_database_tls_required",
      );
    },
  });
}
