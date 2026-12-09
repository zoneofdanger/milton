import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { makeSignature } from "better-auth/crypto";
import { serve } from "@hono/node-server";
import type { AuthService } from "../src/provider.ts";
import { AUTH_ORIGIN, ISSUER } from "../src/config.ts";
import { SECURITY_HEADERS } from "../src/http.ts";
import { selfSignedCertificate } from "./cluster.ts";
export async function httpFixture(
  auth: AuthService,
  // Bucket keys are HMAC'd and readable only by the owner.
  buckets: { rateSecret: string; owner: import("pg").Pool },
) {
  // Listens on a port the system assigns, read back once listening.
  let port = 0;
  const directory = mkdtempSync(join(tmpdir(), "milton-auth-local-tls-"));
  let server: ReturnType<typeof serve> | undefined;
  try {
    const { key, cert: certificate } = selfSignedCertificate(
      directory,
      "auth.meetmilton.com",
      "DNS:auth.meetmilton.com",
    );
    const { createApp }: typeof import("../src/app.tsx") = await import(
      new URL("../dist/app.js", import.meta.url).href
    );
    const assets = new URL("../dist/public/", import.meta.url).pathname;
    const app = createApp(auth, assets);
    server = serve({
      fetch: app.fetch,
      hostname: "127.0.0.1",
      port,
      createServer,
      serverOptions: {
        key: readFileSync(key),
        cert: readFileSync(certificate),
      },
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("listening", resolve);
      server!.once("error", reject);
    });
    port = (server.address() as AddressInfo).port;
    async function call(
      path: string,
      body?: Record<string, string>,
      headers: Record<string, string> = {},
    ) {
      return new Promise<{
        status: number;
        body: string;
        cookies: string[];
        headers: import("node:http").IncomingHttpHeaders;
      }>((resolve, reject) => {
        const r = request(
          {
            hostname: "127.0.0.1",
            port,
            servername: "auth.meetmilton.com",
            ca: readFileSync(certificate),
            path,
            method: body ? "POST" : "GET",
            headers: {
              host: "auth.meetmilton.com",
              ...(body
                ? {
                    origin: AUTH_ORIGIN,
                    "content-type": "application/x-www-form-urlencoded",
                  }
                : {}),
              ...headers,
            },
          },
          (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (part) => {
              data += part;
              if (data.length > 131072)
                r.destroy(new Error("local_http_response_limit"));
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: data,
                cookies: res.headers["set-cookie"] ?? [],
                headers: res.headers,
              }),
            );
          },
        );
        r.once("error", reject);
        r.setTimeout(5000, () => r.destroy(new Error("local_http_timeout")));
        r.end(
          body
            ? headers["content-type"] === "application/json"
              ? JSON.stringify(body)
              : new URLSearchParams(body).toString()
            : undefined,
        );
      });
    }
    assert.equal((await call("/health")).status, 200);
    assert.equal(
      (await call("/health", undefined, { host: "app.meetmilton.com" })).status,
      421,
    );
    // RFC 8414 §3.1 path insertion, the first URLs MCP clients try for an
    // issuer with a path: the same document as the issuer-relative one, with
    // the same headers and the same request rules.
    for (const name of ["oauth-authorization-server", "openid-configuration"]) {
      const appended = `/api/auth/.well-known/${name}`;
      const inserted = `/.well-known/${name}/api/auth`;
      const { date: _a, ...expected } = (await call(appended)).headers;
      const served = await call(inserted);
      const { date: _i, ...headers } = served.headers;
      assert.equal(served.status, 200, inserted);
      assert.equal(served.body, (await call(appended)).body, inserted);
      assert.equal(JSON.parse(served.body).issuer, ISSUER, inserted);
      assert.deepEqual(headers, expected, inserted);
      for (const [body, extra] of [
        [undefined, { origin: "https://app.meetmilton.com" }],
        [undefined, { origin: "null" }],
        [{}, {}],
      ] as const) {
        const a = await call(appended, body, extra);
        const i = await call(inserted, body, extra);
        assert.deepEqual([i.status, i.body], [a.status, a.body], inserted);
        assert.notEqual(i.status, 200, inserted);
      }
      // Only the exact path: nothing deeper reaches the handler.
      assert.equal((await call(inserted + "/x")).status, 404, inserted);
    }
    // A query signed as native signs one, live for 10 minutes.
    const signed = async (entries: Record<string, string>) => {
      const query = new URLSearchParams(entries);
      query.set("exp", String(Math.floor(Date.now() / 1000) + 600));
      const canonical = new URLSearchParams(
        [...query].sort(([a, x], [b, y]) =>
          a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
        ),
      );
      query.set(
        "sig",
        await makeSignature(
          canonical.toString(),
          (await auth.provider.$context).secret,
        ),
      );
      return query;
    };
    // F-3: form documents must retain same-origin POST Origin without exposing
    // URL paths/proofs in Referer. This checks policy, not browser serialization.
    {
      for (const path of [
        "/login",
        "/signup",
        "/api/auth/verify-email?token=fictional.jwt.token",
        "/verify",
        "/forgot-password",
        "/reset-password?token=fictional-form-token",
        "/consent?client_id=%3Cscript%3E&scope=milton%3Aread",
      ]) {
        const r = await call(path);
        // An unsigned consent query gets the page without its form.
        assert.equal(r.status, path.startsWith("/consent") ? 400 : 200, path);
        assert(r.body.includes("/auth.css"));
        // No page runs script or moves itself (nothing presses a button).
        assert(!/<script|\son\w+=|http-equiv="refresh"/i.test(r.body), path);
        assert.equal(r.headers["referrer-policy"], "strict-origin", path);
        assert(
          r.body.includes('<meta name="referrer" content="strict-origin"'),
          `${path} document referrer policy`,
        );
      }
      {
        // A signed consent query, from the compiled app: the form, with the
        // client it names escaped.
        const query = await signed({
          client_id: "<script>alert(1)</script>",
          redirect_uri: "https://assistant.example.invalid/callback",
          scope: "milton:read",
        });
        const r = await call("/consent?" + query.toString());
        assert.equal(r.status, 200, "signed consent page");
        assert(r.body.includes('action="/form/consent"'));
        assert(r.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert(!r.body.includes("<script>"));
        assert.equal(r.headers["referrer-policy"], "strict-origin");
        assert(
          r.body.includes('<meta name="referrer" content="strict-origin"'),
        );
      }
      for (const origin of [undefined, "null", "https://app.meetmilton.com"])
        for (const path of ["/form/social", "/api/auth/sign-in/social"]) {
          const response = await app.request(AUTH_ORIGIN + path, {
            method: "POST",
            headers: origin === undefined ? {} : { origin },
            body: new URLSearchParams({ provider: "google" }),
          });
          assert.equal(response.status, 403, `${path} Origin ${origin}`);
          assert.deepEqual(await response.json(), {
            error: "same_origin_required",
          });
        }
    }
    assert.equal((await call("/auth.css")).status, 200);
    assert.equal((await call("/fonts/geist-latin-variable.woff2")).status, 200);
    {
      // Versioned assets cache for a year and arrive compressed over HTTP.
      const login = (await call("/login")).body;
      const css = /href="(\/auth\.css\?v=[\w-]{16})"/.exec(login)?.[1];
      assert(css, "versioned stylesheet link");
      // The page preloads only the Latin JetBrains Mono; the built stylesheet
      // gives it and the master their split unicode-ranges.
      const latin =
        /<link rel="preload" href="(\/fonts\/jetbrains-mono-latin\.woff2\?v=[\w-]{16})"/.exec(
          login,
        )?.[1];
      assert(latin, "Latin JetBrains Mono preload");
      assert(!login.includes("jetbrains-mono-regular"), "master not preloaded");
      const sheet = (await call(css)).body;
      assert.match(
        sheet,
        new RegExp(
          `url\\("${latin.replace(/[?.]/g, "\\$&")}"\\)[^}]*unicode-range:\\s*U\\+0000-036F,`,
        ),
      );
      assert.match(
        sheet,
        /url\("\/fonts\/jetbrains-mono-regular\.woff2\?v=[\w-]{16}"\)[^}]*unicode-range:\s*U\+0300-1DFF,/,
      );
      const r = await call(css, undefined, { "accept-encoding": "br, gzip" });
      assert.equal(r.status, 200);
      assert.equal(
        r.headers["cache-control"],
        "public, max-age=31536000, immutable",
      );
      assert.equal(r.headers["content-encoding"], "br");
      assert.equal(r.headers.vary, "Accept-Encoding");
    }
    assert.equal(
      (
        await call(
          "/form/signin",
          {
            email: "social-only@example.com",
            password: "First fictional social password 321",
          },
          { origin: "https://app.meetmilton.com" },
        )
      ).status,
      403,
    );
    const loginPage = await call("/login?notice=done");
    const query =
      /name="oauth_query" value="([^"]*)"/.exec(loginPage.body)?.[1] ?? "";
    const signin = await call("/form/signin", {
      email: "social-only@example.com",
      password: "First fictional social password 321",
      oauth_query: query,
    });
    assert.equal(signin.status, 200);
    assert(
      signin.body.includes(
        'http-equiv="refresh" content="0;url=https://auth.meetmilton.com/security"',
      ),
    );
    assert(
      signin.body.includes(
        '<a href="https://auth.meetmilton.com/security">Continue</a>',
      ),
    );
    assert(
      signin.cookies.some(
        (c) => /HttpOnly/i.test(c) && /Secure/i.test(c) && !/Domain=/i.test(c),
      ),
    );
    const cookie = signin.cookies.map((c) => c.split(";")[0]).join("; ");
    const security = await call("/security", undefined, { cookie });
    assert.equal(security.status, 200);
    assert(security.body.includes("Browser sessions"));
    assert(security.body.includes("Account security"));
    // A request a client made wrong gets a 4xx with the service's existing
    // answer and writes no row; each of these answered 503 before, some
    // after writing an account. The body goes as raw bytes, in chunks when
    // given as a list (a chunked body), so bytes that are not UTF-8 arrive.
    {
      const raw = (
        method: string,
        path: string,
        headers: Record<string, string>,
        body?: Buffer | Buffer[],
      ) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const r = request(
            {
              hostname: "127.0.0.1",
              port,
              servername: "auth.meetmilton.com",
              ca: readFileSync(certificate),
              path,
              method,
              headers: { host: "auth.meetmilton.com", ...headers },
            },
            (res) => {
              let data = "";
              res.setEncoding("utf8");
              res.on("data", (part) => (data += part));
              res.on("end", () =>
                resolve({ status: res.statusCode ?? 0, body: data }),
              );
            },
          );
          r.once("error", reject);
          r.setTimeout(5000, () => r.destroy(new Error("local_http_timeout")));
          if (Array.isArray(body)) for (const part of body) r.write(part);
          else if (body) r.setHeader("content-length", body.byteLength);
          r.end(Array.isArray(body) ? undefined : body);
        });
      const tables = (
        await buckets.owner.query<{ name: string }>(
          `select format('%I.%I', table_schema, table_name) as name from information_schema.tables where table_schema in ('milton_auth','milton_guard') and table_type='BASE TABLE' and table_name not in ('rateLimit','rate_bucket')`,
        )
      ).rows.map((t) => `select count(*)::int from ${t.name}`);
      const rows = async () =>
        (
          await buckets.owner.query<{ n: number }>(
            `select (${tables.join(") + (")}) as n`,
          )
        ).rows[0]!.n;
      const form = {
        origin: AUTH_ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      };
      const api = { origin: AUTH_ORIGIN, "content-type": "application/json" };
      const signUp = {
        name: "Fictional Person",
        password: "Fictional password 4417 horse",
      };
      const longEmail = "e".repeat(309) + "@example.com";
      const tryAgain =
        "This request could not be completed. Check your details or request a new link.";
      const jsonError = (error: string) => (body: string) =>
        assert.deepEqual(JSON.parse(body), { error });
      const page = (title: string) => (body: string) => {
        assert(body.includes(`<h1>${title}</h1>`), title);
        assert(body.includes(tryAgain), title);
      };
      // A token no one signed, whose claims would pass the wrapper's reading
      // but for one NUL.
      const unsigned = (claim: string) => {
        const claims: Record<string, string> = {
          miltonBinding: "fictional-binding",
          sub: "fictional-subject",
          azp: "fictional-client",
          scope: "openid",
          miltonIdentityIncarnation: "1",
          miltonSecurityGeneration: "1",
        };
        claims[claim] += "\0";
        const part = (v: unknown) =>
          Buffer.from(JSON.stringify(v)).toString("base64url");
        return `${part({ alg: "HS256" })}.${part(claims)}.fictional`;
      };
      const cases: [
        string,
        Parameters<typeof raw>,
        number,
        (body: string) => void,
      ][] = [
        [
          "form not UTF-8",
          [
            "POST",
            "/form/signup",
            form,
            Buffer.from([...Buffer.from("name=a&email="), 0xed, 0xa0, 0x80]),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "form chunked past 16 KiB",
          [
            "POST",
            "/form/signup",
            form,
            [
              Buffer.from("name="),
              Buffer.alloc(9000, 97),
              Buffer.alloc(9000, 97),
            ],
          ],
          413,
          jsonError("request_too_large"),
        ],
        [
          "form NUL read by the form route",
          [
            "POST",
            "/form/revoke",
            { ...form, cookie },
            Buffer.from("sessionId=a%00b"),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "form NUL in a field native reads",
          [
            "POST",
            "/form/reset",
            form,
            Buffer.from("token=a%00b&newPassword=Fictional+new+password+9921"),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "form email past 320",
          [
            "POST",
            "/form/signup",
            form,
            Buffer.from(
              new URLSearchParams({ ...signUp, email: longEmail }).toString(),
            ),
          ],
          400,
          page("Create your account"),
        ],
        [
          "sign-up email past 320",
          [
            "POST",
            "/api/auth/sign-up/email",
            api,
            Buffer.from(JSON.stringify({ ...signUp, email: longEmail })),
          ],
          400,
          jsonError("invalid_email"),
        ],
        [
          "sign-up callback past its bound",
          [
            "POST",
            "/api/auth/sign-up/email",
            api,
            Buffer.from(
              JSON.stringify({
                ...signUp,
                email: "callback-bound@example.com",
                // 2,747 characters encoded; 8,100 in the mailed link.
                callbackURL: AUTH_ORIGIN + "/security?" + "'".repeat(2700),
              }),
            ),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "sign-up unpaired surrogate",
          [
            "POST",
            "/api/auth/sign-up/email",
            api,
            Buffer.from(
              JSON.stringify({
                ...signUp,
                name: "a\ud800",
                email: "surrogate@example.com",
              }),
            ),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "reset token NUL",
          [
            "POST",
            "/api/auth/reset-password",
            api,
            Buffer.from(
              JSON.stringify({
                token: "a\0b",
                newPassword: "Fictional new password 9921",
              }),
            ),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "registration NUL",
          [
            "POST",
            "/api/auth/oauth2/register",
            api,
            Buffer.from(
              JSON.stringify({
                client_name: "Fictional\0assistant",
                redirect_uris: ["https://assistant.example.invalid/callback"],
                token_endpoint_auth_method: "none",
              }),
            ),
          ],
          400,
          jsonError("invalid_client_metadata"),
        ],
        [
          "authorize query NUL",
          [
            "GET",
            "/api/auth/oauth2/authorize?response_type=code&client_id=a%00b",
            {},
          ],
          400,
          jsonError("invalid_request"),
        ],
        [
          "token Basic NUL",
          [
            "POST",
            "/api/auth/oauth2/token",
            {
              "content-type": "application/x-www-form-urlencoded",
              authorization:
                "Basic " + Buffer.from("a\0b:secret").toString("base64"),
            },
            Buffer.from("grant_type=authorization_code&code=fictional"),
          ],
          400,
          jsonError("invalid_request"),
        ],
        [
          "consent oauth_query not text",
          [
            "POST",
            "/api/auth/oauth2/consent",
            { ...api, cookie },
            Buffer.from(JSON.stringify({ accept: true, oauth_query: ["x"] })),
          ],
          400,
          jsonError("invalid_request"),
        ],
        [
          "resend callback past its bound",
          [
            "POST",
            "/api/auth/send-verification-email",
            api,
            Buffer.from(
              JSON.stringify({
                email: "callback-bound@example.com",
                callbackURL: AUTH_ORIGIN + "/security?" + "'".repeat(2700),
              }),
            ),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "sign-up NUL in a nested object",
          [
            "POST",
            "/api/auth/sign-up/email",
            api,
            Buffer.from(
              JSON.stringify({
                ...signUp,
                email: "nested@example.com",
                extra: { k: "a\0b" },
              }),
            ),
          ],
          400,
          jsonError("invalid_body"),
        ],
        ...(["/api/auth/sign-in/social", "/api/auth/link-social"].map(
          (path) => [
            `${path} provider with its own toString`,
            [
              "POST",
              path,
              api,
              Buffer.from(
                JSON.stringify({
                  provider: { toString: "google" },
                  callbackURL: "/",
                }),
              ),
            ],
            400,
            jsonError("invalid_body"),
          ],
        ) as typeof cases),
        [
          "registration auth method with its own valueOf",
          [
            "POST",
            "/api/auth/oauth2/register",
            api,
            Buffer.from(
              JSON.stringify({
                client_name: "Fictional client",
                redirect_uris: ["https://client.example/callback"],
                token_endpoint_auth_method: { valueOf: "none" },
              }),
            ),
          ],
          400,
          jsonError("invalid_client_metadata"),
        ],
        ...(["sub", "azp", "scope", "miltonBinding"] as const).map(
          (claim) =>
            [
              `userinfo unsigned token, NUL in ${claim}`,
              [
                "GET",
                "/api/auth/oauth2/userinfo",
                { authorization: "Bearer " + unsigned(claim) },
              ],
              401,
              jsonError("invalid_token"),
            ] as (typeof cases)[number],
        ),
        [
          "form escape not UTF-8",
          [
            "POST",
            "/form/signup",
            form,
            Buffer.from(
              "name=%FF&email=escape%40example.com&password=Fictional+password+4417+horse",
            ),
          ],
          400,
          jsonError("invalid_body"),
        ],
        [
          "post-login page no flow reaches",
          ["GET", "/admission", { accept: "text/html" }],
          400,
          (body) => assert(body.includes("<h1>Connection needs a retry</h1>")),
        ],
      ];
      for (const [label, sent, status, check] of cases) {
        const before = await rows();
        const r = await raw(...sent);
        assert.equal(r.status, status, label);
        check(r.body);
        assert.equal(await rows(), before, `${label} writes no row`);
      }
      // At the bound the same sign-up is an honest one, and creates its
      // account. A reserved address, so no message is left queued.
      const atBound = "e".repeat(304) + "@example.invalid";
      const before = await rows();
      const honest = await raw(
        "POST",
        "/api/auth/sign-up/email",
        api,
        Buffer.from(JSON.stringify({ ...signUp, email: atBound })),
      );
      assert.equal(honest.status, 200);
      assert((await rows()) > before);
    }
    // F-2: actual native logout expires multiple cookies; every finalized response
    // kind must receive the same headers without changing native body/status.
    const signout = await call(
      "/api/auth/sign-out",
      {},
      {
        cookie,
        "content-type": "application/json",
      },
    );
    assert.equal(signout.status, 200);
    assert.deepEqual(JSON.parse(signout.body), { success: true });
    for (const name of ["session_token", "session_data", "dont_remember"])
      assert(
        signout.cookies.some(
          (c) =>
            c.startsWith(`__Secure-better-auth.${name}=`) &&
            /Max-Age=0/i.test(c),
        ),
        `native ${name} clearing cookie retained`,
      );
    const invalidReset = await call(
      "/api/auth/reset-password/fictional-missing-proof?callbackURL=" +
        encodeURIComponent(AUTH_ORIGIN + "/reset-password"),
    );
    assert.equal(invalidReset.status, 302);
    assert.equal(
      invalidReset.headers.location,
      AUTH_ORIGIN + "/reset-password?error=INVALID_TOKEN",
    );
    assert.equal(invalidReset.body, "");
    // The dead link lands on the try-again page at once, never the form.
    const landing = new URL(invalidReset.headers.location!);
    const deadLink = await call(landing.pathname + landing.search);
    assert.equal(deadLink.status, 400);
    assert(deadLink.body.includes('<a href="/forgot-password">Try again</a>'));
    assert(!deadLink.body.includes("<form"));
    for (const r of [
      signout,
      invalidReset,
      deadLink,
      await call("/api/auth/ok"),
      await call("/health", undefined, { host: "app.meetmilton.com" }),
    ])
      for (const [name, value] of Object.entries(SECURITY_HEADERS))
        assert.equal(r.headers[name], value, `final response ${name}`);
    // An unversioned asset URL revalidates; its other security headers stay.
    const legacy = await call("/auth.css");
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      assert.equal(
        legacy.headers[name],
        name === "cache-control" ? "no-cache" : value,
        `legacy asset ${name}`,
      );
    // Clients behind the load balancer get their own network bucket (the same
    // address keys milton_guard.take_rate); a leading entry cannot pick one.
    for (const forwarded of [
      "203.0.113.7, 34.149.0.10",
      "198.51.100.9, 203.0.113.66, 34.149.0.10",
    ])
      assert.equal(
        (
          await call("/api/auth/ok", undefined, {
            "x-forwarded-for": forwarded,
          })
        ).status,
        200,
      );
    const network = [
      "127.0.0.1",
      "203.0.113.66",
      "203.0.113.7",
      "198.51.100.9",
    ];
    const keys = network.map((ip) =>
      createHmac("sha256", buckets.rateSecret)
        .update("network:" + ip)
        .digest("hex"),
    );
    assert.deepEqual(
      (
        await buckets.owner.query<{ key: string }>(
          "select key from milton_guard.rate_bucket where key = any($1)",
          [keys],
        )
      ).rows
        .map((r) => network[keys.indexOf(r.key)])
        .sort(),
      ["127.0.0.1", "203.0.113.66", "203.0.113.7"],
    );
    // F-1: exercise the compiled form/document boundary, including native logout.
    // Controlled destinations are separate from actual native confirmation below.
    // Browser navigation remains a separate gate.
    {
      const cookies = [
        "fictional_state=one; Path=/; HttpOnly; Secure; SameSite=Lax",
        "fictional_session=two; Path=/; HttpOnly; Secure; SameSite=Lax",
      ];
      const nativeConfirmation = "/api/auth/oauth2/end-session/confirm";
      const live = (
        await signed({
          client_id: "fictional-assistant",
          redirect_uri: "https://assistant.example.invalid/callback",
          scope: "milton:read",
        })
      ).toString();
      for (const [action, target, escaped, redirect] of [
        [
          "social",
          'https://provider.example.invalid/authorize?state=exact%2Bstate&label="<next>"',
          "https://provider.example.invalid/authorize?state=exact%2Bstate&amp;label=%22%3Cnext%3E%22",
          false,
        ],
        [
          "signin",
          "https://auth.meetmilton.com/api/auth/oauth2/authorize?client_id=fictional&state=exact%2Bstate&sig=fictional",
          "https://auth.meetmilton.com/api/auth/oauth2/authorize?client_id=fictional&amp;state=exact%2Bstate&amp;sig=fictional",
          false,
        ],
        [
          "link",
          "https://provider.example.invalid/authorize?state=link",
          "https://provider.example.invalid/authorize?state=link",
          true,
        ],
        [
          "consent",
          "fictional-assistant://callback?code=exact%2Bcode&state=exact%2Fstate",
          "fictional-assistant://callback?code=exact%2Bcode&amp;state=exact%2Fstate",
          false,
        ],
        [
          "consent",
          "http://127.0.0.1:19935/callback?error=access_denied&state=exact%2Bstate",
          "http://127.0.0.1:19935/callback?error=access_denied&amp;state=exact%2Bstate",
          true,
        ],
        [
          "confirmation",
          "https://app.meetmilton.com/auth/logged-out?logout=fictional&state=exact%2Bstate",
          "https://app.meetmilton.com/auth/logged-out?logout=fictional&amp;state=exact%2Bstate",
          true,
        ],
      ] as const) {
        const app = createApp(
          {
            // The forms check a posted request with the provider's secret.
            provider: auth.provider,
            handler: async (request: Request) => {
              assert.equal(
                new URL(request.url).pathname,
                "/api/auth" +
                  (
                    {
                      social: "/sign-in/social",
                      signin: "/sign-in/email",
                      link: "/link-social",
                      consent: "/oauth2/consent",
                      confirmation: "/oauth2/end-session/confirm",
                    } as const
                  )[action],
              );
              const headers = new Headers();
              for (const cookie of cookies)
                headers.append("set-cookie", cookie);
              if (redirect) {
                headers.set("location", target);
                return new Response("fictional native redirect body", {
                  status: 302,
                  headers,
                });
              }
              return Response.json(
                { redirect: true, url: target },
                { headers },
              );
            },
          } as unknown as AuthService,
          assets,
        );
        const path =
          action === "confirmation" ? nativeConfirmation : "/form/" + action;
        const navigations: Record<string, string>[] =
          action === "confirmation"
            ? [{ "sec-fetch-mode": "navigate" }, { accept: "text/html" }]
            : [{}];
        for (const navigation of navigations) {
          const response = await app.request(AUTH_ORIGIN + path, {
            method: "POST",
            headers: { origin: AUTH_ORIGIN, ...navigation },
            body: new URLSearchParams({
              oauth_query: live,
              accept: "false",
            }),
          });
          assert.equal(response.status, 200, `${path} browser form navigation`);
          assert.equal(response.headers.get("location"), null);
          assert.deepEqual(response.headers.getSetCookie(), cookies);
          assert(
            response.headers
              .get("content-security-policy")
              ?.includes("form-action 'self'"),
          );
          const document = await response.text();
          assert(
            document.includes(
              `<meta http-equiv="refresh" content="0;url=${escaped}"`,
            ),
          );
          assert(document.includes(`<a href="${escaped}">Continue</a>`));
          assert(document.includes('href="/auth.css?v='));
          assert(!document.includes("<next>"));

          assert.equal(
            response.headers.get("referrer-policy"),
            "strict-origin",
          );
          assert(
            document.includes('<meta name="referrer" content="strict-origin"'),
          );
        }
        if (action === "confirmation") {
          const machines: Record<string, string>[] = [
            {},
            { accept: "application/json" },
            { "sec-fetch-mode": "cors", accept: "text/html" },
            { "sec-fetch-mode": "navigate", accept: "application/json" },
            {
              "content-type": "application/json",
              "sec-fetch-mode": "navigate",
              accept: "text/html",
            },
          ];
          for (const headers of machines) {
            const response = await app.request(AUTH_ORIGIN + path, {
              method: "POST",
              headers: { origin: AUTH_ORIGIN, ...headers },
              body:
                headers["content-type"] === "application/json"
                  ? JSON.stringify({ action: "confirm" })
                  : new URLSearchParams({ action: "confirm" }),
            });
            assert.equal(response.status, 302);
            assert.equal(response.headers.get("location"), target);
            assert.deepEqual(response.headers.getSetCookie(), cookies);
            assert.equal(
              await response.text(),
              "fictional native redirect body",
            );
          }
        }
      }
      for (const target of [
        "javascript:alert(1)",
        "data:text/html,unsafe",
        "vbscript:unsafe",
        "file:///unsafe",
        "blob:https://example.invalid/unsafe",
        "https://user:password@example.com/callback",
        "https://example.invalid/callback\nunsafe",
        "http://example.invalid/callback",
      ]) {
        const app = createApp(
          {
            handler: async () => Response.json({ url: target }),
          } as unknown as AuthService,
          assets,
        );
        const response = await app.request(
          "https://auth.meetmilton.com/form/consent",
          {
            method: "POST",
            headers: { origin: "https://auth.meetmilton.com" },
            body: "accept=true",
          },
        );
        assert.equal(response.status, 503);
        assert(!(await response.text()).includes('http-equiv="refresh"'));
      }
      // A signed-out link whose authorize error native would send to an
      // app's own scheme gets the error page, 400, and no Location; a
      // loopback client still gets native's redirect.
      for (const uri of [
        "ms-msdt://host/x",
        "http://127.0.0.1:33418/callback",
      ]) {
        const registered = await auth.handler(
          new Request(AUTH_ORIGIN + "/api/auth/oauth2/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_name: "Fictional native assistant",
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code"],
              application_type: "native",
              redirect_uris: [uri],
            }),
          }),
          "127.0.0.1",
        );
        assert.equal(registered.status, 201);
        const { client_id } = (await registered.json()) as {
          client_id: string;
        };
        const response = await call(
          "/api/auth/oauth2/authorize?" +
            new URLSearchParams({
              client_id,
              redirect_uri: uri,
              response_type: "code",
              scope: "openid milton:read",
              code_challenge: "fictional-challenge-fictional-challenge-0123",
              code_challenge_method: "S256",
              state: "fictional-state",
              prompt: "none",
            }).toString(),
          undefined,
          { accept: "text/html", "sec-fetch-mode": "navigate" },
        );
        if (uri.startsWith("http:")) {
          assert.equal(response.status, 302);
          assert(
            response.headers.location?.startsWith(
              uri + "?error=login_required&",
            ),
          );
          continue;
        }
        assert.equal(response.status, 400);
        assert.equal(response.headers.location, undefined);
        assert(response.body.includes("<title>Please try again · Milton"));
        assert(
          response.body.includes(
            "Milton could not complete this request. Start a new sign-in or request a fresh email link.",
          ),
        );
        assert(!response.body.includes("ms-msdt"));
        assert.equal(
          response.headers["content-security-policy"],
          SECURITY_HEADERS["content-security-policy"],
        );
      }
      // A client registered before registration refused such URIs, its https
      // URI holding a control character (native's Location then fails as a
      // 500) or non-ASCII (a 503): the error page, 400, answers instead.
      for (const uri of [
        "https://assistant.example.invalid/call\u0001back",
        "https://assistant.example.invalid/日本",
      ]) {
        const registered = await auth.handler(
          new Request(AUTH_ORIGIN + "/api/auth/oauth2/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_name: "Fictional assistant",
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code"],
              redirect_uris: ["https://assistant.example.invalid/callback"],
            }),
          }),
          "127.0.0.1",
        );
        assert.equal(registered.status, 201);
        const { client_id } = (await registered.json()) as {
          client_id: string;
        };
        await buckets.owner.query(
          `update milton_auth."oauthClient" set "redirectUris"=$1 where "clientId"=$2`,
          [JSON.stringify([uri]), client_id],
        );
        const response = await call(
          "/api/auth/oauth2/authorize?" +
            new URLSearchParams({
              client_id,
              redirect_uri: uri,
              response_type: "token",
              state: "fictional-state",
            }).toString(),
          undefined,
          { accept: "text/html", "sec-fetch-mode": "navigate" },
        );
        assert.equal(response.status, 400, JSON.stringify(uri));
        assert.equal(response.headers.location, undefined);
        assert(response.body.includes("<title>Please try again · Milton"));
      }
      // Real native signed confirmation and session retirement, through the
      // compiled app and TLS listener; no controlled native authority here.
      const login = await call("/form/signin", {
        email: "social-only@example.com",
        password: "First fictional social password 321",
      });
      assert.equal(login.status, 200);
      const sessionCookie = login.cookies
        .map((c) => c.split(";")[0])
        .join("; ");
      const browser = { cookie: sessionCookie, accept: "text/html" };
      assert.equal(
        (await call(nativeConfirmation, { action: "confirm" }, browser)).status,
        400,
      );
      const fixed = await auth.pool.query<{ clientId: string }>(
        'select "clientId" from milton_auth."oauthClient" where "enableEndSession"=true and "skipConsent"=true and "userId" is null',
      );
      assert.equal(fixed.rows.length, 1);
      const returnTo = "https://app.meetmilton.com/auth/logged-out";
      const confirmation = await call(
        "/api/auth/oauth2/end-session?" +
          new URLSearchParams({
            client_id: fixed.rows[0]!.clientId,
            post_logout_redirect_uri: returnTo,
          }),
        undefined,
        browser,
      );
      assert.equal(confirmation.status, 200);
      assert(confirmation.body.includes("data-oidc-logout-confirmation"));
      assert(
        confirmation.headers["content-security-policy"]?.includes(
          "form-action 'self'",
        ),
      );
      const completed = await call(
        nativeConfirmation,
        { action: "confirm" },
        {
          ...browser,
          cookie: [
            sessionCookie,
            ...confirmation.cookies.map((c) => c.split(";")[0]),
          ].join("; "),
        },
      );
      assert.equal(completed.status, 200);
      assert.equal(completed.headers.location, undefined);
      assert(
        completed.body.includes(
          `http-equiv="refresh" content="0;url=${returnTo}"`,
        ),
      );
      assert(completed.body.includes(`<a href="${returnTo}">Continue</a>`));
      for (const name of [
        "session_token",
        "session_data",
        "dont_remember",
        "session_token.oauth_logout_confirmation",
      ])
        assert(
          completed.cookies.some(
            (c) =>
              c.startsWith(`__Secure-better-auth.${name}=`) &&
              /Max-Age=0/i.test(c),
          ),
        );
      assert.equal(
        JSON.parse(
          (await call("/api/auth/get-session", undefined, browser)).body,
        ),
        null,
      );
      // A browser replay after applying native's clearing cookies has no proof.
      assert.equal(
        (
          await call(
            nativeConfirmation,
            { action: "confirm" },
            { accept: "text/html" },
          )
        ).status,
        400,
      );
    }
  } finally {
    if (server)
      await new Promise<void>((resolve, reject) =>
        server!.close((e) => (e ? reject(e) : resolve())),
      );
    rmSync(directory, { recursive: true });
  }
}
