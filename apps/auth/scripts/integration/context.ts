import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { jwtVerify } from "jose";
import pg from "pg";
import { AUTH_ORIGIN, ISSUER, type Config } from "../../src/config.ts";
import { deliverMail } from "../../src/mail.ts";
import { createProvider } from "../../src/provider.ts";
import { fixtureConfig } from "../../test/fixture-config.ts";
import { endPool } from "../cluster.ts";
import { disposable } from "../disposable.ts";
import { AUTH_MIGRATIONS } from "../migrations.ts";
import { provisionFixedApp } from "../provision.ts";

export type DisposableCluster = Awaited<ReturnType<typeof disposable>>;
export type AuthService = ReturnType<typeof createProvider>;
export type AuthPages = ReturnType<
  typeof import("../../src/app.tsx").createApp
>;
export type OAuthClient = {
  client_id: string;
  client_secret: string;
  basic?: boolean;
};
export type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
};

export const TEST_PEER = "127.0.0.1";

export const secret = () => randomBytes(32).toString("hex");

export const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** The `where` of each auth_request line `run` logs (src/provider.ts); the
 * rest of console.error passes through. */
export async function requestWheres<T>(run: () => Promise<T>) {
  const wheres: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    if (args[0] === "auth_request")
      wheres.push((JSON.parse(String(args[1])) as { where?: unknown }).where);
    else original(...args);
  };
  try {
    return { result: await run(), wheres };
  } finally {
    console.error = original;
  }
}

export interface AuthIntegrationContext {
  readonly scriptsDir: URL;
  readonly p: DisposableCluster;
  readonly pools: pg.Pool[];
  readonly authPool: pg.Pool;
  readonly appPool: pg.Pool;
  readonly mcpPool: pg.Pool;
  readonly config: Config;
  readonly admissions: Record<string, unknown>[];
  admitStatus: number;
  preserveStatus: number;
  onAdmit: ((subject: string) => void) | undefined;
  readonly mail: { to: string; url: string; kind: "reset" | "verify" }[];
  readonly mailDomain: (
    domain: string,
  ) => Promise<"deliverable" | "undeliverable">;
  readonly clientDocuments: Map<string, Record<string, unknown>>;
  readonly documentFetches: string[];
  readonly boundaries: {
    mailDomain: (domain: string) => Promise<"deliverable" | "undeliverable">;
    fetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
    clientDocument: (url: RequestInfo | URL) => Promise<Response>;
  };

  migrated: boolean;
  client:
    { AUTH_APP_CLIENT_ID: string; AUTH_APP_CLIENT_SECRET: string } | undefined;
  service: AuthService | undefined;
  cookie: string;
  readonly cookies: Map<string, string>;
  pages: AuthPages | undefined;

  email: string;
  password: string;
  session: { user: { id: string }; session: { id: string } } | undefined;
  socialUser: { user: { id: string } } | undefined;
  assistant: OAuthClient | undefined;
  jwks: unknown;
  fresh: Awaited<ReturnType<typeof jwtVerify>> | undefined;
  reconnect: TokenResponse | undefined;

  drain: () => Promise<unknown>;
  tokenOf: (url: string) => string;
  call: (
    path: string,
    body?: Record<string, unknown>,
    headers?: Record<string, string>,
  ) => Promise<Response>;
  authorize: (
    c: OAuthClient,
    scope: string,
    resource?: string,
    consent?: boolean,
  ) => Promise<TokenResponse>;
  token: (
    body: Record<string, string>,
    c?: OAuthClient,
  ) => Promise<TokenResponse>;
  documentClient: (name: string) => Promise<string>;
  documentAuthorize: (id: string) => Promise<{
    r: Response;
    q: URLSearchParams;
    verifier: string;
  }>;

  ensureMigrated: () => Promise<void>;
  ensureFixedClient: () => Promise<{
    AUTH_APP_CLIENT_ID: string;
    AUTH_APP_CLIENT_SECRET: string;
  }>;
  ensureService: () => Promise<AuthService>;
  ensurePages: () => Promise<AuthPages>;
  ensureSignedInPerson: () => Promise<{
    user: { id: string };
    session: { id: string };
  }>;
  ensureAssistant: () => Promise<OAuthClient>;
  dispose: () => Promise<void>;
}

export async function createAuthIntegrationContext(
  scriptsDir: URL,
): Promise<AuthIntegrationContext> {
  const p = await disposable();
  const config = fixtureConfig();
  const admissions: Record<string, unknown>[] = [];
  const mail: { to: string; url: string; kind: "reset" | "verify" }[] = [];
  const clientDocuments = new Map<string, Record<string, unknown>>();
  const documentFetches: string[] = [];
  const pools: pg.Pool[] = [];
  const authPool = new pg.Pool(p.configs.auth);
  const appPool = new pg.Pool(p.configs.app);
  const mcpPool = new pg.Pool(p.configs.mcp);
  pools.push(authPool, appPool, mcpPool);

  // No real DNS: no-mail.example stands for a domain that takes no mail.
  const mailDomain = async (domain: string) =>
    domain === "no-mail.example"
      ? ("undeliverable" as const)
      : ("deliverable" as const);

  const cookies = new Map<string, string>();

  const ctx: AuthIntegrationContext = {
    scriptsDir,
    p,
    pools,
    authPool,
    appPool,
    mcpPool,
    config,
    admissions,
    admitStatus: 204,
    preserveStatus: 204,
    onAdmit: undefined,
    mail,
    mailDomain,
    clientDocuments,
    documentFetches,
    boundaries: {
      mailDomain,
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        if (
          String(input) ===
          config.AUTH_ADMISSION_URL + "/internal/auth/preserve-eligibility"
        )
          return new Response(null, { status: ctx.preserveStatus });
        if (
          String(input) ===
          config.AUTH_ADMISSION_URL + "/internal/auth/admit"
        ) {
          const admission = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          admissions.push(admission);
          ctx.onAdmit?.(String(admission.subject));
          return new Response(null, { status: ctx.admitStatus });
        }
        throw new Error("external_network_refused");
      },
      // Client metadata documents served by fictional AIs, by URL; every fetch
      // is recorded.
      clientDocument: async (url: RequestInfo | URL) => {
        documentFetches.push(String(url));
        const document = clientDocuments.get(String(url));
        if (!document) throw new Error("external_network_refused");
        return Response.json(document);
      },
    },

    migrated: false,
    client: undefined,
    service: undefined,
    cookie: "",
    cookies,
    pages: undefined,
    email: "person@example.com",
    password: " Ｆｉｃｔｉｏｎａｌ 🌲 password with spaces ",
    session: undefined,
    socialUser: undefined,
    assistant: undefined,
    jwks: undefined,
    fresh: undefined,
    reconnect: undefined,

    drain: () =>
      deliverMail(authPool, config, async (_input, init) => {
        const message = JSON.parse(String(init?.body)) as {
          to: string[];
          reply_to: string;
          text: string;
          subject: string;
        };
        assert.equal(message.reply_to, "support@meetmilton.com");
        mail.push({
          to: message.to[0]!,
          url: message.text.split("\n")[0]!.split(": ").slice(1).join(": "),
          kind: message.subject.startsWith("Verify") ? "verify" : "reset",
        });
        return new Response(null, { status: 200 });
      }),

    tokenOf: (url: string) =>
      new URL(url).searchParams.get("token") ??
      decodeURIComponent(new URL(url).pathname.split("/").at(-1)!),

    call: async (
      path: string,
      body?: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) => {
      const service = await ctx.ensureService();
      const response = await service.handler(
        new Request(ISSUER + path, {
          method: body ? "POST" : "GET",
          headers: {
            origin: AUTH_ORIGIN,
            ...(ctx.cookie ? { cookie: ctx.cookie } : {}),
            ...(body ? { "content-type": "application/json" } : {}),
            ...headers,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        TEST_PEER,
      );
      await ctx.drain();
      for (const update of response.headers.getSetCookie()) {
        const pair = update.split(";")[0]!;
        const i = pair.indexOf("=");
        const name = pair.slice(0, i);
        if (/max-age=0/i.test(update)) cookies.delete(name);
        else cookies.set(name, pair.slice(i + 1));
      }
      ctx.cookie = [...cookies].map(([k, v]) => k + "=" + v).join("; ");
      return response;
    },

    authorize: async (
      c: OAuthClient,
      scope: string,
      resource?: string,
      consent = true,
    ) => {
      const fixedClient = await ctx.ensureFixedClient();
      const verifier = secret(),
        challenge = createHash("sha256").update(verifier).digest("base64url");
      const q = new URLSearchParams({
        client_id: c.client_id,
        redirect_uri:
          c.client_id === fixedClient.AUTH_APP_CLIENT_ID
            ? "https://app.meetmilton.com/auth/callback"
            : "https://assistant.example.invalid/callback",
        response_type: "code",
        scope,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: secret(),
        nonce: secret(),
      });
      if (resource) q.set("resource", resource);
      const r = await ctx.call("/oauth2/authorize?" + q.toString());
      let target = r.headers.get("location");
      if (!target) {
        const v = (await r.json()) as { url?: string };
        target = v.url ?? null;
      }
      assert(target);
      if (consent) {
        assert(new URL(target, AUTH_ORIGIN).pathname === "/consent");
        const chosen = await ctx.call("/oauth2/consent", {
          accept: true,
          scope,
          oauth_query: new URL(target, AUTH_ORIGIN).searchParams.toString(),
        });
        assert.equal(chosen.status, 200);
        target = ((await chosen.json()) as { url: string }).url;
      }
      const code = new URL(target, AUTH_ORIGIN).searchParams.get("code");
      assert(code);
      return ctx.token(
        {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: q.get("redirect_uri")!,
          ...(resource ? { resource } : {}),
        },
        c,
      );
    },

    token: async (body: Record<string, string>, c?: OAuthClient) => {
      const targetClient = c ?? (await ctx.ensureAssistant());
      const service = await ctx.ensureService();
      const r = await service.handler(
        new Request(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            ...(targetClient.basic
              ? {
                  authorization:
                    "Basic " +
                    Buffer.from(
                      encodeURIComponent(targetClient.client_id) +
                        ":" +
                        encodeURIComponent(targetClient.client_secret),
                    ).toString("base64"),
                }
              : {}),
          },
          body: new URLSearchParams({
            ...body,
            ...(targetClient.basic
              ? {}
              : {
                  client_id: targetClient.client_id,
                  client_secret: targetClient.client_secret,
                }),
          }),
        }),
        TEST_PEER,
      );
      assert.equal(r.status, 200);
      return (await r.json()) as TokenResponse;
    },

    documentClient: async (name: string) => {
      const id = `https://documents.example.invalid/${name}.json`;
      clientDocuments.set(id, {
        client_id: id,
        client_name: "Fictional document assistant " + name,
        redirect_uris: ["https://documents.example.invalid/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
      return id;
    },

    documentAuthorize: async (id: string) => {
      const verifier = secret();
      const q = new URLSearchParams({
        client_id: id,
        redirect_uri: "https://documents.example.invalid/callback",
        response_type: "code",
        scope: "openid offline_access milton:read",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: secret(),
        resource: "https://mcp.meetmilton.com/mcp",
      });
      const r = await ctx.call("/oauth2/authorize?" + q.toString());
      return { r, q, verifier };
    },

    ensureMigrated: async () => {
      if (ctx.migrated) return;
      const nativeUrl = new URL("../migrations/001-native.up.sql", scriptsDir);
      assert(existsSync(nativeUrl), "reviewed native baseline required");
      await p.owner.query(readFileSync(nativeUrl, "utf8"));
      await p.owner.query(
        `CREATE SCHEMA IF NOT EXISTS fictional_writing; CREATE TABLE IF NOT EXISTS fictional_writing.saved(id text PRIMARY KEY,body text); INSERT INTO fictional_writing.saved VALUES('fictional','fictional writing') ON CONFLICT DO NOTHING; CREATE SCHEMA IF NOT EXISTS neon_auth; CREATE TABLE IF NOT EXISTS neon_auth.retained(value text); INSERT INTO neon_auth.retained VALUES('fictional');`,
      );
      for (const n of AUTH_MIGRATIONS.slice(1)) {
        await p.owner.query(
          readFileSync(
            new URL(`../migrations/${n}.up.sql`, scriptsDir),
            "utf8",
          ),
        );
      }
      ctx.migrated = true;
    },

    ensureFixedClient: async () => {
      if (ctx.client) return ctx.client;
      await ctx.ensureMigrated();
      ctx.client = await provisionFixedApp(p.owner, config);
      config.AUTH_APP_CLIENT_ID = ctx.client.AUTH_APP_CLIENT_ID;
      return ctx.client;
    },

    ensureService: async () => {
      if (ctx.service) return ctx.service;
      await ctx.ensureFixedClient();
      config.AUTH_APP_CLIENT_ID = ctx.client!.AUTH_APP_CLIENT_ID;
      ctx.service = createProvider(config, {
        pool: authPool,
        boundaries: ctx.boundaries,
      });
      return ctx.service;
    },

    ensurePages: async () => {
      if (ctx.pages) return ctx.pages;
      const service = await ctx.ensureService();
      const { createApp }: typeof import("../../src/app.tsx") = await import(
        new URL("../dist/app.js", scriptsDir).href
      );
      ctx.pages = createApp(
        service,
        new URL("../dist/public/", scriptsDir).pathname,
      );
      return ctx.pages;
    },

    ensureSignedInPerson: async () => {
      if (ctx.session) return ctx.session;
      await ctx.ensureService();
      await p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
      const signup = await ctx.call("/sign-up/email", {
        email: ctx.email,
        password: ctx.password,
        name: "Fictional Person",
      });
      assert.equal(signup.status, 200);
      const verifyMail = mail.findLast(
        (m) => m.kind === "verify" && m.to === ctx.email,
      );
      assert(verifyMail);
      const verified = await ctx.service!.handler(
        new Request(verifyMail.url),
        TEST_PEER,
      );
      assert.equal(verified.status, 302);
      const signin = await ctx.call("/sign-in/email", {
        email: ctx.email,
        password: ctx.password,
      });
      assert.equal(signin.status, 200);
      ctx.session = (await (await ctx.call("/get-session")).json()) as {
        user: { id: string };
        session: { id: string };
      };
      return ctx.session;
    },

    ensureAssistant: async () => {
      if (ctx.assistant) return ctx.assistant;
      await ctx.ensureSignedInPerson();
      const register = await ctx.call("/oauth2/register", {
        client_name: "Fictional assistant",
        redirect_uris: ["https://assistant.example.invalid/callback"],
        token_endpoint_auth_method: "client_secret_post",
        scope: "openid offline_access milton:read milton:write",
        grant_types: ["authorization_code", "refresh_token"],
      });
      assert.equal(register.status, 201);
      ctx.assistant = (await register.json()) as OAuthClient;
      return ctx.assistant;
    },

    dispose: async () => {
      for (const pool of pools) await endPool(pool);
      await p.stop();
    },
  };

  return ctx;
}
