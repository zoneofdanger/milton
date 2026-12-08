import { authError } from "./config.ts";
import {
  CREDENTIAL_REVISION,
  GENERATION,
  INCARNATION,
  asRow,
  requireText,
  toSnapshot,
  type RequestState,
} from "./adapter-state.ts";

export function captureProvenance(
  model: string,
  result: unknown,
  state: RequestState,
): void {
  if (Array.isArray(result)) {
    for (const item of result) captureProvenance(model, item, state);
    return;
  }
  const record = asRow(result);
  if (!record) return;
  if (model === "oauthClient" && state.cleanupPath && record.clientId) {
    const clientId = requireText(record.clientId);
    if (state.clientId && state.clientId !== clientId)
      throw authError("changed_native_caller");
    state.clientId ??= clientId;
  }
  if (model === "user") {
    if (
      state.path === "/send-verification-email" &&
      record.emailVerified === false
    )
      state.mailExpected = true;
    if (
      record[INCARNATION] &&
      record[GENERATION] &&
      !state.users.has(requireText(record.id))
    )
      state.users.set(requireText(record.id), toSnapshot(record));
    if (record.account) captureProvenance("account", record.account, state);
  }
  if (model === "account") {
    if (
      record.providerId === "credential" &&
      !state.credentials.has(requireText(record.userId))
    )
      state.credentials.set(requireText(record.userId), {
        id: requireText(record.id),
        userId: requireText(record.userId),
        [CREDENTIAL_REVISION]: requireText(record[CREDENTIAL_REVISION]),
      });
    if (record.user) captureProvenance("user", record.user, state);
  }
  if (model === "session") {
    const user = asRow(record.user);
    if (user) {
      if (
        !record[INCARNATION] ||
        !record[GENERATION] ||
        record[INCARNATION] !== user[INCARNATION] ||
        record[GENERATION] !== user[GENERATION]
      )
        throw authError("stale_native_session");
      captureProvenance("user", user, state);
      state.subject ??= requireText(record.userId);
      state.securitySession ??= {
        id: requireText(record.id),
        createdAt: new Date(String(record.createdAt)),
      };
    }
  }
  if (model === "verification" && typeof record.value === "string") {
    if (state.path === "/reset-password") state.subject ??= record.value;
    if (state.path === "/oauth2/token") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(record.value);
      } catch {
        return;
      }
      const code = asRow(parsed);
      if (code?.type === "authorization_code")
        state.subject ??= requireText(code.userId);
    }
  }
}
