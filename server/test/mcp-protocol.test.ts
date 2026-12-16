import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { checkMcp, stubStore } from "../scripts/check-mcp";
import {
  createMiltonServer,
  storeInstructions,
  readOnlyInstructions,
  serverDescription,
  type ToolCall,
} from "../src/mcp";
import * as mcpTools from "../src/mcp-tools";
import { StoreError } from "../src/store/errors";
import { createMiltonHandler } from "../src/handler";
import { resolveIdentityAccount } from "../src/store";
import {
  backgroundSettled,
  type StoreDatabase,
  type StoreSession,
} from "../src/store/database";
import {
  fixtureStore,
  memoSave,
  read,
  seedUsers,
  vendorIntent,
} from "./store-fixtures";
import { localStore } from "./local-store";
import { appSchema } from "./auth-fixtures";
import { createMcpApp } from "../src/index";
import { mcpRuntimeConfig } from "../src/config";
import {
  goodIntent,
  issuer,
  origin,
  resource,
  tokenFixture,
} from "./mcp-fixtures";

// The transcript tools every connection lists, sorted (docs/voice.md).
const transcriptNames = [
  "get_transcript",
  "list_transcripts",
  "search_transcripts",
];

test("standalone MCP needs no browser secret and refuses noncanonical hosts", async () => {
  const config = mcpRuntimeConfig({
    APP_ORIGIN: "https://app.example",
    MCP_RESOURCE: "https://mcp.example/mcp",
    AUTH_ISSUER: "https://auth.example/auth",
    NODE_ENV: "production",
  });
  const app = createMcpApp(config);
  const request = (host: string, path: string) =>
    app(new Request(`https://${host}${path}`, { headers: { Host: host } }));
  expect((await request("mcp.example", "/health")).status).toBe(200);
  expect(
    (await request("mcp.example", "/.well-known/oauth-protected-resource"))
      .status,
  ).toBe(200);
  // A trailing slash is not the MCP endpoint: a 404 from the MCP host, never a
  // POST sent on to the app host.
  const slash = await app(
    new Request("https://mcp.example/mcp/", {
      method: "POST",
      headers: { Host: "mcp.example", "Content-Type": "application/json" },
      body: "{}",
    }),
  );
  expect([slash.status, slash.headers.get("Location")]).toEqual([404, null]);
  for (const host of ["app.example", "revision.run.app"])
    expect((await request(host, "/mcp")).status).toBe(403);
  // Admission is the separate milton-admit service: no internal route here,
  // and no redirect toward the app either.
  for (const path of [
    "/internal/auth/admit",
    "/internal/auth/preserve-eligibility",
  ])
    expect(
      (
        await app(
          new Request(`https://mcp.example${path}`, {
            method: "POST",
            headers: { Host: "mcp.example" },
          }),
        )
      ).status,
    ).toBe(404);
});

test("both instruction variants stay under 4,000 characters, keep every topic and leave error handling to results", () => {
  // Claude Code truncates MCP server instructions at 4,096 characters; 4,000
  // keeps room for growth. Raised from 3,500 for the tested posted-writing
  // text (3,607 characters, Peter, 2026-11-13), then from 3,800 for the
  // replace lines, without trimming tested guidance (Peter, 2026-11-17).
  // Raised from 3,900 for the get_report sentence in the first line, which
  // Codex shows before tools load (3,977; Codex test, Peter, 2026-11-18).
  for (const served of [storeInstructions, readOnlyInstructions]) {
    expect(served.length).toBeLessThan(4000);
    expect(served.isWellFormed()).toBe(true);
    // Error handling lives in each error result's next; one pointer remains.
    expect(served).toContain("On an error, follow its next.");
    for (const moved of [
      /subscription_required/,
      /not retry|don't retry/,
      /after conflict|conflict\/|edit_conflict/,
      /uncertain retr/,
      /refused saves/,
    ])
      expect(served).not.toMatch(moved);
  }
  // The topics and their order: served-contract.test.ts.
});

test("an SDK client receives instructions, discovers the two tools, and reads the report", async () => {
  const calls: string[] = [];
  const server = createMiltonServer(stubStore(), (call) =>
    calls.push(call.tool),
  );
  const client = new Client({ name: "sdk-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect(await checkMcp(client)).toContain("exactly five");
    expect(calls).toEqual(["get_report"]);
    // For clients that drop instructions: a short description in server info
    // that still says to read before writing.
    const description = client.getServerVersion()?.description;
    expect(description).toBe(serverDescription);
    // The server and its registry manifest state one version.
    const manifest = JSON.parse(
      readFileSync(new URL("../../server.json", import.meta.url), "utf8"),
    );
    expect(client.getServerVersion()?.version).toBe(manifest.version);
    expect(serverDescription.length).toBeLessThanOrEqual(120);
    expect(serverDescription).toMatch(
      /writing\. Before drafting or editing words they'll use as their own, call get_report\./,
    );
    expect(serverDescription).not.toContain("get_cover_sheet");
    const tools = (await client.listTools()).tools;
    // AIs see reports, never the retired TPS name or cover sheet.
    for (const served of [client.getInstructions(), ...tools])
      expect(JSON.stringify(served)).not.toMatch(
        /TPS|tps_report|cover[ _]sheet|report_id|rounds/,
      );
    // keep_memos false still allows replaces, as the instructions say.
    const report = tools.find((tool) => tool.name === "get_report")!;
    expect(report.description).toContain(
      "keep_memos (false: save only replaces and writing the person asks you to remember)",
    );
    expect(client.getInstructions()).toContain(
      "When keep_memos is false, save only replaces and writing they ask you to remember.",
    );
    const save = tools.find((tool) => tool.name === "create_memo")!;
    expect(Object.keys(save.inputSchema.properties ?? {}).sort()).toEqual([
      "forget_memos",
      "memo",
      "memo_context",
      "request_id",
    ]);
    const fields = (schema: object | undefined) =>
      (schema as { properties: Record<string, Record<string, unknown>> })
        .properties;
    const memoSchema = (
      save.inputSchema.properties as Record<string, { properties?: object }>
    ).memo!;
    expect(Object.keys(memoSchema.properties ?? {}).sort()).toEqual(
      [
        "context",
        "final",
        "first_draft",
        "first_draft_missing",
        "kind_id",
        "mode",
        "new_kind",
        "replaces",
        "request",
        "started_from",
      ].sort(),
    );
    // Clients may send kind_id: null for none; memo_context's kind_id still
    // takes only an id.
    expect(fields(memoSchema).kind_id!.anyOf).toContainEqual({ type: "null" });
    expect(fields(save.inputSchema.properties!.memo_context).kind_id).toEqual({
      type: "string",
      minLength: 1,
      maxLength: 64,
      description: expect.any(String),
    });
    // The request id takes the database's alphabet.
    expect(fields(save.inputSchema).request_id).toMatchObject({
      type: "string",
      pattern: "^[A-Za-z0-9._:-]{1,64}$",
      description:
        "A new random id for each save, such as a UUID: up to 64 letters, digits, dots, dashes, underscores or colons, with no names, ticket numbers or words from the writing. Resend the same one only to recover an uncertain outcome.",
    });
    // What a memo may hold, and what it never holds (rule, sections 2 and 5).
    for (const field of [
      "request_id: a new random id for each save, such as a UUID, with no names or ticket numbers in it; resend the same one only to recover an uncertain outcome.",
      "save one when the person accepts a final.",
      // The starting-text spec (Peter, 2026-11-18): one clause, right after
      // replaces.
      "and the new final. started_from: when you edited text already on file and hold no memo_id for it, that text exactly; Milton updates its memo. final is",
      "send first_draft_missing: true instead",
      "Milton works out the person's changes (their tweaks) from first_draft and final",
      "A memo holds only these: never secrets, the transcript, the person's correction messages or other people's text",
      "Don't save a final holding a secret (say why; never redact)",
      "When a result carries receipt, tell the person that line",
    ])
      expect(save.description).toContain(field);
    // The request: own words when they said it, a short line when they only
    // agreed (Peter, 2026-11-13), checked as an idea.
    for (const idea of [
      /own words/i,
      /pasted/i,
      /only (agreed|approved|accepted)/i,
      /short line/i,
    ])
      expect(save.description?.match(/request:[^.]*\./)?.[0]).toMatch(idea);
    expect(save.description).not.toContain("without asking");
    // Error handling is in each result's next, not the description.
    expect(save.description).toEndWith(
      "An error result's next says what to do.",
    );
    const read = tools.find((tool) => tool.name === "get_report")!;
    expect(read.inputSchema.required).toEqual(["intent"]);
    for (const part of [
      "Read before drafting or editing words the person will use as their own,",
      'when asked "Did you get the memo?"',
      "memos (how many memos they have)",
      "While memos is 0, setup holds the first-setup script",
    ])
      expect(read.description).toContain(part);
    const text = client.getInstructions();
    expect(text).toContain('"Did you get the memo?"');
    expect(text).toContain('"Did you get that memo?"');
    expect(text).toContain("even if you already read it");
    expect(text).toContain("Confirm only after a successful read");
    expect(text).toContain(
      "Quoting or discussing the phrase is not an invocation",
    );
    // The memo cue is stated once across everything served.
    const served = JSON.stringify([client.getInstructions(), tools]);
    for (const once of [
      "even if you already read it",
      "Quoting or discussing the phrase is not an invocation",
    ])
      expect(served.split(once).length - 1).toBe(1);
  } finally {
    await client.close();
    await server.close();
  }
});

// About 95 tool calls on one connection: 0.8 s alone (median 1.27 s in the
// full suite), but past the 5 s default in 14 of 40 copies with eight suites
// at once. Its read-only pass takes about 10 ms, so splitting that off saves
// nothing; it gets 30 s, as its neighbours have.
test("a stale client's get_cover_sheet, and each removed create_memo field in every supported form, is refused at dispatch with its guidance and a tool list change; nothing is written, and writing strings are never searched", async () => {
  const local = await localStore();
  const calls: ToolCall[] = [];
  const store = fixtureStore(local.db, "u");
  for (const readOnly of [false, true]) {
    const server = createMiltonServer(
      { ...store, appOrigin: stubStore().appOrigin },
      (call) => calls.push(call),
      { readOnly },
    );
    const client = new Client({ name: "sdk-test", version: "0.0.0" });
    const changed: unknown[] = [];
    const waiting: (() => void)[] = [];
    client.setNotificationHandler(ToolListChangedNotificationSchema, (n) => {
      changed.push(n);
      for (const check of waiting.splice(0)) check();
    });
    // Resolves once `count` tool list changes have arrived; a missing one
    // fails the test at its timeout.
    const arrived = (count: number) =>
      new Promise<void>((resolve) => {
        const check = () =>
          changed.length >= count ? resolve() : waiting.push(check);
        check();
      });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      if (!readOnly) await seedUsers(local.pg, "u");
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(
        (await client.listTools()).tools.map((t) => t.name).sort(),
      ).toEqual(
        readOnly
          ? ["get_report", ...transcriptNames]
          : ["create_memo", "get_report", ...transcriptNames],
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: args });
        return { isError: reply.isError, value: read(reply as never) };
      };
      // The retired tool, on both connections.
      const before = changed.length;
      expect(await call("get_cover_sheet", {})).toEqual({
        isError: true,
        value: {
          error: "tool_replaced",
          code: "tool_replaced",
          message:
            "get_cover_sheet was replaced by get_report. Call get_report with intent.",
          next: expect.objectContaining({ action: "reread" }),
        },
      });
      await arrived(before + 1);
      expect(changed.length).toBe(before + 1);
      if (readOnly) continue;
      const memo = {
        final: "Friday works. We had three rounds of tweaks on this.\n\n–P",
        first_draft: "Hi Sam! Friday could work.",
        mode: "draft",
        request: "Say yes, mention the rounds and tweaks.",
        context: {
          summary: "accepting a fictional meeting day",
          medium: "email",
        },
      };
      const guidance = {
        cover_sheet:
          "There is no cover sheet. When the person asks you to remember a preference, apply it now; Milton keeps no standing rules, and their changes to your drafts are kept as tweaks.",
        tweaks:
          "tweaks are no longer sent: Milton works out the person's changes from first_draft and final.",
        rounds: "rounds is no longer sent.",
        report_id: "report_id is no longer sent.",
      };
      const sent: [keyof typeof guidance, Record<string, unknown>][] = [];
      sent.push([
        "cover_sheet",
        { cover_sheet: { add: "x", expected_version: 0 } },
      ]);
      sent.push(["cover_sheet", { cover_sheet: {}, memo }]);
      for (const [field, value] of [
        ["tweaks", []],
        ["tweaks", [{ text: "no warm-up opener" }]],
        ["rounds", 2],
        ["report_id", crypto.randomUUID()],
      ] as const) {
        // Nested, as a JSON-object string, and flattened.
        sent.push([field, { memo: { ...memo, [field]: value } }]);
        sent.push([
          field,
          { memo: JSON.stringify({ ...memo, [field]: value }) },
        ]);
        const { final, ...rest } = memo;
        sent.push([field, { memo: final, ...rest, [field]: value }]);
      }
      // Receipts that already exist under an id: a UUID one, as a save
      // before the release made it, and a named one.
      const heldIds = [crypto.randomUUID(), "save-held-earlier.1"];
      for (const [i, id] of heldIds.entries())
        expect(
          (
            await call("create_memo", {
              request_id: id,
              memo: { final: `Held earlier ${i}.`, context: memo.context },
            })
          ).value.status,
        ).toBe("saved");
      const receiptCount = async () =>
        (await local.pg.query("SELECT 1 FROM save_requests")).rows.length;
      const heldReceipts = await receiptCount();
      // No receipt under the id, a UUID, a named one or one the schema
      // refuses: nothing was saved under it, so send it again without the
      // fields, with no question for the person.
      const unsaved = (field: keyof typeof guidance) =>
        expect.objectContaining({
          error: "invalid_input",
          field: "removed_unsaved",
          message: expect.stringContaining(guidance[field]),
          next: expect.objectContaining({ action: "fix_input" }),
        });
      // A receipt exists: the earlier save may have committed, so the person
      // checks first, and nothing of the receipt comes back.
      const held = (field: keyof typeof guidance) =>
        expect.objectContaining({
          error: "invalid_input",
          field: "removed",
          message: expect.stringContaining(guidance[field]),
          next: expect.objectContaining({ action: "ask_user" }),
        });
      for (const [field, args] of sent)
        for (const [id, branch] of [
          [crypto.randomUUID(), unsaved],
          ["save-never-sent.1", unsaved],
          ["not a valid id", unsaved],
          [heldIds[0]!, held],
          [heldIds[1]!, held],
        ] as const) {
          const changes = changed.length;
          const refused = await call("create_memo", {
            request_id: id,
            ...args,
          });
          expect([field, id, refused]).toEqual([
            field,
            id,
            { isError: true, value: branch(field) },
          ]);
          if (branch === held) {
            expect(refused.value.message).toContain(
              "Milton can't recover an earlier outcome for this request. Before saving again with a new request_id, ask the person to check their TPS page and, if it isn't there, the full TPS.md export (the page lists the latest 200 memos), for this memo.",
            );
            expect(Object.keys(refused.value).sort()).toEqual([
              "code",
              "error",
              "field",
              "message",
              "next",
            ]);
            expect(refused.value.message).not.toContain("Held earlier");
          } else {
            expect(refused.value.message).toContain(
              "No save under this request_id has finished. Send it again without those fields, with the same request_id.",
            );
            expect(refused.value.message).not.toContain("TPS");
          }
          await arrived(changes + 1);
          expect(changed.length).toBe(changes + 1);
        }
      expect(await receiptCount()).toBe(heldReceipts);
      // Unknown keys deeper down meet the strict schema; none is a removed
      // field at its position.
      for (const args of [
        { memo: { ...memo, context: { ...memo.context, rounds: 1 } } },
        { memo_context: { memo_id: "m", context: memo.context, tweaks: [] } },
        { memo: { ...memo, colour: "blue" } },
      ]) {
        const refused = await call("create_memo", {
          request_id: crypto.randomUUID(),
          ...args,
        });
        expect(refused.isError).toBe(true);
        expect(refused.value.field).toBeUndefined();
      }
      // A bidirectional control in a one-line field (rule B) is refused at
      // dispatch in every form, with the rollout-boundary sentence, and
      // writes nothing; even under a request id that already holds a receipt.
      const RLO = String.fromCharCode(0x202e);
      const PDI = String.fromCharCode(0x2069);
      const bidiMemo = {
        ...memo,
        context: { ...memo.context, summary: `accepting${RLO} a day` },
      };
      const { final: bidiFinal, ...bidiRest } = bidiMemo;
      const receipts = receiptCount;
      const receiptsBefore = await receipts();
      for (const [form, args] of [
        ["object", { memo: bidiMemo }],
        ["JSON-object string", { memo: JSON.stringify(bidiMemo) }],
        ["flattened", { memo: bidiFinal, ...bidiRest }],
        [
          "memo_context",
          {
            memo_context: {
              memo_id: "m",
              context: { summary: "a day", medium: "email" },
              new_kind: `meeting${PDI}`,
            },
          },
        ],
        [
          "memo_context as a JSON-object string",
          {
            memo_context: JSON.stringify({
              memo_id: "m",
              context: { summary: `a${RLO}day`, medium: "email" },
            }),
          },
        ],
      ] as const)
        for (const id of [crypto.randomUUID(), ...heldIds]) {
          const refused = await call("create_memo", {
            request_id: id,
            ...args,
          });
          const wasHeld = heldIds.includes(id);
          expect([form, id, refused]).toEqual([
            form,
            id,
            {
              isError: true,
              value: expect.objectContaining({
                error: "invalid_input",
                field: wasHeld ? "bidi" : "bidi_unsaved",
                message: expect.stringContaining(
                  wasHeld
                    ? "Milton can't recover an earlier outcome for this request. Before saving again with a new request_id, ask the person to check their TPS page and, if it isn't there, the full TPS.md export (the page lists the latest 200 memos), for this memo."
                    : "No save under this request_id has finished. Send it again without those characters, with the same request_id.",
                ),
                next: expect.objectContaining({
                  action: wasHeld ? "ask_user" : "fix_input",
                }),
              }),
            },
          ]);
        }
      expect(await receipts()).toBe(receiptsBefore);
      // With no receipt, the resend goes under the same request_id. The plain
      // path: it saves.
      const plainId = crypto.randomUUID();
      const plainMemo = {
        final: "Resent without the field.",
        context: memo.context,
      };
      expect(
        (
          await call("create_memo", {
            request_id: plainId,
            memo: { ...plainMemo, report_id: crypto.randomUUID() },
          })
        ).value,
      ).toMatchObject({
        field: "removed_unsaved",
        next: { action: "fix_input" },
      });
      expect(
        (await call("create_memo", { request_id: plainId, memo: plainMemo }))
          .value,
      ).toMatchObject({ status: "saved" });
      // The delayed commit: no receipt when the lookup runs, then an earlier
      // attempt under that id commits (memo and receipt). The resend under the
      // same id meets that receipt as request_id_reused, never a second memo.
      const delayedId = crypto.randomUUID();
      const delayedMemo = {
        final: "Delayed fictional final.",
        first_draft: "Hi! Delayed fictional draft.",
        mode: "draft",
        context: memo.context,
      };
      expect(
        (
          await call("create_memo", {
            request_id: delayedId,
            memo: { ...delayedMemo, rounds: 1 },
          })
        ).value,
      ).toMatchObject({ field: "removed_unsaved" });
      await local.pg.query(
        `INSERT INTO memos(user_id,id,medium,summary,mode,first_draft,first_draft_state,final,change,tier,client_json,request_id)
         VALUES ('u',$1,'email',$2,'draft',$3,'kept',$4,0.5,'steered','{}',$5)`,
        [
          crypto.randomUUID(),
          memo.context.summary,
          delayedMemo.first_draft,
          delayedMemo.final,
          delayedId,
        ],
      );
      await local.pg.query(
        `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ('u',$1,repeat('a',64),'{"status":"saved"}')`,
        [delayedId],
      );
      const memosBefore = (
        await local.pg.query("SELECT 1 FROM memos WHERE user_id='u'")
      ).rows.length;
      expect(
        (
          await call("create_memo", {
            request_id: delayedId,
            memo: delayedMemo,
          })
        ).value,
      ).toMatchObject({ error: "request_id_reused" });
      expect(
        (await local.pg.query("SELECT 1 FROM memos WHERE user_id='u'")).rows
          .length,
      ).toBe(memosBefore);
      // A final, first draft or request that says "rounds" or "tweaks" saves.
      expect(
        await call("create_memo", {
          request_id: "save-vendor-decline-1",
          memo,
        }),
      ).toMatchObject({
        value: { status: "saved", receipt: "Kept memo: email." },
      });
    } finally {
      await client.close();
      await server.close();
    }
  }
  expect(calls.filter((c) => c.tool === "get_cover_sheet")).toEqual([
    expect.objectContaining({
      outcome: "refused",
      error_code: "tool_replaced",
    }),
    expect.objectContaining({
      outcome: "refused",
      error_code: "tool_replaced",
    }),
  ]);
  await local.dispose();
}, 30000);

test("a removed-field or bidi refusal whose receipt lookup fails takes the cautious branch; a closing account gets account_unavailable", async () => {
  const local = await localStore();
  try {
    await seedUsers(local.pg, "u");
    let failing = true;
    const flaky = {
      ...local.db,
      transaction: (async (work: never) => {
        if (failing) throw new Error("Fictional connection lost");
        return local.db.transaction(work);
      }) as typeof local.db.transaction,
    };
    const server = createMiltonServer({
      ...fixtureStore(flaky, "u"),
      appOrigin: stubStore().appOrigin,
    });
    const client = new Client({ name: "sdk-test", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const memo = {
      final: "Friday works.",
      context: { summary: "accepting a fictional day", medium: "email" },
    };
    const save = async (args: Record<string, unknown>) =>
      read(
        (await client.callTool({
          name: "create_memo",
          arguments: { request_id: crypto.randomUUID(), ...args },
        })) as never,
      );
    const RLO = String.fromCharCode(0x202e);
    const bidi = {
      memo: { ...memo, context: { ...memo.context, summary: `a${RLO}b` } },
    };
    for (const [args, field] of [
      [{ memo: { ...memo, rounds: 1 } }, "removed"],
      [bidi, "bidi"],
    ] as const)
      expect(await save(args)).toMatchObject({
        error: "invalid_input",
        field,
        message: expect.stringContaining(
          "Milton can't recover an earlier outcome for this request.",
        ),
        next: { action: "ask_user" },
      });
    failing = false;
    await local.pg.query("UPDATE users SET status='deleting' WHERE id='u'");
    for (const args of [{ memo: { ...memo, rounds: 1 } }, bidi])
      expect(await save(args)).toMatchObject({ error: "account_unavailable" });
    await client.close();
    await server.close();
  } finally {
    await local.dispose();
  }
});

test("the calls of one request run one at a time, in order and past failures; separate requests still overlap; a disconnect starts nothing queued", async () => {
  const local = await localStore();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  // Lines this request path logs as unexpected (a disconnect is expected).
  const logged: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(String(args[0]));
    consoleError(...args);
  };
  // A report read held at its candidates statement until released.
  const holds = new Map<
    string,
    { reach: () => void; released: Promise<void>; release: () => void }
  >();
  const hold = (situation: string) => {
    let reach = () => {},
      release = () => {};
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    holds.set(situation, { reach, released, release });
    return { reached, release };
  };
  try {
    await appSchema(local.pg);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "one-at-a-time",
    });
    const fixture = await tokenFixture(local.pg);
    const token = await fixture.token("one-at-a-time");
    // Each statement or transaction of a request's own work in flight, as a
    // connection would be held; the process's one usage writer is not counted.
    const dialect = new PgDialect();
    let inflight = 0,
      peak = 0,
      entered = 0;
    const started: string[] = [];
    const named = [
      "first",
      "throws",
      "last",
      "left",
      "right",
      "stay",
      "stay-receipt",
      "gone",
    ];
    const watched = (
      session: StoreSession,
      counted: boolean,
    ): StoreSession => ({
      async query<Row extends Record<string, unknown>>(statement: SQL) {
        const { sql: text, params } = dialect.sqlToQuery(statement);
        if (/usage_calls/.test(text)) return session.query<Row>(statement);
        if (counted) {
          entered++;
          peak = Math.max(peak, ++inflight);
        }
        try {
          const situation = params.find(
            (p): p is string => typeof p === "string" && named.includes(p),
          );
          if (situation) {
            started.push(situation);
            holds.get(situation)?.reach();
            await holds.get(situation)?.released;
            if (situation === "throws") throw new Error("fictional outage");
          }
          return await session.query<Row>(statement);
        } finally {
          if (counted) inflight--;
        }
      },
    });
    const db: StoreDatabase = {
      ...watched(local.db, true),
      transaction: async (work) => {
        entered++;
        peak = Math.max(peak, ++inflight);
        try {
          return await local.db.transaction((tx) => work(watched(tx, false)));
        } finally {
          inflight--;
        }
      },
      withConnection: (work) => work(db),
    };
    // Resolves at the next logged save outcome.
    let saveLogged = () => {};
    // While set, the token check waits on it.
    let checking: Promise<void> | undefined;
    const verify: typeof fixture.verify = async (...args) => {
      await checking;
      return fixture.verify(...args);
    };
    const newHandler = () =>
      createMiltonHandler(
        { storeDatabase: db, issuer, resource, appOrigin: origin },
        verify,
        (logged) => {
          if (logged.tool === "create_memo") saveLogged();
        },
      );
    let handler = newHandler();
    const post = (
      body: unknown,
      signal?: AbortSignal,
      headers: Record<string, string> = {},
    ) =>
      handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + token,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            ...headers,
          },
          body: JSON.stringify(body),
          signal,
        }),
      );
    const call = (id: number | string, name: string, args: unknown) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const report = (id: number, situation: string) =>
      call(id, "get_report", { intent: { ...goodIntent, situation } });
    const replies = async (response: Response) =>
      new Map(
        (await response.text())
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)))
          .filter((m) => "id" in m && !("method" in m))
          .map((m) => [m.id, m.error ?? JSON.parse(m.result.content[0].text)]),
      );

    const removedField = (id: number, requestId: string) =>
      call(id, "create_memo", {
        request_id: requestId,
        memo: {
          final: "Not this time, thanks.",
          context: { summary: "a fictional decline", medium: "email" },
        },
        cover_sheet: {},
      });

    // A batch: a refusal that announces a tool list change, then two held
    // reads with an unknown tool, a notification, a failing read and a
    // refused save (whose receipt lookup reads the database) between them.
    const first = hold("first"),
      last = hold("last");
    const batch = post([
      call(6, "get_report", {}),
      report(1, "first"),
      call(2, "no_such_tool", {}),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      report(3, "throws"),
      removedField(4, "one-at-a-time-removed"),
      report(5, "last"),
    ]);
    await first.reached;
    first.release();
    await last.reached;
    last.release();
    const answered = await replies(await batch);
    expect([...answered.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(answered.get(6).error).toBe("invalid_input");
    expect(answered.get(1).memos).toBeNumber();
    expect(answered.get(2).code).toBe(-32602);
    expect(answered.get(3).error).toBe("store_unavailable");
    expect(answered.get(4)).toMatchObject({
      error: "invalid_input",
      field: "removed_unsaved",
    });
    expect(answered.get(5).memos).toBeNumber();
    expect(started).toEqual(["first", "throws", "last"]);
    expect(peak).toBe(1);

    // Two requests, one call each: their reads overlap.
    started.length = 0;
    peak = 0;
    const left = hold("left"),
      right = hold("right");
    const both = [post(report(1, "left")), post(report(1, "right"))];
    await Promise.all([left.reached, right.reached]);
    expect(inflight).toBe(2);
    left.release();
    right.release();
    for (const response of await Promise.all(both))
      expect((await replies(response)).get(1).memos).toBeNumber();

    // A single call on the 2026-07-28 revision answers with the status it
    // always did: an error before any handler runs keeps its own status.
    const modern = (method: string, params: object = {}) =>
      post(
        {
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "fixture",
                version: "1",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        },
        undefined,
        { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method },
      );
    const statuses: Record<string, number> = {};
    for (const method of ["tools/list", "ping", "foo/bar", "resources/list"])
      statuses[method] = (await modern(method)).status;
    expect(statuses).toEqual({
      "tools/list": 200,
      ping: 404,
      "foo/bar": 404,
      "resources/list": 404,
    });

    // A cancellation can only arrive in the body of the request it names, and
    // is ignored: every call is answered once and the response completes.
    const cancel = (params: object) => ({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params,
    });
    const plain = (id: number | string) =>
      call(id, "get_report", { intent: goodIntent });
    const saved = (id: number) =>
      call(id, "create_memo", {
        request_id: crypto.randomUUID(),
        memo: {
          final: "Thursday works, thanks.",
          context: { summary: "a fictional reply", medium: "email" },
        },
      });
    for (const [body, ids] of [
      [
        [cancel({ requestId: 1 }), plain(1), plain(2)],
        [1, 2],
      ],
      [
        [plain(1), cancel({ requestId: 1 }), plain(2)],
        [1, 2],
      ],
      [
        [plain(1), plain(2), plain(3), cancel({ requestId: 3 })],
        [1, 2, 3],
      ],
      [
        [saved(1), cancel({ requestId: 1 }), plain(2)],
        [1, 2],
      ],
      [[plain(1), cancel({ requestId: 1 })], [1]],
      [
        [plain(1), cancel({}), plain(2)],
        [1, 2],
      ],
    ] as const)
      expect([...(await replies(await post(body))).keys()].sort()).toEqual([
        ...ids,
      ]);

    // The client goes away during its first call, a read or a save's
    // receipt lookup: nothing queued starts. Starting the next call reaches
    // its first statement without waiting on the database, so once every
    // pending callback has run (one setImmediate), a start would be counted.
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    const leave = async (body: unknown[], held: string) => {
      const stay = hold(held);
      const gone = new AbortController();
      const abandoned = await post(body, gone.signal);
      await stay.reached;
      const before = entered;
      gone.abort();
      await abandoned.body?.cancel();
      await settled();
      return { stay, before };
    };
    started.length = 0;
    const read = await leave(
      [report(1, "stay"), report(2, "gone"), report(3, "gone")],
      "stay",
    );
    expect(entered).toBe(read.before);
    read.stay.release();
    const lookup = await leave(
      [removedField(1, "stay-receipt"), report(2, "gone"), report(3, "gone")],
      "stay-receipt",
    );
    // The save's refusal still finishes (and is logged); then nothing starts.
    const refused = new Promise<void>((resolve) => (saveLogged = resolve));
    lookup.stay.release();
    await refused;
    await settled();
    expect(entered).toBe(lookup.before);
    expect(started).toEqual(["stay", "stay-receipt"]);

    // The client goes away while its token is checked, before any call has
    // been handed on: no call starts.
    const leaveDuringCheck = async (body: unknown) => {
      let checked = () => {};
      checking = new Promise<void>((resolve) => (checked = resolve));
      const early = new AbortController();
      const unchecked = post(body, early.signal);
      early.abort();
      checked();
      checking = undefined;
      return (await unchecked).status;
    };
    started.length = 0;
    expect(await leaveDuringCheck([report(1, "gone"), report(2, "gone")])).toBe(
      499,
    );
    await settled();
    expect(started).toEqual([]);
    // Such a request uses up nothing: on a fresh handler, the next call is
    // still the client's first and announces the tool list.
    handler = newHandler();
    expect(await leaveDuringCheck(report(1, "gone"))).toBe(499);
    expect(await (await post(plain(1))).text()).toContain(
      "notifications/tools/list_changed",
    );
    expect(started).toEqual([]);

    // A repeated id gets one answer, and is never logged: the client sent the
    // id twice. 1 and "1" are different ids.
    const answers = (
      await (
        await post([plain(1), call(1, "get_report", {}), plain("1"), plain(2)])
      ).text()
    )
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)))
      .filter((m) => "id" in m && !("method" in m))
      .map((m) => m.id);
    expect(answers).toEqual([1, "1", 2]);
    await backgroundSettled();
    expect(unhandled).toEqual([]);
    expect(logged.filter((line) => line.includes('"where":"mcp"'))).toEqual([]);
  } finally {
    console.error = consoleError;
    process.off("unhandledRejection", onUnhandled);
    for (const { release } of holds.values()) release();
    await backgroundSettled();
    await local.dispose();
  }
}, 30000);

test("under Node's default flags, a body whose second answer to one id cannot be sent leaves the process serving", async () => {
  // Node exits on an unhandled rejection; Bun does not, so this runs the
  // handler in Node (test/mcp-node.ts), as production does.
  const out = new URL("../dist/", import.meta.url).pathname;
  mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, "mcp-node-"));
  try {
    const built = await Bun.build({
      entrypoints: [new URL("./mcp-node.ts", import.meta.url).pathname],
      target: "node",
      format: "esm",
      outdir: dir,
      external: ["@electric-sql/pglite"],
    });
    expect(built.success).toBe(true);
    const run = Bun.spawnSync(
      [
        "node",
        join(dir, "mcp-node.js"),
        new URL("../drizzle/", import.meta.url).pathname,
      ],
      {
        env: { PATH: process.env.PATH },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 50000,
      },
    );
    const lines = run.stdout.toString().trim().split("\n");
    // A dropped second answer is the client's mistake, never logged.
    const unexpected = run.stderr
      .toString()
      .split("\n")
      .filter((line) => line.includes("unexpected_error"));
    expect({ exit: run.exitCode, lines, unexpected }).toEqual({
      exit: 0,
      lines: [
        ...Array(3).fill(JSON.stringify({ status: 200, answered: true })),
        "alive",
      ],
      unexpected: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

test("on protocol revision 2026-07-28 a refusal sent at dispatch carries what the SDK's own results carry (resultType, serverInfo); earlier revisions and every refusal's text are unchanged", async () => {
  const local = await localStore();
  try {
    await appSchema(local.pg);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "revisions",
    });
    const fixture = await tokenFixture(local.pg);
    const token = await fixture.token("revisions");
    const handler = createMiltonHandler(
      { ...local.env, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    const modern = "2026-07-28";
    const post = async (revision: string, name: string, args: unknown) => {
      const params: Record<string, unknown> = { name, arguments: args };
      // 2026-07-28 carries its revision in a per-request envelope, named
      // again in the headers.
      if (revision === modern)
        params._meta = {
          "io.modelcontextprotocol/protocolVersion": modern,
          "io.modelcontextprotocol/clientCapabilities": {},
        };
      const reply = await handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + token,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "MCP-Protocol-Version": revision,
            ...(revision === modern
              ? { "Mcp-Method": "tools/call", "Mcp-Name": name }
              : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params,
          }),
        }),
      );
      expect(reply.status).toBe(200);
      return reply.text();
    };
    const call = async (revision: string, name: string, args: unknown) => {
      const body = await post(revision, name, args);
      return JSON.parse(
        body.startsWith("{") ? body : body.split("data: ").at(-1)!,
      ).result as Record<string, unknown>;
    };
    const memo = {
      final: "Friday works.",
      first_draft: "Hi! Friday could work.",
      mode: "draft",
      context: { summary: "a fictional meeting day", medium: "email" },
    };
    // Each refusal Milton sends itself, before the SDK reads the call.
    const direct: Record<string, [string, () => Record<string, unknown>]> = {
      retired: ["get_cover_sheet", () => ({})],
      removed: [
        "create_memo",
        () => ({
          request_id: crypto.randomUUID(),
          memo: { ...memo, rounds: 2 },
        }),
      ],
      bidi: [
        "create_memo",
        () => ({
          request_id: crypto.randomUUID(),
          memo: { ...memo, context: { ...memo.context, summary: "a‮b" } },
        }),
      ],
      flattened: [
        "create_memo",
        () => ({
          request_id: crypto.randomUUID(),
          memo: "Friday.",
          final: "x",
        }),
      ],
      "missing intent": ["get_report", () => ({})],
      "malformed intent": [
        "get_report",
        () => ({ intent: { situation: "x" } }),
      ],
    };
    const texts = new Map<string, unknown[]>();
    for (const revision of [
      "2024-11-05",
      "2025-03-26",
      "2025-06-18",
      "2025-11-25",
      modern,
    ]) {
      const report = await call(revision, "get_report", { intent: goodIntent });
      expect(report.resultType).toBe(
        revision === modern ? "complete" : undefined,
      );
      // A refusal the SDK itself wrote: its argument validation.
      const { content: _, ...sdk } = await call(revision, "create_memo", {
        request_id: crypto.randomUUID(),
      });
      if (revision === modern) {
        expect(sdk.resultType).toBe("complete");
        expect(sdk._meta).toBeDefined();
      } else expect(sdk).toEqual({ isError: true });
      for (const [label, [name, args]] of Object.entries(direct)) {
        const { content, ...shape } = await call(revision, name, args());
        expect({ label, shape }).toEqual({ label, shape: sdk });
        texts.set(label, [...(texts.get(label) ?? []), content]);
      }
    }
    // The served words are the same on every revision.
    for (const sent of texts.values())
      for (const content of sent) expect(content).toEqual(sent[0]);
    // Only a result lacking resultType gains it: an error, and the tool list
    // notification ahead of a refusal, go out exactly as written.
    expect(await post(modern, "no_such_tool", {})).toBe(
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Tool no_such_tool not found"}}',
    );
    expect(
      (await post(modern, "get_cover_sheet", {}))
        .split("\n")
        .filter((line) => line.startsWith("data: ")),
    ).toEqual([
      'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}',
      expect.stringContaining('"resultType":"complete"'),
    ]);
    // A result that already carries a resultType keeps it, whatever it is.
    const sent: unknown[] = [];
    const transport = {
      start: async () => {},
      close: async () => {},
      send: async (message: unknown) => {
        sent.push(message);
      },
    } as unknown as Parameters<
      ReturnType<typeof createMiltonServer>["connect"]
    >[0];
    await createMiltonServer(stubStore(), () => {}).connect(transport);
    await transport.onmessage!(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { classification: { era: "modern", revision: modern } },
    );
    const asked = {
      jsonrpc: "2.0" as const,
      id: 9,
      result: { content: [], resultType: "input_required", requestState: "s" },
    };
    await transport.send(asked);
    expect(sent).toEqual([asked]);
  } finally {
    await local.dispose();
  }
}, 30000);

test("MCP refuses unsafe transports and oversized bodies before database access", async () => {
  const resource = "https://mcp.meetmilton.com/mcp";
  let queries = 0;
  const local = await localStore();
  try {
    const db = new Proxy(local.db, {
      get(target, key) {
        if (key === "query")
          return (statement: SQL) => {
            queries++;
            return target.query(statement);
          };
        return Reflect.get(target, key);
      },
    });
    const fixture = await tokenFixture(local.pg, resource);
    const logged: ToolCall[] = [];
    let verified = 0;
    const handler = createMiltonHandler(
      {
        storeDatabase: db,
        issuer,
        resource,
        appOrigin: "https://mcp.meetmilton.com",
      },
      (header) => {
        verified++;
        return fixture.verify(header);
      },
      (call) => logged.push(call),
    );
    for (const [method, host, origin, expected] of [
      ["GET", "mcp.meetmilton.com", "https://claude.ai", 405],
      ["DELETE", "mcp.meetmilton.com", "https://claude.ai", 405],
      ["POST", "untrusted.example", "https://claude.ai", 403],
      ["POST", "localhost:3001", "https://claude.ai", 403],
      ["POST", "mcp.meetmilton.com", "https://untrusted.example", 401],
      ["OPTIONS", "mcp.meetmilton.com", "https://claude.ai", 200],
      ["POST", "mcp.meetmilton.com", "https://chatgpt.com", 401],
    ] as const) {
      const reply = await handler(
        new Request(resource, {
          method,
          headers: {
            Host: host,
            Origin: origin,
            "Content-Type": "application/json",
          },
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
      );
      expect(reply.status).toBe(expected);
      expect(reply.headers.get("Access-Control-Expose-Headers")).toContain(
        "WWW-Authenticate",
      );
      expect(queries).toBe(0);
      if (expected === 401) {
        // Without a token: the metadata, and the scopes scopes_supported
        // lists, so a client asks for what it asked for before the challenge
        // named them.
        expect(reply.headers.get("WWW-Authenticate")).toBe(
          'Bearer resource_metadata="https://mcp.meetmilton.com/.well-known/oauth-protected-resource/mcp", scope="milton:read milton:write"',
        );
      }
    }
    // Over the bound, an authorized call is refused once, before parsing, auth,
    // a query or a tool event.
    logged.length = 0;
    verified = 0;
    const oversized = await handler(
      new Request(resource, {
        method: "POST",
        headers: {
          Host: "mcp.meetmilton.com",
          Authorization: `Bearer ${await fixture.token("bound")}`,
          "Content-Type": "application/json",
        },
        body: new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(262145));
            c.close();
          },
        }),
      }),
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
      error: "request_too_large",
      code: "request_too_large",
      next: { action: "fix_input" },
    });
    expect(queries).toBe(0);
    expect(logged).toEqual([]);
    expect(verified).toBe(0);
    // At the bound the body is read in full, and an unsigned call gets its 401.
    const atBound = await handler(
      new Request(resource, {
        method: "POST",
        headers: {
          Host: "mcp.meetmilton.com",
          "Content-Type": "application/json",
        },
        body: new Uint8Array(262144).fill(0xff),
      }),
    );
    expect(atBound.status).toBe(401);
    expect(queries).toBe(0);
  } finally {
    await local.dispose();
  }
}, 30000);

test("rollout-boundary refusal maps non-StoreError lookup throws to store_unavailable and logs without leaking", async () => {
  const events: ToolCall[] = [];
  const server = createMiltonServer(stubStore(), (event) => events.push(event));
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "boundary-test", version: "1.0.0" });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const lookup = spyOn(mcpTools, "receiptMayExist");
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const args = {
      request_id: crypto.randomUUID(),
      memo: {
        final: "Fictional final.",
        context: { summary: "a note", medium: "email" },
        rounds: 1,
      },
    };
    // Non-StoreError from receiptMayExist: logged to mcp, returns safe store_unavailable.
    lookup.mockRejectedValueOnce(
      Object.assign(new TypeError("postgres://secret@db.internal"), {
        code: "57P01",
      }),
    );
    const failed = await client.callTool({
      name: "create_memo",
      arguments: args,
    });
    expect(failed.isError).toBe(true);
    const bodyText = (failed.content as { text: string }[])[0]!.text;
    expect(JSON.parse(bodyText)).toMatchObject({
      error: "store_unavailable",
      message: "Milton is unavailable. Try again.",
    });
    expect(bodyText).not.toContain("db.internal");
    expect(bodyText).not.toContain("secret");
    expect(logged).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(logged.mock.calls[0]![0]))).toEqual({
      event: "unexpected_error",
      where: "mcp",
      class: "TypeError",
      code: "57P01",
    });

    // StoreError still returns its own code/message without logging as unexpected.
    logged.mockClear();
    lookup.mockRejectedValueOnce(
      new StoreError(
        "account_unavailable",
        "This Milton account is unavailable.",
        403,
      ),
    );
    const refused = await client.callTool({
      name: "create_memo",
      arguments: args,
    });
    expect(refused.isError).toBe(true);
    expect(
      JSON.parse((refused.content as { text: string }[])[0]!.text),
    ).toMatchObject({
      error: "account_unavailable",
      message: "This Milton account is unavailable.",
    });
    expect(logged).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    logged.mockRestore();
    await client.close();
    await server.close();
  }
});

test("mixed-shape memos hit memoShape, bidi checks stay schema-scoped, and valid create_memo parses saveMemoInput at most twice", async () => {
  const local = await localStore();
  const base = fixtureStore(local.db, "u");
  let receiptLookups = 0;
  const store = {
    ...base,
    appOrigin: stubStore().appOrigin,
    requestReceipt: async (requestId: string) => {
      receiptLookups++;
      return base.requestReceipt(requestId);
    },
  };
  const server = createMiltonServer(store, () => {});
  const client = new Client({ name: "parse-count-test", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const parseSpy = spyOn(mcpTools.saveMemoInput._zod, "run");
  try {
    await seedUsers(local.pg, "u");
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const context = {
      summary: "confirming a fictional delivery date",
      medium: "email" as const,
    };
    const validArgs = {
      request_id: crypto.randomUUID(),
      memo: { final: "Tuesday works, thanks.", context },
    };

    // bidiFields on valid input skips saveMemoInput.safeParse completely.
    parseSpy.mockClear();
    expect(mcpTools.bidiFields(validArgs)).toBeUndefined();
    expect(parseSpy).toHaveBeenCalledTimes(0);

    // Cyclic input never loops or crashes hasBidiControl.
    const cyclic: Record<string, unknown> = { request_id: "r1" };
    cyclic.self = cyclic;
    expect(mcpTools.bidiFields(cyclic)).toBeUndefined();

    // A full valid create_memo validates saveMemoInput at most twice (SDK + compiled.ts).
    parseSpy.mockClear();
    const saved = await client.callTool({
      name: "create_memo",
      arguments: validArgs,
    });
    expect(saved.isError).toBeUndefined();
    expect(read(saved as never)).toMatchObject({ status: "saved" });
    expect(parseSpy).toHaveBeenCalledTimes(2);

    // Mixed-shape { memo: {...}, started_from: "..." } hits memoShape() unconditionally.
    const mixed = await client.callTool({
      name: "create_memo",
      arguments: {
        request_id: crypto.randomUUID(),
        memo: { final: "Wednesday works.", context },
        started_from: "Tuesday works.",
      },
    });
    expect(mixed.isError).toBe(true);
    const mixedBody = read(mixed as never);
    expect(mixedBody).toMatchObject({
      error: "invalid_input",
      message: expect.stringContaining(
        "send memo as one object holding its fields",
      ),
    });
    expect(mixedBody.field).toBeUndefined();

    // An unknown extra key carrying a bidi control stays schema-scoped:
    // never triggers boundary("bidi") or a receipt lookup, on MCP or store.saveMemo.
    const RLO = String.fromCharCode(0x202e);
    const extraBidi = {
      request_id: crypto.randomUUID(),
      memo: { final: "Thursday works.", context },
      extra: `bad${RLO}key`,
    };
    receiptLookups = 0;
    expect(mcpTools.bidiFields(extraBidi)).toBeUndefined();
    const unknownKey = await client.callTool({
      name: "create_memo",
      arguments: extraBidi,
    });
    expect(unknownKey.isError).toBe(true);
    const unknownKeyBody = read(unknownKey as never);
    expect(unknownKeyBody.error).toBe("invalid_arguments");
    expect(unknownKeyBody.field).toBeUndefined();
    expect(receiptLookups).toBe(0);

    let directExtraError: unknown;
    try {
      await base.saveMemo(extraBidi as never);
    } catch (error) {
      directExtraError = error;
    }
    expect(directExtraError).toBeInstanceOf(StoreError);
    expect((directExtraError as StoreError).code).toBe("invalid_input");
    expect((directExtraError as StoreError).details?.field).toBeUndefined();

    // A bidi control inside a real schema field still triggers boundary("bidi", field)
    // with exact receiptMayExist wording, both via MCP and direct store.saveMemo.
    const bidiMemo = {
      final: "Friday works.",
      context: { ...context, summary: `confirming${RLO} Friday` },
    };
    for (const [id, held] of [
      [crypto.randomUUID(), false],
      [validArgs.request_id, true],
    ] as const) {
      const mcpBidi = await client.callTool({
        name: "create_memo",
        arguments: { request_id: id, memo: bidiMemo },
      });
      expect(mcpBidi.isError).toBe(true);
      expect(read(mcpBidi as never)).toMatchObject({
        error: "invalid_input",
        field: held ? "bidi" : "bidi_unsaved",
        message: expect.stringContaining(
          held
            ? "Milton can't recover an earlier outcome for this request."
            : "No save under this request_id has finished. Send it again without those characters, with the same request_id.",
        ),
        next: { action: held ? "ask_user" : "fix_input" },
      });

      let storeBidiError: unknown;
      try {
        await base.saveMemo({ request_id: id, memo: bidiMemo } as never);
      } catch (error) {
        storeBidiError = error;
      }
      expect(storeBidiError).toBeInstanceOf(StoreError);
      const err = storeBidiError as StoreError;
      expect(err.code).toBe("invalid_input");
      expect(err.details?.field).toBe(held ? "bidi" : "bidi_unsaved");
      expect(err.message).toContain(
        "memo.context.summary holds a bidirectional",
      );
      expect(err.message).toContain(
        held
          ? "Milton can't recover an earlier outcome for this request."
          : "No save under this request_id has finished. Send it again without those characters, with the same request_id.",
      );
    }
  } finally {
    parseSpy.mockRestore();
    await client.close();
    await server.close();
    await local.dispose();
  }
});

test("create_memo refusals for a blank final and for a one-line field that isn't one line say what is wrong", async () => {
  const server = createMiltonServer(stubStore(), () => {});
  const client = new Client({ name: "refusal-reason-test", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const context = {
      summary: "confirming a fictional delivery date",
      medium: "email" as const,
    };
    const refusal = async (args: Record<string, unknown>) => {
      const result = await client.callTool({
        name: "create_memo",
        arguments: { request_id: crypto.randomUUID(), ...args },
      });
      expect(result.isError).toBe(true);
      const body = read(result as never);
      expect(body).toMatchObject({
        error: "invalid_arguments",
        next: { action: "fix_input" },
      });
      expect(body.message).not.toContain("Invalid input");
      return body.message as string;
    };
    for (const final of ["", " \n\t "])
      expect(await refusal({ memo: { final, context } })).toContain(
        "memo.final: must not be empty or only whitespace",
      );
    const twoLines = "confirming a delivery\nand a fictional invoice";
    for (const [field, max] of [
      ["summary", 200],
      ["audience", 100],
      ["purpose", 100],
    ] as const) {
      const broken = { ...context, [field]: twoLines };
      const said = `context.${field}: must be one line of well-formed text, at most ${max} characters, with no line break, tab or other control character`;
      expect(
        await refusal({ memo: { final: "Tuesday works.", context: broken } }),
      ).toContain(`memo.${said}`);
      // A lone surrogate is none of those: the same sentence still names it.
      expect(
        await refusal({
          memo: {
            final: "Tuesday works.",
            context: { ...context, [field]: "a delivery\ud800" },
          },
        }),
      ).toContain(`memo.${said}`);
      expect(
        await refusal({ memo_context: { memo_id: "m1", context: broken } }),
      ).toContain(`memo_context.${said}`);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
