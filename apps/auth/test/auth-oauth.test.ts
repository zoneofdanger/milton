import { describe, expect, spyOn, test } from "bun:test";
import type pg from "pg";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureConfig } from "./fixture-config.ts";

describe("OAuth profile refusals before database access", () => {
  // A pool that never connects: it records the rate-limit statement that
  // every admitted request makes first, and refuses it (or, with network,
  // admits the network gate and refuses the per-account bucket).
  const fixture = async ({ network = false } = {}) => {
    const { createProvider } = await import("../src/provider.ts");
    const queries: string[] = [];
    const pool = {
      on: () => pool,
      query: async (text: string) => {
        queries.push(text);
        if (!text.includes("milton_guard.take_rate"))
          throw new Error("fixture_database_refused");
        // The statement's verdicts: the gate, then the next bucket.
        return { rows: [{ allowed: network ? [true, false] : [false] }] };
      },
      connect: async () => {
        throw new Error("fixture_database_refused");
      },
    };
    const { handler } = createProvider(fixtureConfig(), {
      pool: pool as unknown as import("pg").Pool,
    });
    const post = (path: string, init: RequestInit = {}) =>
      handler(
        new Request("https://auth.meetmilton.com/api/auth" + path, {
          method: "POST",
          ...init,
        }),
        "127.0.0.1",
      );
    const json = (body: unknown) => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const form = (body: Record<string, string>, headers = {}) => ({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(body).toString(),
    });
    const refused = async (reply: Promise<Response>) => {
      const r = await reply;
      return [r.status, ((await r.json()) as { error: string }).error];
    };
    const get = (pathAndQuery: string) =>
      handler(
        new Request("https://auth.meetmilton.com/api/auth" + pathAndQuery),
        "127.0.0.1",
      );
    return { post, get, json, form, refused, queries };
  };
  const client = {
    redirect_uris: ["https://client.example/callback"],
    token_endpoint_auth_method: "none",
  };

  test("a body read that fails on Milton's side is its 503 with one line; the client's faults keep their refusals", async () => {
    const { post, refused, queries } = await fixture();
    const headers = {
      "content-type": "application/json",
      origin: "https://auth.meetmilton.com",
    };
    const stream = (error: Error) => ({
      headers,
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"email":'));
          c.error(error);
        },
      }),
      duplex: "half",
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      // The client's: a body broken off, bytes that are not UTF-8, JSON that
      // does not parse, a body past the limit.
      expect(
        await refused(
          post(
            "/sign-in/email",
            stream(Object.assign(new Error("aborted"), { code: "ECONNRESET" })),
          ),
        ),
      ).toEqual([400, "invalid_body"]);
      expect(
        await refused(
          post("/sign-in/email", {
            headers,
            body: new Uint8Array([0x7b, 0xff, 0x7d]),
          }),
        ),
      ).toEqual([400, "invalid_body"]);
      expect(
        await refused(
          post("/sign-in/email", {
            headers,
            body: '{"email":',
          }),
        ),
      ).toEqual([400, "invalid_body"]);
      expect(
        await refused(
          post("/sign-in/email", {
            headers,
            body: new ReadableStream<Uint8Array>({
              start(c) {
                for (let n = 0; n <= 16384; n += 4096)
                  c.enqueue(new Uint8Array(4096));
                c.close();
              },
            }),
            duplex: "half",
          } as RequestInit),
        ),
      ).toEqual([413, "request_too_large"]);
      expect(logged.mock.calls).toEqual([]);
      // Milton's own, or the runtime's, mid-read.
      const internal = [
        new RangeError("Array buffer allocation failed"),
        Object.assign(new Error("fixture internal assertion"), {
          code: "ERR_INTERNAL_ASSERTION",
        }),
        Object.assign(new Error("ENOMEM: not enough memory"), {
          code: "ENOMEM",
        }),
      ];
      for (const error of internal)
        expect([
          String(error),
          ...(await refused(
            post("/sign-in/email", stream(error) as RequestInit),
          )),
        ]).toEqual([String(error), 503, "retryable_dependency_failure"]);
      // One line each, with the class and a safe code only.
      expect(logged.mock.calls).toEqual([
        ["auth_request", { class: "Error", code: "UNCLASSIFIED" }],
        ["auth_request", { class: "Error", code: "ERR_INTERNAL_ASSERTION" }],
        ["auth_request", { class: "Error", code: "ENOMEM" }],
      ]);
      expect(queries).toHaveLength(0);
    } finally {
      logged.mockRestore();
    }
  });

  test("a social start's callback is measured for the provider's address, whatever email the body names", async () => {
    const { post, json, refused, queries } = await fixture();
    const { verificationLinkFits } = await import("../src/mail.ts");
    const origin = "https://auth.meetmilton.com";
    // Fits a short address's link, not the longest one a provider can name.
    const callbackURL = origin + "/security?" + "a".repeat(7000);
    expect(await verificationLinkFits(callbackURL, "a@b.co")).toBe(true);
    expect(await verificationLinkFits(callbackURL)).toBe(false);
    for (const path of ["/sign-in/social", "/link-social"]) {
      const request = json({
        provider: "google",
        email: "a@b.co",
        callbackURL,
      });
      expect([
        path,
        ...(await refused(
          post(path, { ...request, headers: { ...request.headers, origin } }),
        )),
      ]).toEqual([path, 400, "invalid_body"]);
    }
    expect(queries).toHaveLength(0);
  });

  test("registration is public only: an authorized registration is refused", async () => {
    const { post, json, refused, queries } = await fixture();
    expect(
      await refused(
        post("/oauth2/register", {
          ...json(client),
          headers: {
            "content-type": "application/json",
            authorization: "Bearer fictional-initial-access-token",
          },
        }),
      ),
    ).toEqual([403, "public_registration_only"]);
    expect(queries).toEqual([]);
  });

  test("DPoP, client assertions, request objects and JWT client auth are refused", async () => {
    const { post, json, form, refused, queries } = await fixture();
    for (const reply of [
      post(
        "/oauth2/token",
        form({ grant_type: "refresh_token" }, { dpop: "fictional.dpop.proof" }),
      ),
      post(
        "/oauth2/token",
        form({ grant_type: "authorization_code", client_assertion: "x.y.z" }),
      ),
      post("/oauth2/token?request_uri=urn%3Aexample", form({})),
      post(
        "/oauth2/register",
        json({ ...client, token_endpoint_auth_method: "private_key_jwt" }),
      ),
    ])
      expect(await refused(reply)).toEqual([400, "unsupported_oauth_profile"]);
    expect(queries).toEqual([]);
  });

  test("registration cannot claim consent skips, logout channels or key material", async () => {
    const { post, json, refused, queries } = await fixture();
    for (const extra of [
      { skip_consent: true },
      { backchannel_logout_uri: "https://client.example/logout" },
      { jwks_uri: "https://client.example/jwks" },
      { post_logout_redirect_uris: ["https://client.example/"] },
    ])
      expect(
        await refused(post("/oauth2/register", json({ ...client, ...extra }))),
      ).toEqual([400, "client_capability_refused"]);
    expect(queries).toEqual([]);
  });

  test("only the app client may introspect, by form post without header or query credentials", async () => {
    const { post, form, refused, queries } = await fixture();
    const app = { client_id: "fixed-app-fixture", token: "fictional" };
    for (const reply of [
      post("/oauth2/introspect", form({ ...app, client_id: "other-client" })),
      post(
        "/oauth2/introspect",
        form(app, { authorization: "Basic ZmljdGlvbmFsOng=" }),
      ),
      post("/oauth2/introspect", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(app),
      }),
      post("/oauth2/introspect?client_id=fixed-app-fixture", form(app)),
    ])
      expect(await refused(reply)).toEqual([
        403,
        "introspection_caller_refused",
      ]);
    expect(queries).toEqual([]);
    // The app client's own form post passes these checks to the rate limit.
    expect(await refused(post("/oauth2/introspect", form(app)))).toEqual([
      429,
      "rate_limited",
    ]);
    expect(queries).toHaveLength(1);
  });

  test("body guards parse each media type as native does and refuse other types", async () => {
    const { post, refused, queries } = await fixture({ network: true });
    const as = (type: string, body: unknown) => ({
      headers: { origin: "https://auth.meetmilton.com", "content-type": type },
      body: JSON.stringify(body),
    });
    const signIn = {
      email: "fictional@example.com",
      password: "fictional password",
    };
    const keyed = { ...client, jwks_uri: "https://client.example/jwks" };
    // Native lowercases the type, so this is JSON to both: the per-email limit
    // and the registration refusals still apply.
    expect(
      await refused(post("/sign-in/email", as("Application/JSON", signIn))),
    ).toEqual([429, "rate_limited"]);
    expect(
      await refused(
        post("/oauth2/register", as("Application/JSON; Charset=UTF-8", keyed)),
      ),
    ).toEqual([400, "client_capability_refused"]);
    const admitted = queries.length;
    for (const reply of [
      post("/sign-in/email", as("application/merge-patch+json", signIn)),
      post("/oauth2/register", as("application/vnd.api+json", keyed)),
      post("/sign-in/email", as("text/plain", signIn)),
      post("/sign-out", { headers: { origin: "https://auth.meetmilton.com" } }),
    ])
      expect(await refused(reply)).toEqual([415, "unsupported_media_type"]);
    expect(queries).toHaveLength(admitted);
  });

  test("on Node, native parses exactly the body the wrapper inspected", () => {
    // Node's formData() reads the last type in a combined header, Bun's the
    // first, so this runs on Node. A probe stands in for native and records
    // what native's own parsers (formData, and the OAuth provider's re-read
    // with clone().text()) recover from the forwarded request.
    const form = "application/x-www-form-urlencoded";
    const cases = [
      // A combined header: multipart to native's formData(), not to the wrapper.
      [
        "/oauth2/token",
        form + "; charset=UTF-8, multipart/form-data; boundary=abc",
        '--abc\r\nContent-Disposition: form-data; name="client_assertion"\r\n\r\nx.y.z\r\n--abc--\r\n',
      ],
      // Two BOMs: each decode strips one, so a re-decoded copy would find
      // the field name the wrapper saw with a BOM in front.
      [
        "/oauth2/token",
        form,
        "\uFEFF\uFEFFclient_assertion=x.y.z&grant_type=authorization_code",
      ],
      // Legitimate bodies keep order, empty values and Unicode.
      ["/oauth2/token", form, "b=1&a=&c=%C3%A9+%F0%9F%94%92&d=x%26y"],
      // Re-encoding grows this 6,032-byte body past the 16 KiB limit.
      [
        "/oauth2/token",
        form,
        "grant_type=authorization_code&x=" + "!".repeat(6000),
      ],
      [
        "/oauth2/register",
        "application/json",
        '{"redirect_uris":["https://client.example/callback"],"client_name":"Fictional \u00e9 \ud83d\udd12","token_endpoint_auth_method":"none","logo_uri":""}',
      ],
    ];
    const script = `
      const { createProvider } = await import(${JSON.stringify(import.meta.resolve("../src/provider.ts"))});
      const { fixtureConfig } = await import(${JSON.stringify(import.meta.resolve("./fixture-config.ts"))});
      let queries = 0;
      const pool = { on: () => pool, connect: async () => { throw new Error("refused"); },
        query: async (t) => (queries++, { rows: [{ allowed: [t.includes("take_rate")] }] }) };
      const service = createProvider(fixtureConfig(), { pool });
      let seen;
      service.provider.handler = async (r) => {
        const text = await r.clone().text();
        seen = r.headers.get("content-type") === "application/json"
          ? { json: Object.entries(JSON.parse(text)) }
          : { form: [...(await r.formData())], reread: [...new URLSearchParams(text)] };
        seen.stale = ["content-length", "content-encoding", "transfer-encoding", "content-md5", "digest", "content-digest"].filter((h) => r.headers.has(h));
        return new Response(null, { status: 204 });
      };
      const out = [];
      for (const [path, type, body] of ${JSON.stringify(cases)}) {
        seen = null;
        queries = 0;
        const r = await service.handler(new Request("https://auth.meetmilton.com/api/auth" + path,
          { method: "POST", headers: { "content-type": type, "content-length": String(Buffer.byteLength(body)),
            "content-encoding": "identity", "content-md5": "fictional", digest: "sha-256=fictional", "content-digest": "sha-256=:fictional:" }, body }), "127.0.0.1");
        out.push({ status: r.status, error: r.status === 204 ? null : (await r.json()).error, queries, seen });
      }
      console.log(JSON.stringify(out));`;
    const run = Bun.spawnSync(
      [
        "node",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        script,
      ],
      { env: { PATH: process.env.PATH }, stderr: "pipe" },
    );
    expect(run.exitCode).toBe(0);
    const bom = [
      ["\uFEFFclient_assertion", "x.y.z"],
      ["grant_type", "authorization_code"],
    ];
    const entries = [
      ["b", "1"],
      ["a", ""],
      ["c", "é 🔒"],
      ["d", "x&y"],
    ];
    expect(
      JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!),
    ).toEqual([
      { status: 415, error: "unsupported_media_type", queries: 0, seen: null },
      {
        status: 204,
        error: null,
        queries: 1,
        seen: { form: bom, reread: bom, stale: [] },
      },
      {
        status: 204,
        error: null,
        queries: 1,
        seen: { form: entries, reread: entries, stale: [] },
      },
      { status: 413, error: "request_too_large", queries: 0, seen: null },
      {
        status: 204,
        error: null,
        queries: 1,
        seen: {
          stale: [],
          json: [
            ["redirect_uris", ["https://client.example/callback"]],
            ["client_name", "Fictional é 🔒"],
            ["token_endpoint_auth_method", "none"],
            ["logo_uri", ""],
          ],
        },
      },
    ]);
  });

  test("a malformed request is refused before database access: unstorable text, bad bytes, an over-size body, an over-long email or callback", async () => {
    const { post, get, form, refused, queries } = await fixture();
    // Every case is same-origin, as a browser's would be.
    const origin = "https://auth.meetmilton.com";
    const json = (body: unknown) => ({
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    });
    const signUp = {
      name: "Fictional Person",
      email: "person@example.com",
      password: "Fictional password 4417 horse",
    };
    const bytes = (...parts: (string | number[])[]) =>
      new Uint8Array(
        parts.flatMap((p) =>
          typeof p === "string" ? [...new TextEncoder().encode(p)] : p,
        ),
      );
    const basic = (id: string) => ({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization:
          "Basic " + Buffer.from(id + ":secret").toString("base64"),
      },
      body: "grant_type=authorization_code&code=x",
    });
    const chunked = (size: number) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"name":"'));
          for (let n = 0; n < size; n += 4096) c.enqueue(new Uint8Array(4096));
          c.close();
        },
      });
    // A JSON body of exactly `size` bytes, sent in chunks with no length, to
    // a route whose body the wrapper sends on unchanged.
    // Leading spaces, which re-serialising drops, so it is the read that
    // must refuse it, not the check on the rebuilt body.
    const exactly = (size: number, spaces = 0) => {
      const text =
        " ".repeat(spaces) +
        '{"name":"' +
        "a".repeat(size - spaces - 11) +
        '"}';
      expect(new TextEncoder().encode(text).byteLength).toBe(size);
      return new ReadableStream<Uint8Array>({
        start(c) {
          for (let n = 0; n < size; n += 4096)
            c.enqueue(new TextEncoder().encode(text.slice(n, n + 4096)));
          c.close();
        },
      });
    };
    // The longest callback whose mailed link fits the mail step, plus `extra`
    // characters: apostrophes, which the link carries encoded, then letters.
    const { verificationLinkFits } = await import("../src/mail.ts");
    const base = "https://auth.meetmilton.com/security?" + "'".repeat(2600);
    let pad = 0;
    while (await verificationLinkFits(base + "a".repeat(pad + 1), signUp.email))
      pad++;
    const atLimit = (extra: number) => ({
      ...signUp,
      callbackURL: base + "a".repeat(pad + extra),
    });
    const cases: [Promise<Response>, number, string][] = [
      // NUL, which PostgreSQL text cannot hold, in any field, key or depth.
      [
        post("/sign-up/email", json({ ...signUp, name: "a\0b" })),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", json({ ...signUp, ["x\0"]: "v" })),
        400,
        "invalid_body",
      ],
      [
        post(
          "/oauth2/register",
          json({
            client_name: "a\0b",
            redirect_uris: ["https://client.example/callback"],
          }),
        ),
        400,
        "invalid_client_metadata",
      ],
      [
        post(
          "/oauth2/register",
          json({
            client_name: "a",
            redirect_uris: ["https://client.example/\0"],
          }),
        ),
        400,
        "invalid_client_metadata",
      ],
      [
        post(
          "/oauth2/token",
          form({ grant_type: "authorization_code", client_id: "a\0b" }),
        ),
        400,
        "invalid_request",
      ],
      [post("/oauth2/token", basic("a\0b")), 400, "invalid_request"],
      [
        get("/oauth2/authorize?client_id=a%00b&response_type=code"),
        400,
        "invalid_request",
      ],
      [get("/verify-email?token=a%00b"), 400, "invalid_body"],
      // At depth: a NUL in a nested object's value or key.
      [
        post("/sign-up/email", json({ ...signUp, extra: { k: "a\0b" } })),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", json({ ...signUp, extra: { "k\0": 1 } })),
        400,
        "invalid_body",
      ],
      // A key naming a built-in member, with which a value read as text
      // throws, at any depth.
      [
        post(
          "/sign-in/social",
          json({ provider: { toString: "google" }, callbackURL: "/" }),
        ),
        400,
        "invalid_body",
      ],
      [
        post(
          "/oauth2/register",
          json({
            client_name: "a",
            redirect_uris: ["https://client.example/callback"],
            token_endpoint_auth_method: { valueOf: "none" },
          }),
        ),
        400,
        "invalid_client_metadata",
      ],
      [
        post("/sign-up/email", {
          headers: { "content-type": "application/json", origin },
          body: '{"name":"a","__proto__":{"email":"x@example.com"}}',
        }),
        400,
        "invalid_body",
      ],
      // A form escape that is not UTF-8, refused as the same text in JSON is.
      [
        post("/oauth2/token", {
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "grant_type=authorization_code&client_id=a%FFb",
        }),
        400,
        "invalid_request",
      ],
      [
        post("/sign-up/email", {
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin,
          },
          body: "name=%ED%A0%80&email=person%40example.com",
        }),
        400,
        "invalid_body",
      ],
      // An unpaired surrogate, which a driver would store replaced.
      [
        post("/sign-up/email", json({ ...signUp, name: "a\ud800" })),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", json({ ...signUp, name: "\udc00a" })),
        400,
        "invalid_body",
      ],
      // A field native reads as text before checking its type.
      [
        post("/oauth2/consent", json({ accept: true, oauth_query: ["x"] })),
        400,
        "invalid_request",
      ],
      // An email past mail capture's bound, and a callback that would push
      // the verification link past its bound.
      [
        post(
          "/sign-up/email",
          json({ ...signUp, email: "e".repeat(309) + "@example.com" }),
        ),
        400,
        "invalid_email",
      ],
      [
        post(
          "/send-verification-email",
          json({ email: "e".repeat(309) + "@example.com" }),
        ),
        400,
        "invalid_email",
      ],
      // Each apostrophe is one character in the callback and three in the
      // mailed link, which the mail step measures as a URL.
      [
        post(
          "/sign-up/email",
          json({
            ...signUp,
            callbackURL:
              "https://auth.meetmilton.com/security?" + "'".repeat(2700),
          }),
        ),
        400,
        "invalid_body",
      ],
      [
        post(
          "/send-verification-email",
          json({
            email: signUp.email,
            callbackURL:
              "https://auth.meetmilton.com/security?" + "'".repeat(2700),
          }),
        ),
        400,
        "invalid_body",
      ],
      [post("/sign-up/email", json(atLimit(1))), 400, "invalid_body"],
      // Bytes that are not UTF-8, and a chunked body past the 16 KiB bound.
      [
        post("/sign-up/email", {
          headers: { "content-type": "application/json", origin },
          body: bytes('{"name":"', [0xed, 0xa0, 0x80], '"}'),
        }),
        400,
        "invalid_body",
      ],
      [
        post("/sign-up/email", {
          headers: { "content-type": "application/json", origin },
          body: chunked(16384),
        }),
        413,
        "request_too_large",
      ],
      [
        post("/sign-in/email", {
          headers: { "content-type": "application/json", origin },
          body: exactly(16385, 1),
        }),
        413,
        "request_too_large",
      ],
    ];
    for (const [reply, status, error] of cases)
      expect(await refused(reply)).toEqual([status, error]);
    expect(queries).toEqual([]);
    // At the bounds the request goes on to the rate limit.
    for (const reply of [
      post(
        "/sign-up/email",
        json({ ...signUp, email: "e".repeat(308) + "@example.com" }),
      ),
      post(
        "/sign-up/email",
        json({
          ...signUp,
          name: "Fictional é 🔒",
          callbackURL:
            "https://auth.meetmilton.com/security?" + "c".repeat(4000),
        }),
      ),
      post("/oauth2/consent", json({ accept: true, oauth_query: "sig=x" })),
      post("/sign-up/email", json(atLimit(0))),
      // The routes that mail the body's own address measure with it.
      post(
        "/send-verification-email",
        json({ email: signUp.email, callbackURL: atLimit(0).callbackURL }),
      ),
      post(
        "/sign-in/email",
        json({
          email: signUp.email,
          password: signUp.password,
          callbackURL: atLimit(0).callbackURL,
        }),
      ),
      post("/sign-in/email", {
        headers: { "content-type": "application/json", origin },
        body: exactly(16384),
      }),
      post("/sign-up/email", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
        },
        body: "name=Fictional+%C3%A9+%F0%9F%94%92&email=person%40example.com",
      }),
    ])
      expect(await refused(reply)).toEqual([429, "rate_limited"]);
    expect(queries).toHaveLength(8);
  });
});

test("an MCP authorize gains offline_access only with exactly one MCP resource and one scope lacking it, and one naming no scope gets the MCP scopes", async () => {
  const { prepareNativeRequest } = await import("../src/provider-guards.ts");
  const mcp = "https://mcp.meetmilton.com/mcp";
  const scopeOf = async (params: [string, string][]) => {
    const prepared = await prepareNativeRequest(
      new Request(
        "https://auth.meetmilton.com/api/auth/oauth2/authorize?" +
          new URLSearchParams([["client_id", "fictional"], ...params]),
      ),
      fixtureConfig(),
    );
    if (prepared instanceof Response) throw new Error("refused");
    return new URL(prepared.target).searchParams.getAll("scope");
  };
  const scope = "milton:read milton:write";
  expect(
    await scopeOf([
      ["scope", scope],
      ["resource", mcp],
    ]),
  ).toEqual([scope + " offline_access"]);
  // Not every scope the client registered, which may hold milton:voice.
  expect(await scopeOf([["resource", mcp]])).toEqual([
    "openid profile email offline_access milton:read milton:write",
  ]);
  for (const params of [
    [
      ["scope", scope],
      ["scope", scope],
      ["resource", mcp],
    ],
    [
      ["scope", scope],
      ["resource", mcp],
      ["resource", mcp],
    ],
    [
      ["scope", scope],
      ["resource", "https://other.example.invalid/mcp"],
    ],
    [["scope", scope]],
    [
      ["scope", "offline_access " + scope],
      ["resource", mcp],
    ],
  ] as [string, string][][])
    expect(await scopeOf(params)).toEqual(
      params.filter(([k]) => k === "scope").map(([, v]) => v),
    );
});

test("a request mentioning Milton Voice names it alone, asks for exactly its two scopes and sends its code to 127.0.0.1", async () => {
  const { voiceRequestRefused } = await import("../src/provider-oauth.ts");
  const voice = "https://voice.meetmilton.com";
  const mcp = "https://mcp.meetmilton.com/mcp";
  const loopback = "http://127.0.0.1:53124/callback";
  const voiceScopes = ["offline_access", "milton:voice"];
  const refused = (
    params: [string, string][],
    scopes: string[] = voiceScopes,
  ) =>
    voiceRequestRefused(
      new URLSearchParams([["client_id", "fictional"], ...params]),
      scopes,
    );
  // The Mac app's request, on any port.
  for (const redirect of [loopback, "http://127.0.0.1:1/callback"])
    expect(
      refused([
        ["redirect_uri", redirect],
        ["resource", voice],
      ]),
    ).toBe(false);
  // An MCP request is not this rule's.
  expect(
    refused(
      [
        ["redirect_uri", "https://assistant.example.invalid/callback"],
        ["resource", mcp],
      ],
      ["openid", "offline_access", "milton:read", "milton:write"],
    ),
  ).toBe(false);
  for (const [label, params, scopes] of [
    [
      "a web redirect",
      [
        ["redirect_uri", "https://assistant.example.invalid/cb"],
        ["resource", voice],
      ],
    ],
    [
      "https on loopback",
      [
        ["redirect_uri", "https://127.0.0.1:53124/callback"],
        ["resource", voice],
      ],
    ],
    [
      "localhost",
      [
        ["redirect_uri", "http://localhost:53124/callback"],
        ["resource", voice],
      ],
    ],
    [
      "an app scheme",
      [
        ["redirect_uri", "com.example.app:/callback"],
        ["resource", voice],
      ],
    ],
    [
      "user info",
      [
        ["redirect_uri", "http://fictional@127.0.0.1:53124/callback"],
        ["resource", voice],
      ],
    ],
    [
      "two redirects",
      [
        ["redirect_uri", loopback],
        ["redirect_uri", loopback],
        ["resource", voice],
      ],
    ],
    ["no redirect", [["resource", voice]]],
    [
      "MCP beside voice",
      [
        ["redirect_uri", loopback],
        ["resource", voice],
        ["resource", mcp],
      ],
    ],
    [
      "voice twice",
      [
        ["redirect_uri", loopback],
        ["resource", voice],
        ["resource", voice],
      ],
    ],
    [
      "voice with a trailing slash",
      [
        ["redirect_uri", loopback],
        ["resource", voice + "/"],
      ],
      voiceScopes,
    ],
    [
      "milton:voice for MCP",
      [
        ["redirect_uri", loopback],
        ["resource", mcp],
      ],
    ],
    ["milton:voice with no resource", [["redirect_uri", loopback]]],
    [
      "openid beside it",
      [
        ["redirect_uri", loopback],
        ["resource", voice],
      ],
      ["openid", ...voiceScopes],
    ],
    [
      "MCP scopes for voice",
      [
        ["redirect_uri", loopback],
        ["resource", voice],
      ],
      ["offline_access", "milton:read"],
    ],
    [
      "without offline_access",
      [
        ["redirect_uri", loopback],
        ["resource", voice],
      ],
      ["milton:voice"],
    ],
    [
      "milton:voice twice",
      [
        ["redirect_uri", loopback],
        ["resource", voice],
      ],
      ["milton:voice", "milton:voice"],
    ],
  ] as [string, [string, string][], string[]?][])
    expect(refused(params, scopes), label).toBe(true);
});
