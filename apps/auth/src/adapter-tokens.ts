import type { DBAdapter } from "@better-auth/core/db/adapter";
import { sql } from "kysely";
import { authError, logLine } from "./config.ts";
import {
  ADAPTER_METHODS,
  asRow,
  invokeAdapter,
  requireState,
  requireText,
  type AdapterArgs,
  type AdapterExecutor,
  type AdapterTransaction,
  type AdapterTx,
} from "./adapter-state.ts";

// Original-reference decorator is outermost at every reconstruction. Capture
// before native transaction entry; scope replay/revoke cleanup to that reference.
export function wrapTokenReferenceAdapter(params: {
  target: DBAdapter;
  db: AdapterExecutor;
  tx: AdapterTx | undefined;
  transaction: AdapterTransaction;
}): DBAdapter {
  const { target: credentials, db, tx, transaction } = params;
  return new Proxy(credentials, {
    get(target, key, receiver) {
      if (key === "transaction") return transaction;
      if (typeof key !== "string" || !ADAPTER_METHODS.has(key))
        return Reflect.get(target, key, receiver);
      return async (args: AdapterArgs): Promise<unknown> => {
        const state = requireState();
        const isTokenModel = ["oauthAccessToken", "oauthRefreshToken"].includes(
          args.model,
        );
        if (
          state.cleanupPath &&
          isTokenModel &&
          [
            "findMany",
            "update",
            "updateMany",
            "delete",
            "deleteMany",
            "consumeOne",
            "incrementOne",
          ].includes(key)
        ) {
          const original = state.originalRefresh ?? state.originalAccess;
          if (
            !original ||
            original.clientId !== state.clientId ||
            args.where?.some((clause) => clause.connector === "OR")
          )
            throw authError("invalid_original_token_reference");
          // Fail-closed replay/revoke retirement: Better Auth's refresh replay
          // path calls findMany("oauthRefreshToken") before revoking, and revoke
          // paths mutate refresh tokens. Retire the entire token family before
          // scoped access so a replay cannot leave live sibling tokens behind.
          if (
            (key === "findMany" && args.model === "oauthRefreshToken") ||
            (state.revokePath &&
              args.model === "oauthRefreshToken" &&
              key !== "findOne")
          ) {
            await sql`select milton_guard.retire_family(${original.referenceId},${original.userId},${original.clientId})`.execute(
              tx?.db ?? db,
            );
            // One fixed line per retiring request (a revoke retires at each
            // of its calls), never an ID or token, so lost refresh responses
            // (a replay) can be counted against revokes before the reuse
            // interval is reconsidered.
            if (!state.familyRetired)
              logLine("auth_token_family_retired", {
                cause: state.revokePath ? "revoke" : "replay",
              });
            state.familyRetired = true;
          }
          args = {
            ...args,
            where: [
              ...(args.where ?? []),
              { field: "referenceId", value: original.referenceId },
            ],
          };
        }
        if (
          state.cleanupPath &&
          isTokenModel &&
          key === "create" &&
          (!state.originalRefresh ||
            args.data?.referenceId !== state.originalRefresh.referenceId)
        )
          throw authError("invalid_rotated_reference");
        const result = await invokeAdapter(target, key, args);
        const record = asRow(result);
        if (
          state.cleanupPath &&
          isTokenModel &&
          key === "findOne" &&
          args.where?.some((clause) => clause.field === "token") &&
          record
        ) {
          const original = {
            id: requireText(record.id),
            referenceId: requireText(record.referenceId),
            userId: requireText(record.userId),
            clientId: requireText(record.clientId),
          };
          const field =
            args.model === "oauthRefreshToken"
              ? "originalRefresh"
              : "originalAccess";
          if (
            state[field] &&
            JSON.stringify(state[field]) !== JSON.stringify(original)
          )
            throw authError("changed_original_token");
          state[field] ??= Object.freeze(original);
          if (state.subject && state.subject !== original.userId)
            throw authError("changed_original_subject");
          state.subject ??= original.userId;
        }
        return result;
      };
    },
  });
}
