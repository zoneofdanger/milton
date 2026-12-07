import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { checkMcp, stubStore } from "../scripts/check-mcp";
import {
  createMiltonServer,
  storeInstructions,
  readOnlyInstructions,
  serverDescription,
  type ToolCall,
} from "../src/mcp";
import * as mcpTools from "../src/mcp-tools";
import { saveMemoInput } from "../src/mcp-tools";
import { StoreError } from "../src/store/errors";
import { createMiltonHandler, keyAttemptSource } from "../src/handler";
import { createAccessTokenVerifier } from "../src/token";
import {
  connectionKeysForAccount,
  lookupIdentityAccount,
  personStoreForCurrentRequest,
  resolveIdentityAccount,
  tenantStore,
  type AssistantAuth,
  type TrialStatus,
  type VerifiedStoreAuth,
} from "../src/store";
import {
  fixtureStore,
  lookupFixtureAssistant,
  memoSave,
  read,
  seedUsers,
  storeForCurrentRequest,
  vendorIntent,
} from "./store-fixtures";
import { localStore } from "./local-store";
import { appSchema } from "./auth-fixtures";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  backgroundSettled,
  type StoreDatabase,
  type StoreSession,
} from "../src/store/database";
import { z } from "zod";
import { createMcpApp } from "../src/index";
import { mcpRuntimeConfig } from "../src/config";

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

const issuer = "https://auth.example/milton/auth";
const origin = "http://localhost:3001";
const resource = origin + "/mcp";
async function tokenFixture(
  pg: Awaited<ReturnType<typeof localStore>>["pg"],
  target = resource,
) {
  await pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
  CREATE TABLE IF NOT EXISTS milton_guard.fixture_binding(reference text PRIMARY KEY,subject text,client_id text,active boolean DEFAULT true);
  CREATE OR REPLACE FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) RETURNS jsonb LANGUAGE SQL AS $$ SELECT jsonb_build_object('reference',reference,'miltonIdentityIncarnation','f:1','miltonSecurityGeneration','f:2') FROM milton_guard.fixture_binding WHERE reference=$1 AND subject=$2 AND client_id=$3 AND active $$;`);

  const key = await generateKeyPair("EdDSA");
  const jwk = {
    ...(await exportJWK(key.publicKey)),
    kid: "fixture",
    alg: "EdDSA",
  };
  return {
    verify: createAccessTokenVerifier({ issuer, resource: target }, async () =>
      Response.json({ keys: [jwk] }),
    ),
    token: async (
      subject: string,
      clientId = "verified-client",
      scope = "openid milton:read milton:write",
      // Claims that replace or join the usual ones, and the header's type.
      extra: Record<string, unknown> = {},
      typ = "at+jwt",
    ) => {
      const binding = crypto.randomUUID();
      await pg.query(
        `INSERT INTO milton_guard.fixture_binding(reference,subject,client_id) VALUES($1,$2,$3)`,
        [binding, subject, clientId],
      );
      const jwt = new SignJWT({
        sub: subject,
        client_id: clientId,
        azp: clientId,
        scope,
        miltonBinding: binding,
        miltonIdentityIncarnation: "f:1",
        miltonSecurityGeneration: "f:2",
        ...extra,
      }).setProtectedHeader({ alg: "EdDSA", kid: "fixture", typ });
      if (!("iss" in extra)) jwt.setIssuer(issuer);
      if (!("aud" in extra)) jwt.setAudience(target);
      if (!("exp" in extra)) jwt.setExpirationTime("1h");
      if (!("iat" in extra)) jwt.setIssuedAt();
      return jwt.setJti(crypto.randomUUID()).sign(key.privateKey);
    },
  };
}

test("a token without kid is a 401 when the key set holds several keys; several keys under its kid and key-read failures stay 503", async () => {
  const keys = await Promise.all(
    ["current", "previous", "current"].map(async (kid) => ({
      ...(await exportJWK((await generateKeyPair("EdDSA")).publicKey)),
      kid,
      alg: "EdDSA",
    })),
  );
  const verify = createAccessTokenVerifier({ issuer, resource }, async () =>
    Response.json({ keys }),
  );
  const token = (header: object) =>
    `Bearer ${Buffer.from(JSON.stringify(header)).toString("base64url")}.e30.AAAA`;
  // Matches every key before any signature check; no key is needed to send it.
  const header = { alg: "EdDSA", typ: "at+jwt" };
  await expect(verify(token(header))).rejects.toMatchObject({
    code: "invalid_token",
    status: 401,
  });
  // Two keys published under one kid is auth's fault: reconnecting can't help.
  await expect(
    verify(token({ ...header, kid: "current" })),
  ).rejects.toMatchObject({ code: "auth_unavailable", status: 503 });
  for (const keySet of [
    async () => new Response("", { status: 500 }),
    async () => Response.json({ keys: "fictional" }),
    async () => {
      throw new TypeError("fictional network failure");
    },
    async () => {
      throw new DOMException("fictional", "TimeoutError");
    },
  ])
    await expect(
      createAccessTokenVerifier({ issuer, resource }, keySet)(token(header)),
    ).rejects.toMatchObject({ code: "auth_unavailable", status: 503 });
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
    expect(await checkMcp(client)).toContain("exactly two");
    expect(calls).toEqual(["get_report"]);
    // For clients that drop instructions: a short description in server info
    // that still says to read before writing.
    const description = client.getServerVersion()?.description;
    expect(description).toBe(serverDescription);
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
      ).toEqual(readOnly ? ["get_report"] : ["create_memo", "get_report"]);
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
      // The delayed commit: no receipt when the lookup runs, then the
      // pre-release attempt under that id commits (as the code before the
      // release wrote it: rounds, its receipt). The resend under the same id
      // meets that receipt as request_id_reused, never a second memo.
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
        `INSERT INTO memos(user_id,id,medium,summary,mode,first_draft,first_draft_state,final,rounds,change,tier,client_json,request_id)
         VALUES ('u',$1,'email',$2,'draft',$3,'kept',$4,1,0.5,'steered','{}',$5)`,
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

const goodIntent = {
  situation: "a fictional reply",
  medium: "email",
  audience: "a client",
  purpose: "reply",
};
test("get_report requires an intent: without a well-formed one it refuses, saying what to send; with one the store ranks for it", async () => {
  const calls: ToolCall[] = [];
  const intents: unknown[] = [];
  const stub = stubStore();
  const server = createMiltonServer(
    {
      ...stub,
      readReport: (intent) => {
        intents.push(intent);
        return stub.readReport(intent);
      },
    },
    (call) => calls.push(call),
  );
  const client = new Client({ name: "sdk-test", version: "0.0.0" });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changed++;
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const schema = (await client.listTools()).tools.find(
      (tool) => tool.name === "get_report",
    )!.inputSchema;
    expect(schema.required).toEqual(["intent"]);
    const refused = async (args: Record<string, unknown>) => {
      const reply = await client.callTool({
        name: "get_report",
        arguments: args,
      });
      expect(reply.isError).toBe(true);
      const refusal = JSON.parse((reply.content as [{ text: string }])[0].text);
      expect(refusal.error).toBe("invalid_input");
      return String(refusal.message);
    };
    // A client holding the old schema sends no intent: say what to send and
    // to reconnect, and tell it the tool list changed.
    const missing = await refused({ report_id: "email" });
    expect(missing).toContain("reconnect your AI if it has no intent field");
    expect(missing).toContain("medium, audience and purpose");
    expect(changed).toBe(1);
    // A malformed intent names the limit it broke, without the reconnect hint.
    for (const [intent, says] of [
      [
        { ...goodIntent, situation: " " },
        "situation must be one line of at most 200 characters",
      ],
      [
        { ...goodIntent, situation: "x".repeat(201) },
        "situation must be one line of at most 200 characters",
      ],
      [
        { situation: "a reply", medium: "email", audience: "a client" },
        "purpose is required: one line of at most 100 characters",
      ],
      // A bidi control says which field and why, with no save guidance: a
      // report is a read.
      [
        { ...goodIntent, audience: `a${String.fromCharCode(0x202e)}client` },
        "audience holds a text-direction control character (U+202A to U+202E or U+2066 to U+2069); remove it and resend",
      ],
      [
        { ...goodIntent, situation: `a${String.fromCharCode(0x2066)}reply` },
        "situation holds a text-direction control character (U+202A to U+202E or U+2066 to U+2069); remove it and resend",
      ],
    ] as const) {
      const message = await refused({ report_id: "email", intent });
      expect(message).toBe(`get_report intent: ${says}. Nothing was read.`);
    }
    expect(intents).toEqual([]);
    expect(changed).toBe(1);
    expect(calls.map((c) => [c.outcome, c.error_code])).toEqual(
      Array(6).fill(["refused", "invalid_input"]),
    );
    const read = await client.callTool({
      name: "get_report",
      arguments: {
        intent: {
          situation: "declining a client's request for a discount",
          medium: "email",
          audience: "a client",
          purpose: "decline",
        },
      },
    });
    expect(read.isError).toBeUndefined();
    expect(changed).toBe(1);
    expect(intents).toEqual([
      {
        situation: "declining a client's request for a discount",
        medium: "email",
        audience: "a client",
        purpose: "decline",
      },
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("the server hands the store one-line fields after the rule: separators as one space, trimmed", async () => {
  const LS = String.fromCharCode(0x2028);
  const PS = String.fromCharCode(0x2029);
  const saved: unknown[] = [];
  const intents: unknown[] = [];
  const stub = stubStore();
  const server = createMiltonServer({
    ...stub,
    readReport: (intent) => {
      intents.push(intent);
      return stub.readReport(intent);
    },
    saveMemo: async (input) => {
      saved.push(input);
      return { status: "saved", request_id: input.request_id };
    },
  });
  const client = new Client({ name: "sdk-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await client.callTool({
      name: "get_report",
      arguments: {
        intent: { ...goodIntent, situation: `declining${LS}${PS}a vendor ` },
      },
    });
    expect(intents).toEqual([
      { ...goodIntent, situation: "declining a vendor" },
    ]);
    const request_id = crypto.randomUUID();
    for (const args of [
      {
        memo: {
          final: `Friday works.${LS}Thanks!`,
          context: { summary: `${LS}accepting a day${PS}`, medium: "email" },
          new_kind: `meeting${PS}yes`,
          first_draft: "Friday is fine.",
          mode: "draft",
        },
      },
      {
        memo_context: {
          memo_id: "m",
          context: {
            summary: `a day${LS}`,
            medium: "email",
            audience: ` a${PS}client`,
          },
          new_kind: `meeting${LS}${PS}yes`,
        },
      },
    ])
      await client.callTool({
        name: "create_memo",
        arguments: { request_id, ...args },
      });
    expect(saved).toEqual([
      {
        request_id,
        memo: {
          // A memo's words are kept as sent.
          final: `Friday works.${LS}Thanks!`,
          context: { summary: "accepting a day", medium: "email" },
          new_kind: "meeting yes",
          first_draft: "Friday is fine.",
          mode: "draft",
        },
      },
      {
        request_id,
        memo_context: {
          memo_id: "m",
          context: { summary: "a day", medium: "email", audience: "a client" },
          new_kind: "meeting yes",
        },
      },
    ]);
    // What create_memo promises matches: only final and first_draft are kept
    // byte for byte.
    const { tools } = await client.listTools();
    const description =
      tools.find((tool) => tool.name === "create_memo")?.description ?? "";
    expect(description).toContain(
      "Milton keeps final and first_draft unchanged; saves are all or nothing.",
    );
    expect(description).not.toContain("bytes unchanged");
  } finally {
    await client.close();
    await server.close();
  }
});

test("an object argument sent as a JSON string is read as that object; any other string is still refused", async () => {
  const saved: unknown[] = [];
  const intents: unknown[] = [];
  const stub = stubStore();
  const server = createMiltonServer({
    ...stub,
    readReport: (intent) => {
      intents.push(intent);
      return stub.readReport(intent);
    },
    saveMemo: async (input) => {
      saved.push(input);
      return {
        status: "saved",
        request_id: (input as { request_id: string }).request_id,
        receipt: "Kept memo: email.",
      };
    },
  });
  const client = new Client({ name: "sdk-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const memo = {
      final: "Hi Sam,\n\nFriday works. Thanks!\n\n> quoted\n–P",
      context: {
        summary: "accepting a fictional meeting day",
        medium: "email",
      },
    };
    const request_id = crypto.randomUUID();
    const reply = await client.callTool({
      name: "create_memo",
      arguments: { request_id, memo: JSON.stringify(memo) },
    });
    expect(reply.isError).toBeUndefined();
    expect(saved).toEqual([{ request_id, memo }]);
    // kind_id: null arrives as omitted, even inside the string.
    const lenient = await client.callTool({
      name: "create_memo",
      arguments: {
        request_id,
        memo: JSON.stringify({ ...memo, kind_id: null }),
      },
    });
    expect(lenient.isError).toBeUndefined();
    expect(JSON.stringify(saved[1])).toBe(JSON.stringify(saved[0]));
    saved.pop();
    const read = await client.callTool({
      name: "get_report",
      arguments: { intent: JSON.stringify(goodIntent) },
    });
    expect(read.isError).toBeUndefined();
    expect(intents).toEqual([goodIntent]);
    for (const value of ["not json", JSON.stringify([memo]), '"text"']) {
      const refused = await client.callTool({
        name: "create_memo",
        arguments: { request_id: crypto.randomUUID(), memo: value },
      });
      expect(refused.isError).toBe(true);
    }
    expect(saved).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("a memo sent flattened (the final as a string memo, its fields beside it) saves as the object form, one request either way; ambiguous shapes are refused with how to send it", async () => {
  const local = await localStore();
  const saved: unknown[] = [];
  const store = fixtureStore(local.db, "u");
  const server = createMiltonServer({
    ...store,
    appOrigin: stubStore().appOrigin,
    saveMemo: (input, call) => {
      saved.push(input);
      return store.saveMemo(input, call);
    },
  });
  const client = new Client({ name: "sdk-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await seedUsers(local.pg, "u");
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const save = async (args: Record<string, unknown>) => {
      const reply = await client.callTool({
        name: "create_memo",
        arguments: args,
      });
      return { isError: reply.isError, value: read(reply as never) };
    };
    // The #80 setup runs' first saves: the final as memo, context and
    // new_kind beside it. Here with every other memo field too.
    const fields = {
      first_draft: "Hi Sam! Hope you're well. Friday could work for me.",
      mode: "draft",
      request: "Say yes to Friday.",
      context: {
        summary: "accepting a fictional meeting day",
        medium: "email",
      },
      new_kind: "meeting reply",
    };
    const final = "Friday works.\n\n–P";
    const request_id = crypto.randomUUID();
    const flat = await save({ request_id, memo: final, ...fields });
    expect(flat.isError).toBeUndefined();
    expect(flat.value).toMatchObject({ status: "saved" });
    // The store got exactly the object form, so the same memo and hash.
    const nested = await save({ request_id, memo: { final, ...fields } });
    expect(nested).toEqual({
      ...flat,
      value: { ...flat.value, replayed: expect.any(String) },
    });
    expect(JSON.stringify(saved[0])).toBe(JSON.stringify(saved[1]));
    expect(JSON.stringify(saved[0])).toBe(
      JSON.stringify(
        saveMemoInput.parse({ request_id, memo: { ...fields, final } }),
      ),
    );
    // A retry of the flattened save replays; nothing is duplicated.
    expect(await save({ request_id, memo: final, ...fields })).toEqual({
      ...flat,
      value: { ...flat.value, replayed: expect.any(String) },
    });
    expect((await local.pg.query("SELECT final FROM memos")).rows).toEqual([
      { final },
    ]);
    // Ambiguous, or flattened but still malformed: refused with how to
    // send it, nothing saved.
    const context = fields.context;
    for (const args of [
      { memo: final, new_kind: "reply" },
      { memo: final, context: { summary: "a reply" }, new_kind: "reply" },
      { memo: final },
      { memo: final, final, context },
      { memo: '"Friday works."', context },
      { memo: final, context, colour: "blue" },
      { memo: final, context, forget_memos: ["m"] },
      { memo: { final }, context },
      { memo: JSON.stringify({ final }), context },
    ]) {
      const refused = await save({ request_id: crypto.randomUUID(), ...args });
      expect(refused.isError).toBe(true);
      expect(refused.value).toMatchObject({
        error: "invalid_input",
        message: expect.stringContaining("memo: {final,"),
      });
    }
    expect(saved).toHaveLength(3);
  } finally {
    await client.close();
    await server.close();
    await local.dispose();
  }
});

test("a pasted request is refused with its own next step, and an id holding NUL or invalid Unicode as invalid input, before any write", async () => {
  const local = await localStore();
  const calls: ToolCall[] = [];
  const store = fixtureStore(local.db, "u");
  const server = createMiltonServer(
    { ...store, appOrigin: stubStore().appOrigin },
    (call) => calls.push(call),
  );
  const client = new Client({ name: "sdk-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await seedUsers(local.pg, "u");
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const save = async (memo: Record<string, unknown>) => {
      const reply = await client.callTool({
        name: "create_memo",
        arguments: { request_id: crypto.randomUUID(), memo },
      });
      expect(reply.isError).toBe(true);
      return read(reply as never);
    };
    const memo = {
      final: "Friday works.\n\n–S",
      first_draft: "Hi Sam! Hope you're well. Friday could work for me.",
      mode: "draft",
      context: {
        summary: "accepting a fictional meeting day",
        medium: "email",
      },
    };
    expect(
      await save({ ...memo, request: "Reply yes.\n> On Friday we could meet" }),
    ).toMatchObject({
      error: "invalid_input",
      field: "request",
      next: {
        text: "Send their own words, or one short line if they only agreed, without pasted or quoted text, or leave request out; send the rest unchanged with a new request_id.",
      },
    });
    // An id holding NUL or invalid Unicode is refused by the schema, like
    // every other field, before any database work: never an outage to retry.
    const context = { summary: "a fictional note", medium: "email" };
    const given = { final: "Friday works.", context };
    const ids: string[][] = [];
    for (const bad of ["a\u0000b", "a\ud800b"]) {
      for (const [field, args] of [
        ["forget_memos", { forget_memos: [bad] }],
        ["replaces", { memo: { ...given, replaces: bad } }],
        ["kind_id", { memo: { ...given, kind_id: bad } }],
        ["memo_id", { memo_context: { memo_id: bad, context } }],
        ["kind_id", { memo_context: { memo_id: "m", kind_id: bad, context } }],
      ] as const) {
        const value = read(
          (await client.callTool({
            name: "create_memo",
            arguments: { request_id: crypto.randomUUID(), ...args },
          })) as never,
        );
        ids.push([
          field,
          value.error,
          value.next?.action,
          String(value.message).includes(field) ? field : "",
        ]);
      }
      const report = read(
        (await client.callTool({
          name: "get_report",
          arguments: { intent: { ...goodIntent, kind_id: bad } },
        })) as never,
      );
      ids.push([
        "intent",
        report.error,
        report.next?.action,
        String(report.message).includes("kind_id") ? "kind_id" : "",
      ]);
    }
    const refusedIds = [
      ...["forget_memos", "replaces", "kind_id", "memo_id", "kind_id"].map(
        (field) => [field, "invalid_arguments", "fix_input", field],
      ),
      ["intent", "invalid_input", "fix_input", "kind_id"],
    ];
    expect(ids).toEqual([...refusedIds, ...refusedIds]);
    expect(calls.map((c) => [c.outcome, c.error_code])).toEqual([
      ["refused", "invalid_input"],
      ...ids.map(([, error]) => ["refused", error]),
    ]);
    expect((await local.pg.query("SELECT 1 FROM save_requests")).rows).toEqual(
      [],
    );
  } finally {
    await client.close();
    await server.close();
    await local.dispose();
  }
});

test("two authenticated clients isolate tenants and save once", async () => {
  const local = await localStore();
  const clients: Client[] = [];
  try {
    await appSchema(local.pg);
    for (const subject of ["alpha", "beta"])
      await resolveIdentityAccount(local.env, { provider: issuer, subject });
    const fixture = await tokenFixture(local.pg);
    const handler = createMiltonHandler(
      {
        ...local.env,
        issuer,
        resource,
        appOrigin: origin,
      },
      fixture.verify,
    );
    // tools/list_changed notifications each client received.
    const changed = [0, 0];
    for (const subject of ["alpha", "beta"]) {
      const client = new Client({ name: "claimed-client", version: "0.0.0" });
      const i = clients.length;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed[i]!++;
      });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(resource), {
          fetch: (input, init) => {
            const request = new Request(input, init);
            request.headers.set("Host", new URL(request.url).host);
            request.headers.set("X-Milton-User-Id", "another-account");
            return handler(request);
          },
          requestInit: {
            headers: {
              Authorization: `Bearer ${await fixture.token(subject)}`,
            },
          },
        }),
      );
    }
    const call = async (
      i: number,
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const reply = await clients[i]!.callTool({ name, arguments: args });
      const content = z
        .object({
          content: z.array(
            z.object({ type: z.literal("text"), text: z.string() }),
          ),
        })
        .parse(reply);
      return {
        value: z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(content.content[0]!.text)),
        isError: reply.isError,
      };
    };
    const discovered = (await clients[0]!.listTools()).tools;
    // Each tool carries a display title, both where the current specification
    // puts it and in annotations for clients that read only that, and a
    // closed world: the tools reach only this person's own Milton account.
    expect(
      discovered.map(({ name, title, annotations }) => ({
        name,
        title,
        annotations,
      })),
    ).toEqual([
      {
        name: "get_report",
        title: "Get report",
        annotations: {
          title: "Get report",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      {
        name: "create_memo",
        title: "Save memo",
        annotations: {
          title: "Save memo",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    ]);
    const check = {
      intent: {
        situation: "confirming what is on file",
        medium: "email",
        audience: "a client",
        purpose: "check",
      },
    };
    expect(
      discovered.find((t) => t.name === "create_memo")?.annotations
        ?.idempotentHint,
    ).toBe(true);
    // Connecting and listing tools announce nothing; each assistant's first
    // tool call after this process started does, and only that one.
    expect(changed).toEqual([0, 0]);
    const first = (await call(0, "get_report", check)).value;
    const second = (await call(1, "get_report", check)).value;
    expect(changed).toEqual([1, 1]);
    // An empty account carries the first-setup script; it leaves after the
    // first save.
    expect(first).toMatchObject({ is_empty: true, memos: 0 });
    expect(second).toMatchObject({ is_empty: true, memos: 0 });
    expect(String(first.setup)).toStartWith("First setup");
    const input = {
      request_id: crypto.randomUUID(),
      memo: {
        final: "Lead with the answer.",
        context: { summary: "a fictional note", medium: "email" },
      },
    };
    const saved = await call(0, "create_memo", input);
    expect(saved.value.status).toBe("saved");
    const filed = (await call(0, "get_report", check)).value;
    expect(filed).toMatchObject({ is_empty: false, memos: 1 });
    expect(filed.setup).toBeUndefined();
    expect(filed.text).toContain("> Lead with the answer.");
    // A field the old schema had is refused, with a next step.
    const unknownField = await clients[0]!.callTool({
      name: "get_report",
      arguments: {
        report_id: "email",
        intent: {
          situation: "confirming what is on file",
          medium: "email",
          audience: "a client",
          purpose: "check",
        },
      },
    });
    expect(unknownField.isError).toBe(true);
    expect(
      JSON.parse((unknownField.content as { text: string }[])[0]!.text),
    ).toMatchObject({
      error: "invalid_arguments",
      next: { action: "fix_input" },
    });
    expect((await call(1, "get_report", check)).value.memos).toBe(0);
    expect(changed).toEqual([1, 1]);
    expect((await call(1, "get_report", check)).value.memos).toBe(0);
    expect(changed).toEqual([1, 1]);
    // A get_report from a client holding the schema before intent is refused
    // and told again that the tool list changed.
    expect(
      (await call(0, "get_report", { report_id: "email" })).value.error,
    ).toBe("invalid_input");
    expect(changed).toEqual([2, 1]);
    // The same words saved by the other tenant are its own first memo.
    expect((await call(1, "create_memo", input)).value.status).toBe("saved");
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await local.dispose();
  }
}, 30000);

test("the verifier refuses an access token that breaks any one of its rules", async () => {
  const local = await localStore();
  try {
    const fixture = await tokenFixture(local.pg);
    const scope = "openid milton:read milton:write";
    const now = Math.floor(Date.now() / 1000);
    const outcome = async (extra: Record<string, unknown>, typ?: string) =>
      fixture
        .verify(
          "Bearer " +
            (await fixture.token(
              "alpha",
              "verified-client",
              scope,
              extra,
              typ,
            )),
        )
        .then(
          () => "accepted",
          (error: { code: string }) => error.code,
        );
    expect(await outcome({})).toBe("accepted");
    for (const [why, extra, typ] of [
      ["another issuer", { iss: "https://other.example/auth" }],
      ["an ID token's type", {}, "JWT"],
      [
        "expired, inside JOSE's 30 s tolerance",
        { iat: now - 600, exp: now - 5 },
      ],
      ["azp other than client_id", { azp: "another-client" }],
      ["sender-constrained (cnf)", { cnf: { jkt: "fixture" } }],
      [
        "an audience beside MCP's",
        { aud: [resource, "https://other.example/api"] },
      ],
      ["a scope Milton never grants", { scope: scope + " admin" }],
      ["a lifetime over an hour", { iat: now, exp: now + 7200 }],
    ] as [string, Record<string, unknown>, string?][])
      expect([why, await outcome(extra, typ)]).toEqual([why, "invalid_token"]);
  } finally {
    await local.dispose();
  }
});

test("scopes control discovery and direct calls; original binding revocation survives reconnection and status outages stay 503", async () => {
  const local = await localStore();
  const clients: Client[] = [];
  try {
    await appSchema(local.pg);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "alpha",
    });
    const fixture = await tokenFixture(local.pg);
    const handler = createMiltonHandler(
      { ...local.env, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    const readToken = await fixture.token(
      "alpha",
      "reader",
      "openid milton:read",
    );
    const connect = async (token: string) => {
      const client = new Client({ name: "scope-fixture", version: "0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(resource), {
          requestInit: {
            headers: {
              Authorization: "Bearer " + token,
              Host: "localhost:3001",
            },
          },
          fetch: (input, init) => handler(new Request(input, init)),
        }),
      );
      return client;
    };
    // Claims naming another security generation than the live binding's.
    const moved = await fixture.token("alpha", "reader", "openid milton:read", {
      miltonSecurityGeneration: "f:1",
    });
    const refused = await handler(
      new Request(resource, {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          Authorization: "Bearer " + moved,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(refused.status).toBe(401);
    expect(refused.headers.get("Cache-Control")).toBe("no-store");
    const reader = await connect(readToken);
    expect(reader.getInstructions()).toBe(readOnlyInstructions);
    // Over HTTP too, read only or not, server info carries the description.
    expect(reader.getServerVersion()?.description).toBe(serverDescription);
    expect(readOnlyInstructions.length).toBeLessThanOrEqual(4096);
    expect(
      (await reader.listTools()).tools.map(({ name, title, annotations }) => ({
        name,
        title,
        annotations,
      })),
    ).toEqual([
      {
        name: "get_report",
        title: "Get report",
        annotations: {
          title: "Get report",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
    ]);
    const cover = JSON.parse(
      (
        (
          await reader.callTool({
            name: "get_report",
            arguments: { intent: goodIntent },
          })
        ).content as { text: string }[]
      )[0]!.text,
    );
    // An empty account, read only: permission, never setup.
    expect(cover.memos).toBe(0);
    expect(cover.setup).toBeUndefined();
    expect(cover.permission).toContain("Read only");
    await expect(
      reader.callTool({ name: "create_memo", arguments: {} }),
    ).rejects.toBeDefined();
    const writer = await connect(await fixture.token("alpha", "writer"));
    expect((await writer.listTools()).tools).toHaveLength(2);
    // A read-only connection reads the same report, served changes included.
    await writer.callTool({
      name: "create_memo",
      arguments: {
        request_id: crypto.randomUUID(),
        memo: {
          first_draft: "Hi Dana, I hope this finds you well. Thanks!",
          final: "Dana — thanks!",
          mode: "draft",
          context: { summary: "thank a colleague", medium: "email" },
        },
      },
    });
    const reportText = async (client: Client) =>
      JSON.parse(
        (
          (
            await client.callTool({
              name: "get_report",
              arguments: {
                intent: {
                  situation: "thanking a colleague",
                  medium: "email",
                  audience: "a colleague",
                  purpose: "thank",
                },
              },
            })
          ).content as { text: string }[]
        )[0]!.text,
      ).text as string;
    const written = await reportText(writer);
    expect(written).toContain("What they changed in the AI's first draft:");
    expect(await reportText(reader)).toBe(written);
    // A read-only connection's stale save, removed fields and a bidi
    // control included, meets its scope refusal before any receipt lookup.
    const staleSave = await handler(
      new Request(resource, {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          Authorization: "Bearer " + readToken,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_memo",
            arguments: {
              request_id: crypto.randomUUID(),
              memo: {
                final: "Stale.",
                rounds: 1,
                context: {
                  summary: `a${String.fromCharCode(0x202e)}b`,
                  medium: "email",
                },
              },
            },
          },
        }),
      }),
    );
    expect(staleSave.status).toBe(403);
    expect(await staleSave.json()).toMatchObject({
      error: "insufficient_scope",
      required_permission: "read_write",
    });
    const request = (token: string) =>
      handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + token,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    await local.pg.exec(
      `UPDATE milton_guard.fixture_binding SET active=false WHERE client_id='reader'`,
    );
    const revoked = await request(readToken);
    expect(revoked.status).toBe(401);
    // Auth refusals carry their code and next step too.
    expect(await revoked.json()).toMatchObject({
      error: "invalid_token",
      code: "invalid_token",
      next: { action: "tell_user" },
    });
    expect(
      (await request(await fixture.token("alpha", "reader", "milton:read")))
        .status,
    ).toBe(200);
    expect((await request(readToken)).status).toBe(401);
    const unscoped = await request(
      await fixture.token("alpha", "identity-only", "openid"),
    );
    expect(unscoped.status).toBe(403);
    // The step-up challenge names what this action needs and, as a 401 does,
    // where the sign-in metadata is.
    const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
    expect(unscoped.headers.get("WWW-Authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="milton:read", ${metadata}`,
    );
    // A scope refusal names the permission the attempted action needed: a
    // read needs only read, so its next never asks for write.
    const needsRead = await unscoped.json();
    expect(needsRead).toMatchObject({
      error: "insufficient_scope",
      code: "insufficient_scope",
      required_permission: "read",
      next: { action: "tell_user" },
    });
    expect(needsRead.next.text).toContain("Read");
    expect(needsRead.next.text).not.toMatch(/save|write/i);
    const save = await handler(
      new Request(resource, {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          Authorization:
            "Bearer " +
            (await fixture.token("alpha", "reader", "openid milton:read")),
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "create_memo", arguments: {} },
        }),
      }),
    );
    expect(save.status).toBe(403);
    expect(save.headers.get("WWW-Authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="milton:read milton:write", ${metadata}`,
    );
    const needsWrite = await save.json();
    expect(needsWrite).toMatchObject({
      code: "insufficient_scope",
      required_permission: "read_write",
      next: { action: "tell_user" },
    });
    expect(needsWrite.next.text).toContain("Read and write");
    await local.pg.exec(
      `CREATE OR REPLACE FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fictional status outage'; END $$`,
    );
    expect((await request(readToken)).status).toBe(503);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await local.dispose();
  }
}, 30000);

// Round trips per call, beyond the per-tweak statements.
const TRIPS = { report: 5, save: 13 };
test("a setup request makes one database round trip and a tool call four, by token or connection key", async () => {
  const local = await localStore();
  try {
    await appSchema(local.pg);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "counted",
    });
    const auth = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "counted",
    });
    await local.pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
      CREATE FUNCTION milton_guard.connection_key_status(text,text,text) RETURNS boolean
        LANGUAGE sql AS $$ SELECT true $$`);
    const { key } = await connectionKeysForAccount(local.env, auth, {
      issuer,
      subject: "counted",
      incarnation: "f:1",
      generation: "f:2",
    }).create({ name: "Counted", scope: "read_write", expiry: null });
    const fixture = await tokenFixture(local.pg);
    const token = await fixture.token("counted");
    // Each statement, BEGIN and COMMIT is one round trip.
    let trips = 0;
    const counted = {
      ...local.db,
      query: <Row extends Record<string, unknown>>(statement: SQL) => {
        trips++;
        return local.db.query<Row>(statement);
      },
      transaction: <T>(
        work: (tx: { query: typeof local.db.query }) => Promise<T>,
      ) => {
        trips += 2;
        return local.db.transaction((tx) =>
          work({
            query: (statement) => {
              trips++;
              return tx.query(statement);
            },
          }),
        );
      },
    };
    const handler = createMiltonHandler(
      { storeDatabase: counted, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    const trips_for = async (
      bearer: string,
      method: string,
      params?: unknown,
    ) => {
      trips = 0;
      const response = await handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + bearer,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            ...(method.startsWith("notifications/") ? {} : { id: 1 }),
            method,
            ...(params ? { params } : {}),
          }),
        }),
      );
      const text = await response.text();
      expect(response.status).toBeLessThan(300);
      expect(text).not.toContain('"isError":true');
      return trips;
    };
    const report = {
      name: "get_report",
      arguments: {
        intent: {
          situation: "declining a fictional vendor's call",
          medium: "email",
          audience: "a vendor",
          purpose: "decline",
        },
      },
    };
    const initialize = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "counted", version: "0" },
    };
    for (const bearer of [token, key]) {
      // The first call records the key's last use; later ones within a minute do not.
      await trips_for(bearer, "tools/call", report);
      expect(await trips_for(bearer, "initialize", initialize)).toBe(1);
      expect(await trips_for(bearer, "notifications/initialized")).toBe(1);
      expect(await trips_for(bearer, "tools/list", {})).toBe(1);
      // An empty account's report: access, the trial gate and the
      // candidates in sequence, and the usage append (one statement)
      // alongside; with nothing to serve, no second statement.
      expect(await trips_for(bearer, "tools/call", report)).toBe(4);
    }
    // A memo save: access, then one transaction (the account lock, the
    // receipt, the trial gate, the savepoint, the keep-memos switch, the
    // duplicate check, the memo, its changes, the receipt), with the usage
    // append alongside. Its gate found no reminder due, so no notice claim.
    // No statement depends on what the person changed.
    const save = (n: number) => ({
      name: "create_memo",
      arguments: {
        request_id: crypto.randomUUID(),
        memo: {
          first_draft: "Hi! Hope you're well. Unfortunately not this time.",
          final: `Not this time, thanks. ${n}`,
          mode: "draft",
          context: { summary: "a fictional decline", medium: "email" },
        },
      },
    });
    expect(await trips_for(key, "tools/call", save(1))).toBe(TRIPS.save);
    const again = save(2);
    expect(await trips_for(key, "tools/call", again)).toBe(TRIPS.save);
    // A replay never reaches the gate, so its notice claim runs (a
    // transaction of the timeouts and the claim).
    expect(await trips_for(key, "tools/call", again)).toBe(5 + 4);
    // A report with examples: access, the trial gate, the candidates, then
    // the chosen words, and the usage append alongside. It writes nothing.
    expect(await trips_for(key, "tools/call", report)).toBe(TRIPS.report);
  } finally {
    await local.dispose();
  }
}, 30000);

test("an admitted call appends its usage alongside its work without a blocking lock, and its reply waits for the row at most 250 ms", async () => {
  const local = await localStore();
  let release = () => {};
  try {
    await appSchema(local.pg);
    const { miltonUserId } = await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "usage",
    });
    const fixture = await tokenFixture(local.pg);
    const token = await fixture.token("usage");
    // Every statement a request's own work runs; usage appends can be held
    // before they are sent.
    const dialect = new PgDialect();
    const during: string[] = [];
    let hold: Promise<void> | undefined;
    const watched = (session: StoreSession): StoreSession => ({
      async query<Row extends Record<string, unknown>>(statement: SQL) {
        const text = dialect.sqlToQuery(statement).sql;
        if (/usage_calls/.test(text)) await hold;
        else during.push(text);
        return session.query<Row>(statement);
      },
    });
    const db: StoreDatabase = {
      ...watched(local.db),
      transaction: (work) => local.db.transaction((tx) => work(watched(tx))),
      withConnection: (work) => work(db),
    };
    const handler = createMiltonHandler(
      { storeDatabase: db, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    const call = async (name: string, args: unknown) => {
      during.length = 0;
      const started = performance.now();
      const body = await (
        await handler(
          new Request(resource, {
            method: "POST",
            headers: {
              Host: "localhost:3001",
              Authorization: "Bearer " + token,
              Accept: "application/json, text/event-stream",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
        )
      ).text();
      const result = JSON.parse(
        body.startsWith("{") ? body : body.split("data: ").at(-1)!,
      ).result;
      return {
        ms: performance.now() - started,
        statements: [...during],
        value: JSON.parse(result.content[0].text),
      };
    };
    const rows = async () =>
      (
        await local.pg.query<{ tool: string }>(
          "SELECT tool FROM usage_calls WHERE user_id=$1 ORDER BY at",
          [miltonUserId],
        )
      ).rows.map((r) => r.tool);
    // The row commits before the reply: no draining needed.
    const cover = await call("get_report", { intent: goodIntent });
    expect(cover.value.memos).toBeNumber();
    expect(await rows()).toEqual(["get_report"]);
    // A read takes no row lock.
    expect(
      cover.statements.filter((s) => /FOR (NO KEY )?UPDATE/i.test(s)),
    ).toEqual([]);
    const save = await call("create_memo", {
      request_id: crypto.randomUUID(),
      memo: {
        final: "Keep fictional dates exact.",
        context: { summary: "a fictional note", medium: "email" },
      },
    });
    expect(save.value.status).toBe("saved");
    expect(await rows()).toEqual(["get_report", "create_memo"]);
    // A save's one lock is its own account lock, FOR NO KEY UPDATE, which a
    // usage row's foreign-key check does not wait on.
    expect(
      save.statements.filter((s) => /FOR (NO KEY )?UPDATE/i.test(s)),
    ).toEqual([expect.stringContaining("FOR NO KEY UPDATE")]);
    // A stalled append delays the reply by the bound, never more.
    hold = new Promise<void>((resolve) => (release = resolve));
    const stalled = await call("get_report", { intent: goodIntent });
    expect(stalled.value.memos).toBeNumber();
    expect(stalled.ms).toBeGreaterThanOrEqual(240);
    expect(stalled.ms).toBeLessThan(2000);
    expect(await rows()).toHaveLength(2);
    release();
    await backgroundSettled();
    expect(await rows()).toHaveLength(3);
  } finally {
    release();
    await backgroundSettled();
    await local.dispose();
  }
}, 30000);

test("in one JSON-RPC batch, only the admitted call records usage", async () => {
  const local = await localStore();
  let client: Client | undefined;
  try {
    await appSchema(local.pg);
    const { miltonUserId } = await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "batched",
    });
    const auth = await lookupFixtureAssistant(local.env, {
      provider: issuer,
      subject: "batched",
    });
    const store = await storeForCurrentRequest(local.env, auth, {
      issuer: "fixture",
      clientId: "batched-client",
    });
    // One server, so one store, serving both calls at once.
    const server = createMiltonServer(store, () => {});
    client = new Client({ name: "fixture", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const [admitted, refused] = await Promise.all([
      client.callTool({
        name: "get_report",
        arguments: { intent: goodIntent },
      }),
      client.callTool({
        name: "get_report",
        arguments: {
          report_id: "email",
          intent: { situation: "confirming what is on file", kind_id: "none" },
        },
      }),
    ]);
    expect(admitted.isError).toBeFalsy();
    expect(refused.isError).toBe(true);
    await backgroundSettled();
    expect(
      (
        await local.pg.query("SELECT tool FROM usage_calls WHERE user_id=$1", [
          miltonUserId,
        ])
      ).rows,
    ).toEqual([{ tool: "get_report" }]);
  } finally {
    await client?.close();
    await backgroundSettled();
    await local.dispose();
  }
}, 30000);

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

test("a missing store_config row fails closed on get_report, non-replayed create_memo, and new-account admission with configuration and no writes", async () => {
  const local = await localStore();
  try {
    await appSchema(local.pg);
    const { miltonUserId } = await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "missing-config",
    });
    // Compile-time check: unguarded VerifiedStoreAuth cannot satisfy AssistantAuth.
    const rejectUnguarded = (auth: VerifiedStoreAuth) => {
      // @ts-expect-error AssistantAuth requires the guarded assistant brand.
      const branded: AssistantAuth = auth;
      // @ts-expect-error tenantStore requires AssistantAuth, not VerifiedStoreAuth.
      tenantStore({ ...local.env, appOrigin: origin }, auth);
      return branded;
    };
    void rejectUnguarded;
    const fixture = await tokenFixture(local.pg);
    const token = await fixture.token("missing-config");
    const handler = createMiltonHandler(
      { ...local.env, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    const call = async (name: string, args: unknown) => {
      const reply = await handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + token,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      const body = await reply.text();
      const result = JSON.parse(
        body.startsWith("{") ? body : body.split("data: ").at(-1)!,
      ).result;
      return {
        isError: Boolean(result.isError),
        payload: JSON.parse(result.content[0].text),
      };
    };
    const used = async () => {
      await backgroundSettled();
      return (
        await local.db.query<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM usage_calls WHERE user_id=${miltonUserId}`,
        )
      )[0]!.n;
    };
    await local.db.query(sql`DELETE FROM store_config WHERE singleton=1`);
    const report = await call("get_report", { intent: goodIntent });
    expect(report.isError).toBe(true);
    expect(report.payload).toMatchObject({
      error: "configuration",
      code: "configuration",
    });
    const saveArgs = {
      request_id: crypto.randomUUID(),
      memo: {
        final: "Fictional reply refusing while config is missing.",
        context: { summary: "fictional note", medium: "email" },
      },
    };
    const save = await call("create_memo", saveArgs);
    expect(save.isError).toBe(true);
    expect(save.payload).toMatchObject({
      error: "configuration",
      code: "configuration",
    });
    expect(await used()).toBe(0);
    expect(
      (
        await local.db.query<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM memos WHERE user_id=${miltonUserId}`,
        )
      )[0]!.n,
    ).toBe(0);
    // New-account admission also fails closed and rolls back without creating a user.
    const usersBefore = (
      await local.db.query<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM users`,
      )
    )[0]!.n;
    await expect(
      resolveIdentityAccount(local.env, {
        provider: issuer,
        subject: "missing-config-fresh",
      }),
    ).rejects.toMatchObject({ code: "configuration" });
    expect(
      (
        await local.db.query<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM users`,
        )
      )[0]!.n,
    ).toBe(usersBefore);
    // Restoring the singleton row resumes both tools.
    await local.db.query(sql`INSERT INTO store_config(singleton) VALUES(1)`);
    const restoredReport = await call("get_report", { intent: goodIntent });
    expect(restoredReport.isError).toBe(false);
    const restoredSave = await call("create_memo", saveArgs);
    expect(restoredSave.isError).toBe(false);
    expect(restoredSave.payload.status).toBe("saved");
    expect(await used()).toBe(2);
  } finally {
    await local.dispose();
  }
}, 30000);

test("refused tool calls record no usage; each admitted call records one row", async () => {
  const local = await localStore();
  try {
    await appSchema(local.pg);
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    const { miltonUserId } = await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "lapsed",
    });
    const fixture = await tokenFixture(local.pg);
    const token = await fixture.token("lapsed");
    const handler = createMiltonHandler(
      { ...local.env, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    const call = async (name: string, args: unknown) => {
      const reply = await handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + token,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      // The first call carries tools/list_changed, so it streams.
      const body = await reply.text();
      const result = JSON.parse(
        body.startsWith("{") ? body : body.split("data: ").at(-1)!,
      ).result;
      try {
        return JSON.parse(result.content[0].text);
      } catch {
        return { isError: result.isError };
      }
    };
    const used = async () => {
      await backgroundSettled();
      return (
        await local.db.query<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM usage_calls WHERE user_id=${miltonUserId}`,
        )
      )[0]!.n;
    };
    expect((await call("get_report", { intent: goodIntent })).memos).toBe(0);
    expect(await used()).toBe(1);
    const save = {
      request_id: crypto.randomUUID(),
      memo: {
        final: "Keep fictional dates exact.",
        context: { summary: "a fictional note", medium: "email" },
      },
    };
    const badKind = {
      intent: {
        situation: "confirming what is on file",
        medium: "email",
        audience: "a client",
        purpose: "check",
        kind_id: "none",
      },
    };
    // The billing gate, for reads and saves.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled' WHERE user_id=${miltonUserId}`,
    );
    // Every error result carries its code and its own next step.
    const refused = (
      value: {
        error?: unknown;
        code?: unknown;
        next?: Record<string, unknown>;
      },
      error: string,
      action: string,
    ) =>
      expect({
        error: value.error,
        code: value.code,
        action: value.next?.action,
        text: typeof value.next?.text,
      }).toEqual({ error, code: error, action, text: "string" });
    const lapsed = await call("get_report", { intent: goodIntent });
    refused(lapsed, "subscription_required", "tell_user");
    expect(lapsed.next.text).toContain("don't retry");
    refused(
      await call("create_memo", save),
      "subscription_required",
      "tell_user",
    );
    // Input is validated before the gate: an unknown kind stays invalid_kind.
    refused(await call("get_report", badKind), "invalid_kind", "reread");
    expect(await used()).toBe(1);
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='active' WHERE user_id=${miltonUserId}`,
    );
    // Input refusals: the SDK's schema check (its wording in message), the
    // retired tool, a get_report without intent and an unknown kind.
    const unexpected = await call("get_report", {
      intent: goodIntent,
      event: "start",
    });
    refused(unexpected, "invalid_arguments", "fix_input");
    expect(unexpected.message).toContain('"event"');
    refused(await call("get_cover_sheet", {}), "tool_replaced", "reread");
    refused(
      await call("get_report", { report_id: "email" }),
      "invalid_input",
      "fix_input",
    );
    refused(await call("get_report", badKind), "invalid_kind", "reread");
    expect(await used()).toBe(1);
    // A save that ran is recorded, whether it saved or found its words on
    // file.
    const filed = await call("create_memo", save);
    expect(filed.status).toBe("saved");
    expect(filed).not.toHaveProperty("next");
    expect(await used()).toBe(2);
    expect(
      await call("create_memo", { ...save, request_id: crypto.randomUUID() }),
    ).toMatchObject({ status: "unchanged" });
    expect(await used()).toBe(3);
    // Replaying a recorded save records nothing.
    expect((await call("create_memo", save)).status).toBe("saved");
    expect(await used()).toBe(3);
    // A refusal decided under the lock is recorded and carries its next.
    const forgetNothing = await call("create_memo", {
      request_id: crypto.randomUUID(),
      forget_memos: ["no-such-memo"],
    });
    refused(forgetNothing, "invalid_memo", "reread");
    expect(await used()).toBe(4);
    // A body that is not UTF-8 is not JSON: it gets the answer a body that is
    // not JSON gets, before any tool runs, and nothing is stored. A leading
    // byte order mark is dropped as before, and a valid character saves byte
    // for byte, even split across chunks.
    const text = new TextEncoder();
    const post = (body: BodyInit) =>
      handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + token,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body,
        }),
      );
    const saveBytes = (inner: number[], tail: number[] = []) =>
      new Uint8Array([
        ...text.encode(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "create_memo",
              arguments: {
                request_id: crypto.randomUUID(),
                memo: {
                  context: { summary: "a fictional note", medium: "email" },
                  final: "Sign as Sam ",
                },
              },
            },
          }).replace(/"\}\}\}\}$/, ""),
        ),
        ...inner,
        ...text.encode('"}}}}'),
        ...tail,
      ]);
    const notJson = await post(text.encode("{not json"));
    const parseError = await notJson.text();
    expect([notJson.status, JSON.parse(parseError).error.code]).toEqual([
      400, -32700,
    ]);
    for (const body of [
      saveBytes([0xff, 0xfe]), // an invalid lead byte
      saveBytes([0xc0, 0x80]), // an overlong NUL
      saveBytes([0xed, 0xa0, 0x80]), // an encoded surrogate
      saveBytes([0xe2, 0x82]), // a truncated sequence inside the final
      saveBytes([0x41], [0xf0, 0x9f, 0x98]), // one ending the body
    ]) {
      const reply = await post(body);
      expect([reply.status, await reply.text()]).toEqual([400, parseError]);
    }
    expect(await used()).toBe(4);
    const valid = saveBytes([0xf0, 0x9f, 0x98, 0x80]);
    const split = valid.indexOf(0xf0) + 2;
    for (const body of [
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(valid.slice(0, split));
          c.enqueue(valid.slice(split));
          c.close();
        },
      }),
      new Uint8Array([0xef, 0xbb, 0xbf, ...saveBytes([0x42])]),
    ])
      expect(await (await post(body)).text()).toContain(
        '\\"status\\":\\"saved',
      );
    expect(
      (
        await local.db.query<{ final: string }>(
          sql`SELECT final FROM memos WHERE user_id=${miltonUserId} AND final LIKE 'Sign as Sam%' ORDER BY created_at`,
        )
      ).map((row) => Buffer.from(row.final).toString("hex")),
    ).toEqual([
      Buffer.from("Sign as Sam \u{1F600}").toString("hex"),
      Buffer.from("Sign as Sam B").toString("hex"),
    ]);
  } finally {
    await local.dispose();
  }
}, 30000);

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

test("connection keys get exactly their scope's tools; revoked, expired, malformed and closed-account keys get the invalid-token 401; OAuth is unchanged", async () => {
  const local = await localStore();
  const clients: Client[] = [];
  try {
    await appSchema(local.pg);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "keyed",
    });
    const auth = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "keyed",
    });
    // Unit stand-in for native 007; the real function runs in the PG18 rehearsal.
    await local.pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
      CREATE FUNCTION milton_guard.connection_key_status(text,text,text) RETURNS boolean
        LANGUAGE sql AS $$ SELECT ($1,$2,$3)=('keyed','f:1','f:2') $$`);
    const keys = connectionKeysForAccount(local.env, auth, {
      issuer,
      subject: "keyed",
      incarnation: "f:1",
      generation: "f:2",
    });
    const reader = await keys.create({
      name: "Reader",
      scope: "read",
      expiry: 90,
    });
    const writer = await keys.create({
      name: "Writer",
      scope: "read_write",
      expiry: null,
    });
    const fixture = await tokenFixture(local.pg);
    const logs: ToolCall[] = [];
    const handler = createMiltonHandler(
      { ...local.env, issuer, resource, appOrigin: origin },
      fixture.verify,
      (call) => logs.push(call),
    );
    const connect = async (key: string) => {
      const client = new Client({ name: "key-fixture", version: "0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(resource), {
          requestInit: {
            headers: { Authorization: "Bearer " + key, Host: "localhost:3001" },
          },
          fetch: (input, init) => handler(new Request(input, init)),
        }),
      );
      return client;
    };
    const read = await connect(reader.key);
    expect(read.getInstructions()).toBe(readOnlyInstructions);
    expect((await read.listTools()).tools.map((t) => t.name)).toEqual([
      "get_report",
    ]);
    await read.callTool({
      name: "get_report",
      arguments: { intent: goodIntent },
    });
    const write = await connect(writer.key);
    expect(write.getInstructions()).toBe(storeInstructions);
    expect((await write.listTools()).tools).toHaveLength(2);
    const save = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_memo",
        arguments: {
          request_id: crypto.randomUUID(),
          memo: {
            final: "Keep fictional notes short.",
            context: { summary: "a fictional note", medium: "email" },
          },
        },
      },
    };
    // Each request from its own source, so the per-source limit stays out of
    // the way of these validity checks.
    let sources = 0;
    const post = (authorization: string | null, body: unknown) =>
      handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            ...(authorization ? { Authorization: authorization } : {}),
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "X-Forwarded-For": `198.51.100.${++sources}, 203.0.113.1`,
          },
          body: JSON.stringify(body),
        }),
      );
    // A direct save with a read key is refused before the tools run.
    const refusedSave = await post("Bearer " + reader.key, save);
    expect(refusedSave.status).toBe(403);
    expect(refusedSave.headers.get("WWW-Authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="milton:read milton:write", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect((await refusedSave.json()).error).toBe("insufficient_scope");
    expect(await (await post("Bearer " + writer.key, save)).text()).toContain(
      '\\"status\\":\\"saved\\"',
    );
    const actors = await local.db.query<{ actor: string }>(
      sql`SELECT client_json AS actor FROM memos`,
    );
    expect(actors.map((row) => JSON.parse(row.actor))).toEqual([
      { issuer: "connection_key", client_id: writer.record.id },
    ]);
    // Logs name the key by its public id only.
    expect(logs.some((call) => call.connection_key === writer.record.id)).toBe(
      true,
    );
    // The read key's refused save is logged with its id, as its read was.
    expect(
      logs
        .filter((call) => call.connection_key === reader.record.id)
        .map((call) => call.tool),
    ).toEqual(["get_report", "create_memo"]);
    expect(JSON.stringify(logs)).not.toContain(writer.key.slice(26));
    expect(JSON.stringify(logs)).not.toContain(reader.key.slice(26));
    // Every refusal answers exactly as an invalid OAuth token does.
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    const shape = async (response: Response) => ({
      status: response.status,
      challenge: response.headers.get("WWW-Authenticate"),
      // Text, so an accepted key's event stream fails as a 200, not a parse.
      body: await response.text(),
    });
    const invalid = await shape(await post("Bearer not.a.token", list));
    expect(invalid.status).toBe(401);
    expect(invalid.challenge).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="milton:read milton:write", error="invalid_token"`,
    );
    const expired = await keys.create({
      name: "Short",
      scope: "read",
      expiry: 30,
    });
    await local.pg.query(
      "UPDATE connection_keys SET created_at=now()-interval '31 days',expires_at=now()-interval '1 minute' WHERE id=$1",
      [expired.record.id],
    );
    const revoked = await keys.create({
      name: "Gone",
      scope: "read",
      expiry: 30,
    });
    await keys.revoke(revoked.record.id);
    // A key whose native binding moved on (a recovery or security change).
    const stopped = await keys.create({
      name: "Stopped",
      scope: "read",
      expiry: 30,
    });
    await local.pg.query(
      "UPDATE connection_keys SET generation='f:0' WHERE id=$1",
      [stopped.record.id],
    );
    for (const authorization of [
      "Bearer " + expired.key,
      "Bearer " + revoked.key,
      "Bearer " + stopped.key,
      "Bearer " + reader.key.slice(0, -1),
      "Bearer " + reader.key + "A",
      "Bearer mk_",
      "Bearer mk_" + "A".repeat(22) + "_" + "A".repeat(43),
    ])
      expect([
        authorization,
        await shape(await post(authorization, list)),
      ]).toEqual([authorization, invalid]);
    await local.pg.query("UPDATE users SET status='deleting' WHERE id=$1", [
      auth.userId,
    ]);
    expect(await shape(await post("Bearer " + writer.key, list))).toEqual(
      invalid,
    );
    await local.pg.query("UPDATE users SET status='active' WHERE id=$1", [
      auth.userId,
    ]);
    expect((await post("Bearer " + writer.key, list)).status).toBe(200);
    // OAuth beside keys: same tools by scope, same challenge without a token.
    expect(
      (await post("Bearer " + (await fixture.token("keyed")), list)).status,
    ).toBe(200);
    const anonymous = await post(null, list);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="milton:read milton:write"`,
    );
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await local.dispose();
  }
}, 30000);

test("key lookups are bounded before database access: 8 at once, then a quick 503", async () => {
  const local = await localStore();
  let queries = 0;
  let hold: Promise<void> | undefined;
  try {
    await appSchema(local.pg);
    await local.pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
      CREATE FUNCTION milton_guard.connection_key_status(text,text,text) RETURNS boolean
        LANGUAGE sql AS $$ SELECT ($1,$2,$3)=('bounded','f:1','f:2') $$`);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "bounded",
    });
    const real = await connectionKeysForAccount(
      local.env,
      await lookupIdentityAccount(local.env, {
        provider: issuer,
        subject: "bounded",
      }),
      { issuer, subject: "bounded", incarnation: "f:1", generation: "f:2" },
    ).create({ name: "Real", scope: "read", expiry: 30 });
    const db = new Proxy(local.db, {
      get(target, key) {
        if (key === "query")
          return async (statement: SQL) => {
            queries++;
            await hold;
            return target.query(statement);
          };
        return Reflect.get(target, key);
      },
    });
    const fixture = await tokenFixture(local.pg);
    const handler = createMiltonHandler(
      { storeDatabase: db, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    // Each request from its own source, so only the aggregate cap applies.
    let sources = 0;
    const post = (key: string) =>
      handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + key,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "X-Forwarded-For": `198.51.100.${++sources}, 203.0.113.1`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    const invented = (n: number) =>
      `mk_${randomBytes(16).toString("base64url")}_${"A".repeat(42)}${"AQgw"[n % 4]}`;
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const held = Array.from({ length: 8 }, (_, n) => post(invented(n)));
    while (queries < 8) await new Promise((r) => setTimeout(r, 5));
    const busy = await post(invented(8));
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("1");
    expect((await busy.json()).error).toBe("server_busy");
    expect(queries).toBe(8);
    release();
    hold = undefined;
    for (const reply of await Promise.all(held)) expect(reply.status).toBe(401);
    // The slots are free again: the real key works.
    expect((await post(real.key)).status).toBe(200);
  } finally {
    await local.dispose();
  }
}, 30000);

test("key attempts are limited per load-balancer client before database access: one source's invented keys get 429, another source's real key still works, a forged first X-Forwarded-For entry changes nothing, and stalled lookups hold at most 3 per source across refills", async () => {
  const local = await localStore();
  let queries = 0,
    hold: Promise<void> | undefined,
    stalled = 0,
    peak = 0;
  try {
    await appSchema(local.pg);
    await local.pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
      CREATE FUNCTION milton_guard.connection_key_status(text,text,text) RETURNS boolean
        LANGUAGE sql AS $$ SELECT ($1,$2,$3)=('sourced','s:1','s:2') $$`);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "sourced",
    });
    const real = await connectionKeysForAccount(
      local.env,
      await lookupIdentityAccount(local.env, {
        provider: issuer,
        subject: "sourced",
      }),
      { issuer, subject: "sourced", incarnation: "s:1", generation: "s:2" },
    ).create({ name: "Real", scope: "read", expiry: 30 });
    const db = new Proxy(local.db, {
      get(target, key) {
        if (key === "query")
          return async (statement: SQL) => {
            queries++;
            if (hold) {
              peak = Math.max(peak, ++stalled);
              await hold;
              stalled--;
            }
            return target.query(statement);
          };
        return Reflect.get(target, key);
      },
    });
    const fixture = await tokenFixture(local.pg);
    const handler = createMiltonHandler(
      { storeDatabase: db, issuer, resource, appOrigin: origin },
      fixture.verify,
      () => {},
    );
    // Google's load balancer appends "<client>, <load balancer>"; anything
    // earlier came from the client.
    const post = (key: string, forwardedFor: string) =>
      handler(
        new Request(resource, {
          method: "POST",
          headers: {
            Host: "localhost:3001",
            Authorization: "Bearer " + key,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "X-Forwarded-For": forwardedFor,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    const invented = () =>
      `mk_${randomBytes(16).toString("base64url")}_${"A".repeat(43)}`;
    const a = "198.51.100.7, 203.0.113.1";
    const b = "198.51.100.8, 203.0.113.1";
    let refused = 0;
    for (let n = 0; n < 12; n++) {
      const reply = await post(invented(), a);
      if (reply.status === 429) {
        refused++;
        expect(Number(reply.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect((await reply.json()).error).toBe("rate_limited");
      } else expect(reply.status).toBe(401);
    }
    expect(refused).toBeGreaterThan(0);
    // Refusals touch neither the database nor a lookup slot, and a forged
    // leading entry does not make source A someone else.
    const before = queries;
    for (const forged of ["192.0.2.1", "192.0.2.2, 192.0.2.3", "unknown"])
      expect((await post(invented(), `${forged}, ${a}`)).status).toBe(429);
    expect(queries).toBe(before);
    // Sources are keyed by forwardedClient (tested with it): IPv4 as is,
    // IPv6 by /64, and no well-formed pair as one shared "unknown".
    const source = (forwardedFor?: string) =>
      keyAttemptSource(
        new Request(resource, {
          headers: forwardedFor ? { "X-Forwarded-For": forwardedFor } : {},
        }),
      );
    expect(source(a)).toBe("198.51.100.7");
    expect(source("2001:db8:1:2::5, 203.0.113.1")).toBe("2001:db8:1:2::/64");
    expect(source()).toBe("unknown");
    // Source B's real key keeps working, past the burst and the per-minute rate.
    for (let n = 0; n < 15; n++)
      expect((await post(real.key, b)).status).toBe(200);
    // Source C's lookups stall (as up to the 20-second statement timeout).
    // However far its bucket refills, it holds at most 3 lookups at once; the
    // rest get 429 without the database, and B's real key still gets a slot.
    const c = "198.51.100.9, 203.0.113.1";
    const start = Date.now();
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const held = Array.from({ length: 3 }, () => post(invented(), c));
    while (stalled < 3) await new Promise((r) => setTimeout(r, 5));
    const stalledQueries = queries;
    for (const seconds of [0, 6, 12, 18, 60]) {
      setSystemTime(new Date(start + seconds * 1000));
      const reply = await Promise.race([
        post(invented(), c),
        new Promise<"stalled">((r) => setTimeout(r, 1000, "stalled")),
      ]);
      expect(reply === "stalled" ? reply : reply.status).toBe(429);
      if (reply !== "stalled")
        expect(Number(reply.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    expect(peak).toBe(3);
    expect(queries).toBe(stalledQueries);
    hold = undefined;
    expect((await post(real.key, b)).status).toBe(200);
    expect(stalled).toBe(3);
    release();
    for (const reply of await Promise.all(held)) expect(reply.status).toBe(401);
  } finally {
    setSystemTime();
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

test("tool dispatch logs bounded final outcomes, invalid arguments, and unknown tools exactly once", async () => {
  const calls: unknown[] = [];
  const server = createMiltonServer(stubStore(), (call) => calls.push(call));
  const client = new Client({ name: "claimed-client", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await client.callTool({
      name: "get_report",
      arguments: { intent: goodIntent },
    });
    const invalid = await client.callTool({
      name: "create_memo",
      arguments: { text: 1 },
    });
    expect(invalid.isError).toBe(true);
    await client
      .callTool({ name: "unknown-tool", arguments: { private: "not logged" } })
      .catch(() => {});
    expect(calls).toEqual([
      {
        tool: "get_report",
        outcome: "read",
        elapsed_ms: expect.any(Number),
      },
      {
        tool: "create_memo",
        outcome: "refused",
        error_code: "invalid_arguments",
        elapsed_ms: expect.any(Number),
      },
      {
        tool: "unknown",
        outcome: "refused",
        error_code: "unknown_tool",
        elapsed_ms: expect.any(Number),
      },
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("final outcomes include early refusal/read failure and a logging failure cannot reverse a save", async () => {
  const { StoreError } = await import("../src/store");
  const local = await localStore(),
    events: import("../src/mcp").ToolCall[] = [];
  let server: ReturnType<typeof createMiltonServer> | undefined,
    client: Client | undefined;
  try {
    await appSchema(local.pg);
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "outcome-fixture",
    });
    const auth = await lookupFixtureAssistant(local.env, {
      provider: issuer,
      subject: "outcome-fixture",
    });
    const store = await storeForCurrentRequest(local.env, auth, {
      issuer: "fixture",
      clientId: "private-client-must-not-appear",
    });
    let refuse = true,
      failRead = false,
      throwLog = false;
    const originalRead = store.readReport.bind(store);
    store.readReport = async (intent) => {
      if (refuse)
        throw new StoreError(
          "account_unavailable",
          "Fictional private error prose.",
          403,
        );
      if (failRead)
        throw new StoreError(
          "store_unavailable",
          "Fictional private error prose.",
        );
      return originalRead(intent);
    };
    const memo = {
      request_id: crypto.randomUUID(),
      memo: {
        final: "A fictional final.",
        context: { summary: "a fictional note", medium: "chat" },
      },
    };
    server = createMiltonServer(store, (event) => {
      events.push(event);
      if (throwLog) throw new Error("Fictional logger failure");
    });
    client = new Client({ name: "fixture", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    expect(
      (
        await client.callTool({
          name: "get_report",
          arguments: { intent: goodIntent },
        })
      ).isError,
    ).toBe(true);
    refuse = false;
    failRead = true;
    expect(
      (
        await client.callTool({
          name: "get_report",
          arguments: { intent: goodIntent },
        })
      ).isError,
    ).toBe(true);
    failRead = false;
    const saved = await client.callTool({
      name: "create_memo",
      arguments: memo,
    });
    const data = JSON.parse((saved.content as { text: string }[])[0]!.text);
    expect(data.status).toBe("saved");
    throwLog = true;
    const unchanged = await client.callTool({
      name: "create_memo",
      arguments: { ...memo, request_id: crypto.randomUUID() },
    });
    expect(
      JSON.parse((unchanged.content as { text: string }[])[0]!.text).status,
    ).toBe("unchanged");
    expect(
      events.map((e) => [e.tool, e.outcome, e.error_code ?? null]),
    ).toEqual([
      ["get_report", "refused", "account_unavailable"],
      ["get_report", "failed", "store_unavailable"],
      ["create_memo", "saved", null],
      ["create_memo", "unchanged", null],
    ]);
    expect(JSON.stringify(events)).not.toContain("private-client");
    expect(JSON.stringify(events)).not.toContain("Fictional");
    expect(events).toHaveLength(4);
    const fixture = await tokenFixture(local.pg);
    const early: import("../src/mcp").ToolCall[] = [];
    const broken = {
      ...local.db,
      async query<Row extends Record<string, unknown>>(
        _q: SQL,
      ): Promise<Row[]> {
        throw new Error("Fictional early database failure");
      },
    };
    const handler = createMiltonHandler(
      {
        ...local.env,
        storeDatabase: broken,
        issuer,
        resource,
        appOrigin: origin,
      },
      fixture.verify,
      (event) => early.push(event),
    );
    const response = await handler(
      new Request(resource, {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          Authorization: `Bearer ${await fixture.token("outcome-fixture")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_report",
            arguments: { task: "Fictional private task." },
          },
        }),
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: "auth_unavailable",
      next: { action: "retry" },
    });
    expect(early).toHaveLength(1);
    expect(early[0]).toMatchObject({
      tool: "get_report",
      outcome: "failed",
      error_code: "auth_unavailable",
    });
    expect(JSON.stringify(early)).not.toContain("Fictional");
  } finally {
    await client?.close();
    await server?.close();
    await local.dispose();
  }
});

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

test("overlapping calls on one TenantStore keep each call's trial gate status isolated", async () => {
  const local = await localStore();
  const dialect = new PgDialect();
  const releases: Array<() => void> = [];
  try {
    await appSchema(local.pg);
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    const identity = { provider: issuer, subject: "overlap-notice-fixture" };
    await resolveIdentityAccount(local.env, identity);
    const auth = await lookupFixtureAssistant(local.env, identity);
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing', trial_end=clock_timestamp()+interval '30 days' WHERE user_id=${auth.userId}`,
    );

    let claimQueries = 0;
    const pauses: Array<{ reached: () => void; release: Promise<void> }> = [];
    const armReportPause = () => {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((r) => (reached = r));
      const releasePromise = new Promise<void>((r) => (release = r));
      releases.push(release);
      pauses.push({ reached, release: releasePromise });
      return { reached: reachedPromise, release };
    };
    const watch = (session: StoreSession): StoreSession => ({
      async query<Row extends Record<string, unknown>>(statement: SQL) {
        const text = dialect.sqlToQuery(statement).sql;
        if (/UPDATE trial_accounts\b/.test(text)) claimQueries++;
        if (/FROM memo_kinds\b/.test(text) && pauses.length) {
          const next = pauses.shift()!;
          next.reached();
          await next.release;
        }
        return session.query<Row>(statement);
      },
    });
    const db: StoreDatabase = {
      ...watch(local.db),
      transaction: (work) => local.db.transaction((tx) => work(watch(tx))),
      withConnection: (work) => work(db),
    };

    const store = tenantStore({ storeDatabase: db, appOrigin: origin }, auth, {
      issuer,
      clientId: "overlap-client",
    });
    const seenGated: Array<TrialStatus | undefined> = [];
    const tools = mcpTools.createStoreMemoTools({
      ...store,
      trialNotice: (gated) => {
        seenGated.push(gated);
        return store.trialNotice!(gated);
      },
    });

    // Seed one saved memo so resending it replays without reaching the trial gate.
    const savedInput = memoSave();
    const initial = read(await tools.create_memo(savedInput));
    expect(initial.status).toBe("saved");
    expect(initial.notice).toBeUndefined();
    expect(seenGated).toHaveLength(1);
    expect(seenGated[0]?.reminder_stage).toBe(0);

    // 1. Start a get_report call gated at reminder_stage 0 and pause it after
    // its gate, before it calls trialNotice.
    seenGated.length = 0;
    const gatedZero = armReportPause();
    const reportPending = tools.get_report({ intent: vendorIntent });
    await gatedZero.reached;

    // A trial reminder becomes due while the gated call is still in flight.
    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    claimQueries = 0;

    // Overlapping replayed save skips the gate (call.gated is undefined) and
    // must still claim and return the due notice — never suppressed by the
    // in-flight reminder_stage 0 call.
    const replayed = read(await tools.create_memo(savedInput));
    expect(replayed.status).toBe("saved");
    expect(replayed.replayed).toEqual(expect.any(String));
    expect(replayed.notice?.code).toBe("trial_ending_7_days");
    expect(claimQueries).toBe(1);
    expect(seenGated).toEqual([undefined]);

    // Reset notice_stage so a claim would succeed if attempted, then release
    // the gated reminder_stage 0 call: the completed replay must not have
    // cleared its reminder_stage 0 or caused it to claim a notice.
    await local.db.query(
      sql`UPDATE trial_accounts SET notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    claimQueries = 0;
    seenGated.length = 0;
    gatedZero.release();
    const report = read(await reportPending);
    expect(report.notice).toBeUndefined();
    expect(claimQueries).toBe(0);
    expect(seenGated).toHaveLength(1);
    expect(seenGated[0]?.reminder_stage).toBe(0);

    // 2. Reverse overlap: a call gated at reminder_stage 1 overlaps a call
    // gated at reminder_stage 0 on the same TenantStore; neither clobbers the
    // other's notice behavior.
    const gatedOne = armReportPause();
    const duePending = tools.get_report({ intent: vendorIntent });
    await gatedOne.reached;

    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '30 days' WHERE user_id=${auth.userId}`,
    );
    const laterZero = armReportPause();
    const quietPending = tools.get_report({ intent: vendorIntent });
    await laterZero.reached;

    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    claimQueries = 0;
    seenGated.length = 0;
    gatedOne.release();
    const dueReport = read(await duePending);
    expect(dueReport.notice?.code).toBe("trial_ending_7_days");
    expect(claimQueries).toBe(1);
    expect(seenGated).toHaveLength(1);
    expect(seenGated[0]?.reminder_stage).toBe(1);

    await local.db.query(
      sql`UPDATE trial_accounts SET notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    claimQueries = 0;
    seenGated.length = 0;
    laterZero.release();
    const quietReport = read(await quietPending);
    expect(quietReport.notice).toBeUndefined();
    expect(claimQueries).toBe(0);
    expect(seenGated).toHaveLength(1);
    expect(seenGated[0]?.reminder_stage).toBe(0);
  } finally {
    for (const release of releases) release();
    await local.dispose();
  }
});

test("sequential post-gate failure or conflict does not suppress trialNotice on a subsequent replayed save", async () => {
  const local = await localStore();
  const dialect = new PgDialect();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await appSchema(local.pg);
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    const identity = { provider: issuer, subject: "seq-fail-notice-fixture" };
    await resolveIdentityAccount(local.env, identity);
    const auth = await lookupFixtureAssistant(local.env, identity);
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing', trial_end=clock_timestamp()+interval '30 days' WHERE user_id=${auth.userId}`,
    );

    let failNextReportRead = false;
    const watch = (session: StoreSession): StoreSession => ({
      async query<Row extends Record<string, unknown>>(statement: SQL) {
        const text = dialect.sqlToQuery(statement).sql;
        if (failNextReportRead && /FROM memo_kinds\b/.test(text)) {
          failNextReportRead = false;
          throw new Error("simulated post-gate read error");
        }
        return session.query<Row>(statement);
      },
    });
    const db: StoreDatabase = {
      ...watch(local.db),
      transaction: (work) => local.db.transaction((tx) => work(watch(tx))),
      withConnection: (work) => work(db),
    };

    const store = tenantStore({ storeDatabase: db, appOrigin: origin }, auth, {
      issuer,
      clientId: "seq-fail-client",
    });
    const seenGated: Array<TrialStatus | undefined> = [];
    let forceNextSaveConflict = false;
    const tools = mcpTools.createStoreMemoTools({
      ...store,
      trialNotice: (gated) => {
        seenGated.push(gated);
        return store.trialNotice!(gated);
      },
      saveMemo: async (input, call) => {
        const outcome = await store.saveMemo(input, call);
        if (forceNextSaveConflict) {
          forceNextSaveConflict = false;
          return { ...outcome, status: "conflict" };
        }
        return outcome;
      },
    });

    // Seed one saved memo so resending it replays without reaching the gate.
    const savedInput = memoSave();
    expect(read(await tools.create_memo(savedInput)).status).toBe("saved");

    // 1. Real post-gate failed save (passes gate at reminder_stage 0, then
    // fails inside SAVEPOINT apply with invalid_kind so trialNotice is skipped).
    seenGated.length = 0;
    const failed = await tools.create_memo(
      memoSave({ kind_id: "missing-kind" }),
    );
    expect(failed.isError).toBe(true);
    expect(read(failed).status).toBe("failed");
    expect(seenGated).toEqual([]);

    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    const replayAfterFailed = read(await tools.create_memo(savedInput));
    expect(replayAfterFailed.status).toBe("saved");
    expect(replayAfterFailed.replayed).toEqual(expect.any(String));
    expect(replayAfterFailed.notice?.code).toBe("trial_ending_7_days");
    expect(seenGated).toEqual([undefined]);

    // 2. Post-gate conflict outcome (passes gate at reminder_stage 0, returns
    // status "conflict" so trialNotice is skipped).
    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '30 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    seenGated.length = 0;
    forceNextSaveConflict = true;
    const conflict = await tools.create_memo(
      memoSave({ kind_id: "missing-kind" }),
    );
    expect(conflict.isError).toBe(true);
    expect(read(conflict).status).toBe("conflict");
    expect(seenGated).toEqual([]);

    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    const replayAfterConflict = read(await tools.create_memo(savedInput));
    expect(replayAfterConflict.status).toBe("saved");
    expect(replayAfterConflict.replayed).toEqual(expect.any(String));
    expect(replayAfterConflict.notice?.code).toBe("trial_ending_7_days");
    expect(seenGated).toEqual([undefined]);

    // 3. Post-gate thrown error on get_report (passes gate at reminder_stage 0,
    // then throws before withNotice).
    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '30 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    seenGated.length = 0;
    failNextReportRead = true;
    const errored = await tools.get_report({ intent: vendorIntent });
    expect(errored.isError).toBe(true);
    expect(seenGated).toEqual([]);

    await local.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days', notice_stage=0 WHERE user_id=${auth.userId}`,
    );
    const replayAfterError = read(await tools.create_memo(savedInput));
    expect(replayAfterError.status).toBe("saved");
    expect(replayAfterError.replayed).toEqual(expect.any(String));
    expect(replayAfterError.notice?.code).toBe("trial_ending_7_days");
    expect(seenGated).toEqual([undefined]);
  } finally {
    logged.mockRestore();
    await local.dispose();
  }
});
