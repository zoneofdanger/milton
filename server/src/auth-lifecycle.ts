import { sql } from "drizzle-orm";
import { z } from "zod";
import type {
  RuntimeConfig,
  StripeApiConfig,
  VoicePurgeConfig,
} from "./config";
import {
  PURGE_BUDGET_MS,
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
import type { StoreDatabase, StoreSession } from "./store/database";
import type { PageContext, SessionUser } from "./auth-session";
import { endStripeCustomer } from "./stripe";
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
     * `connection`), then advances it as far as a request goes: a deletion
     * that needs the voice purge stops after Stripe's step, for milton-finish
     * to finish. A failed step returns the operation as it stands, with
     * `failed`, for a retry page. */
    async run(kind: Kind, id: string, connection?: string | null) {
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
          operation: await advanceOperation(config, op, (next) => {
            latest = next;
          }),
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
/** The voice purge as milton-finish runs it: the worker's client, and the
 * time (epoch ms) no call of it may end after. */
type PurgeRun = { call: VoicePurge; until: number };
/** One purge phase in one advance, called again while it answers not
 * finished after working its whole budget (PURGE_BUDGET_MS), so it stopped
 * with work left, and another call can end by `until`. An answer sooner
 * (Cloud Run had no instance free, objects the worker could not delete, a
 * worker from before this budget) would only come again at once, so the
 * phase waits for the deletion's next attempt. Whether it finished. */
async function purgePhase(
  purge: PurgeRun,
  operationId: string,
  userId: string,
  phase: PurgePhase,
) {
  while (Date.now() + PURGE_TIMEOUT_MS <= purge.until) {
    const began = Date.now();
    if (await purge.call(operationId, userId, phase)) return true;
    if (Date.now() - began < PURGE_BUDGET_MS) return false;
  }
  return false;
}
/** Voice's pre-erase, called until finished and then recorded, once per
 * deletion: the worker marks the account deleting (no voice write or stage
 * publish lands after it), ends its open uploads, waits out writes in
 * flight before the marking and deletes its stored audio and rows. Whether
 * it is recorded. */
async function voicePreErase(
  config: AdvanceConfig,
  op: Operation,
  purge: PurgeRun,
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
  /** Given only by milton-finish, the voice purge's one caller: no purge
   * call starts that could end after this (epoch ms). Without it (a
   * person's request) a deletion that needs the purge stops after Stripe's
   * step, not finished, and milton-finish goes on. */
  purgeUntil?: number,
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
    if (voiceRequired && purgeUntil !== undefined && !config.voicePurge)
      throw unavailable();
    const purge =
      voiceRequired && purgeUntil !== undefined && config.voicePurge
        ? { call: voicePurgeClient(config.voicePurge), until: purgeUntil }
        : undefined;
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
    // A person's request goes no further for an account that needs the
    // purge: not finished, not failed, and milton-finish goes on.
    if (voiceRequired && !purge) return read();
    // Before the account's rows go: once they are erased nothing can find
    // the account's open uploads. Skipped once writing is erased. Not
    // finished (rows or objects left, no time): the deletion stands where
    // it is, incomplete but not failed, and its next attempt goes on.
    if (
      purge &&
      (await read()).progress === "stripe-ended" &&
      !(await voicePreErase(config, op, purge))
    )
      return read();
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
          const preErased = await tx.query(
            sql`SELECT 1 FROM milton_app.voice_purge WHERE operation_id=${op.operation_id}::uuid AND pre_erased_at IS NOT NULL`,
          );
          if (!preErased.length) throw unavailable();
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
    if (purge && op.progress === "writing-erased") {
      const row = await voicePurgeRow(config, op);
      if (!row.storage_purged_at) {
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
        // Objects left (more than this attempt's calls delete, or ones the
        // worker could not): not finished, as above; the next attempt sweeps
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
