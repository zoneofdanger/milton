import { sql } from "drizzle-orm";
import { z } from "zod";
import type {
  RuntimeConfig,
  StripeApiConfig,
  VoicePurgeConfig,
} from "./config";
import {
  PURGE_TIMEOUT_MS,
  voicePurgeClient,
  type PurgePhase,
  type VoicePurge,
} from "./voice/purge-client";
import {
  database,
  lockActiveAccount,
  lookupIdentityAccount,
  StoreError,
  type StoreBindings,
} from "./store";
import {
  DEFAULT_STATEMENT_TIMEOUT_MS,
  type StoreDatabase,
  type StoreSession,
} from "./store/database";
import type { PageContext, SessionUser } from "./auth-session";
import { endStripeCustomer, STRIPE_TIMEOUT_MS } from "./stripe";
import { hash } from "./auth-oidc";
import { invalid, unavailable } from "./auth-authority";
import { AuthError } from "./token";
import { logUnexpected } from "./error-log";
import { securityStatus } from "./auth-authority";
import { eligibilityProof, saveEligibility } from "./auth-admission";

const isStoreUnavailable = (error: unknown) =>
  error instanceof StoreError && error.code === "store_unavailable";

const operationSchema = z.object({
  operation_id: z.uuid(),
  issuer: z.string(),
  subject: z.string(),
  incarnation: z.string(),
  user_id: z.string(),
  client_id: z.string(),
  kind: z.enum(["delete", "disconnect"]),
  progress: z.enum([
    "pending",
    "refused",
    "stripe-ended",
    "writing-erased",
    "complete",
  ]),
  requester_hash: z.string(),
});
export type Operation = z.infer<typeof operationSchema>;
const connectionSchema = z
  .array(
    z.object({
      reference: z.string().min(1).max(512),
      client_id: z.string().min(1).max(2048),
      scopes: z.array(z.string()).max(6),
      expires_at: z.coerce.date(),
    }),
  )
  .max(64);
export async function connections(config: RuntimeConfig, user: SessionUser) {
  let value: unknown;
  try {
    value = (
      await database(config).query<{ connections: unknown }>(
        sql`SELECT milton_guard.list_connections(${user.id},${user.incarnation},64) AS connections`,
      )
    )[0]?.connections;
  } catch {
    throw unavailable();
  }
  const parsed = connectionSchema.safeParse(value);
  if (!parsed.success) throw invalid();
  // One item per client (a client can hold several approvals, one per
  // machine), counting its approvals by access: Milton Voice (the Mac app's,
  // for the voice resource), read and write, or read only. Its reference is
  // one of them, which a disconnect names to end them all.
  const clients = new Map<
    string,
    (typeof parsed.data)[number] & {
      voice: number;
      write: number;
      read: number;
    }
  >();
  for (const item of parsed.data)
    if (item.client_id !== config.oidc.clientId) {
      const prior = clients.get(item.client_id);
      const voice = item.scopes.includes("milton:voice");
      const write = !voice && item.scopes.includes("milton:write");
      const counts = {
        voice: (prior?.voice ?? 0) + (voice ? 1 : 0),
        write: (prior?.write ?? 0) + (write ? 1 : 0),
        read: (prior?.read ?? 0) + (voice || write ? 0 : 1),
      };
      clients.set(
        item.client_id,
        !prior || write ? { ...item, ...counts } : { ...prior, ...counts },
      );
    }
  return { items: [...clients.values()], full: parsed.data.length === 64 };
}
type Kind = Operation["kind"];
/** How long a person's request may spend on an operation, from when it
 * begins to find or start it: 50 s of milton-app's 60 s request timeout
 * (server/deploy/app.service.json), the rest for reading the form before
 * and the page after. */
export const APP_ADVANCE_MS = 50_000;
/** What the erase (the transaction that deletes the account's rows) needs
 * before its caller's deadline, so it starts only with this left: Stripe's
 * calls (a customer linked meanwhile is ended inside it: a DELETE and, if
 * that fails, the GET that confirms it) and the account's delete under the
 * app login's statement timeout. Its other statements take milliseconds,
 * except that the user's SELECT ... FOR UPDATE can wait the login's 10 s
 * lock_timeout behind a memo save. The request can then run past
 * APP_ADVANCE_MS: started with ERASE_MS left, at most 50 - 30 = 20 s into
 * it, the erase ends by 20 + 10 (Stripe) + 10 (the lock) + 20 (the delete) =
 * 60 s after the advance began, 10 s past APP_ADVANCE_MS, into the 10 s kept
 * for the form and page: inside milton-app's 60 s unless every one of those
 * bounds is reached at once. */
export const ERASE_MS = 2 * STRIPE_TIMEOUT_MS + DEFAULT_STATEMENT_TIMEOUT_MS;
/** What a lifecycle page provides: the browser's session token and its
 * sign-in checks. */
export type LifecycleContext = Pick<
  PageContext,
  "config" | "signedIn" | "fresh"
> & { token: string | undefined };
/** Account deletion and assistant disconnect, each one operation per UUID that
 * the browser session which started it can resume without signing in again. */
export function lifecycle({
  config,
  token,
  signedIn,
  fresh,
}: LifecycleContext) {
  return {
    /** The incomplete operations this session can retry: its latest deletion,
     * or every disconnect. */
    async pending(kind: Kind): Promise<Operation[]> {
      if (kind === "disconnect") return pendingOperations(config, token);
      const latest = await findOperation(config, token);
      return latest && latest.progress !== "complete" ? [latest] : [];
    },
    /** Resumes this session's operation `id`, or starts it for the signed-in
     * person (deletion after a fresh sign-in; disconnect for the listed
     * `connection`), then advances it as far as it can go. A failed step
     * returns the operation as it stands, with `failed`, for a retry page. */
    async run(kind: Kind, id: string, connection?: string | null) {
      // From before the operation is found or started, which count against
      // the request's time too.
      const deadlineAt = Date.now() + APP_ADVANCE_MS;
      let op = await findOperation(config, token, id, kind);
      if (!op) {
        const user = await signedIn();
        let client = "";
        if (kind === "delete") await fresh(user);
        else {
          const { items } = await connections(config, user);
          client =
            items.find((c) => c.reference === connection)?.client_id ?? "";
          if (!client) throw invalid();
        }
        if (!token) throw invalid();
        op = await startOperation(config, user, token, id, kind, client);
      }
      let latest = op;
      try {
        return {
          operation: await advanceOperation(
            config,
            op,
            (next) => {
              latest = next;
            },
            deadlineAt,
          ),
          failed: false,
        };
      } catch (error) {
        if (isStoreUnavailable(error))
          return { operation: latest, failed: true };
        logUnexpected("lifecycle", error);
        return {
          operation:
            (await findOperation(config, token, id, kind, {
              quiet: true,
            }).catch(() => undefined)) ?? latest,
          failed: true,
        };
      }
    },
  };
}
async function pendingOperations(
  config: RuntimeConfig,
  token: string | undefined,
) {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return [];
  try {
    return z
      .array(operationSchema)
      .max(64)
      .parse(
        await database(config).query(
          sql`SELECT * FROM milton_app.lifecycle WHERE issuer=${config.issuer} AND requester_hash=${hash(token)} AND kind='disconnect' AND progress<>'complete' ORDER BY created_at LIMIT 64`,
        ),
      );
  } catch (error) {
    if (!isStoreUnavailable(error)) logUnexpected("lifecycle", error);
    throw unavailable();
  }
}
async function findOperation(
  config: RuntimeConfig,
  token: string | undefined,
  id?: string,
  kind: Kind = "delete",
  { quiet = false }: { quiet?: boolean } = {},
) {
  if (
    !token ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    (id !== undefined && !z.uuid().safeParse(id).success)
  )
    return undefined;
  let rows: Record<string, unknown>[];
  try {
    rows = await database(config).query(
      sql`SELECT * FROM milton_app.lifecycle WHERE issuer=${config.issuer} AND requester_hash=${hash(token)} AND kind=${kind} ${id ? sql`AND operation_id=${id}::uuid` : sql``} ORDER BY created_at DESC LIMIT 1`,
    );
  } catch (error) {
    if (!quiet && !isStoreUnavailable(error)) logUnexpected("lifecycle", error);
    throw unavailable();
  }
  if (!rows[0]) return undefined;
  const parsed = operationSchema.safeParse(rows[0]);
  if (!parsed.success) {
    if (!quiet)
      logUnexpected("lifecycle", parsed.error, "lifecycle_row_invalid");
    throw unavailable();
  }
  return parsed.data;
}
async function startOperation(
  config: RuntimeConfig,
  user: SessionUser,
  token: string,
  id: string,
  kind: Kind,
  client = "",
) {
  if (!z.uuid().safeParse(id).success || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw invalid();
  const prior = await findOperation(config, token, id, kind);
  if (prior) return prior;
  const { userId } = await lookupIdentityAccount(config, {
    provider: config.issuer,
    subject: user.id,
  });
  try {
    const proof =
      kind === "delete"
        ? z
            .object({
              fresh: z.literal(true),
              verified: z.literal(true),
              sessionId: z.literal(user.sid),
              ...eligibilityProof.shape,
            })
            .safeParse(await securityStatus(config, user))
        : undefined;
    if (proof && !proof.success)
      throw new AuthError(
        "fresh_sign_in_required",
        "Sign in again before continuing with this account change.",
        403,
      );
    const metadata = proof?.data;
    // One transaction: the row commits only at `refused`, with native refusal
    // and the eligibility it saved, so a failed start leaves nothing behind and
    // every row the finish job reads is one it can continue. The account lock
    // comes before begin_operation's native user lock; no path takes them in
    // the other order.
    await database(config).transaction(async (tx) => {
      if (!(await lockActiveAccount(tx, config.issuer, user.id, userId)))
        throw invalid();
      if (metadata) await saveEligibility(tx, config, userId, metadata);
      const inserted = await tx.query(
        sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,client_id,kind,requester_hash) VALUES(${id}::uuid,${config.issuer},${user.id},${user.incarnation},${userId},${client},${kind},${hash(token)}) ON CONFLICT DO NOTHING RETURNING operation_id`,
      );
      // Another deletion recorded for this identity, or this operation already
      // started: begin nothing; the read below takes only this session's own.
      if (!inserted.length) return;
      await tx.query(
        sql`SELECT milton_guard.begin_operation(${id},${user.id},${user.incarnation},${kind === "disconnect" ? client : null},${kind})`,
      );
      await tx.query(
        sql`UPDATE milton_app.lifecycle SET progress='refused' WHERE operation_id=${id}::uuid AND progress='pending'`,
      );
    });
    const operation = await findOperation(config, token, id, kind);
    if (
      !operation ||
      operation.subject !== user.id ||
      operation.incarnation !== user.incarnation ||
      operation.client_id !== client
    )
      throw invalid();
    return operation;
  } catch (error) {
    if (error instanceof AuthError) {
      if (error.status >= 500) logUnexpected("lifecycle", error);
      throw error;
    }
    if (!isStoreUnavailable(error)) logUnexpected("lifecycle", error);
    throw unavailable();
  }
}
/** What advancing an operation reads: the database, Stripe's API key and the
 * voice worker's purge. The app's settings and the admission settings the
 * finish job runs with both fit. */
export type AdvanceConfig = StoreBindings & {
  billing?: StripeApiConfig;
  voicePurge?: VoicePurgeConfig;
};

/** The voice purge's record for a deletion (milton_app.voice_purge), made
 * once with the account it purges. */
async function voicePurgeRow(config: AdvanceConfig, op: Operation) {
  await database(config).query(
    sql`INSERT INTO milton_app.voice_purge(operation_id,user_id) VALUES(${op.operation_id}::uuid,${op.user_id}) ON CONFLICT DO NOTHING`,
  );
  const row = (
    await database(config).query<{
      user_id: string;
      pre_erased_at: Date | null;
      storage_purged_at: Date | null;
    }>(
      sql`SELECT user_id,pre_erased_at,storage_purged_at FROM milton_app.voice_purge WHERE operation_id=${op.operation_id}::uuid`,
    )
  )[0];
  if (!row) throw unavailable();
  return row;
}
/** Whether this deletion must run the voice purge: the account has a
 * voice_accounts row, or the deletion already began a purge. No row, no
 * voice storage: every voice write follows a transaction that made the row
 * (lockVoiceAccount inserts it before anything else; a recording's upload
 * session is made only after createRecording commits it, and finalize and
 * stages work only on its recordings), so an account that never used voice
 * is deleted without the worker. Without the purge configured a deletion
 * that requires it fails closed, so no account is erased, or its deletion
 * completed, while its voice storage may remain.
 *
 * The race, a row appearing after this check: the erase rechecks with `db`
 * its own transaction, after locking the account's users row FOR UPDATE.
 * lockVoiceAccount takes that row FOR NO KEY UPDATE before inserting, which
 * conflicts. So a voice transaction either committed its row before the
 * lock, and the recheck (a new snapshot, READ COMMITTED) sees it and refuses
 * the erase until the pre-erase is on record, or waits for the erase and
 * then finds no account (accountUnavailable), writing nothing.
 * store_config.voice_enabled is no longer read. */
async function voicePurgeRequired(
  config: AdvanceConfig,
  op: Operation,
  db: StoreSession = database(config),
) {
  const row = (
    await db.query<{ required: boolean }>(sql`SELECT
      EXISTS(SELECT 1 FROM voice_accounts WHERE user_id=${op.user_id})
      OR EXISTS(SELECT 1 FROM milton_app.voice_purge WHERE operation_id=${op.operation_id}::uuid)
      AS required`)
  )[0];
  return row?.required !== false;
}
/** The voice purge as one advance calls it: a call starts only when it can
 * end (PURGE_TIMEOUT_MS) by `deadlineAt`, its caller's own deadline, so a
 * request or job never outlasts its timeout waiting on one; past it the
 * phase is not finished, and the deletion's next attempt goes on. */
function deadlinePurge(config: AdvanceConfig, deadlineAt: number): VoicePurge {
  if (!config.voicePurge) throw unavailable();
  const purge = voicePurgeClient(config.voicePurge);
  return async (...args) => {
    if (Date.now() + PURGE_TIMEOUT_MS > deadlineAt) return { finished: false };
    return purge(...args);
  };
}
/** Purge calls one phase makes in one advance, at most. A call that
 * answers `more` (it deleted something and has work left) is followed by
 * another, which deadlinePurge already bounds by the caller's deadline; this
 * bounds it again, so a worker that keeps answering `more` with little done
 * cannot hold a milton-finish run on one operation: 4 calls of at most
 * PURGE_TIMEOUT_MS are 2 minutes of the run's RUN_DEADLINE_MS, and at about
 * 6,000 objects a call (PURGE_BUDGET_MS, worker.ts) a large account still
 * finishes in a few runs. */
export const PURGE_CALLS_PER_PHASE = 4;
/** One purge phase, called until it is finished in this advance. A call
 * that ran out of its budget after deleting something, or left objects
 * (`more`), is followed by another while the caller's deadline leaves room
 * for one (deadlinePurge), up to PURGE_CALLS_PER_PHASE, so a large account
 * takes one milton-finish run or a few rather than one per 20 s slice; any
 * other not-finished answer (writes settling, a call that ran out having
 * deleted nothing, a worker with no instance free) ends the attempt. Whether
 * the phase finished. */
async function purgePhase(
  purge: VoicePurge,
  operationId: string,
  userId: string,
  phase: PurgePhase,
) {
  for (let call = 1; ; call++) {
    const answer = await purge(operationId, userId, phase);
    if (answer.finished) return true;
    if (!answer.more || call >= PURGE_CALLS_PER_PHASE) return false;
  }
}
/** Voice's pre-erase, called until finished and then recorded, once per
 * deletion: the worker marks the account
 * deleting (no voice write or stage publish lands after it), ends its open
 * uploads and deletes its stored audio and rows, and is finished only once
 * no write in flight before the marking can still land (purgePhase). Whether
 * it is recorded. */
async function voicePreErase(
  config: AdvanceConfig,
  op: Operation,
  purge: VoicePurge,
) {
  const row = await voicePurgeRow(config, op);
  if (row.pre_erased_at) return true;
  if (!(await purgePhase(purge, op.operation_id, row.user_id, "pre-erase")))
    return false;
  await database(config).query(
    sql`UPDATE milton_app.voice_purge SET pre_erased_at=now() WHERE operation_id=${op.operation_id}::uuid AND pre_erased_at IS NULL`,
  );
  return true;
}
/** Every phase commits independently. A lost response cannot erase the original
 * association or rewind Stripe/writing progress; native retries keep one UUID.
 * A person's retry and the finish job (scripts/finish.ts) can both call it on
 * one operation: the Stripe and erase phases lock the row and recheck its
 * progress, and native cleanup serialises in cleanup_operation. */
export async function advanceOperation(
  config: AdvanceConfig,
  original: Pick<Operation, "operation_id" | "requester_hash">,
  onProgress: ((op: Operation) => void) | undefined,
  /** When the caller must be done (epoch ms): no voice purge call starts
   * that could end later. Required, so a pre-erase called again while it
   * answers `more` (voicePreErase) is always bounded by it. */
  deadlineAt: number,
) {
  const read = async () =>
    operationSchema.parse(
      (
        await database(config).query(
          sql`SELECT * FROM milton_app.lifecycle WHERE operation_id=${original.operation_id}::uuid AND requester_hash=${original.requester_hash}`,
        )
      )[0],
    );
  const note = (next: Operation): Operation => {
    onProgress?.(next);
    return next;
  };
  let op = note(await read());
  if (op.progress === "complete") return op;
  if (op.progress === "pending") {
    // Only a row written before starts became one transaction (2026-12-09).
    // One transaction: billing reads a deletion as begun from this progress, so
    // native refusal never commits while it still reads pending. A retry of a
    // refusal that did commit returns the original operation.
    await database(config).transaction(async (tx) => {
      await tx.query(
        sql`SELECT milton_guard.begin_operation(${op.operation_id},${op.subject},${op.incarnation},${op.kind === "disconnect" ? op.client_id : null},${op.kind})`,
      );
      await tx.query(
        sql`UPDATE milton_app.lifecycle SET progress='refused' WHERE operation_id=${op.operation_id}::uuid AND progress='pending'`,
      );
    });
    op = note({ ...op, progress: "refused" });
    op = note(await read());
  }
  if (op.kind === "delete") {
    // Fails closed before any further step: an account that may hold voice
    // storage is never erased, nor its deletion completed, without the purge.
    const voiceRequired = await voicePurgeRequired(config, op);
    if (voiceRequired && !config.voicePurge) throw unavailable();
    // The billing store's calls, inside this phase's transaction.
    const scoped = (connection: StoreDatabase, tx: StoreSession) => ({
      ...config,
      storeDatabase: {
        ...connection,
        query: tx.query.bind(tx),
        transaction: async <T>(work: (s: StoreSession) => Promise<T>) =>
          work(tx),
      },
    });
    let stripeEnded = false;
    await database(config).withConnection((connection) =>
      connection.transaction(async (tx) => {
        const current = operationSchema.parse(
          (
            await tx.query(
              sql`SELECT * FROM milton_app.lifecycle WHERE operation_id=${op.operation_id}::uuid FOR UPDATE`,
            )
          )[0],
        );
        if (current.progress !== "refused") return;
        await endStripeCustomer(scoped(connection, tx), current.user_id);
        await tx.query(
          sql`UPDATE milton_app.lifecycle SET progress='stripe-ended' WHERE operation_id=${op.operation_id}::uuid`,
        );
        stripeEnded = true;
      }),
    );
    if (stripeEnded) op = note({ ...op, progress: "stripe-ended" });
    // Before the account's rows go: once they are erased nothing can find
    // the account's open uploads. Skipped once writing is erased. Not
    // finished (writes still settling, rows left, no time): the deletion
    // stands where it is, incomplete but not failed, and its next attempt
    // (a retry or milton-finish) goes on.
    if (
      voiceRequired &&
      (await read()).progress === "stripe-ended" &&
      !(await voicePreErase(config, op, deadlinePurge(config, deadlineAt)))
    )
      return read();
    // A pre-erase that ended too near the caller's deadline leaves no time
    // for the erase (ERASE_MS): not finished, and the next attempt
    // (milton-finish, or the person's retry) goes on from here.
    if (Date.now() + ERASE_MS > deadlineAt) return read();
    let writingErased = false;
    await database(config).withConnection((connection) =>
      connection.transaction(async (tx) => {
        const current = operationSchema.parse(
          (
            await tx.query(
              sql`SELECT * FROM milton_app.lifecycle WHERE operation_id=${op.operation_id}::uuid FOR UPDATE`,
            )
          )[0],
        );
        if (current.progress !== "stripe-ended") return;
        // Nothing links a customer once deletion has begun, but one linked
        // anyway (by an image without that refusal, while a release rolls out)
        // is ended here, holding the billing row until the erase, so the account
        // is never erased with a live customer. That row before the account's:
        // an enrolment holding it may still take a share lock on the account's
        // row to save, so the reverse order could deadlock.
        await endStripeCustomer(scoped(connection, tx), current.user_id);
        await tx.query(
          sql`SELECT id FROM users WHERE id=${current.user_id} FOR UPDATE`,
        );
        // Never erased before voice's pre-erase is recorded, rechecked with
        // the account locked, so no voice row made meanwhile slips past.
        if (voiceRequired || (await voicePurgeRequired(config, current, tx))) {
          const purge = await tx.query(
            sql`SELECT 1 FROM milton_app.voice_purge WHERE operation_id=${op.operation_id}::uuid AND pre_erased_at IS NOT NULL`,
          );
          if (!purge.length) throw unavailable();
        }
        await tx.query(sql`DELETE FROM users WHERE id=${current.user_id}`);
        await tx.query(
          sql`DELETE FROM milton_app.session WHERE issuer=${current.issuer} AND subject=${current.subject} AND incarnation=${current.incarnation}`,
        );
        await tx.query(
          sql`UPDATE milton_app.lifecycle SET progress='writing-erased' WHERE operation_id=${op.operation_id}::uuid`,
        );
        writingErased = true;
      }),
    );
    if (writingErased) op = note({ ...op, progress: "writing-erased" });
    op = note(await read());
    if (op.progress !== "writing-erased" && op.progress !== "complete")
      throw unavailable();
    // After the erase: sweep what a stage or upload wrote meanwhile, until
    // nothing of the account is left in voice storage.
    if (voiceRequired && op.progress === "writing-erased") {
      if (!config.voicePurge) throw unavailable();
      const row = await voicePurgeRow(config, op);
      if (!row.storage_purged_at) {
        const purge = deadlinePurge(config, deadlineAt);
        // Writing erased with no pre-erase on record: only the callers
        // before this release make that, when, configured for the purge,
        // they treat a deletion erased without one (its account never used
        // voice) as needing it, record its voice_purge row at this step and
        // their pre-erase call fails. Run it now, so both steps are on
        // record (voice_purge's check refuses the sweep's record without
        // it). Nothing here makes that state: once those callers are gone
        // and no such deletion is left, this, the worker's admission of it
        // (verifyPurgeOperation) and markDeleting's no-account answer can go.
        if (!(await voicePreErase(config, op, purge))) return read();
        // Objects left (more than the calls this attempt makes delete, or
        // written meanwhile): not finished, as above; the next attempt sweeps
        // again.
        if (
          !(await purgePhase(purge, op.operation_id, row.user_id, "post-erase"))
        )
          return read();
        await database(config).query(
          sql`UPDATE milton_app.voice_purge SET storage_purged_at=now() WHERE operation_id=${op.operation_id}::uuid AND storage_purged_at IS NULL`,
        );
      }
    }
  }
  if (op.progress !== "complete") {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = (
        await database(config).query<{ progress: string }>(
          sql`SELECT milton_guard.cleanup_operation(${op.operation_id},16) AS progress`,
        )
      )[0]?.progress;
      if (result === "complete") {
        await database(config).query(
          sql`UPDATE milton_app.lifecycle SET progress='complete' WHERE operation_id=${op.operation_id}::uuid`,
        );
        op = note({ ...op, progress: "complete" });
        break;
      }
      if (!["refused", "tokens-cleaned"].includes(result ?? ""))
        throw unavailable();
    }
  }
  return read();
}
