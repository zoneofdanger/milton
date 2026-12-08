import { Kysely, PostgresDialect, sql } from "kysely";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import type { BetterAuthOptions } from "@better-auth/core";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type pg from "pg";
import { authError } from "./config.ts";
import {
  requireState,
  transport,
  type AdapterExecutor,
  type AdapterTx,
  type TxState,
} from "./adapter-state.ts";
import { wrapCredentialsAdapter } from "./adapter-credentials.ts";
import { wrapTokenReferenceAdapter } from "./adapter-tokens.ts";

export { transport };
export type { RequestState } from "./adapter-state.ts";

// Proxy the public adapter. Native owns hashing, protocol, hooks, one-use consumption
// and commit callbacks. Both credential and grant decorators are reconstructed on
// the exact same transaction executor, including a nested transaction callback.
export function credentialAdapter(pool: pg.Pool) {
  const db = new Kysely<Record<string, never>>({
    dialect: new PostgresDialect({ pool }),
  }).withSchema("milton_auth");

  async function lockUser(
    executor: AdapterExecutor,
    subject: string,
  ): Promise<void> {
    const result = await sql<{
      incarnation: string;
      generation: string;
    }>`select * from milton_credential.lock_user(${subject})`.execute(executor);
    if (!result.rows[0]) throw authError("missing_native_parent");
  }

  return (options: BetterAuthOptions): DBAdapter => {
    function decorate(raw: DBAdapter, tx?: AdapterTx): DBAdapter {
      let composed: DBAdapter;
      async function transaction<T>(
        callback: (adapter: DBAdapter) => Promise<T>,
      ): Promise<T> {
        // Keep nested transaction calls fate-shared with the outer transaction
        // (no SAVEPOINT): AsyncLocalStorage RequestState and fail-closed
        // milton_guard.retire_family must commit or roll back with DB state.
        if (tx) return callback(composed);
        const state = requireState();
        return db
          .transaction()
          .setIsolationLevel("read committed")
          .execute(async (executor) => {
            const txState: TxState = {};
            await sql`select pg_catalog.set_config('milton.native_path',${state.path},true)`.execute(
              executor,
            );
            // Captured native token/reset subject reaches this point before child writes.
            if (state.subject) {
              await lockUser(executor, state.subject);
              txState.subject = state.subject;
            }
            const native = kyselyAdapter(executor, {
              type: "postgres",
              transaction: false,
            })(options);
            return callback(decorate(native, { db: executor, state: txState }));
          });
      }
      const credentials = wrapCredentialsAdapter({
        raw,
        tx,
        transaction,
        lockUser,
      });
      composed = wrapTokenReferenceAdapter({
        target: credentials,
        db,
        tx,
        transaction,
      });
      return composed;
    }
    return decorate(
      kyselyAdapter(db, { type: "postgres", transaction: true })(options),
    );
  };
}
