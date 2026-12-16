import { expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import {
  consentFixture,
  fixtureConfig,
  signQuery,
  versionedAssets,
} from "./auth-fixtures.ts";

test("canonical auth HTTP boundary rejects alternate host, missing Origin, and deferred mutations", async () => {
  const { guardRequest } = await import("../src/http.ts");
  expect(
    guardRequest(
      new Request("https://app.meetmilton.com/api/auth/sign-up/email", {
        method: "POST",
      }),
    )?.status,
  ).toBe(421);
  expect(
    guardRequest(
      new Request("https://auth.meetmilton.com/api/auth/sign-up/email", {
        method: "POST",
      }),
    )?.status,
  ).toBe(403);
  // Credentials never ride in a query string, where logs keep them.
  for (const name of [
    "password",
    "newPassword",
    "currentPassword",
    "client_secret",
    "access_token",
    "refresh_token",
    "id_token",
    "id_token_hint",
    "client_assertion",
  ])
    expect(
      guardRequest(
        new Request(
          "https://auth.meetmilton.com/api/auth/sign-in/email?" + name + "=x",
          {
            method: "POST",
            headers: { origin: "https://auth.meetmilton.com" },
          },
        ),
      )?.status,
    ).toBe(400);
  // Native's server-only and deferred endpoints are refused here, before
  // native sees them (handler calls guardRequest first); native has no second
  // list of disabled paths.
  for (const path of [
    "/token",
    "/delete-user",
    "/delete-user/callback",
    "/change-email",
    "/update-user",
    "/update-session",
    "/set-password",
    "/oauth2/update-consent",
    "/oauth2/delete-consent",
  ])
    for (const suffix of ["", "/"])
      for (const method of ["GET", "POST"]) {
        const refused = guardRequest(
          new Request("https://auth.meetmilton.com/api/auth" + path + suffix, {
            method,
            headers: { origin: "https://auth.meetmilton.com" },
          }),
        );
        expect(refused?.status).toBe(403);
        expect(((await refused!.json()) as { error: string }).error).toBe(
          "method_not_available",
        );
      }
  // A body with no length header is refused once it passes 16 KiB, not
  // read to its end first.
  const { boundedBody } = await import("../src/http.ts");
  const streamed = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(16384).fill(97));
      c.enqueue(new Uint8Array(1).fill(97));
      c.close();
    },
  });
  const over = await boundedBody(
    new Request("https://auth.meetmilton.com/api/auth/sign-in/email", {
      method: "POST",
      body: streamed,
      duplex: "half",
    } as RequestInit),
  );
  expect(over).toBeInstanceOf(Response);
  expect([
    (over as Response).status,
    ((await (over as Response).json()) as { error: string }).error,
  ]).toEqual([413, "request_too_large"]);
});

test("rate-limit network is forwardedClient's client, as a valid address", async () => {
  const { loadBalancerClient: client } = await import("../src/http.ts");
  const lb = "34.149.0.10";
  expect(client(`203.0.113.7, ${lb}`)).toBe("203.0.113.7");
  // IPv6 clients share a /64, as Better Auth's own limiter groups them.
  expect(client(`2001:db8:1:2::5, ${lb}`)).toBe("2001:db8:1:2::");
  // No well-formed pair: the caller keeps the socket peer.
  expect(client(null)).toBeUndefined();
});

test("the security page's session lookup takes each client's own network bucket", async () => {
  const { rmSync } = await import("node:fs");
  const { createProvider } = await import("../src/provider.ts");
  const { createApp } = await import("../src/app.tsx");
  // Each network bucket holds one request; every decision is recorded.
  const taken = new Map<unknown, number>();
  const decisions: boolean[] = [];
  const assets = await versionedAssets();
  const pool = {
    on: () => pool,
    query: async (text: string, values: unknown[] = []) => {
      if (!text.includes("milton_guard.take_rate"))
        throw new Error("fixture_database_refused");
      const count = (taken.get(values[0]) ?? 0) + 1;
      taken.set(values[0], count);
      decisions.push(count <= 1);
      return { rows: [{ allowed: [count <= 1] }] };
    },
    connect: async () => {
      throw new Error("fixture_database_refused");
    },
  };
  const app = createApp(
    createProvider(fixtureConfig(), {
      pool: pool as unknown as import("pg").Pool,
    }),
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  // An admitted lookup then fails on the refused pool and logs; keep it quiet.
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  for (const client of ["203.0.113.7", "203.0.113.7", "198.51.100.9"])
    await app.request("https://auth.meetmilton.com/security", {
      headers: { "x-forwarded-for": `${client}, 34.149.0.10` },
    });
  quiet.mockRestore();
  // Client A's second load is refused; client B's first is still allowed.
  expect(decisions).toEqual([true, false, true]);
});

test("a page or form that fails on Milton's side logs one auth_request line with its route; a client's own mistake and a refused lookup log none", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  let session = 200;
  let databaseCode = "ECONNREFUSED";
  const app = createApp(
    {
      pool: {
        query: async () => {
          throw Object.assign(
            new Error("connect ECONNREFUSED canary-host-3307.invalid:6543"),
            { code: databaseCode },
          );
        },
      },
      handler: async (request: Request) =>
        request.url.endsWith("/oauth2/consent")
          ? Response.json({ url: "javascript:alert(1)" })
          : session === 200
            ? Response.json({
                user: {
                  id: "u",
                  email: "person@example.com",
                  emailVerified: true,
                },
                session: { id: "s", createdAt: new Date().toISOString() },
              })
            : Response.json({ error: "fictional" }, { status: session }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const form = (action: string, body: BodyInit) =>
    app.request("https://auth.meetmilton.com/form/" + action, {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    });
  try {
    const line = (where: string) => [
      "auth_request",
      JSON.stringify({ class: "Error", code: "ECONNREFUSED", where }),
    ];
    expect(
      (await app.request("https://auth.meetmilton.com/security")).status,
    ).toBe(503);
    expect((await form("revoke", "sessionId=fictional")).status).toBe(503);
    expect(logged.mock.calls).toEqual([
      line("/security"),
      line("/form/:action"),
    ]);
    logged.mockClear();
    // The longest code safeError keeps still prints as one physical line
    // (an inspected object would break across lines).
    databaseCode = "E".repeat(40);
    expect((await form("revoke", "sessionId=fictional")).status).toBe(503);
    expect(logged.mock.calls.map((call) => format(...call))).toEqual([
      `auth_request {"class":"Error","code":"${databaseCode}","where":"/form/:action"}`,
    ]);
    logged.mockClear();
    // Not Milton's failure: a body that is not UTF-8, a destination refused as
    // unsafe, and a session lookup auth.handler refused or has already logged.
    expect((await form("signup", new Uint8Array([0xff]))).status).toBe(400);
    expect((await form("signup", "a".repeat(16385))).status).toBe(413);
    expect((await form("consent", "accept=true")).status).toBe(503);
    for (const status of [429, 503]) {
      session = status;
      expect(
        (await app.request("https://auth.meetmilton.com/security")).status,
      ).toBe(503);
    }
    expect(logged.mock.calls).toEqual([]);
  } finally {
    logged.mockRestore();
  }
});

test("a body the client breaks off is the client's: no line on a form or the API; Milton's own failure while reading still logs", async () => {
  const { rmSync } = await import("node:fs");
  const { createProvider } = await import("../src/provider.ts");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  // Reached only by the last request: the others fail reading the body.
  const refused = async () => {
    throw Object.assign(new Error("fixture_database_refused"), {
      code: "E".repeat(40),
    });
  };
  const pool = { on: () => pool, query: refused, connect: refused };
  const app = createApp(
    createProvider(fixtureConfig(), {
      pool: pool as unknown as import("pg").Pool,
    }),
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  // Some bytes, then the stream fails: by default as a reset connection does.
  const brokenOff = (
    error: Error = Object.assign(new Error("aborted"), {
      code: "ECONNRESET",
    }),
  ) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("email=person%40exa"));
        controller.error(error);
      },
    });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [path, type, status] of [
      ["/form/signin", "application/x-www-form-urlencoded", 400],
      ["/api/auth/sign-in/email", "application/json", 400],
    ] as const) {
      const r = await app.request("https://auth.meetmilton.com" + path, {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": type,
        },
        body: brokenOff(),
        duplex: "half",
      } as RequestInit);
      expect(r.status).toBe(status);
    }
    expect(logged.mock.calls).toEqual([]);
    // A failure in the read that is not the client's is Milton's: logged.
    const own = [
      new RangeError("Array buffer allocation failed"),
      Object.assign(new Error("internal"), { code: "ERR_INTERNAL_ASSERTION" }),
      Object.assign(new Error("not enough memory"), { code: "ENOMEM" }),
    ];
    for (const error of own) {
      const r = await app.request("https://auth.meetmilton.com/form/signin", {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: brokenOff(error),
        duplex: "half",
      } as RequestInit);
      expect(r.status).toBe(503);
    }
    expect(logged.mock.calls).toEqual(
      ["UNCLASSIFIED", "ERR_INTERNAL_ASSERTION", "ENOMEM"].map((code) => [
        "auth_request",
        JSON.stringify({ class: "Error", code, where: "/form/:action" }),
      ]),
    );
    logged.mockClear();
    // An API call the database fails, with the longest code safeError
    // keeps: one physical line naming the step.
    const sent = await app.request(
      "https://auth.meetmilton.com/api/auth/sign-in/email",
      {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "person@example.com", password: "x" }),
      },
    );
    expect(sent.status).toBe(503);
    expect(logged.mock.calls.map((call) => format(...call))).toEqual([
      `auth_request {"class":"Error","code":"${"E".repeat(40)}","where":"rate_limit"}`,
    ]);
  } finally {
    logged.mockRestore();
  }
});

test("a refused password form stays on its page, keeping email and reset token, never the password", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  const refusal = (status: number, body: Record<string, string>) =>
    Response.json(body, { status });
  const secret = fixtureConfig().AUTH_SECRET;
  const app = createApp(
    {
      provider: { $context: Promise.resolve({ secret }) },
      pool: {
        query: async (text: string) => ({
          rows: text.includes("milton_auth.account")
            ? [{ id: "fictional-method", providerId: "credential" }]
            : [],
        }),
      },
      handler: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/auth/get-session")
          return Response.json({
            user: { id: "u", email: "person@example.com", emailVerified: true },
            session: { id: "s", createdAt: new Date().toISOString() },
          });
        const body = (await request.json()) as Record<string, string>;
        if (path === "/api/auth/sign-in/email")
          return refusal(401, { code: "INVALID_EMAIL_OR_PASSWORD" });
        if (path === "/api/auth/change-password")
          return body.newPassword === "short"
            ? refusal(400, { error: "password_policy" })
            : refusal(429, { error: "rate_limited" });
        if (body.token === "fictional-spent")
          return refusal(400, { code: "INVALID_TOKEN" });
        if (body.token === "fictional-unknown")
          return refusal(503, { error: "busy_retry" });
        return refusal(400, { error: "password_policy" });
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const post = async (action: string, fields: Record<string, string>) => {
    const r = await app.request("https://auth.meetmilton.com/form/" + action, {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    return [r.status, await r.text()] as const;
  };
  const typed = "Fictional typed secret";
  const query = (
    await signQuery([["client_id", "fictional-client"]], secret)
  ).toString();
  const cases: {
    action: string;
    fields: Record<string, string>;
    status: number;
    title: string;
    message: string;
  }[] = [
    {
      action: "signup",
      fields: { name: "Fictional", email: "person@example.com" },
      status: 400,
      title: "Create your account",
      message: "Use 8–128 Unicode characters",
    },
    {
      action: "signin",
      fields: { email: "person@example.com", oauth_query: query },
      status: 400,
      title: "Sign in",
      message: "The email or password could not be verified.",
    },
    {
      action: "reset",
      fields: { token: "fictional-reset-token" },
      status: 400,
      title: "Set a new password",
      message: "Use 8–128 Unicode characters",
    },
    {
      action: "change",
      fields: { currentPassword: typed },
      status: 429,
      title: "Account security",
      message: "Too many attempts.",
    },
  ];
  for (const c of cases) {
    const password = c.action === "signup" || c.action === "signin";
    const [status, html] = await post(c.action, {
      ...c.fields,
      [password ? "password" : "newPassword"]: typed,
    });
    expect(status).toBe(c.status);
    expect(html).toContain(`<title>${c.title} · Milton</title>`);
    expect(html).toContain(`<form method="post" action="/form/${c.action}">`);
    expect(html).toMatch(new RegExp(`role="alert"[^>]*>${c.message}`));
    expect(html).not.toContain(typed);
  }
  const [, signup] = await post("signup", {
    name: "Fictional",
    email: "person@example.com",
    password: typed,
  });
  expect(signup).toContain(
    'name="name" type="text" autocomplete="name" value="Fictional"',
  );
  expect(signup).toContain('value="person@example.com"');
  // A refusal about one input describes and invalidates that input only; the
  // others carry neither. Sign-in's is about both and never says which.
  const described = (html: string) => html.match(/aria-describedby="[^"]*"/g);
  // Every id a description names is on the page exactly once.
  const resolved = (html: string) =>
    (described(html) ?? [])
      .flatMap((a) => a.slice(18, -1).split(" "))
      .every((id) => html.split(`id="${id}"`).length - 1 === 1);
  const newPassword =
    'type="password" autocomplete="new-password" required="" minlength="8" maxlength="256" aria-describedby="refusal password-policy" aria-invalid="true"';
  expect(signup).toContain(`name="password" ${newPassword}`);
  expect(described(signup)).toEqual([
    'aria-describedby="refusal password-policy"',
  ]);
  expect(signup.match(/aria-invalid/g)).toHaveLength(1);
  const [, signin] = await post("signin", {
    email: "person@example.com",
    password: typed,
    oauth_query: query,
  });
  expect(signin).toContain(
    `name="oauth_query" value="${query.replaceAll("&", "&amp;")}"`,
  );
  expect(signin).toContain('id="refusal"');
  expect(signin).toContain('maxlength="256" aria-describedby="refusal"/>');
  expect(described(signin)).toEqual([
    'aria-describedby="refusal"',
    'aria-describedby="refusal"',
  ]);
  expect(signin).not.toContain("aria-invalid");
  const [, reset] = await post("reset", {
    token: "fictional-reset-token",
    newPassword: typed,
  });
  expect(reset).toContain('name="token" value="fictional-reset-token"');
  expect(reset).toContain(`name="newPassword" ${newPassword}`);
  expect(described(reset)).toHaveLength(1);
  expect(reset.match(/aria-invalid/g)).toHaveLength(1);
  const [, weak] = await post("change", {
    currentPassword: typed,
    newPassword: "short",
  });
  expect(weak).toContain(`name="newPassword" ${newPassword}`);
  expect(described(weak)).toHaveLength(1);
  expect(weak.match(/aria-invalid/g)).toHaveLength(1);
  // A rate limit is about no input: its alert alone announces it.
  const [, security] = await post("change", {
    currentPassword: typed,
    newPassword: typed,
  });
  expect(described(security)).toEqual(['aria-describedby="password-policy"']);
  expect(security).not.toContain("aria-invalid");
  for (const html of [signup, signin, reset, weak, security])
    expect(resolved(html)).toBe(true);
  // The security page's Milton link returns via /login so the app refreshes its session.
  expect(security).toContain(
    '<a href="https://app.meetmilton.com/login?next=/assistants">Milton</a>',
  );
  // A dead link still points to a new request; 503 keeps its own wording.
  const [spentStatus, spent] = await post("reset", {
    token: "fictional-spent",
    newPassword: typed,
  });
  expect(spentStatus).toBe(400);
  expect(spent).toContain("<title>Please try again · Milton</title>");
  expect(spent).toContain('<p role="alert" class="notice">');
  expect(spent).toContain('<a href="/forgot-password">Try again</a>');
  const [busyStatus, busy] = await post("reset", {
    token: "fictional-unknown",
    newPassword: typed,
  });
  expect(busyStatus).toBe(503);
  expect(busy).toContain("Milton could not confirm the outcome.");
});

test("a dead or tokenless reset link opens on the try-again page, not the form", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  const app = createApp(
    {} as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const get = async (query: string) => {
    const r = await app.request(
      "https://auth.meetmilton.com/reset-password" + query,
    );
    return [r.status, r.headers.get("cache-control"), await r.text()] as const;
  };
  const hostile = '"><script>';
  for (const query of [
    "?error=INVALID_TOKEN",
    "",
    "?error=" + encodeURIComponent(hostile),
    "?token=fictional-reset-token&error=INVALID_TOKEN",
  ]) {
    const [status, cache, html] = await get(query);
    // What a dead token's POST answers: its page, status and links.
    expect(status).toBe(400);
    expect(cache).toBe("no-store");
    expect(html).toContain("<title>Please try again · Milton</title>");
    expect(html).toMatch(
      /role="alert"[^>]*>This request could not be completed\. Check your details or request a new link\.</,
    );
    expect(html).toContain('<a href="/forgot-password">Try again</a>');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("fictional-reset-token");
    expect(html).not.toContain("INVALID_TOKEN");
    expect(html).not.toContain(hostile);
    expect(html).not.toContain("&quot;&gt;&lt;script&gt;");
  }
  const [status, , html] = await get("?token=fictional-reset-token");
  expect(status).toBe(200);
  expect(html).toContain("<title>Set a new password · Milton</title>");
  expect(html).toContain('<form method="post" action="/form/reset">');
  expect(html).toContain('name="token" value="fictional-reset-token"');
  expect(html).not.toContain('role="alert"');
});

test("consent preselects Read and write when the AI asks for milton:write, else Read only", async () => {
  const { sign, page } = await consentFixture();
  const consent = async (scope: string) => {
    const r = await page(
      await sign([
        ["client_id", "fictional-ai"],
        ["redirect_uri", "https://assistant.example.invalid/callback"],
        ["scope", scope],
      ]),
    );
    expect(r.status).toBe(200);
    return await r.text();
  };
  const write = await consent("openid milton:read milton:write");
  expect(write).toContain(
    '<input type="radio" name="scope" value="openid milton:read"/>',
  );
  expect(write).toContain(
    '<input type="radio" name="scope" value="openid milton:read milton:write" checked=""/>',
  );
  const read = await consent("openid milton:read");
  expect(read).toContain(
    '<input type="radio" name="scope" value="openid milton:read" checked=""/>',
  );
  expect(read).not.toContain("Read and write");
  // No cover sheet: the product keeps memos and their tweaks only.
  for (const page of [write, read]) expect(page).not.toMatch(/cover sheet/i);
  expect(write).toContain("Read your memos as reports for each draft.");
});

test("header links return to Milton on /login and /consent, and refresh the app session from /security", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const { sign, page } = await consentFixture();
  const headerOf = (html: string) =>
    /<header>([\s\S]*?)<\/header>/.exec(html)?.[1] ?? "";
  const assets = await versionedAssets();
  let createdAt = new Date().toISOString();
  const app = createApp(
    {
      pool: {
        query: async (text: string) =>
          text.includes("milton_auth.account")
            ? { rows: [{ id: "a", providerId: "credential" }] }
            : {
                rows: [
                  {
                    id: "s",
                    createdAt,
                    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                    current: true,
                  },
                ],
              },
      },
      handler: async () =>
        Response.json({
          user: {
            id: "u",
            email: "person@example.com",
            emailVerified: true,
          },
          session: { id: "s", createdAt },
        }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const loginRes = await app.request("https://auth.meetmilton.com/login");
  expect(loginRes.status).toBe(200);
  const consentRes = await page(
    await sign([
      ["client_id", "fictional-ai"],
      ["redirect_uri", "https://assistant.example.invalid/callback"],
      ["scope", "openid milton:read"],
    ]),
  );
  expect(consentRes.status).toBe(200);
  for (const html of [await loginRes.text(), await consentRes.text()]) {
    const header = headerOf(html);
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/">Milton<span>YOUR WRITING, KEPT.</span></a>',
    );
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/">Back to Milton</a>',
    );
    expect(header).not.toContain('href="/login"');
  }
  for (const fresh of [true, false]) {
    createdAt = fresh
      ? new Date().toISOString()
      : new Date(Date.now() - 10 * 60_000).toISOString();
    const securityRes = await app.request(
      "https://auth.meetmilton.com/security",
    );
    expect(securityRes.status).toBe(200);
    const securityHtml = await securityRes.text();
    const header = headerOf(securityHtml);
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/login">Milton<span>YOUR WRITING, KEPT.</span></a>',
    );
    expect(header).toContain(
      '<a href="https://app.meetmilton.com/login">Back to Milton</a>',
    );
    expect(securityHtml).toContain(
      '<a href="https://app.meetmilton.com/login?next=/assistants">Milton</a>',
    );
    if (!fresh)
      expect(securityHtml).toContain(
        'Sign in again before changing sign-in methods or sessions. <a href="/login">Sign in</a>',
      );
  }
});

test("the security page and its redirects carry the cookies native's session lookup set, before the response's own", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  const renewed =
    "__Secure-better-auth.session_token=fictional.signed; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax";
  const cleared =
    "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax";
  let lookup: { session: unknown; cookie: string } = {
    session: null,
    cookie: cleared,
  };
  const app = createApp(
    {
      pool: {
        query: async (text: string) => ({
          rows: text.startsWith("select token") ? [{ token: "t" }] : [],
        }),
      },
      handler: async (request: Request) => {
        if (new URL(request.url).pathname === "/api/auth/get-session") {
          const r = Response.json(lookup.session);
          r.headers.append("set-cookie", lookup.cookie);
          return r;
        }
        return new Response(null, {
          status: 302,
          headers: { location: "/security", "set-cookie": "native-own=1" },
        });
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const signedIn = (createdAt: number) => ({
    session: {
      user: { id: "u", email: "person@example.com", emailVerified: true },
      session: { id: "s", createdAt: new Date(createdAt).toISOString() },
    },
    cookie: renewed,
  });
  // A renewal reaches the browser with the page.
  lookup = signedIn(Date.now() - 2 * 86400_000);
  const page = await app.request("https://auth.meetmilton.com/security");
  expect(page.status).toBe(200);
  expect(page.headers.getSetCookie()).toEqual([renewed]);
  // An ended session's clearing cookie reaches it with the redirect.
  lookup = { session: null, cookie: cleared };
  const signedOut = await app.request("https://auth.meetmilton.com/security");
  expect(signedOut.status).toBe(303);
  expect(signedOut.headers.get("location")).toBe("/login");
  expect(signedOut.headers.getSetCookie()).toEqual([cleared]);
  // A form's own native answer keeps its cookies, after the lookup's.
  const form = (fields: string) =>
    app.request("https://auth.meetmilton.com/form/revoke", {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: fields,
    });
  lookup = signedIn(Date.now() - 2 * 86400_000);
  const stale = await form("sessionId=s");
  expect(stale.status).toBe(303);
  expect(stale.headers.get("location")).toBe("/login");
  expect(stale.headers.getSetCookie()).toEqual([renewed]);
  lookup = signedIn(Date.now());
  const revoked = await form("sessionId=s");
  expect(revoked.status).toBe(200);
  expect(revoked.headers.getSetCookie()).toEqual([renewed, "native-own=1"]);
});

test("a mailed verification link shows a page and changes nothing; only its same-origin POST asks native, and answers with its own page", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const { SECURITY_HEADERS } = await import("../src/http.ts");
  const assets = await versionedAssets();
  const asked: Request[] = [];
  const app = createApp(
    {
      handler: async (request: Request) => {
        asked.push(request);
        // A spent network bucket, and an outage.
        const token = new URL(request.url).searchParams.get("token");
        if (token === "fictional-limited")
          return Response.json({ error: "rate_limited" }, { status: 429 });
        if (token === "fictional-outage")
          return Response.json(
            { error: "retryable_dependency_failure" },
            { status: 503 },
          );
        // Native's redirects: a dead token's carries its error.
        const error =
          token === "fictional-garbage"
            ? "?error=INVALID_TOKEN"
            : token === "fictional-expired"
              ? "?error=TOKEN_EXPIRED"
              : "";
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://auth.meetmilton.com/security" + error,
          },
        });
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const origin = "https://auth.meetmilton.com";
  const hostile = `"><script>alert(1)</script><a href='x'>&amp;`;
  const link = (token: string) =>
    origin +
    "/api/auth/verify-email?token=" +
    encodeURIComponent(token) +
    "&callbackURL=" +
    encodeURIComponent("/ACCOUNT-LOCKED-call-555-0100-now");
  // A mail scanner, a previewer and the person's browser, with and without
  // cookies, any number of times: the same page, and native is never asked.
  for (const token of ["fictional.jwt.token", hostile])
    for (const headers of [
      {},
      { "user-agent": "Mozilla/5.0 (compatible; FictionalLinkScanner/1.0)" },
      { cookie: "__Secure-better-auth.session_token=fictional" },
      {
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-mode": "navigate",
      },
    ] as Record<string, string>[])
      for (let n = 0; n < 5; n++) {
        const r = await app.request(link(token), { headers });
        expect(r.status).toBe(200);
        for (const [name, value] of Object.entries(SECURITY_HEADERS))
          expect(r.headers.get(name)).toBe(value);
        expect(r.headers.get("set-cookie")).toBeNull();
        const html = await r.text();
        expect(html).toContain("<title>Verify your email · Milton</title>");
        expect(html).toContain(
          '<form method="post" action="/form/verify-email">',
        );
        expect(html).not.toContain("ACCOUNT-LOCKED");
        // Nothing on the page can press the button for a scanner.
        expect(html).not.toMatch(/<script|\son\w+=|http-equiv="refresh"/i);
        if (token === hostile)
          expect(html).toContain(
            'name="token" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;a href=&#39;x&#39;&gt;&amp;amp;"',
          );
        else expect(html).toContain('name="token" value="fictional.jwt.token"');
      }
  expect(asked).toHaveLength(0);
  // No token, an empty one or two: the refusal page, and native is not asked.
  for (const query of ["", "?token=", "?token=a&token=b"]) {
    const r = await app.request(origin + "/api/auth/verify-email" + query);
    expect(r.status).toBe(400);
    const html = await r.text();
    expect(html).toContain("<title>Please try again · Milton</title>");
    expect(html).not.toContain('name="token"');
  }
  expect(asked).toHaveLength(0);
  const post = (
    headers: Record<string, string>,
    fields: Record<string, string> = {},
  ) =>
    app.request(origin + "/form/verify-email", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "__Secure-better-auth.session_token=fictional",
        ...headers,
      },
      body: new URLSearchParams({
        token: "fictional.jwt.token",
        ...fields,
      }).toString(),
    });
  // Another site, a null or a missing Origin is refused as every form is.
  for (const headers of [
    { origin: "https://evil.example" },
    { origin: "null" },
    {},
  ] as Record<string, string>[]) {
    const r = await post(headers);
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "same_origin_required" });
  }
  expect(asked).toHaveLength(0);
  // The page's own POST asks native's verification once, with the token and
  // the server's destination only (never one the form names), and answers
  // with the verified page, following nowhere and signing no one in.
  const r = await post({ origin }, { callbackURL: "https://evil.example/" });
  expect(r.status).toBe(200);
  expect(r.headers.get("set-cookie")).toBeNull();
  const verified = await r.text();
  expect(verified).toContain("<title>Email verified · Milton</title>");
  expect(verified).toContain("<p>Your email is verified.</p>");
  expect(verified).toContain(
    "Connecting an AI? Go back to the tab where you created your account and sign in there.",
  );
  expect(verified).toContain(
    '<a href="https://app.meetmilton.com/login">Sign in to Milton</a>',
  );
  expect(verified).not.toMatch(/http-equiv="refresh"|Continue/);
  expect(asked).toHaveLength(1);
  const native = new URL(asked[0]!.url);
  expect(asked[0]!.method).toBe("GET");
  expect(native.pathname).toBe("/api/auth/verify-email");
  expect([...native.searchParams]).toEqual([
    ["token", "fictional.jwt.token"],
    ["callbackURL", origin + "/security"],
  ]);
  expect([...asked[0]!.headers]).toEqual([]);
  // A token native refuses: the didn't-work page, 400.
  for (const token of ["fictional-garbage", "fictional-expired"]) {
    const dead = await post({ origin }, { token });
    expect(dead.status).toBe(400);
    expect(dead.headers.get("set-cookie")).toBeNull();
    const html = await dead.text();
    expect(html).toContain(
      "<title>Verification link didn’t work · Milton</title>",
    );
    expect(html).toContain(
      "This link didn’t work. It may have expired. Send a new one, or sign in if you already verified.",
    );
    expect(html).toContain('<a href="/verify">Resend verification email</a>');
    expect(html).toContain(
      '<a href="https://app.meetmilton.com/login">Sign in to Milton</a>',
    );
    expect(html).not.toContain("Your email is verified.");
  }
  // Refused or uncertain, the page's "Try again" goes back to asking for a
  // verification email, not to sign-in, which an unverified address cannot use.
  for (const [token, status] of [
    ["fictional-limited", 429],
    ["fictional-outage", 503],
  ] as const) {
    const refused = await post({ origin }, { token });
    expect(refused.status).toBe(status);
    expect(await refused.text()).toContain('<a href="/verify">Try again</a>');
  }
});

test("an email sign-up begun from an AI lands on sign-in for the same request, with a check-your-email notice", async () => {
  const { verifyOAuthQueryParams } =
    await import("@better-auth/oauth-provider");
  // Native accepts every sign-up, as it does for a new or a known address.
  const { sign, app, secret } = await consentFixture(async () =>
    Response.json({ token: null, user: { id: "fictional" } }),
  );
  const origin = "https://auth.meetmilton.com";
  const entries: [string, string][] = [
    ["client_id", "fictional-assistant"],
    ["redirect_uri", "https://assistant.example.invalid/callback"],
    ["response_type", "code"],
    ["scope", "openid milton:read milton:write"],
    ["state", "fictional-state"],
  ];
  const request = await sign(entries);
  const signUp = (fields: Record<string, string>) =>
    app.request(origin + "/form/signup", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        name: "Sam Rivera",
        email: "sam@example.com",
        password: "Fictional sign-up password",
        ...fields,
      }).toString(),
    });
  const notice =
    "Check your email for a verification link. After you verify, come back to this tab and sign in to finish connecting your AI.";
  const hidden = (html: string) =>
    [...html.matchAll(/name="oauth_query" value="([^"]*)"/g)].map((m) =>
      m[1]!.replaceAll("&amp;", "&"),
    );
  // With a request: the same parameters, on the check-email path.
  const kept = await signUp({ oauth_query: request.toString() });
  expect(kept.status).toBe(303);
  const landing = new URL(kept.headers.get("location")!, origin);
  expect(landing.pathname).toBe("/login/check-email");
  expect([...landing.searchParams]).toEqual([...request]);
  const page = await app.request(landing.href);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("<title>Sign in · Milton</title>");
  expect(html).toContain(`<p role="status" class="notice">${notice}</p>`);
  // Every form on the page carries the request, and it still verifies.
  const carried = hidden(html);
  expect(carried).toHaveLength(3);
  for (const query of carried)
    expect(await verifyOAuthQueryParams(query, secret)).toBe(true);
  // The mail links open beside the tab that holds the request.
  expect(html).toContain(
    '<a href="/forgot-password" target="_blank" rel="noopener">',
  );
  expect(html).toContain('<a href="/verify" target="_blank" rel="noopener">');
  // Without one: as before.
  const plain = await signUp({});
  expect(plain.status).toBe(303);
  expect(plain.headers.get("location")).toBe("/verify?notice=done");
  const login = await (await app.request(origin + "/login")).text();
  expect(login).toContain('<a href="/forgot-password">');
  expect(login).toContain('<a href="/verify">');
  // No request: sign-in. A dead or altered one: the expired alert, 400, no
  // notice and nothing carried.
  for (const query of ["", "?state=fictional-state"]) {
    const r = await app.request(origin + "/login/check-email" + query);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/login");
  }
  const expired = await sign(entries, {
    exp: Math.floor(Date.now() / 1000) - 1,
  });
  const altered = new URLSearchParams(request);
  altered.set("state", "fictional-other-state");
  for (const query of [expired, altered]) {
    const r = await app.request(origin + "/login/check-email?" + query);
    expect(r.status).toBe(400);
    const dead = await r.text();
    expect(dead).toContain(
      '<p role="alert" class="notice" id="refusal">This connection request expired. Sign in here, then start the connection again from your AI.</p>',
    );
    expect(dead).not.toContain(notice);
    expect(hidden(dead)).toEqual(["", "", ""]);
  }
});

test("a form posted with a dead connection request comes back without it, and native is never asked", async () => {
  const asked: Request[] = [];
  // Native holds the rate gate, the Turnstile check and the password check;
  // none of them may run.
  const { sign, app } = await consentFixture(
    async (request) => {
      asked.push(request);
      return Response.json({ error: "fixture_native_called" }, { status: 500 });
    },
    {
      AUTH_TURNSTILE_SITE_KEY: "0x4AAAAAAAfictional",
      AUTH_TURNSTILE_SECRET_KEY: "fictional-turnstile-secret",
    },
  );
  const origin = "https://auth.meetmilton.com";
  const entries: [string, string][] = [
    ["client_id", "fictional-assistant"],
    ["redirect_uri", "https://assistant.example.invalid/callback"],
    ["scope", "openid milton:read"],
    ["state", "fictional-state"],
  ];
  const expired = (
    await sign(entries, { exp: Math.floor(Date.now() / 1000) - 1 })
  ).toString();
  const post = async (action: string, fields: Record<string, string>) => {
    const r = await app.request(origin + "/form/" + action, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ oauth_query: expired, ...fields }).toString(),
    });
    return [r.status, await r.text()] as const;
  };
  const carried = (html: string) =>
    [...html.matchAll(/name="oauth_query" value="([^"]*)"/g)].map((m) => m[1]);
  const signInAlert =
    '<p role="alert" class="notice" id="refusal">This connection request expired. Sign in here, then start the connection again from your AI.</p>';
  const [signInStatus, signIn] = await post("signin", {
    email: "sam@example.com",
    password: "Fictional sign-in password",
  });
  expect(signInStatus).toBe(400);
  expect(signIn).toContain("<title>Sign in · Milton</title>");
  expect(signIn).toContain(signInAlert);
  expect(signIn).toContain('value="sam@example.com"');
  expect(carried(signIn)).toEqual(["", "", ""]);
  for (const provider of ["google", "github"]) {
    const [status, html] = await post("social", { provider });
    expect(status).toBe(400);
    expect(html).toContain(signInAlert);
    expect(carried(html)).toEqual(["", "", ""]);
  }
  const [signUpStatus, signUp] = await post("signup", {
    name: "Sam Rivera",
    email: "sam@example.com",
    password: "Fictional sign-up password",
    "cf-turnstile-response": "fictional-widget-token",
  });
  expect(signUpStatus).toBe(400);
  expect(signUp).toContain("<title>Create your account · Milton</title>");
  expect(signUp).toContain(
    '<p role="alert" class="notice" id="refusal">This connection request expired. Create your account here, then start the connection again from your AI.</p>',
  );
  expect(signUp).toContain('value="Sam Rivera"');
  expect(signUp).toContain('value="sam@example.com"');
  expect(carried(signUp)).toEqual(["", "", ""]);
  // A fresh widget for the next submit.
  expect(signUp).toContain(
    '<div class="cf-turnstile" data-sitekey="0x4AAAAAAAfictional" data-action="signup"></div>',
  );
  // Allow or Deny: consent's restart page, as its GET shows a dead request.
  for (const accept of ["true", "false"]) {
    const [status, html] = await post("consent", {
      accept,
      scope: "openid milton:read",
    });
    expect(status).toBe(400);
    expect(html).toContain("<title>Connect an AI · Milton</title>");
    expect(html).toContain(
      "<p>Expired or interrupted request? Start the connection again from your AI.</p>",
    );
    expect(html).not.toContain('action="/form/consent"');
  }
  expect(asked).toHaveLength(0);
});

test("a request that expires on the way to native gets the same expired page", async () => {
  // Live at the app's check; native's own hook then finds it dead.
  const { sign, app } = await consentFixture(async () =>
    Response.json({ error: "invalid_signature" }, { status: 400 }),
  );
  const origin = "https://auth.meetmilton.com";
  const live = (
    await sign([
      ["client_id", "fictional-assistant"],
      ["redirect_uri", "https://assistant.example.invalid/callback"],
      ["scope", "openid milton:read"],
      ["state", "fictional-state"],
    ])
  ).toString();
  const post = async (action: string, fields: Record<string, string>) => {
    const r = await app.request(origin + "/form/" + action, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ oauth_query: live, ...fields }).toString(),
    });
    return [r.status, await r.text()] as const;
  };
  const [signInStatus, signIn] = await post("signin", {
    email: "sam@example.com",
    password: "Fictional sign-in password",
  });
  expect(signInStatus).toBe(400);
  expect(signIn).toContain(
    "This connection request expired. Sign in here, then start the connection again from your AI.",
  );
  expect(signIn).not.toContain("fictional-state");
  const [signUpStatus, signUp] = await post("signup", {
    name: "Sam Rivera",
    email: "sam@example.com",
    password: "Fictional sign-up password",
  });
  expect(signUpStatus).toBe(400);
  expect(signUp).toContain(
    "This connection request expired. Create your account here, then start the connection again from your AI.",
  );
  expect(signUp).not.toContain("fictional-state");
  const [socialStatus, social] = await post("social", { provider: "github" });
  expect(socialStatus).toBe(400);
  expect(social).toContain("<title>Sign in · Milton</title>");
  expect(social).not.toContain("fictional-state");
  const [consentStatus, consent] = await post("consent", {
    accept: "true",
    scope: "openid milton:read",
  });
  expect(consentStatus).toBe(400);
  expect(consent).toContain(
    "<p>Expired or interrupted request? Start the connection again from your AI.</p>",
  );
  // Only native's 400 is that refusal: a 5xx with the same body stays an
  // uncertain outcome.
  const uncertain = await consentFixture(async () =>
    Response.json({ error: "invalid_signature" }, { status: 503 }),
  );
  const r = await uncertain.app.request(origin + "/form/signin", {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      oauth_query: (
        await uncertain.sign([
          ["client_id", "fictional-assistant"],
          ["redirect_uri", "https://assistant.example.invalid/callback"],
        ])
      ).toString(),
      email: "sam@example.com",
      password: "Fictional sign-in password",
    }).toString(),
  });
  expect(r.status).toBe(503);
  expect(await r.text()).not.toContain("This connection request expired.");
});

test("sign out and a new password answer with sign-in and their own notices, which no address shows", async () => {
  const { app } = await consentFixture(
    async () =>
      new Response(JSON.stringify({ status: true }), {
        headers: {
          "content-type": "application/json",
          "set-cookie": "fixture.session=; Max-Age=0; Path=/",
        },
      }),
  );
  const origin = "https://auth.meetmilton.com";
  for (const [action, fields, notice] of [
    ["signout", {}, "You’re signed out."],
    [
      "reset",
      { token: "fictional-reset-token", newPassword: "Fictional new password" },
      "Your password is set. Sign in to continue.",
    ],
  ] as const) {
    const r = await app.request(origin + "/form/" + action, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    // Native's success is the only source of the notice, and its cookies
    // (the cleared session) still reach the browser.
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()).toEqual([
      "fixture.session=; Max-Age=0; Path=/",
    ]);
    const html = await r.text();
    expect(html).toContain("<title>Sign in · Milton</title>");
    expect(html).toContain(`<p role="status" class="notice">${notice}</p>`);
    // A link cannot claim it.
    for (const value of ["signed-out", "password-set"]) {
      const linked = await (
        await app.request(origin + "/login?notice=" + value)
      ).text();
      expect(linked).not.toContain(notice);
    }
  }
});

test("native's sign-out pages render in Milton's page shell, keeping their status, cookies and confirmation form", async () => {
  const { createApp } = await import("../src/app.tsx");
  const { SECURITY_HEADERS } = await import("../src/http.ts");
  const assets = await versionedAssets();
  // Native's logout pages, byte for byte as @better-auth/oauth-provider
  // writes them, with the cookies it sets beside them.
  const nativePage = (
    title: string,
    body: string,
    status = 200,
    cookies: string[] = [],
  ) => {
    const headers = new Headers({
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "content-type": "text/html; charset=utf-8",
      pragma: "no-cache",
      "x-content-type-options": "nosniff",
    });
    for (const cookie of cookies) headers.append("set-cookie", cookie);
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
      { status, headers },
    );
  };
  const confirmCookie =
    "__Secure-better-auth.session_token.oauth_logout_confirmation=fictional; Path=/api/auth/oauth2/end-session/confirm; HttpOnly; Secure; SameSite=Lax";
  const cleared = [
    "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
    "__Secure-better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
  ];
  const confirmation = () =>
    nativePage(
      "Confirm logout",
      '<main><h1>Confirm logout</h1><p>Do you want to log out of this account?</p><form method="post" data-oidc-logout-confirmation action="https://auth.meetmilton.com/api/auth/oauth2/end-session/confirm"><button type="submit" name="action" value="confirm">Confirm logout</button></form></main>',
      200,
      [confirmCookie],
    );
  let answer: () => Response = confirmation;
  const app = createApp(
    {
      handler: async () => answer(),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const origin = "https://auth.meetmilton.com";
  const browser = { accept: "text/html", "sec-fetch-mode": "navigate" };
  const endSession = () =>
    app.request(
      origin + "/api/auth/oauth2/end-session?client_id=fictional-app",
      { headers: browser },
    );
  const confirm = () =>
    app.request(origin + "/api/auth/oauth2/end-session/confirm", {
      method: "POST",
      headers: {
        ...browser,
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "action=confirm",
    });
  const shell = (html: string, title: string) => {
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain(`<title>${title} · Milton</title>`);
    expect(html).toMatch(/<link rel="stylesheet" href="\/auth\.css[^"]*"/);
    expect(html).toContain("Milton<span>YOUR WRITING, KEPT.</span>");
    expect(html).toContain(`<h1>${title}</h1>`);
  };
  const secured = (r: Response) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      expect(r.headers.get(name)).toBe(value);
    expect(r.headers.get("content-security-policy")).toContain(
      "form-action 'self'",
    );
  };

  // The confirmation keeps native's form, so its POST works as before.
  let r = await endSession();
  expect(r.status).toBe(200);
  secured(r);
  expect(r.headers.getSetCookie()).toEqual([confirmCookie]);
  let html = await r.text();
  shell(html, "Sign out");
  expect(html).toContain("Do you want to sign out of Milton?");
  expect(html).toContain(
    '<form method="post" data-oidc-logout-confirmation="" action="https://auth.meetmilton.com/api/auth/oauth2/end-session/confirm"><button type="submit" name="action" value="confirm">Sign out</button></form>',
  );
  expect(html).not.toContain("Confirm logout");

  // Signed out, with native's note and its clearing cookies.
  answer = () =>
    nativePage(
      "Logged out",
      '<main><p data-oidc-logout-state="logged-out">Logged out. The requested post-logout redirect was not registered.</p></main>',
      200,
      cleared,
    );
  r = await confirm();
  expect(r.status).toBe(200);
  secured(r);
  expect(r.headers.getSetCookie()).toEqual(cleared);
  html = await r.text();
  shell(html, "Signed out");
  expect(html).toContain(
    '<p data-oidc-logout-state="logged-out">Logged out. The requested post-logout redirect was not registered.</p>',
  );
  expect(html).toContain('<p><a href="/login">Sign in</a></p>');

  // An error keeps its status; its text is decoded once and escaped again,
  // so native's escaped markup never becomes markup.
  answer = () =>
    nativePage(
      "Logout error",
      '<main><h1>Logout error</h1><p data-oidc-logout-state="error">&lt;script&gt;alert(1)&lt;/script&gt; &amp;lt; &quot;x&quot; &#39;y&#39;</p></main>',
      400,
      cleared,
    );
  for (const request of [endSession, confirm]) {
    r = await request();
    expect(r.status).toBe(400);
    secured(r);
    expect(r.headers.getSetCookie()).toEqual(cleared);
    html = await r.text();
    shell(html, "Sign-out error");
    expect(html).not.toContain("<script>");
    expect(html).toContain(
      '<p role="alert" class="notice" data-oidc-logout-state="error">&lt;script&gt;alert(1)&lt;/script&gt; &amp;lt; &quot;x&quot; &#39;y&#39;</p>',
    );
    expect(html).toContain('<p><a href="/login">Sign in</a></p>');
  }

  // JSON, other HTML and other routes keep native's response.
  answer = () =>
    Response.json(
      { error: "invalid_request", error_description: "fictional" },
      { status: 400 },
    );
  r = await endSession();
  expect(r.status).toBe(400);
  expect(r.headers.get("content-type")).toStartWith("application/json");
  expect(await r.json()).toEqual({
    error: "invalid_request",
    error_description: "fictional",
  });
  const other = "<!doctype html><html><body><p>Fictional</p></body></html>";
  answer = () =>
    new Response(other, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  r = await endSession();
  expect(await r.text()).toBe(other);
  answer = confirmation;
  r = await app.request(origin + "/api/auth/oauth2/authorize", {
    headers: browser,
  });
  expect(await r.text()).not.toContain("· Milton</title>");

  // A confirmation native redirects still continues on a fresh document.
  answer = () =>
    new Response(null, {
      status: 302,
      headers: [
        ["location", "https://app.meetmilton.com/auth/logged-out"],
        ...cleared.map((c) => ["set-cookie", c] as [string, string]),
      ],
    });
  r = await confirm();
  expect(r.status).toBe(200);
  expect(r.headers.getSetCookie()).toEqual(cleared);
  html = await r.text();
  shell(html, "Continue");
  expect(html).toContain(
    '<a href="https://app.meetmilton.com/auth/logged-out">Continue</a>',
  );
});

test("consent renders only a request the server signed: an altered, extended, expired or unsigned one shows no form and no client", async () => {
  const { sign, page } = await consentFixture();
  const entries: [string, string][] = [
    ["client_id", "fictional-ai-7Q"],
    ["redirect_uri", "https://assistant.example.invalid/callback"],
    ["scope", "openid milton:read"],
  ];
  const signed = await sign(entries);
  const restart =
    "Expired or interrupted request? Start the connection again from your AI.";
  // Untouched, or with its parameters in another order: the form, as before.
  const reordered = new URLSearchParams([...signed].reverse());
  for (const query of [signed, reordered]) {
    const r = await page(query);
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain('<form method="post" action="/form/consent">');
    expect(body).toContain("fictional-ai-7Q");
  }
  expect((await page(signed, "HEAD")).status).toBe(200);
  // What the page prints stays escaped.
  const markup = await (
    await page(
      await sign([
        ["client_id", "<script>alert(1)</script>"],
        ["redirect_uri", "https://assistant.example.invalid/callback"],
        ["scope", "openid milton:read"],
      ]),
    )
  ).text();
  expect(markup).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(markup).not.toContain("<script>alert");
  const changed = (name: string, value: string) => {
    const query = new URLSearchParams(signed);
    query.set(name, value);
    return query;
  };
  const appended = (name: string, value: string) => {
    const query = new URLSearchParams(signed);
    query.append(name, value);
    return query;
  };
  const refused: [string, URLSearchParams | string][] = [
    ["unsigned", new URLSearchParams(entries)],
    ["client_id changed", changed("client_id", "fictional-impostor")],
    ["scope widened", changed("scope", "openid milton:read milton:write")],
    ["client_id twice", appended("client_id", "fictional-impostor")],
    [
      "redirect_uri twice",
      appended("redirect_uri", "https://fictional-impostor.example/cb"),
    ],
    ["unsigned parameter added", appended("login_hint", "fictional-impostor")],
    ["sig twice", appended("sig", signed.get("sig")!)],
    [
      "expired",
      await sign(entries, { exp: Math.floor(Date.now() / 1000) - 1 }),
    ],
    ["another secret", await sign(entries, { secret: "f".repeat(64) })],
    ["empty", ""],
  ];
  for (const [label, query] of refused) {
    const r = await page(query);
    expect(r.status, label).toBe(400);
    const body = await r.text();
    expect(body, label).toContain(restart);
    expect(body, label).not.toContain("<form");
    expect(body, label).not.toContain("fictional-");
    expect(body, label).not.toContain("Allow connection");
  }
  expect((await page(changed("client_id", "x"), "HEAD")).status).toBe(400);
});

// The consent screen's address line: docs/accounts.md (the auth service).
const shownAt = (address: string) =>
  `<strong class="identifier"><bdi>${address}</bdi></strong>`;
const backTo = (address: string) =>
  `<p>Allow sends you back to ${shownAt(address)}.</p>`;
const thisComputer = (address: string) =>
  `<p>Allow sends you back to an app on this computer, at ${shownAt(address)}. Any app on this computer can use that address. Allow only if you started this yourself.</p>`;
const opensApp = (address: string) =>
  `<p>Allow opens an app on this device through ${shownAt(address)}.</p>`;
const restartLine =
  "Expired or interrupted request? Start the connection again from your AI.";

test("consent says where Allow sends the person back, from the signed redirect_uri, and shows no form for an address it cannot describe", async () => {
  const { sign, page } = await consentFixture();
  const consent = (redirect: string, clientId = "fictional-ai") =>
    sign([
      ["client_id", clientId],
      ["redirect_uri", redirect],
      ["scope", "openid milton:read"],
    ]);
  const accepted: [string, string][] = [
    [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      backTo("chatgpt.com/connector_platform_oauth_redirect"),
    ],
    [
      "http://localhost:53124/callback",
      thisComputer("localhost:53124/callback"),
    ],
    [
      "cursor://anysphere.cursor-mcp/oauth/callback",
      opensApp("cursor://anysphere.cursor-mcp/oauth/callback"),
    ],
    [
      "http://127.0.0.1:53124/callback",
      thisComputer("127.0.0.1:53124/callback"),
    ],
    ["http://localhost/cb", thisComputer("localhost/cb")],
    ["https://app.localhost/cb", thisComputer("app.localhost/cb")],
    ["https://app.localhost./cb", thisComputer("app.localhost./cb")],
    ["https://0.0.0.0:53124/cb", thisComputer("0.0.0.0:53124/cb")],
    ["https://[::]:53124/cb", thisComputer("[::]:53124/cb")],
    ["http://[::ffff:127.0.0.1]/cb", thisComputer("[::ffff:7f00:1]/cb")],
    ["https://2130706433/cb", thisComputer("127.0.0.1/cb")],
    [
      "com.example.app:/oauth/callback",
      opensApp("com.example.app:/oauth/callback"),
    ],
    ["https://203.0.113.7/cb", backTo("203.0.113.7/cb")],
    ["https://xn--chatgt-9ya.com/cb", backTo("xn--chatgt-9ya.com/cb")],
  ];
  for (const [redirect, line] of accepted) {
    const r = await page(await consent(redirect));
    expect(r.status, redirect).toBe(200);
    const body = await r.text();
    expect(body, redirect).toContain(
      `<p>The AI <strong class="identifier"><bdi>fictional-ai</bdi></strong> is asking to connect to your writing.`,
    );
    expect(body, redirect).toContain(line);
    expect(body, redirect).toContain(
      '<form method="post" action="/form/consent">',
    );
  }
  // A document client whose code goes to another host: both are shown.
  const cross = await (
    await page(
      await consent(
        "https://callback.example.net/oauth/done",
        "https://ai.example.com/oauth/client.json",
      ),
    )
  ).text();
  expect(cross).toContain(
    `<p>The AI ${shownAt("https://ai.example.com/oauth/client.json")} is asking`,
  );
  expect(cross).toContain(backTo("callback.example.net/oauth/done"));
  const refused: [string, URLSearchParams][] = [
    [
      "no redirect_uri",
      await sign([
        ["client_id", "fictional-ai"],
        ["scope", "openid milton:read"],
      ]),
    ],
    ["not a url", await consent("not a url")],
    ["plain http elsewhere", await consent("http://example.com/cb")],
    [
      "redirect_uri signed twice",
      await sign([
        ["client_id", "fictional-ai"],
        ["redirect_uri", "https://chatgpt.com/cb"],
        ["redirect_uri", "https://example.com/cb"],
        ["scope", "openid milton:read"],
      ]),
    ],
  ];
  for (const [label, query] of refused) {
    const r = await page(query);
    expect(r.status, label).toBe(400);
    const body = await r.text();
    expect(body, label).toContain(restartLine);
    expect(body, label).not.toContain("<form");
    expect(body, label).not.toContain("fictional-ai");
    expect(body, label).not.toContain("Allow");
  }
});

test("the consent address shows the parser's host and path, never user info, query or fragment, and warns for every same-computer host", async () => {
  const { Consent, redirectAddress } = await import("../src/screens.tsx");
  // Hosts the rule calls this computer, as typed in a redirect URI.
  const computer = [
    "localhost",
    "LOCALHOST",
    "localhost.",
    "app.localhost",
    "App.Localhost..",
    "127.0.0.1",
    "127.255.0.9",
    "2130706433",
    "0.0.0.0",
    "0.1.2.3",
    "[::1]",
    "[0:0:0:0:0:0:0:1]",
    "[::]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[::ffff:0.0.0.0]",
    "[::ffff:0:1]",
  ];
  const elsewhere = [
    "chatgpt.com",
    "ChatGPT.com",
    "xn--chatgt-9ya.com",
    "chatgрt.com",
    "203.0.113.7",
    "10.0.0.1",
    "1.0.0.127",
    "[2001:db8::1]",
    "localhost.example.com",
    "127.0.0.1.example.com",
  ];
  const paths = ["/cb", "/", "/oauth/a%20b/callback"];
  const hidden = [
    "fictional-user",
    "fictional-pass",
    "fictional-q",
    "fictional-f",
  ];
  let checked = 0;
  for (const scheme of [
    "https",
    "http",
    "cursor",
    "com.example.app",
    "ftp",
    "ws",
    "javascript",
    "data",
  ])
    for (const host of [...computer, ...elsewhere])
      for (const userinfo of ["", "fictional-user:fictional-pass@"])
        for (const port of ["", ":443", ":53124"])
          for (const path of paths)
            for (const tail of [
              "",
              "?fictional-q=1",
              "#fictional-f",
              "?fictional-q=1#fictional-f",
            ]) {
              const raw = `${scheme}://${userinfo}${host}${port}${path}${tail}`;
              const local = computer.includes(host);
              const expected =
                scheme === "https"
                  ? local
                    ? "computer"
                    : "web"
                  : scheme === "http"
                    ? local
                      ? "computer"
                      : null
                    : scheme === "cursor" || scheme === "com.example.app"
                      ? "app"
                      : null;
              const query = new URLSearchParams([
                ["client_id", "fictional-ai"],
                ["redirect_uri", raw],
                ["scope", "openid milton:read"],
              ]);
              const address = redirectAddress(query);
              expect(address?.kind ?? null, raw).toBe(expected);
              if (!address) continue;
              const url = new URL(raw);
              expect(address.shown, raw).toContain(url.hostname);
              expect(address.shown, raw).toContain(url.pathname);
              if (url.port)
                expect(address.shown, raw).toContain(":" + url.port);
              for (const word of hidden)
                expect(address.shown, raw).not.toContain(word);
              const html = String(Consent({ query, address }));
              expect(html, raw).toContain(shownAt(address.shown));
              expect(html.includes("Any app on this computer"), raw).toBe(
                expected === "computer",
              );
              // The hidden field carries the signed query back to native.
              const seen = html.replace(/<input type="hidden"[^>]*>/, "");
              for (const word of hidden) expect(seen, raw).not.toContain(word);
              checked++;
            }
  for (const scheme of ["com.example.app", "cursor"])
    for (const path of paths)
      for (const tail of ["", "?fictional-q=1#fictional-f"]) {
        const raw = `${scheme}:${path}${tail}`;
        const address = redirectAddress(
          new URLSearchParams([["redirect_uri", raw]]),
        );
        expect(address, raw).toEqual(
          scheme === "com.example.app"
            ? { kind: "app", shown: `${scheme}:${path}` }
            : null,
        );
      }
  expect(checked).toBeGreaterThan(1000);
  // No address, one the parser cannot read, or two: no form.
  for (const query of [
    new URLSearchParams([["client_id", "fictional-ai"]]),
    new URLSearchParams([["redirect_uri", "not a url"]]),
    new URLSearchParams([["redirect_uri", ""]]),
    new URLSearchParams([
      ["redirect_uri", "https://chatgpt.com/cb"],
      ["redirect_uri", "https://chatgpt.com/cb"],
    ]),
  ])
    expect(redirectAddress(query), query.toString()).toBeNull();
});

test("the Consent component shows a look-alike name as the parser's punycode", async () => {
  const { Consent, redirectAddress } = await import("../src/screens.tsx");
  const query = new URLSearchParams([
    ["client_id", "fictional-ai"],
    ["redirect_uri", "https://chatgрt.com/cb"],
    ["scope", "openid milton:read"],
  ]);
  const address = redirectAddress(query)!;
  const html = String(Consent({ query, address }));
  expect(html).toContain(backTo("xn--chatgt-frf.com/cb"));
  expect(html).not.toContain("chatgрt");
});

test("a Milton Voice sign-in gets its own screen: full control, no permission choice, the same-computer warning and a Deny", async () => {
  const { sign, page } = await consentFixture();
  const r = await page(
    await sign([
      ["client_id", "fictional-voice-app"],
      ["redirect_uri", "http://127.0.0.1:53124/callback"],
      ["scope", "offline_access milton:voice"],
      ["resource", "https://voice.meetmilton.com"],
    ]),
  );
  expect(r.status).toBe(200);
  const html = (await r.text()).replace(/\s+/g, " ");
  expect(html).toContain("<title>Sign in to Milton Voice · Milton</title>");
  expect(html).toContain("<h1>Sign in to Milton Voice</h1>");
  expect(html).toContain(
    'The app <strong class="identifier"><bdi>fictional-voice-app</bdi></strong> is asking for full control of Milton Voice: upload recordings, read every call transcript, rename speakers, delete recordings, and change your Voice settings, including whether your AIs may read transcripts. Only the Milton Voice app on your Mac needs this; your AIs never do. If an AI or a website asked you to approve this, choose Deny.',
  );
  expect(html).toContain(thisComputer("127.0.0.1:53124/callback"));
  expect(html).toContain(">Allow Milton Voice</button>");
  expect(html).toContain(">Deny</button>");
  expect(html).not.toContain('name="scope"');
  expect(html).not.toContain("Choose permission");
});

test("an auth form whose body is not UTF-8, over 16 KiB or holds NUL is refused before database access", async () => {
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  let touched = 0;
  const app = createApp(
    {
      pool: {
        query: async () => {
          touched++;
          throw new Error("fixture_database_refused");
        },
      },
      handler: async () => {
        touched++;
        throw new Error("fixture_native_refused");
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const post = async (action: string, body: BodyInit) => {
    const r = await app.request("https://auth.meetmilton.com/form/" + action, {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    });
    return [r.status, ((await r.json()) as { error: string }).error];
  };
  const over = new ReadableStream<Uint8Array>({
    start(c) {
      for (let n = 0; n <= 16384; n += 4096) c.enqueue(new Uint8Array(4096));
      c.close();
    },
  });
  expect(
    await post(
      "signup",
      new Uint8Array([0x65, 0x6d, 0x61, 0x69, 0x6c, 0x3d, 0xff]),
    ),
  ).toEqual([400, "invalid_body"]);
  expect(await post("signup", over)).toEqual([413, "request_too_large"]);
  // A body that breaks off mid-stream, as a client's abort does: Node reports
  // every reset, early close and bad chunk as ECONNRESET.
  const broken = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("email="));
      c.error(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
    },
  });
  expect(await post("signup", broken)).toEqual([400, "invalid_body"]);
  expect(await post("revoke", "sessionId=a%00b")).toEqual([
    400,
    "invalid_body",
  ]);
  // An escape that is not UTF-8, which URLSearchParams would store replaced,
  // or a bare %, beside which it can keep only each character's low byte.
  expect(await post("signup", "name=%FF&email=person%40example.com")).toEqual([
    400,
    "invalid_body",
  ]);
  expect(
    await post("signup", "name=字典%zz%41&email=person%40example.com"),
  ).toEqual([400, "invalid_body"]);
  expect(touched).toBe(0);
  // Native's post-login page, which no Milton flow reaches.
  const admission = await app.request("https://auth.meetmilton.com/admission");
  expect(admission.status).toBe(400);
  expect(await admission.text()).toContain("Connection needs a retry");
});

test("a failure reading a form body that is not the client's is answered as Milton's, not refused as theirs", async () => {
  const { createApp } = await import("../src/app.tsx");
  const { boundedBody } = await import("../src/http.ts");
  const assets = await versionedAssets();
  const app = createApp(
    {
      pool: { query: async () => ({ rows: [] }) },
      handler: async () => new Response(null, { status: 204 }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  // What Milton's own code or the runtime can throw mid-read, none of it a
  // client's doing.
  const internal = [
    new RangeError("Array buffer allocation failed"),
    new TypeError("Cannot read properties of undefined (reading 'byteLength')"),
    Object.assign(new TypeError("Invalid state: ReadableStream is locked"), {
      code: "ERR_INVALID_STATE",
    }),
    Object.assign(new Error("fixture internal assertion"), {
      code: "ERR_INTERNAL_ASSERTION",
    }),
    Object.assign(new Error("ENOMEM: not enough memory"), { code: "ENOMEM" }),
  ];
  const failing = (error: Error) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("email="));
        c.error(error);
      },
    });
  for (const error of internal) {
    await expect(
      boundedBody(
        new Request("https://x/", {
          method: "POST",
          body: failing(error),
          duplex: "half",
        } as RequestInit),
      ),
    ).rejects.toBe(error);
    const r = await app.request("https://auth.meetmilton.com/form/signup", {
      method: "POST",
      headers: {
        origin: "https://auth.meetmilton.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: failing(error),
      duplex: "half",
    } as RequestInit);
    // The catch-all's page, not the client's 400 refusal.
    expect([String(error), r.status, await r.text()]).toEqual([
      String(error),
      503,
      expect.stringContaining("Please try again"),
    ]);
  }
  // The decode step too: only bytes that are not UTF-8 are the client's.
  const decode = spyOn(TextDecoder.prototype, "decode").mockImplementation(
    () => {
      throw new RangeError("fixture decoder failure");
    },
  );
  try {
    await expect(
      boundedBody(new Request("https://x/", { method: "POST", body: "a=b" })),
    ).rejects.toThrow("fixture decoder failure");
  } finally {
    decode.mockRestore();
  }
});

test("form fields refuse an escape that is not UTF-8 or a % that starts none", async () => {
  const { formFields, unusableInput } = await import("../src/http.ts");
  expect(formFields("a=%FF")).toBeUndefined();
  expect(formFields("a=%E2%82")).toBeUndefined();
  expect(formFields("%ED%A0%80=b")).toBeUndefined();
  // A browser sends a typed % as %25. A bare one is refused: with a literal
  // non-ASCII character and an escape beside it, Node's URLSearchParams
  // keeps only the low byte of each character ("字典%zz%41" as "Wx%zzA").
  expect(formFields("a=%ZZ")).toBeUndefined();
  expect(formFields("b=100%")).toBeUndefined();
  expect(formFields("a=%g0")).toBeUndefined();
  expect(formFields("a=%0g")).toBeUndefined();
  expect(formFields("name=字典%zz%41")).toBeUndefined();
  expect(formFields("a=100%25&b=%25zz")?.get("b")).toBe("%zz");
  expect(formFields("a=%E2%82%AC+%F0%9F%94%92&b=🔒")?.get("a")).toBe("€ 🔒");
  expect(formFields("a=%25FF")?.get("a")).toBe("%FF");
  // Text and keys at any depth, arrays and objects alike.
  expect(unusableInput({ a: [{ b: "c\0" }] })).toBe(true);
  expect(unusableInput({ a: { b: { c: "\ud800" } } })).toBe(true);
  expect(unusableInput({ a: { constructor: 1 } })).toBe(true);
  expect(unusableInput({ a: [{ b: "c" }], d: "é 🔒" })).toBe(false);
  // Lower-case hex is an escape too, and `+` (a space) opens no sequence.
  expect(formFields("a=%ff")).toBeUndefined();
  expect(formFields("a=%e2%82%ac")?.get("a")).toBe("€");
  expect(formFields("a=x+%FF")).toBeUndefined();
  expect(formFields("a=%E2%82&b=%AC")).toBeUndefined();
  expect(formFields("a=%E2%82a%AC")).toBeUndefined();
  // The decoder's edges: overlong forms, surrogates and past U+10FFFF are
  // refused; the first and last of each length are kept.
  for (const bad of ["%C0%80", "%E0%80%80", "%ED%A0%80", "%F0%80%80%80"])
    expect([bad, formFields("a=" + bad)]).toEqual([bad, undefined]);
  for (const bad of ["%F4%90%80%80", "%F5%80%80%80", "%80", "%C2"])
    expect([bad, formFields("a=" + bad)]).toEqual([bad, undefined]);
  for (const good of [
    "%C2%80",
    "%DF%BF",
    "%E0%A0%80",
    "%ED%9F%BF",
    "%EE%80%80",
    "%EF%BF%BF",
  ])
    expect([good, formFields("a=" + good)?.get("a")]).toEqual([
      good,
      decodeURIComponent(good),
    ]);
  for (const good of ["%F0%90%80%80", "%F4%8F%BF%BF", "%7F"])
    expect([good, formFields("a=" + good)?.get("a")]).toEqual([
      good,
      decodeURIComponent(good),
    ]);
  // Every member a plain object inherits, at any depth. `prototype` is not
  // one: a plain object has none, and nothing reads it when the object is
  // turned into text; `constructor`, its only way in, is refused.
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, name, { value: 1, enumerable: true });
    expect([name, unusableInput({ a: [nested] })]).toEqual([name, true]);
  }
  expect(unusableInput({ a: { prototype: 1 } })).toBe(false);
});

test("form escapes are checked in one pass, each character visited once", async () => {
  const { escapesDecode } = await import("../src/http.ts");
  // The shapes that cost most before: a `%` that is not an escape, escapes
  // that keep a sequence open, and astral characters, at 16 KiB and 1 MiB.
  for (const unit of [
    "%",
    "a%",
    "%zz",
    "😀%",
    "%41",
    "%F0%9F%98%80",
    "k%41=v&",
  ])
    for (const size of [16384, 1048576]) {
      const raw = unit.repeat(Math.ceil(size / unit.length));
      const count = { steps: 0 };
      escapesDecode(raw, count);
      expect(count.steps).toBeLessThanOrEqual(raw.length);
    }
});

test("static assets cache by content version and keep the other security headers", async () => {
  const { rmSync } = await import("node:fs");
  const { createApp } = await import("../src/app.tsx");
  const { SECURITY_HEADERS } = await import("../src/http.ts");
  const assets = await versionedAssets();
  const app = createApp(
    {
      handler: async () => Response.json({ ok: true }),
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const call = (path: string, headers: Record<string, string> = {}) =>
    app.request("https://auth.meetmilton.com" + path, { headers });
  const login = await call("/login");
  const html = await login.text();
  // Without a doctype the browser renders in quirks mode.
  expect(html).toStartWith('<!doctype html><html lang="en">');
  const css = html.match(/href="(\/auth\.css\?v=[\w-]{16})"/)?.[1];
  // Only the Latin JetBrains Mono is preloaded; the master loads on demand.
  expect(html).not.toContain("jetbrains-mono-regular");
  const fonts = ["geist-latin-variable", "jetbrains-mono-latin"].map(
    (font) =>
      html.match(
        new RegExp(
          `<link rel="preload" href="(/fonts/${font}\\.woff2\\?v=[\\w-]{16})" as="font" type="font/woff2" crossorigin="anonymous"`,
        ),
      )?.[1],
  );
  expect(html).toMatch(/href="\/favicon\.svg\?v=[\w-]{16}"/);
  expect(css).toBeDefined();
  expect(await (await call(css!)).text()).toContain(`url("${fonts[0]}")`);
  const immutable = "public, max-age=31536000, immutable";
  const others = Object.entries(SECURITY_HEADERS).filter(
    ([name]) => name !== "cache-control",
  );
  const compressed = await call(css!, { "accept-encoding": "br, gzip" });
  expect(compressed.headers.get("content-encoding")).toBe("br");
  expect(compressed.headers.get("vary")).toBe("Accept-Encoding");
  for (const r of [
    compressed,
    ...(await Promise.all(fonts.map((f) => call(f!)))),
  ]) {
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe(immutable);
    for (const [name, value] of others) expect(r.headers.get(name)).toBe(value);
  }
  // Legacy URLs revalidate; pages, API, health and refusals stay no-store.
  for (const path of ["/auth.css", "/fonts/geist-latin-variable.woff2"]) {
    const r = await call(path);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    for (const [name, value] of others) expect(r.headers.get(name)).toBe(value);
  }
  const ok = await call("/api/auth/ok");
  expect(await ok.json()).toEqual({ ok: true });
  for (const r of [
    login,
    ok,
    await call("/health"),
    await call("/missing"),
    await call("/fonts/missing.woff2"),
    await app.request("https://auth.meetmilton.com/auth.css", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    }),
  ])
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      expect(r.headers.get(name)).toBe(value);
});

test("built public assets serve only manifest fonts and never unmanifested files under /fonts/", async () => {
  const { createApp } = await import("../src/app.tsx");
  const { buildPublicAssets } = await import("../scripts/build.ts");
  const assets = mkdtempSync(join(tmpdir(), "milton-auth-public-"));
  try {
    await buildPublicAssets(assets);
    expect(existsSync(join(assets, "fonts/geist-OFL.txt"))).toBe(true);
    const app = createApp(
      {
        handler: async () => Response.json({ ok: true }),
      } as unknown as import("../src/provider.ts").AuthService,
      assets,
    );
    const license = await app.request(
      "https://auth.meetmilton.com/fonts/geist-OFL.txt",
    );
    expect(license.status).toBe(404);
    const css = readFileSync(join(assets, "auth.css"), "utf8");
    const fontPaths = [...new Set(css.match(/\/fonts\/[^)"'?#]+/g) ?? [])];
    expect(fontPaths.length).toBeGreaterThanOrEqual(3);
    const versionedFonts = [...new Set(css.match(/\/fonts\/[^)"'#]+/g) ?? [])];
    expect(versionedFonts.length).toBe(fontPaths.length);
    for (const url of versionedFonts) {
      const r = await app.request("https://auth.meetmilton.com" + url);
      expect([url, r.status]).toEqual([url, 200]);
      expect(r.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(r.headers.get("cache-control")).not.toBe("no-store");
    }
    for (const path of fontPaths) {
      const r = await app.request("https://auth.meetmilton.com" + path);
      expect([path, r.status]).toEqual([path, 200]);
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(r.headers.get("cache-control")).not.toBe("no-store");
    }
  } finally {
    rmSync(assets, { recursive: true, force: true });
  }
});

test("form actions reject prototype keys as 404 unknown_action without logging or calling native, and refusal messages ignore prototype keys", async () => {
  const { createApp } = await import("../src/app.tsx");
  const assets = await versionedAssets();
  let handlerCalls = 0;
  let poolCalls = 0;
  let nativeStatus = 400;
  let nativeBody: Record<string, unknown> = { error: "toString" };
  const app = createApp(
    {
      pool: {
        query: async () => {
          poolCalls++;
          return { rows: [] };
        },
      },
      handler: async () => {
        handlerCalls++;
        return Response.json(nativeBody, { status: nativeStatus });
      },
    } as unknown as import("../src/provider.ts").AuthService,
    assets,
  );
  rmSync(assets, { recursive: true, force: true });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const action of ["toString", "constructor", "__proto__", "valueOf"]) {
      const r = await app.request(
        "https://auth.meetmilton.com/form/" + action,
        {
          method: "POST",
          headers: {
            origin: "https://auth.meetmilton.com",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "email=person%40example.com",
        },
      );
      expect([action, r.status]).toEqual([action, 404]);
      expect(await r.json()).toEqual({ error: "unknown_action" });
    }
    expect(handlerCalls).toBe(0);
    expect(poolCalls).toBe(0);
    expect(logged.mock.calls).toEqual([]);

    for (const errorKey of [
      "toString",
      "constructor",
      "__proto__",
      "valueOf",
    ]) {
      nativeStatus = 400;
      nativeBody = { error: errorKey };
      const r = await app.request("https://auth.meetmilton.com/form/signin", {
        method: "POST",
        headers: {
          origin: "https://auth.meetmilton.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=person%40example.com&password=not-a-real-password",
      });
      expect([errorKey, r.status]).toEqual([errorKey, 400]);
      const html = await r.text();
      expect(html).toContain(
        "This request could not be completed. Check your details or request a new link.",
      );
      expect(html).not.toContain("function ");
      expect(html).not.toContain("[native code]");
    }
    expect(logged.mock.calls).toEqual([]);
  } finally {
    logged.mockRestore();
  }
});

test("hasDuplicateFormKeys checks duplicate keys in a single O(N) pass without getAll", async () => {
  const { hasDuplicateFormKeys } = await import("../src/http.ts");
  const getAllSpy = spyOn(URLSearchParams.prototype, "getAll");
  try {
    expect(hasDuplicateFormKeys(new URLSearchParams(""))).toBe(false);
    expect(hasDuplicateFormKeys(new URLSearchParams("a=1&b=2&c=3"))).toBe(
      false,
    );
    expect(hasDuplicateFormKeys(new URLSearchParams("a=1&b=2&a=3"))).toBe(true);
    expect(hasDuplicateFormKeys(new URLSearchParams("a=1&a=2"))).toBe(true);
    expect(hasDuplicateFormKeys(new URLSearchParams("a=&a="))).toBe(true);
    expect(hasDuplicateFormKeys(new URLSearchParams("=1&=2"))).toBe(true);

    const uniqueEntries: [string, string][] = Array.from(
      { length: 20_000 },
      (_, i) => [`k${i}`, "v"],
    );
    expect(hasDuplicateFormKeys(new URLSearchParams(uniqueEntries))).toBe(
      false,
    );
    uniqueEntries.push(["k0", "dup"]);
    expect(hasDuplicateFormKeys(new URLSearchParams(uniqueEntries))).toBe(true);
    expect(getAllSpy).not.toHaveBeenCalled();
  } finally {
    getAllSpy.mockRestore();
  }
});

test("app-forms tables are frozen null-prototype records and pure helpers classify refusals and build requests", async () => {
  const {
    FORM_ACTIONS,
    FORM_MESSAGES,
    FORM_REFUSED_MESSAGE,
    buildFormNativeRequest,
    classifyFormRefusal,
    formSuccessDestination,
    parseFormSubmission,
  } = await import("../src/app-forms.ts");

  expect(Object.getPrototypeOf(FORM_ACTIONS)).toBeNull();
  expect(Object.isFrozen(FORM_ACTIONS)).toBe(true);
  expect(Object.getPrototypeOf(FORM_MESSAGES)).toBeNull();
  expect(Object.isFrozen(FORM_MESSAGES)).toBe(true);

  const signupFields = new URLSearchParams({
    name: "Sam",
    email: "sam@example.com",
    oauth_query: "sig=abc&client_id=cid",
  });
  expect(
    classifyFormRefusal(
      "signup",
      400,
      { error: "password_policy" },
      signupFields,
    ),
  ).toEqual({
    kind: "form",
    action: "signup",
    query: new URLSearchParams("sig=abc&client_id=cid"),
    typed: { name: "Sam", email: "sam@example.com" },
    refusal: {
      alert: FORM_MESSAGES.password_policy,
      status: 400,
      refused: { field: "password" },
    },
  });

  expect(
    classifyFormRefusal(
      "change",
      400,
      { error: "password_policy" },
      new URLSearchParams(),
    ),
  ).toEqual({
    kind: "form",
    action: "change",
    refusal: {
      alert: FORM_MESSAGES.password_policy,
      status: 400,
      refused: { field: "newPassword" },
    },
  });

  expect(
    classifyFormRefusal(
      "reset",
      400,
      { error: "password_policy" },
      new URLSearchParams({ token: "tok-1" }),
    ),
  ).toEqual({
    kind: "form",
    action: "reset",
    token: "tok-1",
    refusal: {
      alert: FORM_MESSAGES.password_policy,
      status: 400,
      refused: { field: "newPassword" },
    },
  });

  expect(
    classifyFormRefusal(
      "signin",
      401,
      { code: "INVALID_EMAIL_OR_PASSWORD" },
      new URLSearchParams({ email: "sam@example.com" }),
    ),
  ).toEqual({
    kind: "form",
    action: "signin",
    query: new URLSearchParams(),
    email: "sam@example.com",
    refusal: {
      alert: FORM_MESSAGES.INVALID_EMAIL_OR_PASSWORD,
      status: 400,
      refused: {},
    },
  });

  // Dead reset token falls through to try_again targeting /forgot-password.
  expect(
    classifyFormRefusal(
      "reset",
      400,
      { code: "INVALID_TOKEN" },
      new URLSearchParams({ token: "expired" }),
    ),
  ).toEqual({
    kind: "try_again",
    alert: FORM_REFUSED_MESSAGE,
    retry: "/forgot-password",
    status: 400,
  });

  // Prototype keys in native error payloads never resolve Object.prototype members.
  for (const protoKey of ["toString", "constructor", "__proto__", "valueOf"]) {
    expect(
      classifyFormRefusal(
        "signin",
        400,
        { error: protoKey },
        new URLSearchParams(),
      ),
    ).toEqual({
      kind: "form",
      action: "signin",
      query: new URLSearchParams(),
      email: undefined,
      refusal: {
        alert: FORM_REFUSED_MESSAGE,
        status: 400,
        refused: undefined,
      },
    });
  }

  // 503 captcha_unavailable keeps its specific copy; generic 503 uses uncertain copy.
  expect(
    classifyFormRefusal(
      "signup",
      503,
      { error: "captcha_unavailable" },
      signupFields,
    ),
  ).toEqual({
    kind: "try_again",
    alert: FORM_MESSAGES.captcha_unavailable,
    retry: "/signup",
    status: 503,
  });
  expect(
    classifyFormRefusal(
      "signup",
      503,
      { error: "retryable_dependency_failure" },
      signupFields,
    ),
  ).toEqual({
    kind: "try_again",
    alert:
      "Milton could not confirm the outcome. Try signing in or request a new link before repeating a security change.",
    retry: "/signup",
    status: 503,
  });

  // 429 rate limit preserves status 429 both inline and on try_again.
  expect(classifyFormRefusal("signin", 429, {}, new URLSearchParams())).toEqual(
    {
      kind: "form",
      action: "signin",
      query: new URLSearchParams(),
      email: undefined,
      refusal: {
        alert: FORM_MESSAGES.rate_limited,
        status: 429,
        refused: undefined,
      },
    },
  );
  expect(
    classifyFormRefusal(
      "verify-email",
      429,
      { error: "rate_limited" },
      new URLSearchParams(),
    ),
  ).toEqual({
    kind: "try_again",
    alert: FORM_MESSAGES.rate_limited,
    retry: "/verify",
    status: 429,
  });

  // Custom authOrigin works cleanly on pure parsing & native request builders.
  const customOrigin = "https://auth.example.test";
  const parsed = await parseFormSubmission(
    new Request(customOrigin + "/form/signup", {
      method: "POST",
      headers: {
        origin: customOrigin,
        "content-type": "application/x-www-form-urlencoded",
        "x-captcha-response": "browser-spoofed",
      },
      body: "email=sam%40example.com&oauth_query=&cf-turnstile-response=widget-token",
    }),
    "signup",
    customOrigin,
  );
  expect(parsed instanceof Response).toBe(false);
  if (!(parsed instanceof Response)) {
    const native = buildFormNativeRequest(
      parsed,
      new Headers({
        "x-captcha-response": "browser-spoofed",
        "content-length": "999",
      }),
      customOrigin,
    );
    expect(native.url).toBe(customOrigin + "/api/auth/sign-up/email");
    expect(native.headers.get("content-type")).toBe("application/json");
    expect(native.headers.get("content-length")).toBeNull();
    expect(native.headers.get("x-captcha-response")).toBe("widget-token");
    expect(await native.json()).toEqual({
      email: "sam@example.com",
      callbackURL: customOrigin + "/security",
    });
  }

  expect(formSuccessDestination("signin")).toBe("/login?notice=done");
  expect(formSuccessDestination("signup")).toBe("/verify?notice=done");
  expect(formSuccessDestination("forgot")).toBe("/forgot-password?notice=done");
  expect(formSuccessDestination("change")).toBe("/security?notice=done");
});
