import { randomBytes } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import {
  storeInstructions,
  readOnlyInstructions,
  serverDescription,
  type ToolCall,
} from "../src/mcp";
import { createMiltonHandler, keyAttemptSource } from "../src/handler";
import { createAccessTokenVerifier } from "../src/token";
import {
  connectionKeysForAccount,
  lookupIdentityAccount,
  personStoreForCurrentRequest,
  resolveIdentityAccount,
  type VerifiedStoreAuth,
} from "../src/store";
import {
  lookupFixtureAssistant,
  memoSave,
  read,
  storeForCurrentRequest,
  vendorIntent,
} from "./store-fixtures";
import { localStore } from "./local-store";
import { appSchema } from "./auth-fixtures";
import type { StoreDatabase } from "../src/store/database";
import {
  goodIntent,
  issuer,
  origin,
  resource,
  tokenFixture,
} from "./mcp-fixtures";

// The three transcript tools, on every connection after the memo tools: read
// only, and the same answer for the same call (docs/voice.md).
const transcriptTools = (
  [
    ["list_transcripts", "List transcripts"],
    ["search_transcripts", "Search transcripts"],
    ["get_transcript", "Get transcript"],
  ] as const
).map(([name, title]) => ({
  name,
  title,
  annotations: {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}));

afterEach(() => {
  setSystemTime();
});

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
      ...transcriptTools,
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
      ...transcriptTools,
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
    expect((await writer.listTools()).tools).toHaveLength(5);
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
    // The same save inside a JSON-RPC batch, after a read, meets the same
    // refusal and challenge rather than the SDK's unknown-tool error.
    const batchedSave = await handler(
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
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "create_memo", arguments: {} },
          },
        ]),
      }),
    );
    expect(batchedSave.status).toBe(403);
    expect(batchedSave.headers.get("WWW-Authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="milton:read milton:write", ${metadata}`,
    );
    expect(await batchedSave.json()).toMatchObject({
      code: "insufficient_scope",
      required_permission: "read_write",
    });
    await local.pg.exec(
      `CREATE OR REPLACE FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fictional status outage'; END $$`,
    );
    expect((await request(readToken)).status).toBe(503);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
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
      ...transcriptTools.map((t) => t.name),
    ]);
    await read.callTool({
      name: "get_report",
      arguments: { intent: goodIntent },
    });
    const write = await connect(writer.key);
    expect(write.getInstructions()).toBe(storeInstructions);
    expect((await write.listTools()).tools).toHaveLength(5);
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
    // So is the same save as a one-element batch, and nothing is written.
    const refusedBatch = await post("Bearer " + reader.key, [save]);
    expect(refusedBatch.status).toBe(403);
    expect(refusedBatch.headers.get("WWW-Authenticate")).toBe(
      refusedSave.headers.get("WWW-Authenticate"),
    );
    expect(await refusedBatch.json()).toMatchObject({
      error: "insufficient_scope",
      required_permission: "read_write",
    });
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
    ).toEqual(["get_report", "create_memo", "create_memo"]);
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
