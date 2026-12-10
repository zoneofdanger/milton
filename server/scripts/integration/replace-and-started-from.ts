import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { withNext } from "../../src/mcp-outcomes";
import { StoreError } from "../../src/store";
import { postgresDatabase, type StoreSession } from "../../src/store/database";
import { REPLAYED } from "../../src/store/save";
import { change } from "../../src/store/score";
import {
  lookupFixtureAssistant,
  storeForCurrentRequest,
} from "../../test/store-fixtures";
import type { ServerIntegrationContext } from "./context";
import type { IntegrationStage } from "../../../scripts/integration-runner.mts";

type Memo = Record<string, unknown> & { final: string };

async function withRelabelHarness(
  ctx: ServerIntegrationContext,
  check: (h: {
    draft: string;
    save: (
      memo: Memo,
    ) => Promise<
      Awaited<
        ReturnType<
          Awaited<ReturnType<typeof storeForCurrentRequest>>["saveMemo"]
        >
      >
    >;
    idOf: (memo: Memo) => Promise<string>;
    state: (id: string) => Promise<Record<string, unknown>>;
    replaced: (
      id: string,
      memo: Memo,
    ) => Promise<{ tier: string; row: Record<string, unknown> }>;
  }) => Promise<void>,
) {
  await ctx.ensureAppServices();
  const { owner, mcpConfig } = ctx;
  const relabel = "m_00000000-0000-4000-8000-0000000000cc";
  await owner.query("INSERT INTO users(id) VALUES($1) ON CONFLICT DO NOTHING", [
    relabel,
  ]);
  await owner.query(
    "INSERT INTO identities(provider,subject,user_id) VALUES('fictional-relabel','relabel',$1) ON CONFLICT DO NOTHING",
    [relabel],
  );
  await owner.query(
    "INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES($1,now(),'active') ON CONFLICT DO NOTHING",
    [relabel],
  );
  try {
    await owner.query("DELETE FROM memos WHERE user_id=$1", [relabel]);
    const store = await storeForCurrentRequest(
      mcpConfig,
      await lookupFixtureAssistant(mcpConfig, {
        provider: "fictional-relabel",
        subject: "relabel",
      }),
      { issuer: "fixture", clientId: "fictional-relabeler" },
    );
    const context = {
      summary: "Fictional relabel note",
      medium: "email" as const,
    };
    const draft = "Hi Dana! Sadly we can't make Thursday.";
    const save = (memo: Memo) =>
      store.saveMemo({
        request_id: randomUUID(),
        memo: { context, ...memo },
      } as never);
    const idOf = async (memo: Memo) => (await save(memo)).memo!.memo_id;
    const state = async (id: string) =>
      (
        await owner.query(
          "SELECT first_draft,first_draft_state AS state,mode,tier,final FROM memos WHERE user_id=$1 AND id=$2",
          [relabel, id],
        )
      ).rows[0];
    const replaced = async (id: string, memo: Memo) => {
      const outcome = await save({ ...memo, replaces: id });
      assert.equal(outcome.status, "saved");
      assert.equal(outcome.replaced, true);
      assert.equal(outcome.memo?.memo_id, id);
      return { tier: outcome.memo!.tier, row: await state(id) };
    };
    await check({ draft, save, idOf, state, replaced });
  } finally {
    await owner.query("DELETE FROM users WHERE id=$1", [relabel]);
  }
}

async function withEditorHarness(
  ctx: ServerIntegrationContext,
  check: (h: {
    owner: ServerIntegrationContext["owner"];
    editor: string;
    draft: string;
    context: { summary: string; medium: "email" };
    store: Awaited<ReturnType<typeof storeForCurrentRequest>>;
    holder: Awaited<ReturnType<typeof storeForCurrentRequest>>;
    hold: () => { lockHeld: Promise<void>; resume: () => void };
    waiting: () => Promise<void>;
    input: (memo: Memo) => {
      request_id: string;
      memo: Record<string, unknown>;
    };
    save: (
      memo: Memo,
      by?: Awaited<ReturnType<typeof storeForCurrentRequest>>,
    ) => Promise<
      Awaited<
        ReturnType<
          Awaited<ReturnType<typeof storeForCurrentRequest>>["saveMemo"]
        >
      >
    >;
    idOf: (memo: Memo) => Promise<string>;
    drafted: (final: string, mode?: string) => Promise<string>;
    rows: () => Promise<any[]>;
    receipts: (requestId: string) => Promise<number>;
    updated: (
      outcome: Awaited<
        ReturnType<
          Awaited<ReturnType<typeof storeForCurrentRequest>>["saveMemo"]
        >
      >,
      id: string,
    ) => void;
    ordinary: (
      outcome: Awaited<
        ReturnType<
          Awaited<ReturnType<typeof storeForCurrentRequest>>["saveMemo"]
        >
      >,
      ids: string[],
    ) => void;
    setLoseAck: (v: boolean) => void;
  }) => Promise<void>,
) {
  await ctx.ensureAppServices();
  const { owner, mcpConfig } = ctx;
  const editor = "m_00000000-0000-4000-8000-0000000000cb";
  await owner.query("INSERT INTO users(id) VALUES($1) ON CONFLICT DO NOTHING", [
    editor,
  ]);
  await owner.query(
    "INSERT INTO identities(provider,subject,user_id) VALUES('fictional-started','editor',$1) ON CONFLICT DO NOTHING",
    [editor],
  );
  await owner.query(
    "INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES($1,now(),'active') ON CONFLICT DO NOTHING",
    [editor],
  );
  try {
    await owner.query("DELETE FROM memos WHERE user_id=$1", [editor]);
    await owner.query("DELETE FROM memo_settings WHERE user_id=$1", [editor]);
    const dialect = new PgDialect();
    const base = postgresDatabase(mcpConfig.DATABASE_URL);
    let holding: { locked: () => void; resumed: Promise<void> } | undefined;
    const hold = () => {
      let locked!: () => void, resume!: () => void;
      const lockHeld = new Promise<void>((resolve) => (locked = resolve));
      const resumed = new Promise<void>((resolve) => (resume = resolve));
      holding = { locked, resumed };
      return { lockHeld, resume };
    };
    const pausing = (session: StoreSession): StoreSession => ({
      async query<Row extends Record<string, unknown>>(statement: SQL) {
        const rows = await session.query<Row>(statement);
        const held = holding;
        if (
          held &&
          / FOR NO KEY UPDATE$/.test(dialect.sqlToQuery(statement).sql)
        ) {
          holding = undefined;
          held.locked();
          await held.resumed;
        }
        return rows;
      },
    });
    let loseAck = false;
    const auth = await lookupFixtureAssistant(mcpConfig, {
      provider: "fictional-started",
      subject: "editor",
    });
    const actor = { issuer: "fixture", clientId: "fictional-editor" };
    const holder = await storeForCurrentRequest(
      {
        ...mcpConfig,
        storeDatabase: {
          ...base,
          transaction: (work) => base.transaction((tx) => work(pausing(tx))),
        },
      },
      auth,
      actor,
    );
    const store = await storeForCurrentRequest(
      {
        ...mcpConfig,
        storeDatabase: {
          ...base,
          transaction: async (work) => {
            const done = await base.transaction(work);
            if (loseAck) {
              loseAck = false;
              throw new Error("Fictional lost acknowledgment");
            }
            return done;
          },
        },
      },
      auth,
      actor,
    );
    const waiting = async () => {
      for (let i = 0; i < 500; i++) {
        const { rows } = await owner.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE usename='milton_mcp_runtime' AND wait_event_type='Lock' AND query LIKE '%FOR NO KEY UPDATE'",
        );
        if (rows[0].n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("no save waited on the account lock");
    };
    const context = {
      summary: "Fictional edited note",
      medium: "email" as const,
    };
    const draft = "Hi Dana! Sadly we can't make Thursday.";
    const input = (memo: Memo) => ({
      request_id: randomUUID(),
      memo: { context, ...memo },
    });
    const save = (memo: Memo, by = store) => by.saveMemo(input(memo) as never);
    const idOf = async (memo: Memo) => (await save(memo)).memo!.memo_id;
    const drafted = (final: string, mode = "draft") =>
      idOf({ first_draft: draft, mode, final });
    const rows = async () =>
      (
        await owner.query(
          `SELECT m.id,m.created_at::text AS at,m.final,m.first_draft,m.first_draft_state AS state,
            m.mode,m.tier,m.change,m.request,m.summary,m.medium,m.audience,m.purpose,m.kind_id,m.changes_state,
            (SELECT count(*)::int FROM memo_changes c WHERE c.user_id=m.user_id AND c.memo_id=m.id) AS changes
          FROM memos m WHERE m.user_id=$1 ORDER BY m.created_at,m.id`,
          [editor],
        )
      ).rows;
    const receipts = async (requestId: string) =>
      (
        await owner.query(
          "SELECT count(*)::int n FROM save_requests WHERE user_id=$1 AND request_id=$2",
          [editor, requestId],
        )
      ).rows[0].n as number;
    const updated = (
      outcome: Awaited<ReturnType<typeof store.saveMemo>>,
      id: string,
    ) => {
      assert.equal(outcome.status, "saved");
      assert.equal(outcome.memo?.memo_id, id);
      assert.equal(outcome.replaced, true);
      assert.equal(outcome.receipt, undefined);
    };
    const ordinary = (
      outcome: Awaited<ReturnType<typeof store.saveMemo>>,
      ids: string[],
    ) => {
      assert.equal(outcome.status, "saved");
      assert.ok(!ids.includes(outcome.memo!.memo_id));
      assert.equal(outcome.replaced, undefined);
      assert.match(outcome.receipt ?? "", /^Kept memo: /);
    };
    await check({
      owner,
      editor,
      draft,
      context,
      store,
      holder,
      hold,
      waiting,
      input,
      save,
      idOf,
      drafted,
      rows,
      receipts,
      updated,
      ordinary,
      setLoseAck: (v: boolean) => {
        loseAck = v;
      },
    });
  } finally {
    await owner.query("DELETE FROM users WHERE id=$1", [editor]);
  }
}

export const replaceAndStartedFromStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "replace-mode-draft-missing-edit",
      description:
        "a replace's mode, a drafted memo keeping its first draft, replaced with first_draft_missing and mode edit: draft kept, steered or untouched, never their words",
      run: async (ctx) =>
        withRelabelHarness(
          ctx,
          async ({ draft, save, idOf, state, replaced }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "draft",
              final: "Dana, no.",
            });
            for (const [final, tier] of [
              ["Dana, not Thursday.", "steered"],
              [draft, "untouched"],
            ] as const)
              assert.deepEqual(
                await replaced(id, {
                  first_draft_missing: true,
                  mode: "edit",
                  final,
                }),
                {
                  tier,
                  row: {
                    first_draft: draft,
                    state: "kept",
                    mode: "draft",
                    tier,
                    final,
                  },
                },
              );
          },
        ),
    },
    {
      name: "replace-mode-draft-resent-edit",
      description:
        "a replace's mode, the same memo, replaced with its first draft resent byte for byte and mode edit: draft kept, same tiers",
      run: async (ctx) =>
        withRelabelHarness(
          ctx,
          async ({ draft, save, idOf, state, replaced }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "draft",
              final: "Dana, no.",
            });
            for (const [final, tier] of [
              ["Dana, not Thursday.", "steered"],
              [draft, "untouched"],
            ] as const)
              assert.deepEqual(
                await replaced(id, { first_draft: draft, mode: "edit", final }),
                {
                  tier,
                  row: {
                    first_draft: draft,
                    state: "kept",
                    mode: "draft",
                    tier,
                    final,
                  },
                },
              );
          },
        ),
    },
    {
      name: "replace-mode-edit-missing-draft",
      description:
        "a replace's mode, an edit-mode memo keeping its first draft, replaced with first_draft_missing and mode draft: edit kept, still their words",
      run: async (ctx) =>
        withRelabelHarness(
          ctx,
          async ({ draft, save, idOf, state, replaced }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "edit",
              final: "Dana, no.",
            });
            assert.deepEqual(
              await replaced(id, {
                first_draft_missing: true,
                mode: "draft",
                final: "Dana, not Thursday.",
              }),
              {
                tier: "own",
                row: {
                  first_draft: draft,
                  state: "kept",
                  mode: "edit",
                  tier: "own",
                  final: "Dana, not Thursday.",
                },
              },
            );
          },
        ),
    },
    {
      name: "replace-mode-same-mode",
      description:
        "a replace's mode, a replace sending the mode the memo already has: as before",
      run: async (ctx) =>
        withRelabelHarness(
          ctx,
          async ({ draft, save, idOf, state, replaced }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "draft",
              final: "Dana, no.",
            });
            assert.deepEqual(
              await replaced(id, {
                first_draft_missing: true,
                mode: "draft",
                final: "Dana, not Thursday.",
              }),
              {
                tier: "steered",
                row: {
                  first_draft: draft,
                  state: "kept",
                  mode: "draft",
                  tier: "steered",
                  final: "Dana, not Thursday.",
                },
              },
            );
          },
        ),
    },
    {
      name: "replace-mode-missing-or-own-words",
      description:
        "a replace's mode, a memo whose first draft is missing, or writing the person gave: the save as sent, as before",
      run: async (ctx) =>
        withRelabelHarness(
          ctx,
          async ({ draft, save, idOf, state, replaced }) => {
            const missing = await idOf({
              first_draft_missing: true,
              mode: "draft",
              final: "Dana, no.",
            });
            assert.deepEqual(
              await replaced(missing, {
                first_draft_missing: true,
                mode: "edit",
                final: "Dana, not Thursday.",
              }),
              {
                tier: "own",
                row: {
                  first_draft: null,
                  state: "missing",
                  mode: "edit",
                  tier: "own",
                  final: "Dana, not Thursday.",
                },
              },
            );
            const given = await idOf({ final: "My own note to Dana." });
            assert.deepEqual(
              await replaced(given, {
                first_draft: draft,
                mode: "draft",
                final: "My own note to Dana, edited.",
              }),
              {
                tier: "steered",
                row: {
                  first_draft: draft,
                  state: "kept",
                  mode: "draft",
                  tier: "steered",
                  final: "My own note to Dana, edited.",
                },
              },
            );
          },
        ),
    },
    {
      name: "replace-mode-mismatch-refused",
      description:
        "a replace's mode, a different first_draft, or neither field, on a memo keeping one: replace_first_draft, as before",
      run: async (ctx) =>
        withRelabelHarness(
          ctx,
          async ({ draft, save, idOf, state, replaced }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "draft",
              final: "Dana, no.",
            });
            const before = await state(id);
            for (const memo of [
              {
                first_draft: `${draft} `,
                mode: "edit",
                final: "Dana, not Thursday.",
              },
              { final: "Dana, not Thursday." },
            ])
              assert.equal(
                (await save({ ...memo, replaces: id })).error,
                "replace_first_draft",
              );
            assert.deepEqual(await state(id), before);
          },
        ),
    },
    {
      name: "started-from-drafted-kept",
      description:
        "started_from, one drafted memo with its first draft holds that final: updated, first draft, state and mode kept, steered or untouched",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "draft",
              final: "Dana, not Thursday.",
              context: { ...context, audience: "a vendor", purpose: "decline" },
            });
            const [before] = await rows();
            const final = "Dana, not Thursday; Friday?";
            // A new context: summary and medium changed, audience changed,
            // purpose omitted, so cleared.
            const outcome = await save({
              first_draft_missing: true,
              mode: "edit",
              request: "Offer Friday instead.",
              final,
              started_from: "Dana, not Thursday.",
              new_kind: "vendor note",
              context: {
                summary: "Fictional counteroffer",
                medium: "chat",
                audience: "a supplier",
              },
            });
            updated(outcome, id);
            assert.equal(outcome.memo?.tier, "steered");
            const [after] = await rows();
            assert.deepEqual(
              { ...after, change: undefined, changes: after.changes > 0 },
              {
                ...before,
                final,
                change: undefined,
                summary: "Fictional counteroffer",
                medium: "chat",
                audience: "a supplier",
                purpose: null,
                request: "Offer Friday instead.",
                kind_id: outcome.memo!.kind_id,
                changes: true,
              },
            );
            assert.ok(Math.abs(after.change - change(draft, final)!) < 1e-9);
            // The final back to the first draft: untouched.
            const back = await save({ final: draft, started_from: final });
            updated(back, id);
            assert.equal(back.memo?.tier, "untouched");
            assert.equal((await rows())[0].changes, 0);
          },
        ),
    },
    {
      name: "started-from-untouched",
      description:
        "started_from, one memo accepted untouched holds it: updated, steered once the final differs from its first draft",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted(draft);
            assert.equal((await rows())[0].tier, "untouched");
            const outcome = await save({
              final: "Dana, Thursday is out.",
              started_from: draft,
            });
            updated(outcome, id);
            assert.deepEqual(
              (await rows()).map((r) => [r.id, r.state, r.mode, r.tier]),
              [[id, "kept", "draft", "steered"]],
            );
          },
        ),
    },
    {
      name: "started-from-draft-missing",
      description:
        "started_from, one memo whose first draft is missing holds it: updated, still missing with its stored mode, no changes listed",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await idOf({
              first_draft_missing: true,
              mode: "draft",
              final: "Dana, Thursday is out.",
            });
            const outcome = await save({
              first_draft: "Dana, Thursday is out!",
              mode: "edit",
              final: "Dana, Thursday is out, sorry.",
              started_from: "Dana, Thursday is out.",
            });
            updated(outcome, id);
            assert.equal(outcome.memo?.changes, undefined);
            assert.equal(outcome.memo?.change, undefined);
            assert.deepEqual(
              (await rows()).map((r) => [
                r.id,
                r.first_draft,
                r.state,
                r.mode,
                r.tier,
                r.changes_state,
                r.changes,
              ]),
              [[id, null, "missing", "draft", "steered", null, 0]],
            );
          },
        ),
    },
    {
      name: "started-from-own-words",
      description:
        "started_from, one memo of writing the person gave holds it: updated, still final-only and their words, a sent request not kept",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await idOf({ final: "My own note to Dana." });
            const outcome = await save({
              first_draft: "My own note to Dana!",
              mode: "edit",
              request: "Fix the punctuation.",
              final: "My own note to Dana, edited.",
              started_from: "My own note to Dana.",
            });
            updated(outcome, id);
            assert.equal(outcome.memo?.tier, "own");
            assert.deepEqual(
              (await rows()).map((r) => [
                r.id,
                r.final,
                r.first_draft,
                r.state,
                r.mode,
                r.tier,
                r.request,
                r.changes,
              ]),
              [
                [
                  id,
                  "My own note to Dana, edited.",
                  null,
                  "none",
                  null,
                  "own",
                  null,
                  0,
                ],
              ],
            );
          },
        ),
    },
    {
      name: "started-from-edit-draft-set-aside",
      description:
        "started_from, an edit-mode save's own first draft, mode and changes are set aside, so a drafted memo never becomes their words",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const final = "Dana, not Thursday. Friday?";
            const outcome = await save({
              first_draft: "Dana, not Thursday! Friday?",
              mode: "edit",
              final,
              started_from: "Dana, not Thursday.",
            });
            updated(outcome, id);
            assert.equal(outcome.memo?.tier, "steered");
            const [after] = await rows();
            assert.deepEqual(
              [after.first_draft, after.state, after.mode, after.tier],
              [draft, "kept", "draft", "steered"],
            );
            assert.ok(Math.abs(after.change - change(draft, final)!) < 1e-9);
            // The changes are code's list from the stored first draft.
            const { rows: cut } = await owner.query(
              `SELECT "before","after" FROM memo_changes WHERE user_id=$1 AND memo_id=$2 ORDER BY n`,
              [editor, id],
            );
            assert.ok(cut.some((c) => c.before?.includes("Hi")));
          },
        ),
    },
    {
      name: "started-from-identical-final",
      description:
        "started_from, the new final is the one the matched memo holds: unchanged, its context and kind untouched",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await idOf({
              first_draft: draft,
              mode: "draft",
              final: "Dana, not Thursday.",
              new_kind: "vendor decline",
            });
            const [before] = await rows();
            const kinds = async () =>
              (
                await owner.query(
                  "SELECT count(*)::int n FROM memo_kinds WHERE user_id=$1",
                  [editor],
                )
              ).rows[0].n;
            const kindCount = await kinds();
            const outcome = await store.saveMemo({
              request_id: randomUUID(),
              memo: {
                final: "Dana, not Thursday.",
                started_from: "Dana, not Thursday.",
                context: {
                  summary: "Another fictional summary",
                  medium: "chat",
                },
                new_kind: "another kind",
              },
            } as never);
            assert.equal(outcome.status, "unchanged");
            assert.equal(outcome.memo?.memo_id, id);
            assert.equal(outcome.replaced, undefined);
            assert.deepEqual(await rows(), [before]);
            assert.equal(await kinds(), kindCount);
          },
        ),
    },
    {
      name: "started-from-dedupes-other-memo",
      description:
        "started_from, another memo would then hold the same final, state and first draft: the matched memo goes and the other is unchanged, whatever its mode and context",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            await drafted("Dana, not Thursday.");
            const other = await idOf({
              first_draft: draft,
              mode: "edit",
              final: "Dana, Friday works.",
              context: {
                summary: "A different fictional summary",
                medium: "chat",
              },
            });
            const [, kept] = await rows();
            const outcome = await save({
              first_draft_missing: true,
              mode: "edit",
              final: "Dana, Friday works.",
              started_from: "Dana, not Thursday.",
            });
            assert.equal(outcome.status, "unchanged");
            assert.equal(outcome.memo?.memo_id, other);
            assert.deepEqual(await rows(), [kept]);
          },
        ),
    },
    {
      name: "started-from-ambiguous-matches",
      description:
        "started_from, two or more memos hold that final: an ordinary save, nothing replaced",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            await drafted("Dana, not Thursday.");
            await idOf({ final: "Dana, not Thursday." });
            const before = await rows();
            assert.equal(before.length, 2);
            const outcome = await save({
              final: "Dana, Friday instead.",
              started_from: "Dana, not Thursday.",
            });
            ordinary(
              outcome,
              before.map((r) => r.id),
            );
            const after = await rows();
            assert.deepEqual(after.slice(0, 2), before);
            assert.equal(after.length, 3);
          },
        ),
    },
    {
      name: "started-from-no-match",
      description:
        "started_from, no memo holds it (new writing, or the text changed since): an ordinary save",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const [before] = await rows();
            // Hand-edited since it was saved: the starting text no longer matches.
            const outcome = await save({
              first_draft_missing: true,
              mode: "edit",
              final: "Dana, not Thursday; Friday?",
              started_from: "Dana, not Thursday!",
            });
            ordinary(outcome, [id]);
            const after = await rows();
            assert.deepEqual(after[0], before);
            assert.deepEqual(
              [after[1].final, after[1].state, after[1].mode, after[1].tier],
              ["Dana, not Thursday; Friday?", "missing", "edit", "own"],
            );
          },
        ),
    },
    {
      name: "started-from-line-break-unicode-exact",
      description:
        "started_from, a final line break, CRLF against LF and differently encoded Unicode equivalents do not match",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const stored = "Dana,\nthe café is booked for Friday.";
            const id = await idOf({ final: stored });
            const variants = [
              `${stored}\n`,
              stored.replace("\n", "\r\n"),
              stored.normalize("NFD"),
            ];
            assert.equal(new Set([stored, ...variants]).size, 4);
            for (const [i, started_from] of variants.entries())
              ordinary(
                await save({ final: `Dana, version ${i}.`, started_from }),
                [id],
              );
            const after = await rows();
            assert.equal(after.length, 4);
            assert.equal(after[0].final, stored);
          },
        ),
    },
    {
      name: "started-from-concurrent-sessions",
      description:
        "started_from, two sessions start from the same final and save different revisions: the first updates the memo, the second no longer matches and is an ordinary save",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const { lockHeld, resume } = hold();
            const first = save(
              { final: "Dana, Friday?", started_from: "Dana, not Thursday." },
              holder,
            );
            await lockHeld;
            const second = save({
              final: "Dana, Monday?",
              started_from: "Dana, not Thursday.",
            });
            await waiting();
            resume();
            updated(await first, id);
            ordinary(await second, [id]);
            assert.deepEqual(
              (await rows()).map((r) => r.final),
              ["Dana, Friday?", "Dana, Monday?"],
            );
          },
        ),
    },
    {
      name: "started-from-forgotten-memo",
      description:
        "started_from, the matched memo was forgotten first: an ordinary save keeps the revision as a new memo",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const { lockHeld, resume } = hold();
            const forgetting = holder.saveMemo({
              request_id: randomUUID(),
              forget_memos: [id],
            });
            await lockHeld;
            const saving = save({
              final: "Dana, Friday?",
              started_from: "Dana, not Thursday.",
            });
            await waiting();
            resume();
            assert.deepEqual((await forgetting).forgotten, [id]);
            ordinary(await saving, [id]);
            assert.deepEqual(
              (await rows()).map((r) => [r.final, r.state]),
              [["Dana, Friday?", "none"]],
            );
          },
        ),
    },
    {
      name: "started-from-invalid-inputs-refused",
      description:
        "started_from, a draft-mode save, started_from beside replaces, or a blank, malformed, NUL-holding or oversized started_from is refused before any database work",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const before = await rows();
            const refusals: [Memo, RegExp][] = [
              [
                {
                  first_draft: draft,
                  mode: "draft",
                  final: "Dana, Friday?",
                  started_from: "Dana, not Thursday.",
                },
                /send it again without started_from/,
              ],
              [
                {
                  final: "Dana, Friday?",
                  started_from: "Dana, not Thursday.",
                  replaces: id,
                },
                /Send replaces or started_from, not both/,
              ],
              ...["", " \n", "a\0b", "a\uD800b", "x".repeat(262145)].map(
                (started_from): [Memo, RegExp] => [
                  { final: "Dana, Friday?", started_from },
                  /memo\.started_from (is|are) malformed/,
                ],
              ),
            ];
            for (const [memo, message] of refusals) {
              const sent = input(memo);
              await assert.rejects(store.saveMemo(sent as never), (error) => {
                assert.ok(error instanceof StoreError);
                assert.equal(error.code, "invalid_input");
                assert.match(error.message, message);
                return true;
              });
              assert.equal(await receipts(sent.request_id), 0);
            }
            assert.deepEqual(await rows(), before);
          },
        ),
    },
    {
      name: "started-from-oversized-request",
      description:
        "started_from, a request over 256 KiB with the field is refused as too large, its next step saying to send again without started_from",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const before = await rows();
            const outcome = await save({
              final: "Dana, Friday? ".repeat(10000),
              started_from: "Dana, not Thursday. ".repeat(7000),
            });
            assert.equal(outcome.error, "request_too_large");
            assert.equal(
              withNext(outcome).next.text,
              "Save the memo again without started_from, with a new request_id; if you sent first_draft, send first_draft_missing in its place.",
            );
            assert.deepEqual(await rows(), before);
            assert.equal(before[0].id, id);
            // Following the step: the same final-only save, without the field,
            // under a new request id, saves the final as writing the person gave.
            const retried = await save({
              final: "Dana, Friday? ".repeat(10000),
            });
            ordinary(retried, [id]);
            const after = await rows();
            assert.deepEqual(after[0], before[0]);
            assert.deepEqual(
              [
                after[1].final,
                after[1].first_draft,
                after[1].state,
                after[1].mode,
              ],
              ["Dana, Friday? ".repeat(10000), null, "none", null],
            );
          },
        ),
    },
    {
      name: "started-from-keep-memos-off",
      description:
        "started_from, Keep memos off: a match is allowed, storing no new first draft; a drafted save that doesn't match is refused",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            await owner.query(
              "INSERT INTO memo_settings(user_id,keep_memos) VALUES($1,false)",
              [editor],
            );
            const edit = (started_from: string) =>
              save({
                first_draft: "Dana, Friday!",
                mode: "edit",
                final: "Dana, Friday?",
                started_from,
              });
            updated(await edit("Dana, not Thursday."), id);
            assert.deepEqual(
              (await rows()).map((r) => [r.id, r.first_draft, r.state]),
              [[id, draft, "kept"]],
            );
            assert.equal((await edit("Nothing on file.")).error, "memos_off");
            assert.equal((await rows()).length, 1);
          },
        ),
    },
    {
      name: "started-from-request-id-replay",
      description:
        "started_from, the same request id and input again: the stored outcome replays and nothing changes, a lost acknowledgment included",
      run: async (ctx) =>
        withEditorHarness(
          ctx,
          async ({
            owner,
            editor,
            draft,
            context,
            store,
            holder,
            hold,
            waiting,
            input,
            save,
            idOf,
            drafted,
            rows,
            receipts,
            updated,
            ordinary,
            setLoseAck,
          }) => {
            const id = await drafted("Dana, not Thursday.");
            const sent = input({
              first_draft_missing: true,
              mode: "edit",
              final: "Dana, Friday?",
              started_from: "Dana, not Thursday.",
            });
            const outcome = await store.saveMemo(sent as never);
            updated(outcome, id);
            const after = await rows();
            assert.deepEqual(await store.saveMemo(sent as never), {
              ...outcome,
              replayed: REPLAYED,
            });
            assert.deepEqual(await rows(), after);
            // The commit lands but its acknowledgment is lost: the receipt,
            // looked up under the account lock, returns the outcome.
            const lost = input({
              final: "Dana, Monday?",
              started_from: "Dana, Friday?",
            });
            setLoseAck(true);
            const recovered = await store.saveMemo(lost as never);
            assert.equal(recovered.replayed, REPLAYED);
            updated(recovered, id);
            assert.deepEqual(await store.saveMemo(lost as never), recovered);
            assert.deepEqual(
              (await rows()).map((r) => [r.id, r.final]),
              [[id, "Dana, Monday?"]],
            );
          },
        ),
    },
  ];
