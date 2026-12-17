import { AsyncLocalStorage } from "node:async_hooks";
import type { SQL } from "drizzle-orm";
import {
  verifiedDatabaseOptions,
  type VerifiedDatabaseOptions,
} from "@milton/runtime/database-url";
import { StoreError } from "./errors";
import { attachErrorReason, errorReason, logUnexpected } from "../error-log";
import { Pool, type PoolClient } from "pg";
import { PgDialect } from "drizzle-orm/pg-core";

export interface StoreSession {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    statement: SQL,
  ): Promise<Row[]>;
}
export interface StoreDatabase extends StoreSession {
  transaction<T>(work: (tx: StoreSession) => Promise<T>): Promise<T>;
  withConnection<T>(work: (db: StoreDatabase) => Promise<T>): Promise<T>;
}

/** How long a connection may sit idle and still be handed out. The pool's idle
 * timer closes clients after this too, but Cloud Run throttles CPU between
 * requests, so that timer and a socket's close event may not have run when the
 * next request arrives; checkout compares the wall clock instead. Far below the
 * minutes after which networks and poolers drop idle TCP connections, while a
 * request's sequential operations (milliseconds apart) and bursts still share one. */
export const POOL_IDLE_MS = 30_000;
const pools = new Map<string, Pool>();
const releasedAt = new WeakMap<PoolClient, number>();

/** App and MCP statements: 20 s, as migrations/007-role-timeouts.up.sql sets
 * on their logins. The voice services pass 30 s, milton_voice_runtime's own
 * (migrations/018-voice-roles.sql). */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 20_000;

function poolFor(
  options: VerifiedDatabaseOptions,
  statementTimeoutMs: number,
): Pool {
  const key = `${statementTimeoutMs}\u0000${options.connectionString}`;
  let pool = pools.get(key);
  if (!pool) {
    pool = new Pool({
      ...options,
      // Bounds both a new connection and a wait for a busy pool's next client.
      connectionTimeoutMillis: 5000,
      query_timeout: statementTimeoutMs,
      // Applied by plain PostgreSQL only: Neon's proxy drops connect-time
      // settings, so production's limits are the role settings in
      // migrations/007-role-timeouts.up.sql (app, MCP) and
      // 018-voice-roles.sql (voice). Change both together.
      statement_timeout: statementTimeoutMs,
      lock_timeout: 10000,
      // Cloud Run containerConcurrency. A request holds up to five connections at
      // once (/assistants) and none borrows while holding one, so a full pool waits.
      max: 40,
      idleTimeoutMillis: POOL_IDLE_MS,
      // Scripts exit once their work is done; services close pools on SIGTERM.
      allowExitOnIdle: true,
    });
    // A dropped connection surfaces at its next use, idle or held.
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));
    pools.set(key, pool);
  }
  return pool;
}

// Work no request awaits (usage records), so shutdown can wait for it.
const background = new Set<Promise<unknown>>();
/** Runs `work` without blocking the caller; its failure is the work's own to
 * handle, and closeDatabasePools waits for it before ending any pool. */
export function inBackground(work: () => Promise<unknown>): void {
  const running = work()
    .catch(() => {})
    .finally(() => background.delete(running));
  background.add(running);
}
/** Settles once no background work is running. */
export async function backgroundSettled(): Promise<void> {
  while (background.size) await Promise.allSettled([...background]);
}

/** Ends every pool once background work has finished and its borrowed
 * connections return. */
export async function closeDatabasePools(): Promise<void> {
  await backgroundSettled();
  const open = [...pools.values()];
  pools.clear();
  await Promise.allSettled(open.map((pool) => pool.end()));
}

async function checkout(pool: Pool, now: () => number): Promise<PoolClient> {
  for (;;) {
    const client = await pool.connect();
    const idle = now() - (releasedAt.get(client) ?? now());
    if (idle >= 0 && idle <= POOL_IDLE_MS) return client;
    client.release(true);
  }
}

/** Direct PostgreSQL TLS through one process-wide pool per URL: an operation
 * borrows one bounded connection and returns it, or destroys it after any
 * failure that may leave it unusable. Sessions hold no state between borrowers
 * (only SET LOCAL). No native auth SDK or credential-schema access is needed by
 * either writing runtime. `now` is for tests. */
export function postgresDatabase(
  url: string,
  {
    now = Date.now,
    statementTimeoutMs = DEFAULT_STATEMENT_TIMEOUT_MS,
  }: { now?: () => number; statementTimeoutMs?: number } = {},
): StoreDatabase {
  const options = databaseOptions(url);
  const dialect = new PgDialect();
  const connect = async <T>(work: (db: StoreDatabase) => Promise<T>) => {
    let client: PoolClient;
    try {
      client = await checkout(poolFor(options, statementTimeoutMs), now);
    } catch (error) {
      throw databaseFailure(error);
    }
    // Reused only when its last command succeeded, no BEGIN, COMMIT or ROLLBACK
    // failed (an error inside a transaction is fine after its ROLLBACK), and no
    // query or transaction is still unfinished when `work` settles.
    let lastFailed = false,
      broken = false,
      released = false,
      running = 0,
      open = 0;
    const run = async <Row extends Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ) => {
      // Once released, the client may belong to another borrower.
      if (released)
        throw new StoreError(
          "store_unavailable",
          "The memo store is unavailable. Try again.",
        );
      running++;
      try {
        const result = await client.query<Row>(text, params);
        lastFailed = false;
        return result;
      } catch (error) {
        lastFailed = true;
        throw error;
      } finally {
        running--;
      }
    };
    const control = async (command: string) => {
      try {
        await run(command);
      } catch (error) {
        broken = true;
        throw error;
      }
    };
    const session: StoreDatabase = {
      async query<Row extends Record<string, unknown>>(statement: SQL) {
        const query = dialect.sqlToQuery(statement);
        try {
          return (await run<Row>(query.sql, query.params)).rows;
        } catch (error) {
          throw databaseFailure(error);
        }
      },
      async transaction(work) {
        open++;
        try {
          try {
            await control("BEGIN");
          } catch (error) {
            throw databaseFailure(error);
          }
          let callbackCompleted = false;
          try {
            const result = await work(session);
            callbackCompleted = true;
            await control("COMMIT");
            return result;
          } catch (error) {
            try {
              await control("ROLLBACK");
            } catch (rollbackError) {
              databaseFailure(rollbackError);
            }
            // Query failures are already mapped; callback rejections keep identity.
            if (!callbackCompleted) throw error;
            throw databaseFailure(error);
          }
        } finally {
          open--;
        }
      },
      withConnection: (work) => work(session),
    };
    try {
      return await work(session);
    } finally {
      released = true;
      const reusable = !lastFailed && !broken && running === 0 && open === 0;
      if (reusable) releasedAt.set(client, now());
      client.release(!reusable);
    }
  };
  return {
    query: (statement) => connect((db) => db.query(statement)),
    transaction: (work) => connect((db) => db.transaction(work)),
    withConnection: connect,
  };
}

export const triggerRefusals = new Map<
  string,
  { message: string; status: number }
>([
  [
    "account_unavailable",
    { message: "This Milton account is unavailable.", status: 403 },
  ],
  [
    "user_id_is_immutable",
    { message: "The Milton user id cannot be changed.", status: 409 },
  ],
  [
    "save_receipt_is_immutable",
    { message: "A completed save receipt cannot be changed.", status: 409 },
  ],
]);

export function databaseFailure(error: unknown): StoreError {
  if (error instanceof StoreError) return error;
  // Logged when unrecognized: the innermost error that carries a code.
  let logged = error;
  const seen = new Set<object>();
  while (typeof error === "object" && error !== null && !seen.has(error)) {
    seen.add(error);
    if ("code" in error) {
      logged = error;
      if (error.code === "23505")
        return new StoreError(
          "unique_violation",
          "A record with these identifiers already exists.",
          409,
        );
      if (error.code === "23514")
        return new StoreError(
          "check_violation",
          "The record does not meet the store requirements.",
          422,
        );
      if (
        error.code === "P0001" &&
        "message" in error &&
        typeof error.message === "string"
      ) {
        const refusal = triggerRefusals.get(error.message);
        if (refusal)
          return new StoreError(error.message, refusal.message, refusal.status);
      }
    }
    error = "cause" in error ? error.cause : undefined;
  }
  const sqlState =
    typeof logged === "object" && logged !== null && "code" in logged
      ? String(logged.code)
      : "";
  const cancelled = sqlState === "57014";
  // A statement cancelled once its caller's own deadline came
  // (withStatementDeadline) is that caller's to answer, not unexpected.
  // Any other cancel, or one with time left, is logged as every failure is.
  const deadlineAt = statementDeadline.getStore();
  if (!(cancelled && deadlineAt !== undefined && Date.now() >= deadlineAt))
    logUnexpected("store", logged);
  const failure = new StoreError(
    "store_unavailable",
    "The memo store is unavailable. Try again.",
  );
  // A statement the server cancelled (statement_timeout, or a cancel
  // request): still unavailable to every caller, and marked so one that set
  // the timeout itself can tell it ran out of time (statementCancelled).
  if (cancelled) return attachErrorReason(failure, STATEMENT_CANCELLED);
  if (/^2[23][0-9A-Z]{3}$/.test(sqlState))
    return attachErrorReason(failure, DATA_REJECTED);
  return failure;
}

/** The deadline (epoch ms) of every statement `run` issues, for a caller
 * that sets each statement's timeout to the time left before it
 * (voice/store.ts, bounded, the purge's only, around its whole transaction,
 * ROLLBACK included): a cancel at or past it is not logged as
 * unexpected by databaseFailure, as the caller answers it (worker.ts,
 * voice_purge_out_of_time). Every other statement's cancel still is. */
const statementDeadline = new AsyncLocalStorage<number>();
export const withStatementDeadline = <T>(
  deadlineAt: number,
  run: () => Promise<T>,
) => statementDeadline.run(deadlineAt, run);

const STATEMENT_CANCELLED = "statement_cancelled";
const DATA_REJECTED = "data_rejected";
/** Whether `error` is a statement the database refused for its data
 * (SQLSTATE class 22, a data exception, or 23, an integrity constraint,
 * beyond the two mapped to their own codes), as databaseFailure mapped it:
 * the same statement would be refused again. */
export const dataRejected = (error: unknown) =>
  error instanceof StoreError && errorReason(error) === DATA_REJECTED;
/** Whether `error` is a statement the database cancelled (SQLSTATE 57014,
 * query_canceled), as databaseFailure mapped it. */
export const statementCancelled = (error: unknown) =>
  error instanceof StoreError && errorReason(error) === STATEMENT_CANCELLED;

/** `db`, whatever its adapter, with every database failure mapped through
 * databaseFailure: its own queries, its transactions' and connections' queries,
 * and their begin, commit and connect. A rejection from the caller's own
 * callback keeps its identity. The production adapters already map (scripts
 * use them directly); a StoreError passes through unchanged, so each failure
 * is mapped and logged once. */
export function mappedDatabase(db: StoreDatabase): StoreDatabase {
  return {
    ...mappedSession(db),
    transaction: (work) =>
      keepingCallbackFailures(
        (inner) => db.transaction((tx) => inner(mappedSession(tx))),
        work,
      ),
    withConnection: (work) =>
      keepingCallbackFailures(
        (inner) =>
          db.withConnection((connection) => inner(mappedDatabase(connection))),
        work,
      ),
  };
}

function mappedSession(session: StoreSession): StoreSession {
  return {
    async query<Row extends Record<string, unknown>>(statement: SQL) {
      try {
        return await session.query<Row>(statement);
      } catch (error) {
        throw databaseFailure(error);
      }
    },
  };
}

// `run` calls `work` back; whatever `work` rejects with is the caller's own.
async function keepingCallbackFailures<S, T>(
  run: (inner: (session: S) => Promise<T>) => Promise<T>,
  work: (session: S) => Promise<T>,
): Promise<T> {
  let callbackFailure: { error: unknown } | undefined;
  try {
    return await run(async (session) => {
      try {
        return await work(session);
      } catch (error) {
        callbackFailure = { error };
        throw error;
      }
    });
  } catch (error) {
    if (callbackFailure && error === callbackFailure.error) throw error;
    throw databaseFailure(error);
  }
}

export function databaseOptions(value: string): VerifiedDatabaseOptions {
  return verifiedDatabaseOptions(value, {
    requiredDatabase: "/milton",
    onInvalid: () => {
      throw new StoreError(
        "configuration",
        "DATABASE_URL must select the milton Postgres database with TLS.",
      );
    },
  });
}

export function validateDatabaseUrl(value: string): string {
  return databaseOptions(value).connectionString;
}
