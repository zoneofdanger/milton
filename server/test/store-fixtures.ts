import type { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { compiledMemos } from "../src/store/compiled";
import type { StoreDatabase } from "../src/store/database";
import type { MemoInput, SaveMemoInput } from "../src/mcp-tools";
import { requireActiveAccount } from "../src/store/accounts";
import {
  database,
  lookupIdentityAccount,
  tenantStore,
  type AssistantAuth,
  type IdentityGuard,
  type StoreBindings,
  type TenantStore,
} from "../src/store";

// Runs `inside` at the start of every transaction, while it is open. A request
// started meanwhile waits for it, as on the account lock.
export const insideTransactions = (
  db: StoreDatabase,
  inside: () => Promise<unknown>,
): StoreDatabase => ({
  ...db,
  transaction: (work) =>
    db.transaction(async (tx) => {
      await inside();
      return work(tx);
    }),
});

// The erasure step of account deletion (auth-lifecycle.ts) for a sign-in
// identity: the row lock every writer takes, then the delete that every tenant
// table cascades from. Trial-eligibility fingerprints outlive it.
export const eraseAccount = (
  db: StoreDatabase,
  identity: { provider: string; subject: string },
) =>
  db.transaction(async (tx) => {
    const [account] = await tx.query<{ id: string }>(sql`
      SELECT u.id FROM identities i JOIN users u ON u.id=i.user_id
      WHERE i.provider=${identity.provider} AND i.subject=${identity.subject}
        AND u.status='active' FOR UPDATE OF u`);
    await tx.query(sql`DELETE FROM users WHERE id=${account!.id}`);
  });

// The JSON payload of an MCP tool result.
export const read = (result: { content: [{ text: string }] }) =>
  JSON.parse(result.content[0].text);

// Bare accounts: one users row per id.
export const seedUsers = (pg: PGlite, ...ids: string[]) =>
  pg.query(
    `INSERT INTO users(id) VALUES ${ids.map((_, i) => `($${i + 1})`).join(",")}`,
    ids,
  );

// A user's store as a fixture AI sees it.
export const fixtureStore = (
  db: StoreDatabase,
  userId: string,
  clientId = "fixture",
) => compiledMemos(db, userId, { issuer: "fixture", clientId });

// A memo as an AI saves it: fictional words and context, a fresh request id.
export const memoSave = (
  memo: Partial<MemoInput> = {},
  rest: Partial<SaveMemoInput> = {},
): SaveMemoInput => ({
  request_id: crypto.randomUUID(),
  memo: {
    final: "Thanks for thinking of us. We'll pass this quarter.\n\n–P",
    context: {
      summary: "decline a vendor's meeting request",
      medium: "email",
      audience: "a vendor",
      purpose: "decline",
    },
    ...memo,
  },
  ...rest,
});
// An intent for get_report, fictional.
export const vendorIntent = {
  situation: "declining a vendor's meeting request",
  medium: "email" as const,
  audience: "a vendor",
  purpose: "decline",
};

const fixtureGuard: IdentityGuard = {
  value: sql`1`,
  admit() {},
  outage: () => new Error("fixture_guard_outage"),
};

// Looks up an active account through the guarded assistant overload for test
// fixtures, keeping AssistantAuth unforgeable in production code.
export const lookupFixtureAssistant = (
  bindings: StoreBindings,
  identity: { provider: string; subject: string },
): Promise<AssistantAuth> =>
  lookupIdentityAccount(bindings, identity, fixtureGuard);

// An account's store, refused once the account is not active: the account check
// a request makes before building it with tenantStore.
export async function storeForCurrentRequest(
  bindings: StoreBindings & { appOrigin: string },
  auth: AssistantAuth,
  assistant?: { issuer: string; clientId: string },
): Promise<TenantStore> {
  const db = database(bindings);
  await requireActiveAccount(db, auth.userId, { lock: false });
  return tenantStore(bindings, auth, assistant);
}

// Writing this release no longer makes, as earlier versions left it: cover
// sheet versions, oldest first (the last is current), and notes AIs wrote from
// edits, each cited by `citedBy` when given. Fictional.
export async function seedLegacy(
  pg: PGlite,
  userId: string,
  legacy: { cover?: string[]; notes?: string[]; citedBy?: string },
) {
  for (const [i, text] of (legacy.cover ?? []).entries())
    await pg.query(
      `INSERT INTO cover_sheets(user_id,version,text,actor_json) VALUES ($1,$2,$3,'{"kind":"ai","issuer":"fixture","client_id":"fixture"}')`,
      [userId, i + 1, text],
    );
  const ids: string[] = [];
  for (const text of legacy.notes ?? []) {
    const id = crypto.randomUUID();
    ids.push(id);
    await pg.query(
      `INSERT INTO tweaks(user_id,id,text,norm,client_json) VALUES ($1,$2,$3,lower($3),'{"issuer":"fixture","client_id":"fixture"}')`,
      [userId, id, text],
    );
    if (legacy.citedBy)
      await pg.query(
        "INSERT INTO tweak_citations(user_id,memo_id,tweak_id) VALUES ($1,$2,$3)",
        [userId, legacy.citedBy, id],
      );
  }
  return ids;
}
