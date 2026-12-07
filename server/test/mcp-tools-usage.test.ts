import { sql, type SQL } from "drizzle-orm";
import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { PgDialect } from "drizzle-orm/pg-core";
import { z } from "zod";
import { stubStore } from "../scripts/check-mcp";
import { createMiltonServer, type ToolCall } from "../src/mcp";
import * as mcpTools from "../src/mcp-tools";
import { saveMemoInput } from "../src/mcp-tools";
import { StoreError } from "../src/store/errors";
import { createMiltonHandler } from "../src/handler";
import {
  connectionKeysForAccount,
  lookupIdentityAccount,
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
import {
  backgroundSettled,
  type StoreDatabase,
  type StoreSession,
} from "../src/store/database";
import {
  goodIntent,
  issuer,
  origin,
  resource,
  tokenFixture,
} from "./mcp-fixtures";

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
