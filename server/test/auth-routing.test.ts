import { expect, spyOn, test } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { createMiltonApp } from "../src/index";
import { navigation, page } from "../src/pages";
import { finalizeBrowserResponse, route, type BrowserEnv } from "../src/route";
import { StoreError } from "../src/store";
import { localAsset } from "../src/assets";
import {
  appFor,
  appOrigin,
  browser,
  clientSettings,
  issuer,
  pageFixture,
  protocolFixture,
  resource,
  serviceFronts,
} from "./auth-fixtures";

test("Cloud Run app serves only canonical browser routes and public assets", async () => {
  const { createCloudApp } = await import("../src/cloud-app");
  const app = createCloudApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin: "https://app.example",
    ...clientSettings,
  });
  const request = (path: string, host = "app.example", method = "GET") =>
    app(
      new Request(`https://${host}${path}`, {
        method,
        headers: { Host: host },
      }),
    );
  expect((await request("/health")).status).toBe(200);
  expect((await request("/mcp")).status).toBe(404);
  for (const [path, type] of [
    ["/milton.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "image/svg+xml"],
    ["/favicon.ico", "image/x-icon"],
    ["/fonts/jetbrains-mono-regular.woff2", "font/woff2"],
    ["/fonts/geist-latin-variable.woff2", "font/woff2"],
  ] as const) {
    const asset = await request(path);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("Content-Type")).toBe(type);
    expect(asset.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect((await request(path, "app.example", "POST")).status).toBe(405);
    expect(await (await request(path, "app.example", "HEAD")).text()).toBe("");
    expect((await request(path, "revision.run.app")).status).toBe(403);
  }
  for (const path of ["/.env", "/src/config.ts", "/fonts/%2e%2e/.env"])
    expect((await request(path)).status).toBe(404);
  expect((await request("/health", "mcp.example")).status).toBe(403);
  // Admission is the separate milton-admit service, never the public app.
  for (const path of [
    "/internal/auth/admit",
    "/internal/auth/preserve-eligibility",
  ])
    expect((await request(path, "app.example", "POST")).status).toBe(404);
});

test("the admission role serves auth's two calls and nothing else", async () => {
  const { createAdmitApp } = await import("../src/index");
  const { admitRuntimeConfig } = await import("../src/config");
  const env = {
    NODE_ENV: "production",
    AUTH_ISSUER: issuer,
    AUTH_ADMISSION_SECRET: clientSettings.admissionSecret,
    MILTON_TRIAL_FINGERPRINT_KEY: clientSettings.trialFingerprintKey,
  };
  // It needs no browser, OIDC client or MCP setting, and refuses without its own.
  const app = createAdmitApp(admitRuntimeConfig(env));
  for (const missing of ["AUTH_ADMISSION_SECRET", "AUTH_ISSUER"])
    expect(() => admitRuntimeConfig({ ...env, [missing]: undefined })).toThrow(
      StoreError,
    );
  // Stripe for trials, but never the webhook secret; key and price come together.
  const stripe = {
    STRIPE_SECRET_KEY: "rk_test_fixtureNotAKey",
    STRIPE_PRICE_ID: "price_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixtureNotASecret",
  };
  expect(admitRuntimeConfig({ ...env, ...stripe }).billing).toEqual({
    secretKey: stripe.STRIPE_SECRET_KEY,
    priceId: stripe.STRIPE_PRICE_ID,
  });
  expect(() =>
    admitRuntimeConfig({ ...env, STRIPE_SECRET_KEY: stripe.STRIPE_SECRET_KEY }),
  ).toThrow(StoreError);
  const request = (path: string, method = "POST") =>
    app(new Request(`https://milton-admit.example.run.app${path}`, { method }));
  for (const path of [
    "/internal/auth/admit",
    "/internal/auth/preserve-eligibility",
  ]) {
    // Routed to admission, which refuses a missing bearer before anything else.
    expect((await request(path)).status).toBe(401);
    expect((await request(path, "GET")).status).toBe(405);
  }
  for (const path of [
    "/",
    "/health",
    "/mcp",
    "/login",
    "/billing/webhook",
    "/internal/auth",
    "/internal/auth/admit/",
    "/milton.css",
  ]) {
    expect((await request(path)).status).toBe(404);
    expect((await request(path, "GET")).status).toBe(404);
  }
});

test("page fonts and favicons are local while other browser restrictions stay closed", async () => {
  const response = page("Example", "<p>Example</p>");
  expect(response.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  );
  const html = await response.text();
  expect(html).toMatch(/href="\/favicon\.svg\?v=[\w-]{16}"/);
  expect(html).toMatch(/href="\/favicon\.ico\?v=[\w-]{16}"/);
  const { localAsset } = await import("../src/assets");
  for (const path of [
    "/fonts/unknown.woff2",
    "/fonts/../secret",
    "/fonts/%2e%2e/secret",
    "/src/pages.ts",
  ])
    expect(localAsset(new Request(appOrigin + path))).toBeNull();
});

test("pages link content-versioned assets that cache for a year; legacy URLs revalidate", async () => {
  const response = page("Example", "<p>Example</p>");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const html = await response.text();
  const linked = (pattern: RegExp) => html.match(pattern)?.[1] ?? "missing";
  const css = linked(
    /<link rel="stylesheet" href="(\/milton\.css\?v=[\w-]{16})"/,
  );
  const svg = linked(/href="(\/favicon\.svg\?v=[\w-]{16})"/);
  const fonts = ["geist-latin-variable", "jetbrains-mono-latin"].map((font) =>
    linked(
      new RegExp(
        `<link rel="preload" href="(/fonts/${font}\\.woff2\\?v=[\\w-]{16})" as="font" type="font/woff2" crossorigin="anonymous"`,
      ),
    ),
  );
  expect(html).not.toContain("jetbrains-mono-regular");
  const get = (path: string, headers: Record<string, string> = {}) =>
    localAsset(new Request(appOrigin + path, { headers }))!;
  const immutable = "public, max-age=31536000, immutable";
  const stylesheet = await get(css).text();
  for (const font of fonts) expect(stylesheet).toContain(`url(${font})`);
  // JetBrains Mono is the README's Latin subset plus the master for the rest
  // of Unicode, so Latin-only text never fetches the master. They share only
  // the combining marks, so a non-Latin letter and its mark render together.
  const ranges = (list: string) =>
    [...list.matchAll(/U\+([\dA-F?]+)(?:-([\dA-F]+))?/gi)].map(([, lo, hi]) =>
      [lo!.replaceAll("?", "0"), hi ?? lo!.replaceAll("?", "F")].map((n) =>
        parseInt(n, 16),
      ),
    );
  const [latin, master] = ["latin", "regular"].map((file) => {
    const rule = [...stylesheet.matchAll(/@font-face\s*\{([^}]*)\}/g)].find(
      ([face]) => face.includes(`/fonts/jetbrains-mono-${file}.woff2?v=`),
    )![1]!;
    return {
      url: /url\(([^)]*)\)/.exec(rule)![1]!,
      ranges: ranges(/unicode-range:([^;]*)/.exec(rule)![1]!),
    };
  });
  const readme = await Bun.file(
    new URL("../../packages/theme/README.md", import.meta.url),
  ).text();
  expect(latin!.url).toBe(fonts[1]!);
  expect(latin!.ranges).toEqual(
    ranges(/--unicodes="([^"]*)"/.exec(readme)![1]!),
  );
  const covers = (list: number[][], c: number) =>
    list.some(([lo, hi]) => lo! <= c && c <= hi!);
  const wrong: number[] = [];
  for (let c = 0; c < 0x110000; c++) {
    const [l, m] = [latin!, master!].map((face) => covers(face.ranges, c));
    if (!(l || m) || (l && m) !== (c >= 0x300 && c <= 0x36f)) wrong.push(c);
  }
  expect(wrong).toEqual([]);
  fonts.push(master!.url);
  for (const [path, type] of [
    [css, "text/css; charset=utf-8"],
    [svg, "image/svg+xml"],
  ] as const) {
    const plain = get(path);
    expect(plain.headers.get("Content-Encoding")).toBeNull();
    const bytes = Buffer.from(await plain.arrayBuffer());
    for (const [accept, coding, decode] of [
      ["br, gzip", "br", brotliDecompressSync],
      ["gzip", "gzip", gunzipSync],
    ] as const) {
      const r = get(path, { "Accept-Encoding": accept });
      expect(r.headers.get("Content-Type")).toBe(type);
      expect(r.headers.get("Cache-Control")).toBe(immutable);
      expect(r.headers.get("Content-Encoding")).toBe(coding);
      expect(r.headers.get("Vary")).toBe("Accept-Encoding");
      const encoded = Buffer.from(await r.arrayBuffer());
      expect(encoded.byteLength).toBeLessThan(bytes.byteLength);
      expect(decode(encoded).equals(bytes)).toBe(true);
    }
  }
  for (const font of fonts) {
    const r = get(font, { "Accept-Encoding": "br, gzip" });
    expect(r.headers.get("Content-Type")).toBe("font/woff2");
    expect(r.headers.get("Cache-Control")).toBe(immutable);
    expect(r.headers.get("Content-Encoding")).toBeNull();
  }
  for (const path of [
    "/milton.css",
    "/favicon.ico",
    "/fonts/geist-latin-variable.woff2",
    css.replace(/v=.*/, "v=stale"),
  ]) {
    const r = get(path);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-cache");
    const again = get(path, { "If-None-Match": r.headers.get("ETag")! });
    expect(again.status).toBe(304);
    expect(again.headers.get("Cache-Control")).toBe("no-cache");
    expect(await again.text()).toBe("");
  }
});

test("navigation accepts native Allow/Deny callbacks while rejecting unsafe destinations", async () => {
  for (const result of ["code=fixture-code", "error=access_denied"]) {
    const response = navigation(
      "cursor://anysphere.cursor-mcp/oauth/callback?" +
        result +
        "&state=fixture",
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      'href="cursor://anysphere.cursor-mcp/oauth/callback?' +
        result +
        '&amp;state=fixture"',
    );
    expect(html).toContain('http-equiv="refresh"');
  }
  for (const target of [
    "native+app:/oauth/callback",
    "com.example.app:/oauth/callback",
    "https://client.example/callback",
    "http://localhost:9999/callback",
    "http://127.0.0.1:9999/callback",
    "http://[::1]:9999/callback",
  ])
    expect(navigation(target).status).toBe(200);
  for (const target of [
    "javascript:alert(1)",
    "data:text/html,fixture",
    "vbscript:msgbox(1)",
    "file:///tmp/fixture",
    "blob:https://client.example/fixture",
    "http://client.example/callback",
    "https://user:pass@client.example/callback",
    "cursor://user:pass@anysphere.cursor-mcp/oauth/callback",
    "https://client.example/callback\r\nfixture",
    "cursor://anysphere.cursor-mcp/oauth/callback\nfixture",
  ])
    expect(() => navigation(target)).toThrow(
      "The sign-in destination is unavailable.",
    );
});

test("resource discovery is public and browser mutations reject foreign origins", async () => {
  const app = createMiltonApp({
    issuer,
    resource,
    appOrigin,
    ...clientSettings,
  });
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const reply = await app(
      new Request(appOrigin + path, { headers: { Host: "localhost:3001" } }),
    );
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["milton:read", "milton:write"],
    });
  }
  const denied = await app(
    new Request(appOrigin + "/logout", {
      method: "POST",
      headers: {
        Host: "localhost:3001",
        Origin: "https://evil.example",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "csrf=bad&provider=google",
    }),
  );
  expect(denied.status).toBe(403);
  expect(
    (
      await app(
        new Request(appOrigin + "/api/auth/admin/list-users", {
          headers: { Host: "localhost:3001" },
        }),
      )
    ).status,
  ).toBe(404);
});

test("behind Cloud Run, a same-origin Origin: null form post passes on the canonical host only", async () => {
  const { createCloudApp } = await import("../src/cloud-app");
  const app = createCloudApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin: "https://app.example",
    ...clientSettings,
  });
  const csrf = "a".repeat(43);
  // TLS ends at Google's front end, so Node sees http: and the Host header.
  const post = (
    headers: Record<string, string>,
    body = new URLSearchParams({ csrf }),
  ) =>
    app(
      new Request("http://app.example/assistants/disconnect", {
        method: "POST",
        headers: {
          Host: "app.example",
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
          Cookie: "__Host-milton-csrf=" + csrf,
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body,
      }),
    );
  try {
    // Past the CSRF check, a signed-out browser is asked to sign in.
    const passed = await post({});
    expect(passed.status).toBe(403);
    expect(await passed.text()).toContain(
      "Sign in to Milton before continuing.",
    );
    const offHost = await post({ Host: "revision.run.app" });
    expect(offHost.status).toBe(403);
    expect(await offHost.text()).toContain("Invalid Host");
    // Refused too: a null Origin from another site, a body not sent as a
    // form, and a field sent twice.
    for (const [headers, body] of [
      [{ Origin: "https://evil.example" }],
      [{ "Sec-Fetch-Site": "cross-site" }],
      [{ "Content-Type": "text/plain" }],
      [
        {},
        new URLSearchParams([
          ["csrf", csrf],
          ["csrf", csrf],
        ]),
      ],
    ] as [Record<string, string>, URLSearchParams?][]) {
      const refused = await post(headers, body);
      expect([headers, refused.status]).toEqual([headers, 403]);
      expect(await refused.text()).toContain(
        "Reload the page before submitting this form.",
      );
    }
  } finally {
  }
});

test("the MCP host redirects browser paths to the app host unchanged", async () => {
  const { createMcpApp } = await import("../src/index");
  const app = createMcpApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin,
  });
  for (const path of [
    "/login?flow=a%2Bb",
    "/tps-report",
    "/unrelated/%25252541",
    // Only /mcp/ itself is the MCP host's own 404.
    "/mcp/x",
  ]) {
    const response = await app(
      new Request("https://mcp.example" + path, {
        headers: { Host: "mcp.example" },
      }),
    );
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe(appOrigin + path);
  }
  // The app host's /mcp/ is still its own not-found page.
  const appSlash = await appFor({ resource: "https://mcp.example/mcp" })(
    new Request(appOrigin + "/mcp/", {
      method: "POST",
      headers: { Host: new URL(appOrigin).host },
      body: "{}",
    }),
  );
  expect(appSlash.status).toBe(404);
  expect(appSlash.headers.get("Content-Type")).toContain("text/html");
});

test("the MCP host answers OpenAI's domain challenge with the bare token, never a redirect", async () => {
  const { createMcpApp } = await import("../src/index");
  const app = createMcpApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin,
  });
  const challenge = (method: string, accept: string) =>
    app(
      new Request("https://mcp.example/.well-known/openai-apps-challenge", {
        method,
        headers: { Host: "mcp.example", Accept: accept },
      }),
    );
  for (const accept of ["*/*", "text/html,application/xhtml+xml,*/*;q=0.8"]) {
    const reply = await challenge("GET", accept);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await reply.text()).toBe(
      "I0S5BDJiPLbRZTHDcSCv4xsU0e28KKUdO7NZ2v-hEBo",
    );
  }
  const head = await challenge("HEAD", "*/*");
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  expect(await head.text()).toBe("");
  expect((await challenge("POST", "*/*")).status).toBe(405);
});

test("the MCP host answers Muse's domain challenge with the bare line, never a redirect", async () => {
  const { createMcpApp } = await import("../src/index");
  const app = createMcpApp({
    issuer,
    resource: "https://mcp.example/mcp",
    appOrigin,
  });
  const token =
    "5574745c69dfe4258a427b9fa5e49adebbe622929b1890a32051067af500554a";
  const challenge = (method: string, accept: string, path = token) =>
    app(
      new Request("https://mcp.example/.well-known/muse-challenge/" + path, {
        method,
        headers: { Host: "mcp.example", Accept: accept },
      }),
    );
  for (const accept of ["*/*", "text/html,application/xhtml+xml,*/*;q=0.8"]) {
    const reply = await challenge("GET", accept);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await reply.text()).toBe("muse-challenge=" + token);
  }
  const head = await challenge("HEAD", "*/*");
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  expect(await head.text()).toBe("");
  expect((await challenge("POST", "*/*")).status).toBe(405);
  // Only Milton's own token answers; no one else can claim the host.
  expect((await challenge("GET", "*/*", "0".repeat(64))).status).not.toBe(200);
});

test("an unexpected error shows a browser page PC LOAD LETTER and answers everything else with the same JSON", async () => {
  // The host check runs before every route; a throwing Host read reaches onError.
  const failing = (path: string, init: RequestInit) => {
    const request = new Request(appOrigin + path, init);
    const get = request.headers.get.bind(request.headers);
    request.headers.get = (name) => {
      if (name.toLowerCase() === "host") throw new RangeError("Fixture");
      return get(name);
    };
    return request;
  };
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = appFor({});
    const shown = await app(
      failing("/tps-report", {
        headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      }),
    );
    expect(shown.status).toBe(503);
    expect(shown.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(shown.headers.get("Cache-Control")).toBe("no-store");
    const html = await shown.text();
    expect(html).toContain("<h1>PC LOAD LETTER</h1>");
    expect(html).toContain(
      "<p>Something went wrong on our side. Your memos are unchanged. Try again in a moment.</p></div></main>",
    );
    for (const request of [
      failing("/tps-report", { headers: { Accept: "application/json" } }),
      failing("/health", { headers: { Accept: "text/html" } }),
      failing("/.well-known/oauth-protected-resource", {
        headers: { Accept: "text/html" },
      }),
      failing("/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      failing("/billing/webhook", {
        method: "POST",
        headers: { Accept: "text/html", "Content-Type": "application/json" },
        body: "{}",
      }),
    ]) {
      const response = await app(request);
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe(
        '{"error":"server_unavailable","message":"Milton is unavailable. Try again."}',
      );
    }
    expect(
      logged.mock.calls.map(([line]) => JSON.parse(String(line)).where),
    ).toEqual(["http", "http", "http", "http", "http", "http"]);
  } finally {
    logged.mockRestore();
  }
});

test("a client's own mistake (TRACE on the app, a body that breaks off, a target with credentials) gets a 4xx before any work and logs nothing", async () => {
  const { roles, hosts } = await serviceFronts();
  // A body that breaks off as a client hanging up does: Node's request stream
  // errors with ECONNRESET after the first chunk.
  const brokenBody = () => {
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent)
          controller.error(
            Object.assign(new Error("aborted"), { code: "ECONNRESET" }),
          );
        else controller.enqueue(new TextEncoder().encode('{"a":'));
        sent = true;
      },
    });
  };
  const json = { "Content-Type": "application/json" };
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  // How the request arrives: whole; with a body that breaks off; or with a
  // target carrying credentials, as Bun's Request holds it ("userinfo") or as
  // @hono/node-server's request holds it under Node, whose body getter then
  // throws Node's TypeError ("credentials").
  type Arrival = "whole" | "broken" | "credentials" | "userinfo";
  type Case = [
    keyof typeof roles,
    string,
    string,
    Record<string, string>,
    Arrival,
    number,
    string | null,
    string,
  ];
  const arrive = (
    role: keyof typeof roles,
    method: string,
    path: string,
    headers: Record<string, string>,
    arrival: Arrival,
  ) => {
    const userinfo = arrival === "whole" || arrival === "broken" ? "" : "u:p@";
    const request = new Request(`http://${userinfo}${hosts[role]}${path}`, {
      method,
      headers: { Host: hosts[role], ...headers },
      ...(arrival === "broken" ? { body: brokenBody(), duplex: "half" } : {}),
      ...((arrival === "credentials" || arrival === "userinfo") &&
      method !== "GET"
        ? { body: "{}" }
        : {}),
    } as RequestInit);
    if (arrival === "credentials")
      Object.defineProperty(request, "body", {
        get() {
          throw new TypeError(
            "Request cannot be constructed from a URL that includes credentials",
          );
        },
      });
    return roles[role](request);
  };
  const admitHeaders = {
    ...json,
    Authorization: "Bearer " + clientSettings.admissionSecret,
  };
  // [role, method, path, headers, arrival, status, Allow, body]
  const cases: Case[] = [
    // The MCP endpoint keeps its own method answer.
    [
      "mcp",
      "TRACE",
      "/mcp",
      {},
      "whole",
      405,
      "POST, OPTIONS",
      '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}',
    ],
    // A body that breaks off, on every route that reads one, and a target
    // with credentials on every role.
    ...(
      [
        ["app", "/", form, "broken"],
        ["app", "/assistants/keys", form, "broken"],
        ["app", "/billing/webhook", json, "broken"],
        ["mcp", "/mcp", json, "broken"],
        ["admit", "/internal/auth/admit", admitHeaders, "broken"],
        ["app", "/assistants/keys", form, "credentials"],
        ["mcp", "/mcp", json, "credentials"],
        ["admit", "/internal/auth/admit", admitHeaders, "credentials"],
        ["app", "/assistants/keys", form, "userinfo"],
        ["mcp", "/mcp", json, "userinfo"],
        ["admit", "/internal/auth/admit", admitHeaders, "userinfo"],
      ] as const
    ).map(([role, path, headers, arrival]): Case => [
      role,
      "POST",
      path,
      headers,
      arrival,
      400,
      null,
      "",
    ]),
    // The check is each service's first step, ahead of a static asset, a
    // route outside /mcp and admission's own path check.
    ...(
      [
        ["app", "/milton.css"],
        ["mcp", "/health"],
        ["admit", "/no-such-path"],
      ] as const
    ).flatMap(([role, path]) =>
      (["userinfo", "credentials"] as const).map((arrival): Case => [
        role,
        "GET",
        path,
        {},
        arrival,
        400,
        null,
        "",
      ]),
    ),
  ];
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  try {
    for (const [
      role,
      method,
      path,
      headers,
      arrival,
      status,
      allow,
      body,
    ] of cases) {
      const response = await arrive(role, method, path, headers, arrival);
      expect([
        role,
        method,
        path,
        arrival,
        response.status,
        response.headers.get("Allow"),
        await response.text(),
      ]).toEqual([role, method, path, arrival, status, allow, body]);
    }
    // Node's Request cannot carry TRACE either; on the app it escaped as a
    // 500. Each route now answers it as it answers PUT.
    for (const path of [
      "/tps-report",
      "/health",
      "/milton.css",
      "/.well-known/oauth-protected-resource",
      "/billing/webhook",
      "/no-such-page",
    ]) {
      const [trace, put] = await Promise.all(
        ["TRACE", "PUT"].map((method) =>
          arrive("app", method, path, {}, "whole"),
        ),
      );
      expect([path, trace!.status, trace!.headers.get("Allow")]).toEqual([
        path,
        put!.status,
        put!.headers.get("Allow"),
      ]);
    }
    expect([...errors.mock.calls, ...infos.mock.calls]).toEqual([]);
    // The same socket error from Milton's own side (here a Host read) is no
    // client's mistake: a 503, logged by class and code.
    const failing = new Request(appOrigin + "/tps-report", {
      method: "POST",
      headers: form,
      body: "a=1",
    });
    const get = failing.headers.get.bind(failing.headers);
    failing.headers.get = (name) => {
      if (name.toLowerCase() === "host")
        throw Object.assign(new Error("Fixture"), { code: "ECONNRESET" });
      return get(name);
    };
    expect((await appFor({})(failing)).status).toBe(503);
    expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual(
      [
        {
          event: "unexpected_error",
          where: "http",
          class: "Error",
          code: "ECONNRESET",
        },
      ],
    );
  } finally {
    errors.mockRestore();
    infos.mockRestore();
  }
});

test("Milton's own error in front of the routes (a body locked before the rebuild, a failing getter, a failed body read, a throw right after the rebuild) is a logged 503 on every service, never a silent 400 or an unlogged 500", async () => {
  const http = await import("../src/http");
  const { roles, hosts } = await serviceFronts();
  const paths = {
    app: "/assistants/keys",
    mcp: "/mcp",
    admit: "/internal/auth/admit",
  };
  type Role = keyof typeof roles;
  const roles3 = ["app", "mcp", "admit"] as const;
  const post = (role: Role) =>
    new Request(`http://${hosts[role]}${paths[role]}`, {
      method: "POST",
      headers: {
        Host: hosts[role],
        "Content-Type": "application/json",
        Authorization: "Bearer " + clientSettings.admissionSecret,
      },
      body: "{}",
    });
  const throwing = (property: "url" | "body", error: Error) => (role: Role) => {
    const request = post(role);
    Object.defineProperty(request, property, {
      get() {
        throw error;
      },
    });
    return request;
  };
  // [fault, the class logged, the request that carries it]
  const faults: [string, string, (role: Role) => Request][] = [
    // A later change that reads the body first, such as a middleware.
    [
      "body locked before the rebuild",
      "TypeError",
      (role) => {
        const request = post(role);
        request.body!.getReader();
        return request;
      },
    ],
    // Reading the request fails in Milton. Only a TypeError from parsing the
    // client's target is the client's; one from a getter is not.
    [
      "url getter, RangeError",
      "RangeError",
      throwing("url", new RangeError("Fixture")),
    ],
    [
      "url getter, TypeError",
      "TypeError",
      throwing("url", new TypeError("Fixture")),
    ],
    [
      "body getter, RangeError",
      "RangeError",
      throwing("body", new RangeError("Fixture")),
    ],
    [
      "body getter, TypeError",
      "TypeError",
      throwing("body", new TypeError("Fixture")),
    ],
    // A body read that fails other than by the client hanging up.
    [
      "failed body read",
      "Error",
      (role) => {
        let sent = false;
        return new Request(post(role), {
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent)
                controller.error(
                  Object.assign(new Error("Premature close"), {
                    code: "ERR_STREAM_PREMATURE_CLOSE",
                  }),
                );
              else controller.enqueue(new TextEncoder().encode("{"));
              sent = true;
            },
          }),
          duplex: "half",
        } as RequestInit);
      },
    ],
  ];
  // Each service's own 503. The app's is empty when it cannot read the URL of
  // the request that failed, to choose its page or JSON.
  const appJson =
    '{"error":"server_unavailable","message":"Milton is unavailable. Try again."}';
  const mcpJson =
    '{"error":"server_unavailable","message":"Milton is unavailable. Try again.","code":"server_unavailable","next":{"action":"retry","text":"Retry once with exactly the same arguments (a save keeps its request_id). If it fails again, tell the person Milton is unavailable and nothing is confirmed."}}';
  const body = (role: Role, fault: string) =>
    role === "admit"
      ? ""
      : role === "mcp"
        ? mcpJson
        : fault.startsWith("url getter")
          ? ""
          : appJson;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  const rebuild = http.rebuildRequest;
  const after = spyOn(http, "rebuildRequest");
  try {
    const seen: unknown[] = [];
    const answer = async (role: Role, fault: string, request: Request) => {
      errors.mockClear();
      const response = await roles[role](request).catch(() => null);
      seen.push([
        role,
        fault,
        response?.status ?? "threw",
        errors.mock.calls.map(([line]) => JSON.parse(String(line)).class),
        await response?.text(),
      ]);
    };
    for (const [fault, , make] of faults)
      for (const role of roles3) await answer(role, fault, make(role));
    // A TypeError of Milton's own, thrown right after the rebuild succeeds.
    after.mockImplementation((...args) => {
      const rebuilt = rebuild(...args);
      if (rebuilt instanceof Request) throw new TypeError("Fixture");
      return rebuilt;
    });
    for (const role of roles3)
      await answer(role, "after the rebuild", post(role));
    expect(seen).toEqual(
      [...faults, ["after the rebuild", "TypeError"] as const].flatMap(
        ([fault, logged]) =>
          roles3.map((role) => [role, fault, 503, [logged], body(role, fault)]),
      ),
    );
  } finally {
    after.mockRestore();
    errors.mockRestore();
    infos.mockRestore();
  }
});

test("when a service's own 503 cannot be built, an error inside its routes still logs one line and answers an empty 503", async () => {
  const http = await import("../src/http");
  const { roles, hosts } = await serviceFronts();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  // Milton's own error inside the routes: the app's form routes and MCP's
  // handler both read the body through boundRequest.
  const read = spyOn(http, "boundRequest").mockImplementation(() => {
    throw new Error("Fixture");
  });
  // And the 503 builders fail too.
  const json = spyOn(Response, "json").mockImplementation(() => {
    throw new RangeError("Fixture");
  });
  try {
    const seen: unknown[] = [];
    for (const [role, path, headers] of [
      [
        "app",
        "/assistants/keys",
        {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
      ],
      [
        "mcp",
        "/mcp",
        {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
      ],
    ] as const) {
      errors.mockClear();
      const response = await roles[role](
        new Request(`http://${hosts[role]}${path}`, {
          method: "POST",
          headers: { Host: hosts[role], ...headers },
          body: "{}",
        }),
      );
      seen.push([
        role,
        response.status,
        response.headers.get("Cache-Control"),
        await response.text(),
        errors.mock.calls.map(([line]) => JSON.parse(String(line))),
      ]);
    }
    expect(seen).toEqual(
      ["app", "mcp"].map((role) => [
        role,
        503,
        "no-store",
        "",
        [{ event: "unexpected_error", where: "http", class: "Error" }],
      ]),
    );
  } finally {
    json.mockRestore();
    read.mockRestore();
    errors.mockRestore();
    infos.mockRestore();
  }
});

test("only a body read the client broke off is the client's 400: any other failed read, and a failure of the size bound itself, still answers 503 and logs", async () => {
  const app = appFor({});
  const failing = (error: unknown) => {
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(error);
        else controller.enqueue(new TextEncoder().encode("a=1"));
        sent = true;
      },
    });
  };
  // Over the bound, with a cancel that rejects: still answers 413 cleanly.
  const overWithFailingCancel = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(200_000));
      },
      cancel() {
        return Promise.reject(new Error("Fixture"));
      },
    });
  // A failure inside the size-bound loop itself (outside reader.read()).
  const failingSizeBound = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const bad = new Uint8Array(1);
        Object.defineProperty(bad, "byteLength", {
          get() {
            throw new Error("Fixture");
          },
        });
        controller.enqueue(bad);
      },
    });
  const post = (body: ReadableStream<Uint8Array>) =>
    app(
      new Request(appOrigin + "/logout", {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        duplex: "half",
      } as RequestInit),
    );
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The client's: what Node gives a request stream whose client hung up.
    expect(
      (
        await post(
          failing(Object.assign(new Error("aborted"), { code: "ECONNRESET" })),
        )
      ).status,
    ).toBe(400);
    expect(errors.mock.calls).toEqual([]);
    // Over the bound with a rejecting cancel still answers 413 with security headers and logs nothing.
    const overReply = await post(overWithFailingCancel());
    expect(overReply.status).toBe(413);
    expect(overReply.headers.get("Cache-Control")).toBe("no-store");
    expect(overReply.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(errors.mock.calls).toEqual([]);
    // Milton's: memory pressure in the read, a bug in the stream code, an
    // error with another code, and a failure inside the bound.
    const own: [ReadableStream<Uint8Array>, object][] = [
      [
        failing(new RangeError("Array buffer allocation failed")),
        { class: "RangeError" },
      ],
      [failing(new TypeError("Fixture")), { class: "TypeError" }],
      [
        failing(
          Object.assign(new Error("Fixture"), {
            code: "ERR_INTERNAL_ASSERTION",
          }),
        ),
        { class: "Error", code: "ERR_INTERNAL_ASSERTION" },
      ],
      [failingSizeBound(), { class: "Error" }],
    ];
    for (const [body, logged] of own) {
      errors.mockClear();
      expect((await post(body)).status).toBe(503);
      expect(
        errors.mock.calls.map(([line]) => JSON.parse(String(line))),
      ).toEqual([{ event: "unexpected_error", where: "http", ...logged }]);
    }
    // Direct unit checks on boundRequest: both 413 paths set no-store +
    // no-referrer, release the stream lock, and ignore rejected cancel().
    const { boundRequest } = await import("../src/http");
    const byHeader = await boundRequest(
      new Request(appOrigin + "/logout", {
        method: "POST",
        headers: { "Content-Length": "100" },
        body: "a",
      }),
      10,
    );
    expect(byHeader).toBeInstanceOf(Response);
    const headerRes = byHeader as Response;
    expect(headerRes.status).toBe(413);
    expect(headerRes.headers.get("Cache-Control")).toBe("no-store");
    expect(headerRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(await headerRes.json()).toEqual({ error: "request_too_large" });

    for (const rejectCancel of [false, true]) {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(8));
        },
        cancel() {
          if (rejectCancel) return Promise.reject(new Error("cancel failed"));
        },
      });
      const req = new Request(appOrigin + "/logout", {
        method: "POST",
        body: stream,
        duplex: "half",
      } as RequestInit);
      const bounded = await boundRequest(req, 10);
      expect(bounded).toBeInstanceOf(Response);
      const res = bounded as Response;
      expect(res.status).toBe(413);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(await res.json()).toEqual({ error: "request_too_large" });
      expect(req.body!.locked).toBe(false);
    }

    // Lock is also released on ECONNRESET and on unexpected read throws.
    for (const err of [
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      new TypeError("boom"),
    ]) {
      const req = new Request(appOrigin + "/logout", {
        method: "POST",
        body: failing(err),
        duplex: "half",
      } as RequestInit);
      if ((err as { code?: string }).code === "ECONNRESET") {
        const res = await boundRequest(req);
        expect(res).toBeInstanceOf(Response);
        expect((res as Response).status).toBe(400);
      } else {
        await expect(boundRequest(req)).rejects.toBe(err);
      }
      expect(req.body!.locked).toBe(false);
    }
  } finally {
    errors.mockRestore();
  }
});

test("an unrecognized database failure logs its class and code once, never its message", async () => {
  const { databaseFailure } = await import("../src/store/database");
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = databaseFailure(
      Object.assign(new TypeError("postgres://user:pw@db.private.example"), {
        code: "57P01",
      }),
    );
    expect(failure.code).toBe("store_unavailable");
    // Already typed: no second line.
    databaseFailure(failure);
    // A mapped trigger refusal is an answer, not a failure.
    databaseFailure({ code: "P0001", message: "save_receipt_is_immutable" });
    expect(logged).toHaveBeenCalledTimes(1);
    const line = String(logged.mock.calls[0]![0]);
    expect(JSON.parse(line)).toEqual({
      event: "unexpected_error",
      where: "store",
      class: "TypeError",
      code: "57P01",
    });
    expect(line).not.toContain("private.example");
  } finally {
    logged.mockRestore();
  }
});

test("browser routes answer HEAD and prototype methods with 405 and exact Allow, burning no login flow or rate-limit token, and refuse duplicate paths", async () => {
  const local = await pageFixture("head-person");
  const protocol = await protocolFixture(local.config);
  const app = appFor({ ...local.config, authFetch: protocol.transport });
  const flows = async () =>
    (
      await local.db.query<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM milton_app.flow`,
      )
    )[0]!.n;
  try {
    // 31 HEAD /login requests exceed the 30/min start gate: every one must
    // answer 405 before loginStarts or beginLogin runs.
    for (let i = 0; i < 31; i++) {
      const response = await app(
        new Request(appOrigin + "/login", {
          method: "HEAD",
          headers: {
            Host: "localhost:3001",
            "X-Forwarded-For": "198.51.100.9, 203.0.113.1",
          },
        }),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET");
      expect(await response.text()).toBe("");
    }
    expect(await flows()).toBe(0);
    // The real GET /login from the same network still succeeds on its first attempt.
    const started = await app(
      new Request(appOrigin + "/login", {
        method: "GET",
        headers: {
          Host: "localhost:3001",
          "X-Forwarded-For": "198.51.100.9, 203.0.113.1",
        },
      }),
    );
    expect(started.status).toBe(303);
    expect(await flows()).toBe(1);

    for (const path of ["/auth/callback", "/tps-report"]) {
      const response = await app(
        new Request(appOrigin + path, {
          method: "HEAD",
          headers: { Host: "localhost:3001" },
        }),
      );
      expect([path, response.status, response.headers.get("Allow")]).toEqual([
        path,
        405,
        "GET",
      ]);
    }

    // Prototype keys as HTTP methods (Node 26 preserves custom method tokens)
    // never resolve through Object.prototype on the handlers map.
    for (const method of ["toString", "constructor"]) {
      for (const [path, allow] of [
        ["/login", "GET"],
        ["/logout", "POST"],
        ["/assistants/keys", "GET, POST"],
      ] as const) {
        const req = new Request(appOrigin + path, {
          method: "PUT",
          headers: { Host: "localhost:3001" },
        });
        Object.defineProperty(req, "method", { value: method });
        expect(req.method).toBe(method);
        const response = await app(req);
        expect([
          method,
          path,
          response.status,
          response.headers.get("Allow"),
        ]).toEqual([method, path, 405, allow]);
      }
    }

    // Duplicate route registrations on the same Hono app throw at wiring time.
    const sub = new Hono<BrowserEnv>();
    route(sub, "/dup", { GET: () => new Response("ok") });
    expect(() =>
      route(sub, "/dup", { POST: () => new Response("ok") }),
    ).toThrow("Duplicate browser route registration: /dup");
  } finally {
    await local.dispose();
  }
});

test("finalizeBrowserResponse clones immutable redirect headers and emits Set-Cookie once when onError runs", async () => {
  // Simulate Node 26's immutable Headers on Response.redirect(..., 303).
  const redirect = Response.redirect(appOrigin + "/assistants", 303);
  const immutable = () => {
    throw new TypeError("Headers are immutable");
  };
  Object.defineProperties(redirect.headers, {
    set: { value: immutable },
    append: { value: immutable },
  });
  const cookies = ["milton-csrf=fixture; Path=/; HttpOnly; SameSite=Lax"];
  const finalized = finalizeBrowserResponse(redirect, cookies);
  expect(finalized.status).toBe(303);
  expect(finalized.headers.get("Location")).toBe(appOrigin + "/assistants");
  expect(finalized.headers.get("Cache-Control")).toBe("no-store");
  expect(finalized.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(finalized.headers.getSetCookie()).toEqual([
    "milton-csrf=fixture; Path=/; HttpOnly; SameSite=Lax",
  ]);
  expect(cookies).toEqual([]);
  // A second pass (middleware after onError) adds no duplicate Set-Cookie.
  const second = finalizeBrowserResponse(finalized, cookies);
  expect(second.headers.getSetCookie()).toEqual([
    "milton-csrf=fixture; Path=/; HttpOnly; SameSite=Lax",
  ]);

  // Real browserApp onError path: POST /logout writes 3 clearing cookies, then
  // endSessionUrl fails when OIDC discovery is unreachable. Both onError and
  // post-next() middleware finalize, emitting each clearing cookie once.
  const local = await pageFixture("logout-cookie-person");
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = appFor({
      ...local.config,
      authFetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    const jar = new Map<string, string>();
    const send = browser(app, jar);
    jar.set("milton-session", local.token);
    jar.set("milton-csrf", "a".repeat(43));
    const failed = await send("/logout", {});
    expect(failed.status).toBe(503);
    const setCookies = failed.headers.getSetCookie();
    expect(setCookies).toHaveLength(3);
    expect(new Set(setCookies).size).toBe(3);
    expect(failed.headers.get("Cache-Control")).toBe("no-store");
    expect(failed.headers.get("Referrer-Policy")).toBe("no-referrer");
  } finally {
    quiet.mockRestore();
    await local.dispose();
  }
});
