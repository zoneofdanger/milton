import { AsyncLocalStorage } from "node:async_hooks";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import type { Kysely } from "kysely";
import { authError } from "./config.ts";

export const INCARNATION = "miltonIdentityIncarnation";
export const GENERATION = "miltonSecurityGeneration";
export const CREDENTIAL_REVISION = "miltonCredentialRevision";

export type NativeMail = {
  kind: "verify" | "reset";
  to: string;
  url: string;
  user: string;
  incarnation: string;
  generation: string;
  proofExpiresAt: string;
};

export type AdapterExecutor = Kysely<Record<string, never>>;

export type Snapshot = Readonly<{
  id: string;
  email?: string;
  [INCARNATION]: string;
  [GENERATION]: string;
}>;

export type Credential = Readonly<{
  id: string;
  userId: string;
  [CREDENTIAL_REVISION]: string;
}>;

export type OriginalToken = {
  id: string;
  referenceId: string;
  userId: string;
  clientId: string;
};

export type RequestState = {
  mail?: NativeMail;
  mailFault?: boolean;
  mailExpected?: boolean;
  resetMailProof?: { identifier: string; expiresAt: number };
  path: string;
  cleanupPath: boolean;
  revokePath: boolean;
  clientId?: string;
  users: Map<string, Snapshot>;
  credentials: Map<string, Credential>;
  /** This request's admissions of OAuth flows, by admission's inputs. */
  admissions: Map<string, Promise<void>>;
  /** Set when a call to the admission service failed or was refused. */
  admissionFailed?: boolean;
  subject?: string;
  noCredentialObserved?: string;
  /** Set once this request has logged its token-family retirement. */
  familyRetired?: boolean;
  originalRefresh?: OriginalToken;
  originalAccess?: OriginalToken;
  linkedSubject?: string;
  linkedIdentity?: { provider: string; subject: string };
  securitySession?: { id: string; createdAt: Date };
};

export type NativeRow = Record<string, unknown>;

export type AdapterArgs = {
  model: string;
  where?: Where[];
  data?: NativeRow;
  update?: NativeRow;
  join?: unknown;
};

export type TxState = { subject?: string; mutation?: Snapshot };

export type AdapterTx = { db: AdapterExecutor; state: TxState };

export type AdapterTransaction = <T>(
  callback: (adapter: DBAdapter) => Promise<T>,
) => Promise<T>;

export const transport = new AsyncLocalStorage<RequestState>();

export const ADAPTER_METHODS = new Set([
  "create",
  "findOne",
  "findMany",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "consumeOne",
  "incrementOne",
]);

export function asRow(value: unknown): NativeRow | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as NativeRow)
    : null;
}

export function requireText(value: unknown): string {
  if (typeof value !== "string" || !value)
    throw authError("missing_native_provenance");
  return value;
}

export function toSnapshot(record: NativeRow): Snapshot {
  return {
    id: requireText(record.id),
    email: typeof record.email === "string" ? record.email : undefined,
    [INCARNATION]: requireText(record[INCARNATION]),
    [GENERATION]: requireText(record[GENERATION]),
  };
}

export function requireState(): RequestState {
  const state = transport.getStore();
  if (!state) throw authError("missing_native_request_context");
  return state;
}

export async function invokeAdapter(
  adapter: DBAdapter,
  method: string,
  args: AdapterArgs,
): Promise<unknown> {
  const fn: unknown = Reflect.get(adapter, method);
  if (typeof fn !== "function")
    throw authError("unsupported_native_adapter_method");
  return Reflect.apply(fn, adapter, [args]) as Promise<unknown>;
}
