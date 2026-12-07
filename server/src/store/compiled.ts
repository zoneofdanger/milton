import { sql } from "drizzle-orm";
import { accountUnavailable, requireActiveAccount } from "./accounts";
import type { StoreDatabase } from "./database";
import { databaseFailure } from "./database";
import { StoreError } from "./errors";
import { assertTrialAccess } from "./trials";
import { invalidKind, kindValid, readReport, type ReportIntent } from "./memos";
import { checkMemo, runSave, type SaveOutcome } from "./save";
import type { CallUsage } from "./usage";
// The save schema is served to AIs, so it lives with the MCP tools.
import {
  bidiFieldsFromIssues,
  boundaryRefusal,
  oneChange,
  receiptMayExist,
  REQUEST_ID,
  removedFields,
  saveMemoInput,
  type SaveMemoInput,
} from "../mcp-tools";
export type { SaveMemoInput } from "../mcp-tools";
export type { SaveOutcome } from "./save";

/** One account's memos as an AI reads and saves them. Without `actor` (the
 * web app), reads only. */
export function compiledMemos(
  db: StoreDatabase,
  userId: string,
  actor?: { issuer: string; clientId: string },
  /** Admits the AI call `call` names, after every gate and before the work;
   * it never waits on the database. */
  admit?: (call?: CallUsage) => void,
) {
  /** An AI read passes the trial gate first (whose statement checks the
   * account and the intent's kind, so they refuse before the gate), then is
   * admitted. Reads take no lock. */
  async function gate(call?: CallUsage, kindId?: string) {
    if (actor) {
      const status = await assertTrialAccess(
        db,
        userId,
        kindId
          ? {
              value: sql`CASE WHEN NOT EXISTS(SELECT 1 FROM users WHERE id=${userId} AND status='active') THEN 'closed'
                  WHEN ${kindValid(userId, kindId)} THEN 'valid' END`,
              admit(found) {
                if (found === "closed") throw accountUnavailable();
                if (found !== "valid") throw invalidKind();
              },
            }
          : undefined,
      );
      if (call) call.gated = status;
    }
    admit?.(call);
  }
  /** Whether this account holds a receipt under `requestId`, read under the
   * account lock a save takes, so a save of that id in flight commits first.
   * Nothing of the receipt is read. A closing account is refused. */
  async function requestReceipt(requestId: string) {
    if (!REQUEST_ID.test(requestId)) return false;
    try {
      return await db.transaction(async (tx) => {
        await requireActiveAccount(tx, userId, { lock: true });
        return (
          (
            await tx.query(
              sql`SELECT 1 FROM save_requests WHERE user_id=${userId} AND request_id=${requestId}`,
            )
          ).length > 0
        );
      });
    } catch (error) {
      throw databaseFailure(error);
    }
  }
  return {
    requestReceipt,
    async readReport(intent: ReportIntent, call?: CallUsage) {
      try {
        await gate(call, intent.kind_id);
        return await readReport(db, userId, intent);
      } catch (error) {
        throw databaseFailure(error);
      }
    },
    async saveMemo(raw: SaveMemoInput, call?: CallUsage): Promise<SaveOutcome> {
      // Removed fields and newly refused characters are never replayed,
      // retries of earlier saves included (docs/saves.md, "Rollout
      // boundary"); whether a receipt may exist under the id picks the
      // refusal's words.
      const removed = removedFields(raw);
      if (removed) {
        const refusal = boundaryRefusal(
          "removed",
          removed,
          await receiptMayExist({ requestReceipt }, raw),
        );
        throw new StoreError(refusal.error, refusal.message, 400, {
          field: refusal.field,
        });
      }
      const parsed = saveMemoInput.safeParse(raw);
      if (!parsed.success) {
        const bidi = bidiFieldsFromIssues(parsed.error.issues);
        if (bidi) {
          const refusal = boundaryRefusal(
            "bidi",
            bidi,
            await receiptMayExist({ requestReceipt }, raw),
          );
          throw new StoreError(refusal.error, refusal.message, 400, {
            field: refusal.field,
          });
        }
        const malformed = [
          ...new Set(
            parsed.error.issues.map((i) => i.path.join(".") || i.message),
          ),
        ].slice(0, 5);
        throw new StoreError(
          "invalid_input",
          parsed.error.issues.find((i) => i.message === oneChange)
            ? oneChange + " Nothing was changed."
            : `create_memo: ${malformed.join(", ")} ${
                malformed.length === 1 ? "is" : "are"
              } malformed; see the input schema. Nothing was changed.`,
          400,
        );
      }
      const checked = parsed.data.memo && checkMemo(parsed.data.memo);
      if (checked && !checked.ok)
        throw new StoreError(
          "invalid_input",
          `${checked.message} Nothing was changed.`,
          400,
          checked.field ? { field: checked.field } : undefined,
        );
      if (!actor)
        throw new StoreError(
          "assistant_required",
          "Save memos through your connected AI.",
          403,
        );
      return runSave(
        db,
        userId,
        actor,
        parsed.data,
        () => admit?.(call),
        call
          ? (status) => {
              call.gated = status;
            }
          : undefined,
      );
    },
  };
}
