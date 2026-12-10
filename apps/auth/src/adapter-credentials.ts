import type { DBAdapter } from "@better-auth/core/db/adapter";
import { FRESH_SESSION_MS, authError } from "./config.ts";
import { captureProvenance } from "./adapter-capture.ts";
import {
  ADAPTER_METHODS,
  CREDENTIAL_REVISION,
  GENERATION,
  INCARNATION,
  asRow,
  invokeAdapter,
  requireState,
  requireText,
  toSnapshot,
  type AdapterArgs,
  type AdapterExecutor,
  type AdapterTransaction,
  type AdapterTx,
  type NativeRow,
  type RequestState,
  type Snapshot,
} from "./adapter-state.ts";

type WriteFlags = {
  write: boolean;
  passwordWrite: boolean;
  sessionInsert: boolean;
};

type ResolvedWriteSubject = {
  subject: string | undefined;
  verificationProof: Snapshot | undefined;
  resetIssue: boolean;
  issuance: Snapshot | undefined;
};

/** The paths whose native work removes sessions, whichever it names. */
const SESSION_REMOVAL_PATHS = [
  "/sign-out",
  "/change-password",
  "/reset-password",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/oauth2/end-session/confirm",
];

/** The enabled native paths whose handlers look the browser's session up
 * through native's getSessionFromCtx (better-auth and oauth-provider 1.7.18:
 * the endpoint itself, sessionMiddleware, sensitiveSessionMiddleware,
 * freshSessionMiddleware, or Milton's own before-hook for the fresh-sign-in
 * routes). That lookup renews a session more than a day past its last
 * renewal and removes one it finds expired, and its caller swallows a refused
 * write as no session at all (`/get-session` itself answers 500).
 * `/oauth2/register` also looks it up, but the wrapper drops its cookie. */
const SESSION_READING_PATHS = [
  "/get-session",
  "/list-sessions",
  "/list-accounts",
  "/send-verification-email",
  "/verify-email",
  "/change-password",
  "/link-social",
  "/unlink-account",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/continue",
];

/** The paths whose lookup never renews (provider.ts's before-hook turns
 * renewal off): a renewal sets the session cookie, and native's oauth-provider
 * answers any response carrying that cookie by running authorize again. The
 * service's handler renews through `/get-session` before an authorize instead;
 * consent and continue follow that authorize within minutes. */
export const SESSION_RENEWAL_OFF_PATHS = [
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/continue",
];

/** Native's removal of the one expired session a lookup found: a delete by
 * that session's token alone, on a path that otherwise removes no session.
 * prepareWriteInput holds the delete itself to a row that has expired. */
function expiredSessionCleanup(
  key: string,
  args: AdapterArgs,
  state: RequestState,
): boolean {
  const clause = args.where?.length === 1 ? args.where[0] : undefined;
  return (
    args.model === "session" &&
    key === "delete" &&
    SESSION_READING_PATHS.includes(state.path) &&
    !SESSION_REMOVAL_PATHS.includes(state.path) &&
    clause?.field === "token" &&
    clause.operator === undefined &&
    clause.connector === undefined &&
    typeof clause.value === "string"
  );
}

export function assertMutationAllowed(
  key: string,
  args: AdapterArgs,
  state: RequestState,
  flags: WriteFlags,
): void {
  const { write, passwordWrite, sessionInsert } = flags;
  if (!write) return;

  if (args.model === "session") {
    const create =
      sessionInsert &&
      ([
        "/sign-up/email",
        "/sign-in/email",
        "/sign-in/social",
        "/change-password",
      ].includes(state.path) ||
        /^\/callback\/(google|github)$/.test(state.path));
    const remove =
      (["delete", "deleteMany"].includes(key) &&
        SESSION_REMOVAL_PATHS.includes(state.path)) ||
      expiredSessionCleanup(key, args, state);
    const update =
      ["update", "updateMany"].includes(key) &&
      SESSION_READING_PATHS.includes(state.path) &&
      !SESSION_RENEWAL_OFF_PATHS.includes(state.path) &&
      Object.keys(args.update ?? {}).every((field) =>
        ["expiresAt", "updatedAt", "ipAddress", "userAgent"].includes(field),
      );
    if (!create && !remove && !update)
      throw authError("uncovered_session_mutation");
  }

  if (args.model === "user" && key !== "create") {
    if (
      key !== "update" ||
      Object.keys(args.update ?? {}).some(
        (field) =>
          !["name", "image", "emailVerified", "updatedAt"].includes(field),
      )
    )
      throw authError("uncovered_user_mutation");
  }

  if (args.model === "account" && !passwordWrite) {
    const unlink = key === "delete" && state.path === "/unlink-account";
    if (!unlink && !["create", "update", "updateMany"].includes(key))
      throw authError("uncovered_account_mutation");
    if (
      key !== "create" &&
      Object.keys(args.update ?? {}).some((field) =>
        [
          INCARNATION,
          GENERATION,
          CREDENTIAL_REVISION,
          "userId",
          "accountId",
        ].includes(field),
      )
    )
      throw authError("protected_account_mutation");
  }

  if (
    args.model === "verification" &&
    state.path === "/reset-password" &&
    !state.subject &&
    !(
      key === "deleteMany" &&
      args.where?.some(
        (clause) => clause.field === "expiresAt" && clause.operator === "lt",
      )
    )
  )
    throw authError("missing_original_reset_identity");
}

export async function resolveWriteSubject(
  raw: DBAdapter,
  key: string,
  args: AdapterArgs,
  state: RequestState,
  flags: WriteFlags,
): Promise<ResolvedWriteSubject> {
  const { write, passwordWrite, sessionInsert } = flags;
  let subject = state.subject;
  let verificationProof: Snapshot | undefined;
  let issuance: Snapshot | undefined;

  if (!write) {
    return { subject, verificationProof, resetIssue: false, issuance };
  }

  if (args.model === "user" && state.path === "/verify-email") {
    const email = args.where?.find(
      (clause) => clause.field === "email" && !clause.operator,
    )?.value;
    const candidates = [...state.users.values()].filter(
      (user) => user.email === email,
    );
    if (candidates.length !== 1)
      throw authError("missing_original_verification_identity");
    verificationProof = candidates[0]!;
    if (subject && subject !== verificationProof.id)
      throw authError("changed_verification_subject");
    subject = verificationProof.id;
  }

  const resetIssue =
    args.model === "verification" &&
    key === "create" &&
    typeof args.data?.identifier === "string" &&
    args.data.identifier.startsWith("reset-password:");
  if (resetIssue) {
    subject = requireText(args.data?.value);
    issuance = state.users.get(subject);
    if (!issuance || state.path !== "/request-password-reset")
      throw authError("missing_original_reset_issuance");
  }

  if (
    ["oauthConsent", "oauthRefreshToken", "oauthAccessToken"].includes(
      args.model,
    )
  ) {
    subject ??= args.data?.userId as string | undefined;
    if (!subject) throw authError("missing_original_token_subject");
  }

  if (
    args.model === "verification" &&
    key === "create" &&
    typeof args.data?.value === "string"
  ) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args.data.value);
    } catch {
      parsed = null;
    }
    const code = asRow(parsed);
    if (code?.type === "authorization_code")
      subject ??= requireText(code.userId);
  }

  if (args.model === "user" && key !== "create")
    subject ??= args.where?.find(
      (clause) => clause.field === "id" && !clause.operator,
    )?.value as string | undefined;

  if (args.model === "account" && key !== "create" && !subject)
    subject = asRow(
      await invokeAdapter(raw, "findOne", {
        model: "account",
        where: args.where,
      }),
    )?.userId as string | undefined;

  if (sessionInsert || (args.model === "account" && key === "create"))
    subject = requireText(args.data?.userId);

  if (passwordWrite && key !== "create")
    subject ??= [...state.credentials.keys()][0];

  if (args.model === "session" && !subject) {
    const found = await raw.findMany<NativeRow>({
      model: "session",
      where: args.where,
    });
    subject = found[0]?.userId as string | undefined;
    if (found.some((record) => record.userId !== subject))
      throw authError("multi_parent_operation_refused");
  }

  return { subject, verificationProof, resetIssue, issuance };
}

export async function prepareWriteInput(params: {
  raw: DBAdapter;
  key: string;
  args: AdapterArgs;
  state: RequestState;
  tx: AdapterTx | undefined;
  flags: WriteFlags;
  resolved: ResolvedWriteSubject;
}): Promise<AdapterArgs> {
  const { raw, key, args, state, tx, flags, resolved } = params;
  const { write, passwordWrite, sessionInsert } = flags;
  const { subject, verificationProof, issuance } = resolved;

  if (issuance) {
    const current = await raw.findOne<NativeRow>({
      model: "user",
      where: [{ field: "id", value: issuance.id }],
    });
    if (
      !current ||
      current[INCARNATION] !== issuance[INCARNATION] ||
      current[GENERATION] !== issuance[GENERATION]
    )
      throw authError("stale_reset_issuance");
  }

  let input = args;
  // Native removes a session it found expired; the delete stays exactly that,
  // so a row that is no longer expired is kept.
  if (write && expiredSessionCleanup(key, args, state))
    input = {
      ...args,
      where: [
        ...(args.where ?? []),
        { field: "expiresAt", operator: "lt", value: new Date() },
      ],
    };
  if (verificationProof)
    input = {
      ...args,
      where: [
        ...(args.where ?? []),
        { field: "id", value: verificationProof.id },
        { field: INCARNATION, value: verificationProof[INCARNATION] },
        { field: GENERATION, value: verificationProof[GENERATION] },
      ],
    };

  if (write && args.model === "account" && !passwordWrite && subject) {
    if (args.update && Object.hasOwn(args.update, "providerId")) {
      const existing = await raw.findOne<NativeRow>({
        model: "account",
        where: args.where ?? [],
      });
      if (!existing || args.update.providerId !== existing.providerId)
        throw authError("immutable_provider");
      const { providerId: _provider, ...update } = args.update;
      input = { ...args, update };
    }
    if (state.securitySession) {
      const current = await raw.findOne<NativeRow>({
        model: "user",
        where: [{ field: "id", value: subject }],
      });
      const original = state.users.get(subject);
      const session = await raw.findOne<NativeRow>({
        model: "session",
        where: [
          { field: "id", value: state.securitySession.id },
          { field: "userId", value: subject },
        ],
      });
      if (
        !original ||
        !current ||
        !session ||
        current[INCARNATION] !== original[INCARNATION] ||
        current[GENERATION] !== original[GENERATION] ||
        new Date(String(session.expiresAt)).getTime() <= Date.now() ||
        Date.now() - state.securitySession.createdAt.getTime() >
          FRESH_SESSION_MS
      )
        throw authError("stale_method_proof");
    }
  }

  if (passwordWrite) {
    if (
      !["/change-password", "/reset-password", "/sign-up/email"].includes(
        state.path,
      ) ||
      !subject ||
      !tx
    )
      throw authError("uncovered_password_mutation");
    const proof = state.credentials.get(subject);
    const current = await raw.findOne<NativeRow>({
      model: "account",
      where: [
        { field: "userId", value: subject },
        { field: "providerId", value: "credential" },
      ],
    });
    if (key === "create") {
      if (
        current ||
        (state.path !== "/sign-up/email" &&
          state.noCredentialObserved !== subject)
      )
        throw authError("missing_exact_credential_absence");
    } else {
      if (
        !proof ||
        !current ||
        proof.id !== current.id ||
        proof[CREDENTIAL_REVISION] !== current[CREDENTIAL_REVISION]
      )
        throw authError("stale_native_credential_proof");
      input = {
        ...args,
        where: [
          ...(args.where ?? []),
          { field: CREDENTIAL_REVISION, value: proof[CREDENTIAL_REVISION] },
        ],
        update: {
          ...args.update,
          miltonExpectedCredentialRevision: proof[CREDENTIAL_REVISION],
        },
      };
    }
  }

  if (sessionInsert) {
    if (!subject) throw authError("missing_session_subject");
    let snap = state.users.get(subject);
    if (state.path === "/change-password") snap = tx?.state.mutation;
    if (state.path === "/sign-in/email") {
      const proof = state.credentials.get(subject);
      if (!snap || !proof) throw authError("missing_original_signin_proof");
      const current = await raw.findOne<NativeRow>({
        model: "account",
        where: [
          { field: "id", value: proof.id },
          { field: "providerId", value: "credential" },
        ],
      });
      if (
        !current ||
        current[CREDENTIAL_REVISION] !== proof[CREDENTIAL_REVISION]
      )
        throw authError("stale_native_signin_proof");
    }
    if (!snap) throw authError("missing_original_session_snapshot");
    input = {
      ...args,
      data: {
        ...args.data,
        [INCARNATION]: snap[INCARNATION],
        [GENERATION]: snap[GENERATION],
      },
    };
  }

  return input;
}

export async function recordPostQueryState(params: {
  raw: DBAdapter;
  key: string;
  args: AdapterArgs;
  result: unknown;
  state: RequestState;
  tx: AdapterTx | undefined;
  flags: WriteFlags;
  resolved: ResolvedWriteSubject;
}): Promise<void> {
  const { raw, key, args, result, state, tx, flags, resolved } = params;
  const { write, passwordWrite } = flags;
  const { subject, verificationProof, resetIssue } = resolved;

  if (resetIssue && result) {
    const proof = asRow(result);
    state.mailExpected = true;
    state.resetMailProof = {
      identifier: requireText(proof?.identifier),
      expiresAt: new Date(proof?.expiresAt as string | Date).getTime(),
    };
  }

  if (
    write &&
    args.model === "user" &&
    key === "create" &&
    asRow(result)?.emailVerified === false &&
    (state.path === "/sign-up/email" ||
      /^\/callback\/(google|github)$/.test(state.path))
  )
    state.mailExpected = true;

  if (verificationProof && !result)
    throw authError("verification_cas_zero_rows");

  if (
    write &&
    args.model === "account" &&
    !passwordWrite &&
    key !== "delete" &&
    state.securitySession &&
    subject &&
    /^\/callback\/(google|github)$/.test(state.path)
  ) {
    state.linkedSubject = subject;
    const linked = asRow(result);
    if (linked)
      state.linkedIdentity = {
        provider: requireText(linked.providerId),
        subject: requireText(linked.accountId),
      };
  }

  if (passwordWrite) {
    if (
      (key === "updateMany" && result !== 1) ||
      (key !== "updateMany" && !result)
    )
      throw authError("credential_cas_zero_rows");
    const user = await raw.findOne<NativeRow>({
      model: "user",
      where: [{ field: "id", value: requireText(subject) }],
    });
    if (!user || !tx) throw authError("missing_mutated_parent");
    tx.state.mutation = toSnapshot(user);
  }

  if (!write) {
    captureProvenance(args.model, result, state);
    if (args.model === "account" && !result && state.path === "/reset-password")
      state.noCredentialObserved = state.subject;
  }

  if (write && args.model === "user" && key === "create")
    captureProvenance("user", result, state);

  if (
    !write &&
    args.model === "user" &&
    state.path === "/change-password" &&
    asRow(result)
  )
    state.subject ??= requireText(asRow(result)?.id);
}

export function wrapCredentialsAdapter(params: {
  raw: DBAdapter;
  tx: AdapterTx | undefined;
  transaction: AdapterTransaction;
  lockUser: (executor: AdapterExecutor, subject: string) => Promise<void>;
}): DBAdapter {
  const { raw, tx, transaction, lockUser } = params;
  return new Proxy(raw, {
    get(target, key, receiver) {
      if (key === "transaction") return transaction;
      if (typeof key !== "string" || !ADAPTER_METHODS.has(key))
        return Reflect.get(target, key, receiver);
      return async (args: AdapterArgs): Promise<unknown> => {
        const state = requireState();
        const write = key !== "findOne" && key !== "findMany";
        if (write && !tx)
          return transaction((adapter) => invokeAdapter(adapter, key, args));
        const flags: WriteFlags = {
          write,
          passwordWrite:
            args.model === "account" &&
            ((key === "create" && args.data?.providerId === "credential") ||
              (["update", "updateMany"].includes(key) &&
                Object.hasOwn(args.update ?? {}, "password"))),
          sessionInsert: args.model === "session" && key === "create",
        };
        assertMutationAllowed(key, args, state, flags);
        const resolved = await resolveWriteSubject(
          raw,
          key,
          args,
          state,
          flags,
        );
        if (write && resolved.subject && tx) {
          if (tx.state.subject && tx.state.subject !== resolved.subject)
            throw authError("multi_parent_transaction_refused");
          if (tx.state.subject !== resolved.subject) {
            await lockUser(tx.db, resolved.subject);
            tx.state.subject = resolved.subject;
          }
        }
        const input = await prepareWriteInput({
          raw,
          key,
          args,
          state,
          tx,
          flags,
          resolved,
        });
        const result = await invokeAdapter(raw, key, input);
        await recordPostQueryState({
          raw,
          key,
          args,
          result,
          state,
          tx,
          flags,
          resolved,
        });
        return result;
      };
    },
  });
}
