import { databaseOptions } from "./database.ts";
import { createHash, createHmac } from "node:crypto";
import { isIP } from "node:net";
import { betterAuth } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { getCurrentAuthEndpointContext } from "@better-auth/core/context";
import { isBrowserFetchRequest } from "@better-auth/core/utils/fetch-metadata";
import {
  decodeBasicCredentials,
  parseAccessTokenAuthorization,
} from "@better-auth/core/oauth2";
import { jwt } from "better-auth/plugins";
import {
  getOAuthProviderState,
  oauthProvider,
} from "@better-auth/oauth-provider";
import {
  createCimdClientDiscovery,
  isCimdClientIdUrlCandidate,
  validateClientIdUrl,
} from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import type { DBFieldAttribute } from "@better-auth/core/db";
import { PostgresDialect } from "kysely";
import pg from "pg";
import {
  compactVerify,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  errors,
} from "jose";
import { z } from "zod";
import {
  AUTH_ORIGIN,
  APP_ORIGIN,
  ISSUER,
  MCP_RESOURCE,
  SCOPES,
  authError,
  logLine,
  safeError,
  type Config,
} from "./config.ts";
import { credentialAdapter, transport, type RequestState } from "./adapter.ts";
import {
  acceptMail,
  mailRecipientFits,
  stashMail,
  verificationLinkFits,
} from "./mail.ts";
import { mailDomain, type MailDomain } from "./mail-domain.ts";
import { admissionClient } from "./admission.ts";
import { validPassword } from "./password.ts";
import {
  APP_SCHEME_ERROR,
  boundedBody,
  guardRequest,
  json,
  nativeEndpointEnabled,
  formFields,
  unusableInput,
} from "./http.ts";

export type Boundaries = {
  fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  beforeMailStash?: (state: RequestState) => void;
  /** Whether DNS says a domain takes mail; real DNS (mailDomain) by default. */
  mailDomain?: (domain: string) => Promise<MailDomain>;
  /** Fetches a client metadata document; the pinned public-address
   * transport (fetchClientMetadataResource) by default. */
  clientDocument?: typeof fetchClientMetadataResource;
};
/** Any https client metadata URL on a DNS name. The plugin also refuses
 * private hosts, and fetchClientMetadataResource pins public addresses. */
export function metadataDocumentUrlAllowed(clientIdUrl: string): boolean {
  if (!URL.canParse(clientIdUrl)) return false;
  const url = new URL(clientIdUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !clientIdUrl.includes("#") &&
    isIP(host) === 0 &&
    host !== "localhost" &&
    !host.endsWith(".localhost")
  );
}
/** The authorization error a destination would carry to an app's own scheme:
 * its `error` (query or fragment) when the destination is not https and not
 * http on a loopback name (the only http a client may register), and
 * "unparsable" for one no parser reads. Undefined for a web destination or
 * one without an error. */
export function appSchemeError(destination: string): string | undefined {
  if (!URL.canParse(destination, AUTH_ORIGIN)) return "unparsable";
  const url = new URL(destination, AUTH_ORIGIN);
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    return undefined;
  return (
    url.searchParams.get("error") ??
    new URLSearchParams(url.hash.slice(1)).get("error") ??
    undefined
  );
}
const invalid = () => new APIError("BAD_REQUEST", { error: "invalid_grant" });
// Final, not a retry: the app answered an admission 410, the account's
// deletion having begun. Whichever path admits, the person reads this.
const ACCOUNT_DELETING = {
  error: "account_deleting",
  message: "This Milton account is being deleted.",
};
const accountDeleting = () => new APIError("FORBIDDEN", ACCOUNT_DELETING);
// What a Turnstile-guarded sign-up must carry. The length ceiling is the
// wrapper's own, not native's (Better Auth's z.email() sets none): mail
// capture's bound on a recipient.
const signUpEmail = z.email().refine(mailRecipientFits);
const TURNSTILE_SITEVERIFY =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// How long one siteverify call may take, connection and body included.
const TURNSTILE_TIMEOUT_MS = 5000;
// Cloudflare's siteverify codes that mean the token itself is bad.
const TOKEN_ERRORS = new Set([
  "missing-input-response",
  "invalid-input-response",
  "timeout-or-duplicate",
]);
// Every code Cloudflare documents for siteverify; only these are logged.
const CLOUDFLARE_CODES = new Set([
  ...TOKEN_ERRORS,
  "missing-input-secret",
  "invalid-input-secret",
  "bad-request",
  "internal-error",
]);
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
// The field native builds a destination from, and the page it leads to, for
// each request that can mail a link or start a social callback.
const DESTINATIONS = new Map<string, [string, string]>([
  ["/request-password-reset", ["redirectTo", "/reset-password"]],
  ["/sign-up/email", ["callbackURL", "/security"]],
  ["/send-verification-email", ["callbackURL", "/security"]],
  ["/sign-in/social", ["callbackURL", "/security"]],
  ["/link-social", ["callbackURL", "/security"]],
]);
export function createProvider(
  config: Config,
  options: { pool?: pg.Pool; owner?: boolean; boundaries?: Boundaries } = {},
) {
  const pool =
    options.pool ??
    new pg.Pool({
      ...databaseOptions(config.AUTH_DATABASE_URL),
      max: 8,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30000,
      // Plain PostgreSQL only: Neon drops connect-time settings, so production's
      // limit is the role setting in server/migrations/007-role-timeouts.up.sql.
      statement_timeout: 5000,
      query_timeout: 6000,
    });
  pool.on("error", (error) => console.error("auth_database", safeError(error)));
  // Every rate bucket, native or the wrapper's, is an HMAC'd key in
  // milton_guard.take_rate: one atomic statement, no plain address stored.
  const rate = (v: string) =>
    createHmac("sha256", config.AUTH_RATE_SECRET).update(v).digest("hex");
  const admissionCall = admissionClient(
    config,
    options.boundaries?.fetch ?? fetch,
  );
  // An admission that fails or is refused marks its request, so the request's
  // auth_request line names it: it fails inside native, which reports only an
  // error or a 5xx.
  const admission: typeof admissionCall = async (path, body) => {
    const state = transport.getStore();
    try {
      const answer = await admissionCall(path, body);
      if (answer !== true && answer !== "deleting" && state)
        state.admissionFailed = true;
      return answer;
    } catch (error) {
      if (state) state.admissionFailed = true;
      throw error;
    }
  };
  const field: DBFieldAttribute = {
    type: "string",
    input: false,
    returned: false,
    required: false,
  };
  const fields = {
    miltonIdentityIncarnation: field,
    miltonSecurityGeneration: field,
  };
  function mail(input: Parameters<typeof stashMail>[1]) {
    const state = transport.getStore();
    if (!state) throw authError("missing_mail_request_context");
    try {
      options.boundaries?.beforeMailStash?.(state);
      stashMail(state, input);
    } catch {
      state.mailFault = true;
    }
  }
  async function correlate(
    context: {
      user?: { id: string; emailVerified: boolean; email: string };
      session?: { id: string };
      scopes: string[];
    },
    create: boolean,
  ) {
    if (!context.user?.emailVerified || !context.session) throw invalid();
    if (
      context.scopes.includes("milton:write") &&
      !context.scopes.includes("milton:read")
    )
      throw invalid();
    await getCurrentAuthEndpointContext();
    const oauth = await getOAuthProviderState();
    const q = new URLSearchParams(oauth?.query);
    const tuple = [
      q.get("client_id"),
      q.get("redirect_uri"),
      q.get("code_challenge"),
      q.get("code_challenge_method"),
      q.getAll("resource").sort(),
      q.get("state"),
      q.get("nonce"),
    ];
    if (!tuple[0] || !tuple[1] || !tuple[2] || tuple[3] !== "S256")
      throw invalid();
    if (
      tuple[0] === config.AUTH_APP_CLIENT_ID &&
      (q.get("redirect_uri") !== APP_ORIGIN + "/auth/callback" ||
        q.getAll("resource").length ||
        context.scopes.some((s) => !["openid", "profile", "email"].includes(s)))
    )
      throw invalid();
    if (
      q.getAll("resource").includes(MCP_RESOURCE) &&
      !context.scopes.includes("milton:read")
    )
      throw invalid();
    const continuation = hash(JSON.stringify(tuple));
    const state = transport.getStore();
    if (!state) throw invalid();
    const user = context.user.id,
      sid = context.session.id;
    const original = state.users.get(user);
    // Native asks twice in one request: authorize calls shouldRedirect then
    // consentReferenceId, and a consent accept calls consentReferenceId then
    // authorize's, each with the same session and stored query. So a request
    // asks the app once: a later ask with every admission input the same
    // shares the first's outcome, a refusal included, and a differing input
    // admits afresh. Each ask still runs its own bind_flow, so a session or
    // binding that ends between the two is refused at the second. Nothing
    // outlives the request.
    const key = JSON.stringify([
      user,
      sid,
      original?.miltonIdentityIncarnation,
      original?.miltonSecurityGeneration,
      continuation,
    ]);
    let admitted = state.admissions.get(key);
    if (!admitted) {
      admitted = admit(user, sid, continuation);
      state.admissions.set(key, admitted);
    }
    await admitted;
    try {
      const r = await pool.query<{ reference: string }>(
        "SELECT * FROM milton_guard.bind_flow($1,$2,$3,$4,$5,$6,$7)",
        [continuation, user, sid, tuple[0], tuple[4], context.scopes, create],
      );
      if (!r.rows[0]) throw invalid();
      return r.rows[0].reference;
    } catch (e) {
      if (
        e &&
        typeof e === "object" &&
        "code" in e &&
        ["23514", "P0002"].includes(String(e.code))
      )
        throw invalid();
      throw e;
    }
  }
  async function claims(input: {
    referenceId?: string;
    user?: { id: string } | null;
    client: { clientId: string };
    scopes: string[];
    resources?: string[];
  }) {
    const r = await pool.query<{ binding: Record<string, string> | null }>(
      "SELECT milton_guard.binding_status($1,$2,$3,$4,$5) AS binding",
      [
        input.referenceId ?? "",
        input.user?.id ?? "",
        input.client.clientId,
        input.scopes,
        input.resources ?? [],
      ],
    );
    const b = r.rows[0]?.binding;
    if (!b) throw invalid();
    return {
      miltonBinding: b.reference,
      miltonIdentityIncarnation: b.miltonIdentityIncarnation,
      miltonSecurityGeneration: b.miltonSecurityGeneration,
    };
  }
  // The service's own signing keys, read through native's JWKS route and
  // kept 10 minutes, as MCP keeps them (server/src/token.ts). A key ID not in
  // the cache reloads them at most once a second, so a new key is accepted
  // within a second (a second rotation within 30 s also waits for native's
  // own 30 s refetch); the read is in-process, one key-table read.
  const signingKeys = createRemoteJWKSet(new URL(ISSUER + "/jwks"), {
    cacheMaxAge: 600000,
    cooldownDuration: 1000,
    timeoutDuration: 5000,
    [customFetch]: (url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(init.signal!.reason),
          { once: true },
        );
        transport
          .run(
            {
              path: "/jwks",
              cleanupPath: false,
              revokePath: false,
              users: new Map(),
              credentials: new Map(),
              admissions: new Map(),
            },
            () => provider.handler(new Request(url)),
          )
          .then(resolve, reject);
      }),
  });
  // jose's refusals of a token, as MCP lists them; any other failure is the
  // keys', not the token's. Several matching keys is the token's fault only
  // when it names no key ID; under one key ID it is the key set's.
  const tokenRefusals = new Set([
    "ERR_JWT_INVALID",
    "ERR_JWS_INVALID",
    "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
    "ERR_JOSE_ALG_NOT_ALLOWED",
    "ERR_JOSE_NOT_SUPPORTED",
    "ERR_JWKS_NO_MATCHING_KEY",
  ]);
  // UserInfo answers only while the token's binding is live, the check MCP
  // and the app make on every call: native checks a JWT's signature and
  // session, never its binding. A JWT's signature is checked here first, so
  // a token the service did not sign is refused before any lookup, at the
  // same cost whatever its claims name; native checks the rest. Its client
  // is `azp`, the claim native validates. An opaque token is looked up by
  // its stored hash, as the rate gate's app proof does. Anything unreadable
  // is refused. Keys that cannot be read are the request's 503, never a
  // refusal of an honest token.
  async function liveBinding(token: string | undefined, stored: string) {
    if (!token) return false;
    if (token.split(".").length === 3) {
      let c: Record<string, unknown>;
      try {
        await compactVerify(token, signingKeys, { algorithms: ["EdDSA"] });
        c = decodeJwt(token);
      } catch (error) {
        if (
          error instanceof errors.JOSEError &&
          (tokenRefusals.has(error.code) ||
            (error.code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS" &&
              typeof decodeProtectedHeader(token).kid !== "string"))
        )
          return false;
        throw error;
      }
      // A claim PostgreSQL cannot take as sent is unreadable too.
      const text = (v: unknown) =>
        typeof v === "string" && v && !unusableInput(v) ? v : null;
      const [binding, subject, client, scope, incarnation, generation] = [
        c.miltonBinding,
        c.sub,
        c.azp,
        c.scope,
        c.miltonIdentityIncarnation,
        c.miltonSecurityGeneration,
      ].map(text);
      if (
        !binding ||
        !subject ||
        !client ||
        !scope ||
        !incarnation ||
        !generation
      )
        return false;
      const r = await pool.query<{ b: Record<string, string> | null }>(
        "SELECT milton_guard.binding_status($1,$2,$3,$4,ARRAY[]::text[]) AS b",
        [binding, subject, client, scope.split(" ")],
      );
      const b = r.rows[0]?.b;
      return (
        b?.reference === binding &&
        b.miltonIdentityIncarnation === incarnation &&
        b.miltonSecurityGeneration === generation
      );
    }
    const r = await pool.query<{ live: boolean }>(
      `SELECT exists(SELECT 1 FROM milton_auth."oauthAccessToken" t WHERE t."token"=$1 AND milton_guard.binding_status(coalesce(t."referenceId",''),coalesce(t."userId",''),t."clientId",array(SELECT jsonb_array_elements_text(t."scopes")),array(SELECT jsonb_array_elements_text(t."resources"))) IS NOT NULL) AS live`,
      [stored],
    );
    return r.rows[0]?.live === true;
  }
  type Identity = {
    verifiedEmail: string;
    verifiedIdentities: { provider: "google" | "github"; subject: string }[];
  };
  async function admit(subject: string, sid: string, continuation: string) {
    const original = transport.getStore()?.users.get(subject);
    if (!original) throw invalid();
    const result = await pool.query<{ identity: Identity | null }>(
      "select milton_guard.admission_identity($1,$2,$3,$4) as identity",
      [
        subject,
        sid,
        original.miltonIdentityIncarnation,
        original.miltonSecurityGeneration,
      ],
    );
    const identity = result.rows[0]?.identity;
    if (!identity) throw invalid();
    const admitted = await admission("/internal/auth/admit", {
      issuer: ISSUER,
      subject,
      continuation,
      ...identity,
    });
    // A deletion that began after the identity read above: final, not a retry.
    if (admitted === "deleting") throw accountDeleting();
    if (admitted !== true)
      throw new APIError("SERVICE_UNAVAILABLE", {
        error: "admission_retry_required",
      });
  }
  // Client metadata documents (an https client ID is its document's URL).
  // The resolver takes a fetch permit (its per-minute, per-origin and
  // concurrency budgets) before it checks the URL, so a client ID no
  // document could ever be fetched for is refused here first, with the
  // refusal the fetch would have given, and spends none of them.
  const documents = createCimdClientDiscovery({
    fetchClientMetadataResource:
      options.boundaries?.clientDocument ?? fetchClientMetadataResource,
    originBoundFields: ["post_logout_redirect_uris"],
    metadataProfile: "mcp-2026-07-28",
    isMetadataDocumentUrlAllowed: metadataDocumentUrlAllowed,
  });
  const clientDocuments: typeof documents = {
    ...documents,
    resolve: (ctx, clientId, existing) => {
      const refused =
        validateClientIdUrl(clientId) ??
        (metadataDocumentUrlAllowed(clientId)
          ? null
          : "client_id URL is not permitted by the server's fetch policy");
      if (refused)
        throw new APIError("BAD_REQUEST", {
          error: "invalid_client",
          error_description: refused,
        });
      return documents.resolve(ctx, clientId, existing);
    },
  };
  const provider = betterAuth({
    baseURL: AUTH_ORIGIN,
    basePath: "/api/auth",
    secret: config.AUTH_SECRET,
    database: options.owner
      ? {
          dialect: new PostgresDialect({ pool }),
          type: "postgres",
          schemaName: "milton_auth",
          transaction: true,
        }
      : credentialAdapter(pool),
    onAPIError: { throw: true },
    logger: { disabled: true },
    trustedOrigins: [AUTH_ORIGIN],
    advanced: {
      disableOriginCheck: false,
      disableCSRFCheck: false,
      useSecureCookies: true,
      crossSubDomainCookies: { enabled: false },
      database: { joins: true },
      ipAddress: { ipAddressHeaders: ["x-milton-transport-ip"] },
      defaultCookieAttributes: {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      },
    },
    session: {
      expiresIn: 604800,
      updateAge: 86400,
      freshAge: 300,
      cookieCache: { enabled: false },
      ...(options.owner ? {} : { additionalFields: fields }),
    },
    user: {
      deleteUser: { enabled: false },
      changeEmail: { enabled: false },
      ...(options.owner ? {} : { additionalFields: fields }),
    },
    account: {
      storeAccountCookie: false,
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        allowDifferentEmails: false,
        allowUnlinkingAll: false,
        updateUserInfoOnLink: false,
      },
      ...(options.owner
        ? {}
        : {
            additionalFields: {
              miltonCredentialRevision: field,
              miltonExpectedCredentialRevision: field,
            },
          }),
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 256,
      requireEmailVerification: true,
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 3600,
      sendResetPassword: async ({ user, token, url }) =>
        mail({ user, url, token, kind: "reset" }),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: 3600,
      sendVerificationEmail: async ({ user, url, token }) =>
        mail({ user, url, token, kind: "verify" }),
    },
    socialProviders: {
      google: {
        clientId: config.AUTH_GOOGLE_CLIENT_ID,
        clientSecret: config.AUTH_GOOGLE_CLIENT_SECRET,
        disableIdTokenSignIn: true,
        requireEmailVerification: true,
      },
      github: {
        clientId: config.AUTH_GITHUB_CLIENT_ID,
        clientSecret: config.AUTH_GITHUB_CLIENT_SECRET,
        disableIdTokenSignIn: true,
        requireEmailVerification: true,
      },
    },
    rateLimit: {
      enabled: true,
      // Native decides per address and path ("ip|path") in one take_rate
      // call; its default per-path 120/minute repeats the wrapper's network
      // bucket, so only the rules below cost a round trip.
      customStorage: {
        consume: async (key, rule) => {
          const r = await pool.query<{ allowed: boolean }>(
            "select milton_guard.take_rate($1,$2,$3) as allowed",
            [rate("native:" + key), rule.window, rule.max],
          );
          return { allowed: r.rows[0]?.allowed === true, retryAfter: null };
        },
      },
      // The first matching key wins. These replace native's built-in sign-in
      // and mail rules and the OAuth plugin's, so every native limit is here;
      // README's table gives each one's reason.
      customRules: {
        // Password guessing per address (Better Auth's default).
        "/sign-in/*": { window: 10, max: 3 },
        // With Turnstile on, the wrapper takes this same limit before
        // siteverify, so native's would only be a second, offset window.
        ...(config.AUTH_TURNSTILE_SECRET_KEY
          ? { "/sign-up/email": false as const }
          : {}),
        "/sign-up/*": { window: 10, max: 3 },
        "/change-password": { window: 10, max: 3 },
        // Each sends mail (Better Auth's default).
        "/request-password-reset": { window: 60, max: 3 },
        "/send-verification-email": { window: 60, max: 3 },
        // Called from servers that share addresses: the wrapper keys these
        // per client or token instead (see handler).
        "/oauth2/token": false,
        "/oauth2/introspect": false,
        "/oauth2/revoke": false,
        "/oauth2/userinfo": false,
        // A person's browser (the OAuth plugin's default).
        "/oauth2/authorize": { window: 60, max: 30 },
        // Every registration is a permanent anonymous client row with no
        // cleanup, so storage sets this: 20 a minute caps one address at
        // 28,800 rows a day, while still admitting 20 new connections a
        // minute through one assistant's egress (native's 5 refused the 6th).
        "/oauth2/register": { window: 60, max: 20 },
        "/**": false,
      },
    },
    databaseHooks: {
      account: {
        create: {
          before: async (account) => ({
            data:
              account.providerId === "credential"
                ? account
                : {
                    ...account,
                    accessToken: null,
                    refreshToken: null,
                    idToken: null,
                    accessTokenExpiresAt: null,
                    refreshTokenExpiresAt: null,
                  },
          }),
        },
        update: {
          before: async (account) => ({
            data: {
              ...account,
              accessToken: null,
              refreshToken: null,
              idToken: null,
              accessTokenExpiresAt: null,
              refreshTokenExpiresAt: null,
            },
          }),
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const s = transport.getStore();
        if (!options.owner && (!s || !nativeEndpointEnabled(ctx.path)))
          throw new APIError("FORBIDDEN", {
            error: "native_http_context_required",
          });
        const body =
          ctx.body && typeof ctx.body === "object"
            ? (ctx.body as Record<string, unknown>)
            : {};
        if (
          ["/sign-up/email", "/change-password", "/reset-password"].includes(
            ctx.path,
          )
        ) {
          const password =
            ctx.path === "/change-password"
              ? body.newPassword
              : ctx.path === "/reset-password"
                ? body.newPassword
                : body.password;
          if (!validPassword(password))
            throw new APIError("BAD_REQUEST", {
              error: "password_policy",
              message:
                "Use 8–128 Unicode characters; avoid common passwords. Spaces are preserved.",
            });
        }
        if (
          ["/sign-in/social", "/link-social"].includes(ctx.path) &&
          (body.idToken ||
            body.additionalData ||
            body.additionalParams ||
            body.scopes ||
            typeof body.provider !== "string" ||
            !["google", "github"].includes(body.provider))
        )
          throw new APIError("FORBIDDEN", {
            error: "web_social_flow_required",
          });
        if (
          [
            "/link-social",
            "/unlink-account",
            "/revoke-session",
            "/revoke-sessions",
            "/revoke-other-sessions",
          ].includes(ctx.path)
        ) {
          const session = await getSessionFromCtx(ctx, {
            disableCookieCache: true,
          });
          if (
            !session?.user.emailVerified ||
            Date.now() - new Date(session.session.createdAt).getTime() > 300000
          )
            throw new APIError("FORBIDDEN", { error: "fresh_signin_required" });
        }
        if (ctx.path === "/unlink-account") {
          const original = s?.subject && s.users.get(s.subject);
          if (!original || !s?.securitySession) throw invalid();
          // This happens before native enters the removal transaction. The app
          // reads native status and persists metadata without a parent-lock cycle.
          if (
            (await admission("/internal/auth/preserve-eligibility", {
              issuer: ISSUER,
              subject: original.id,
              sid: s.securitySession.id,
              incarnation: original.miltonIdentityIncarnation,
              generation: original.miltonSecurityGeneration,
            })) !== true
          )
            throw new APIError("SERVICE_UNAVAILABLE", {
              error: "eligibility_preservation_retry_required",
            });
        }
        if (ctx.path === "/change-password")
          return {
            context: { ...ctx, body: { ...body, revokeOtherSessions: true } },
          };
      }),
    },
    plugins: [
      jwt({ jwt: { issuer: ISSUER }, disableSettingJwtHeader: true }),
      oauthProvider({
        loginPage: "/login",
        consentPage: "/consent",
        extensions: options.owner
          ? [{ clientDiscovery: clientDocuments }]
          : [
              { claims: { accessToken: claims, idToken: claims } },
              { clientDiscovery: clientDocuments },
            ],
        ...(options.owner
          ? {}
          : {
              postLogin: {
                page: "/admission",
                shouldRedirect: async (c) => {
                  await correlate(c, true);
                  return false;
                },
                consentReferenceId: (c) => correlate(c, false),
              },
            }),
        scopes: SCOPES,
        resources: [
          {
            identifier: MCP_RESOURCE,
            allowedScopes: SCOPES,
            accessTokenTtl: 3600,
          },
        ],
        enforcePerClientResources: true,
        resourcePrivileges: async () => options.owner === true,
        clientPrivileges: async () => options.owner === true,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // A registration without application_type is native when any of its
        // redirects is loopback http or a private-use scheme, then held to
        // native's redirect rules; otherwise web. MCP clients written before
        // the 2026-07-28 revision leave the field out (docs/accounts.md).
        clientRegistrationDefaultApplicationType: "infer",
        clientRegistrationDefaultScopes: [
          "openid",
          "offline_access",
          "milton:read",
        ],
        clientRegistrationAllowedScopes: SCOPES,
        clientRegistrationDefaultResources: options.owner ? [] : [MCP_RESOURCE],
        clientRegistrationAllowedResources: [MCP_RESOURCE],
        clientRegistrationRequirePKCE: true,
        dpop: { signingAlgorithms: [] },
        advertisedMetadata: {
          claims_supported: [
            "sub",
            "iss",
            "aud",
            "exp",
            "iat",
            "sid",
            "scope",
            "azp",
            "client_id",
            "miltonBinding",
            "miltonIdentityIncarnation",
            "miltonSecurityGeneration",
          ],
        },
        grantTypes: ["authorization_code", "refresh_token"],
        accessTokenExpiresIn: 3600,
        refreshTokenExpiresIn: 2592000,
        codeExpiresIn: 600,
        refreshTokenReuseInterval: 0,
        // Native OAuth limits are rateLimit.customRules above.
        rateLimit: {
          token: false,
          authorize: false,
          introspect: false,
          revoke: false,
          register: false,
          rotateClientKeys: false,
          userinfo: false,
        },
      }),
    ],
  });
  let inFlight = 0;
  // Cloudflare Turnstile on email sign-up, verified here rather than by
  // Better Auth's captcha plugin, which waits up to 10 s inside a native slot,
  // answers every success:false (Cloudflare's internal-error too) as a bad
  // token, and sends a /64 for IPv6. At most four verifications wait at once
  // per process, each at most 5 s. Only Cloudflare's token codes refuse (403);
  // anything else (another code, a malformed answer, a non-2xx, a network
  // failure or timeout) is a retryable 503: fail closed. No remoteip is sent: this
  // process knows only an IPv6 client's /64, and it is optional.
  let verifying = 0;
  const networkFetch = options.boundaries?.fetch ?? fetch;
  async function turnstile(secret: string, token: string | null) {
    if (!token) return json({ error: "captcha_required" }, 400);
    // Cloudflare's own bound on a token.
    if (token.length > 2048) return json({ error: "captcha_refused" }, 403);
    if (verifying >= 4) return json({ error: "busy_retry" }, 429);
    verifying++;
    // What is logged: Cloudflare's documented code names, "other" for any
    // other code, or one fixed label. Never the token, the secret or text
    // the response chose.
    let codes: string[];
    try {
      const r = await networkFetch(TURNSTILE_SITEVERIFY, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, response: token }),
      });
      if (!r.ok) {
        codes = ["http_error"];
        await r.body?.cancel();
      } else {
        // The documented shape, strictly: success a boolean; on failure,
        // error-codes an array of strings. Anything else is malformed.
        const v: unknown = await r.json().catch(() => null);
        const o =
          v && typeof v === "object" && !Array.isArray(v)
            ? (v as Record<string, unknown>)
            : {};
        const reported = o["error-codes"];
        if (o.success === true)
          return o.hostname === new URL(AUTH_ORIGIN).hostname &&
            o.action === "signup"
            ? undefined
            : json({ error: "captcha_refused" }, 403);
        if (
          o.success !== false ||
          !Array.isArray(reported) ||
          !reported.every((c) => typeof c === "string")
        )
          codes = ["malformed"];
        else if (
          reported.length &&
          reported.every((c) => TOKEN_ERRORS.has(c as string))
        )
          return json({ error: "captcha_refused" }, 403);
        else
          codes = (reported as string[]).map((c) =>
            CLOUDFLARE_CODES.has(c) ? c : "other",
          );
      }
    } catch (error) {
      codes = [
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network",
      ];
    } finally {
      verifying--;
    }
    console.error("auth_turnstile", { codes: [...new Set(codes)].slice(0, 7) });
    return json({ error: "captcha_unavailable" }, 503);
  }
  // Native sends an authorize error to the client's redirect URI, whatever its
  // scheme, often before the person has seen a Milton screen (a signed-out
  // prompt=none, a bad scope). A link to auth could so launch any handler
  // registered on the person's machine (ms-msdt:, search-ms:, tel:). So every
  // response is checked here, on the destination native chose (its Location,
  // or the url the form adapter navigates to), whichever path produced it:
  // an error bound for an app's own scheme is thrown, and the app shows its
  // error page instead. https and loopback destinations keep native's answer.
  // A Deny on the consent screen still answers the waiting app: the person
  // saw Milton's screen and chose, and only that screen can post it.
  async function handler(request: Request, peer: string): Promise<Response> {
    const response = await respond(request, peer);
    let destination = response.headers.get("location");
    if (
      !destination &&
      response.headers.get("content-type")?.includes("application/json")
    ) {
      const data: unknown = await response
        .clone()
        .json()
        .catch(() => null);
      if (
        data &&
        typeof data === "object" &&
        "url" in data &&
        typeof data.url === "string"
      )
        destination = data.url;
    }
    const error = destination ? appSchemeError(destination) : undefined;
    if (
      error !== undefined &&
      !(
        new URL(request.url).pathname === "/api/auth/oauth2/consent" &&
        error === "access_denied"
      )
    )
      throw authError(APP_SCHEME_ERROR);
    return response;
  }
  // The peer keys the network rate limits, so every caller names the client.
  async function respond(request: Request, peer: string): Promise<Response> {
    const denied = guardRequest(request);
    if (denied) return denied;
    const u = new URL(request.url),
      path = u.pathname.slice(9);
    let acquired = false;
    let source = "";
    let body: Record<string, unknown> = {};
    let badEscape = false;
    // Native lowercases the type and parses by it, so every body guard below
    // reads this one value, and native is sent only this value. Any other POST
    // type is refused before native, as is a combined (comma-joined) header,
    // whose later types some runtimes' formData() honours.
    const contentType = request.headers.get("content-type") ?? "";
    const mediaType = contentType.split(";")[0]!.trim().toLowerCase();
    if (
      request.method === "POST" &&
      (contentType.includes(",") ||
        (mediaType !== "application/json" &&
          mediaType !== "application/x-www-form-urlencoded"))
    )
      return json({ error: "unsupported_media_type" }, 415);
    try {
      const read = await boundedBody(request);
      if (read instanceof Response) return read;
      source = read;
      // Native is sent the body re-serialised from what the guards read, so
      // no later decode (a BOM strip, another parser) can find a field the
      // guards did not see.
      if (source && mediaType === "application/json") {
        body = JSON.parse(source);
        source = JSON.stringify(body);
      } else if (source) {
        const fields = formFields(source);
        if (!fields) badEscape = true;
        else {
          body = Object.fromEntries(fields);
          source = fields.toString();
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        return json({ error: "invalid_body" }, 400);
    } catch (error) {
      // JSON that does not parse is the client's; the read has already
      // answered the client's other faults. Anything else is Milton's own,
      // answered as the failures below are: one line, then 503.
      if (error instanceof SyntaxError)
        return json({ error: "invalid_body" }, 400);
      console.error("auth_request", safeError(error));
      return json({ error: "retryable_dependency_failure" }, 503);
    }
    // A request a client made wrong is refused before any database work, so a
    // 5xx stays for Milton's own failures. Its answer is the invalid-request
    // code of its kind: OAuth's own on OAuth paths (RFC 7591 §3.2.2 for
    // registration, RFC 6749 §5.2 otherwise), the wrapper's elsewhere.
    const malformed = () =>
      json(
        {
          error:
            path === "/oauth2/register"
              ? "invalid_client_metadata"
              : path.startsWith("/oauth2/")
                ? "invalid_request"
                : "invalid_body",
        },
        400,
      );
    if (
      badEscape ||
      unusableInput(body) ||
      unusableInput([...u.searchParams]) ||
      // Native's OAuth hook reads it as text before any type check.
      (body.oauth_query !== undefined && typeof body.oauth_query !== "string")
    )
      return malformed();
    // Mail capture refuses a recipient or link it cannot send only once native
    // has created the account, which then can never be verified. So both are
    // held here, before native, to mail capture's own checks (mail.ts).
    if (typeof body.email === "string" && !mailRecipientFits(body.email))
      return json({ error: "invalid_email" }, 400);
    // The link goes to the body's `email` only where native mails that
    // address; a social start or link ignores the field and mails the
    // provider's, so its callback is measured for the longest one.
    const mailedTo =
      typeof body.email === "string" &&
      ["/sign-up/email", "/sign-in/email", "/send-verification-email"].includes(
        path,
      )
        ? body.email
        : undefined;
    if (
      typeof body.callbackURL === "string" &&
      !(await verificationLinkFits(body.callbackURL, mailedTo))
    )
      return malformed();
    if (path === "/oauth2/register" && request.headers.has("authorization"))
      return json({ error: "public_registration_only" }, 403);
    if (
      path.startsWith("/oauth2/") &&
      (body.client_assertion ||
        request.headers.has("dpop") ||
        ["dpop_jkt", "claims", "request", "request_uri"].some((k) =>
          u.searchParams.has(k),
        ) ||
        body.dpop_jkt ||
        body.claims ||
        (body.token_endpoint_auth_method &&
          (typeof body.token_endpoint_auth_method !== "string" ||
            !["none", "client_secret_post", "client_secret_basic"].includes(
              body.token_endpoint_auth_method,
            ))))
    )
      return json({ error: "unsupported_oauth_profile" }, 400);
    if (
      path.startsWith("/oauth2/") &&
      Object.keys(body).some(
        (k) =>
          k.startsWith("backchannel_") ||
          [
            "enable_end_session",
            "skip_consent",
            "require_pkce",
            "client_credentials_scopes",
            "metadata",
            "cnf",
            "dpop_jkt",
            "token_binding",
            "dpop_bound_access_tokens",
            "jwks",
            "jwks_uri",
            "subject_type",
            "post_logout_redirect_uris",
          ].includes(k),
      )
    )
      return json({ error: "client_capability_refused" }, 400);
    // A document client (an https client ID) can never end a session: the
    // plugin refuses a document holding enable_end_session, and a refresh
    // never sets it. So end-session gives native's own refusal of an unknown
    // logout client before native would fetch the document: to a browser
    // navigation, as native decides one, native's logout error page. A
    // repeated client_id is left to native, which refuses it before any
    // fetch.
    if (
      path === "/oauth2/end-session" &&
      u.searchParams.getAll("client_id").length === 1 &&
      isCimdClientIdUrlCandidate(u.searchParams.get("client_id")!)
    ) {
      const unknown = "The logout client does not exist";
      const accept = request.headers.get("accept") ?? "";
      if (
        !isBrowserFetchRequest(request.headers) &&
        (request.headers.get("sec-fetch-mode") === "navigate" ||
          accept.includes("text/html") ||
          accept.includes("application/xhtml+xml"))
      )
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><title>Logout error</title></head><body><main><h1>Logout error</h1><p data-oidc-logout-state="error">${unknown}</p></main></body></html>`,
          {
            status: 400,
            headers: {
              "cache-control": "no-store",
              "content-security-policy":
                "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
              "content-type": "text/html; charset=utf-8",
              pragma: "no-cache",
              "x-content-type-options": "nosniff",
            },
          },
        );
      const refused = json(
        { error: "invalid_client", error_description: unknown },
        400,
      );
      refused.headers.set("pragma", "no-cache");
      return refused;
    }
    // A redirect URI whose query already has an `error` key would read as an
    // error even when it carries a code (so its app would get the error page
    // after Allow). One with a character outside printable ASCII (a control
    // character, or any non-ASCII) cannot be sent as written in a Location
    // header: native answers its error redirect with a 5xx. So registration
    // refuses both, and an authorize naming such a URI (a client registered
    // before this rule, or a document client, which skips registration) gets
    // the error page before native runs.
    const unsendable = /[^\x20-\x7e]/;
    if (
      path === "/oauth2/register" &&
      Array.isArray(body.redirect_uris) &&
      body.redirect_uris.some(
        (uri) =>
          typeof uri === "string" &&
          (unsendable.test(uri) ||
            (URL.canParse(uri) && new URL(uri).searchParams.has("error"))),
      )
    )
      return json({ error: "invalid_redirect_uri" }, 400);
    if (
      path === "/oauth2/authorize" &&
      u.searchParams.getAll("redirect_uri").some((uri) => unsendable.test(uri))
    )
      throw authError(APP_SCHEME_ERROR);
    if (
      path === "/oauth2/introspect" &&
      (request.method !== "POST" ||
        request.headers.has("authorization") ||
        body.client_id !== config.AUTH_APP_CLIENT_ID ||
        mediaType !== "application/x-www-form-urlencoded" ||
        [
          "client_id",
          "client_secret",
          "client_assertion",
          "client_assertion_type",
        ].some((k) => u.searchParams.has(k)) ||
        body.client_assertion)
    )
      return json({ error: "introspection_caller_refused" }, 403);
    if (source && mediaType === "application/x-www-form-urlencoded") {
      const f = new URLSearchParams(source);
      if ([...new Set(f.keys())].some((k) => f.getAll(k).length > 1))
        return json({ error: "ambiguous_form" }, 400);
    }
    // The server chooses where a mailed link leads, whatever the request
    // carried: a reset link to the reset form, a verification link (sign-up,
    // resend, or a social registration whose email is unverified) to account
    // security, the destinations the app's own forms send. A social sign-in or
    // link start names no other destination: native sends whoever follows its
    // callback with a foreign state to the start's error destination.
    const destination = DESTINATIONS.get(path);
    if (destination) {
      delete body.errorCallbackURL;
      delete body.newUserCallbackURL;
      body[destination[0]] = AUTH_ORIGIN + destination[1];
      source =
        mediaType === "application/json"
          ? JSON.stringify(body)
          : new URLSearchParams(body as Record<string, string>).toString();
    }
    // So is where a followed link leads, whatever destination it names, live
    // token or dead: native sends a dead token to the link's own callback.
    let target = request.url;
    const followed =
      path === "/verify-email"
        ? "/security"
        : /^\/reset-password\/[^/]+$/.test(path)
          ? "/reset-password"
          : undefined;
    if (followed) {
      const t = new URL(request.url);
      t.searchParams.set("callbackURL", AUTH_ORIGIN + followed);
      target = t.href;
    }
    // Re-encoding can grow the body, so the rebuilt body meets the incoming
    // limit too, before any database work.
    if (Buffer.byteLength(source) > 16384)
      return json({ error: "request_too_large" }, 413);
    // With Turnstile on, a sign-up reaches siteverify only with an email the
    // per-email bucket keys, so an empty body cannot skip that bucket.
    const turnstileOn =
      path === "/sign-up/email" && !!config.AUTH_TURNSTILE_SECRET_KEY;
    if (turnstileOn && !signUpEmail.safeParse(body.email).success)
      return json({ error: "invalid_email" }, 400);
    if (inFlight >= 4) return json({ error: "busy_retry" }, 429);
    inFlight++;
    acquired = true;
    const ip = isIP(peer) ? peer : "127.0.0.1";
    // Server-side callers (the app, assistant backends) put many people
    // behind one address, so their endpoints are keyed per client (token,
    // revoke) or per access token (UserInfo) and address, not per address.
    // The client is read as native reads it: a Basic header first, else the
    // body. A client or token that is only named, not proven, is keyed on
    // the caller's own address, so it spends nothing of anyone's elsewhere.
    let caller: string | undefined, callerSecret: string | undefined;
    if (
      ["/oauth2/token", "/oauth2/introspect", "/oauth2/revoke"].includes(path)
    ) {
      const authorization = request.headers.get("authorization");
      if (authorization && /^Basic +/i.test(authorization)) {
        try {
          const basic = decodeBasicCredentials(authorization);
          caller = basic.clientId;
          callerSecret = basic.clientSecret;
        } catch {
          // Native refuses it; only the network bucket applies.
        }
      } else {
        if (typeof body.client_id === "string") caller = body.client_id;
        if (typeof body.client_secret === "string")
          callerSecret = body.client_secret;
      }
    }
    // UserInfo's token, read by native's own parser (any scheme, any
    // whitespace), so both always see the same token. The wrapper refuses
    // POST UserInfo, so the header is native's only source.
    const bearer =
      path === "/oauth2/userinfo"
        ? parseAccessTokenAuthorization(
            request.headers.get("authorization") ?? undefined,
          )?.token || undefined
        : undefined;
    // RFC 6750 §3: a refused bearer gets its challenge; a request with no
    // credentials gets a bare one. Every UserInfo 401 is this one answer,
    // whether the binding check or native refused the token.
    const refusedToken = () => {
      const refused = json({ error: "invalid_token" }, 401);
      refused.headers.set(
        "www-authenticate",
        bearer ? 'Bearer error="invalid_token"' : "Bearer",
      );
      return refused;
    };
    // [key, window seconds, max], taken only once the gate admits.
    const account: [string, number, number][] =
      typeof body.email === "string"
        ? [[rate("account:" + body.email.toLowerCase()), 60, 10]]
        : [];
    const scoped: [string, number, number][] = [];
    if (path === "/oauth2/token" && caller)
      scoped.push([rate("client:" + JSON.stringify([caller, ip])), 60, 60]);
    if (path === "/oauth2/revoke" && caller)
      scoped.push([rate("revoke:" + JSON.stringify([caller, ip])), 60, 30]);
    if (bearer)
      scoped.push([rate("userinfo:" + JSON.stringify([bearer, ip])), 60, 60]);
    // Native's own sign-up limit (3 in 10 s per network) applies only after
    // siteverify, so the gate takes the same limit first.
    if (turnstileOn) scoped.push([rate("turnstile:" + ip), 10, 3]);
    // The app proves itself by its client secret (token, introspection,
    // revocation) or by one of its own access tokens (UserInfo), each
    // compared with native's stored SHA-256/base64url hash in this same
    // statement. A token proves it only while native would still accept it:
    // unexpired, unrevoked, its client enabled, its session (if any) live,
    // and its binding current by binding_status, the check native's claims
    // extension makes, so a password change or disconnect ends it. A proven
    // app request takes its own per-address ceiling in place of the network
    // bucket and skips the scoped buckets.
    const values: unknown[] = [];
    const $ = (v: unknown) => (values.push(v), `$${values.length}`);
    const stored = (v: string) =>
      createHash("sha256").update(v).digest("base64url");
    const proof =
      caller === config.AUTH_APP_CLIENT_ID && callerSecret
        ? `exists(select 1 from milton_auth."oauthClient" where "clientId"=${$(caller)} and "clientSecret"=${$(stored(callerSecret))} and "disabled" is not true)`
        : bearer
          ? `exists(select 1 from milton_auth."oauthAccessToken" t join milton_auth."oauthClient" c on c."clientId"=t."clientId" where t."token"=${$(stored(bearer))} and t."clientId"=${$(config.AUTH_APP_CLIENT_ID)} and t."revoked" is null and t."expiresAt">clock_timestamp() and c."disabled" is not true and (t."sessionId" is null or exists(select 1 from milton_auth.session s where s.id=t."sessionId" and s."expiresAt">clock_timestamp())) and milton_guard.binding_status(coalesce(t."referenceId",''),coalesce(t."userId",''),t."clientId",array(select jsonb_array_elements_text(t."scopes")),array(select jsonb_array_elements_text(t."resources"))) is not null)`
          : "false";
    const take = ([key, window, max]: [string, number, number]) =>
      `milton_guard.take_rate(${$(key)},${$(window)}::integer,${$(max)}::integer)`;
    const gate = `case when app then ${take([rate("first-party:" + ip), 60, 1000])} else ${take([rate("network:" + ip), 60, 120])} end`;
    const list = (b: [string, number, number][]) =>
      ["true", ...b.map(take)].join(",");
    // Where a failure below happened, for its auth_request line: a fixed name.
    let stage:
      | "rate_limit"
      | "userinfo"
      | "native"
      | "admission"
      | "mail_capture"
      | "mail_queue"
      | "response" = "rate_limit";
    let state: RequestState | undefined;
    // The gate decides first. A request it refuses creates and charges no
    // other bucket, so one refused address cannot grow the table or spend
    // a targeted email's bucket. CASE evaluates only the branch it selects,
    // and the volatile CTE runs once.
    const statement = `with g as (select app, ${gate} as admitted from (select ${proof} as app) p) select case when not admitted then array[false] when app then array[${list(account)}] else array[${list([...account, ...scoped])}] end as allowed from g`;
    try {
      // Client credentials from a Basic header, decoded above.
      if (unusableInput([caller, callerSecret])) return malformed();
      const taken = await pool.query<{ allowed: boolean[] }>(statement, values);
      const allowed = taken.rows[0]?.allowed;
      if (!Array.isArray(allowed) || !allowed.every((a) => a === true))
        return json({ error: "rate_limited" }, 429);
      if (turnstileOn) {
        // Siteverify can take seconds, so it waits in its own bound, not in
        // a native slot; the slot is taken again only once it passes.
        inFlight--;
        acquired = false;
        const refused = await turnstile(
          config.AUTH_TURNSTILE_SECRET_KEY!,
          request.headers.get("x-captcha-response"),
        );
        if (refused) return refused;
        if (inFlight >= 4) return json({ error: "busy_retry" }, 429);
        inFlight++;
        acquired = true;
      }
      stage = "userinfo";
      if (
        path === "/oauth2/userinfo" &&
        !(await liveBinding(bearer, bearer ? stored(bearer) : ""))
      )
        return refusedToken();
      const headers = new Headers(request.headers);
      for (const k of [
        "forwarded",
        "x-forwarded-for",
        "x-real-ip",
        "x-client-ip",
        "x-milton-transport-ip",
        "x-captcha-response",
      ])
        headers.delete(k);
      headers.set("x-milton-transport-ip", ip);
      if (request.method === "POST") headers.set("content-type", mediaType);
      if (path === "/oauth2/register") headers.delete("cookie");
      // The rebuilt body has its own length, and no client header may
      // describe the original bytes.
      for (const k of [
        "content-length",
        "content-encoding",
        "transfer-encoding",
        "content-md5",
        "digest",
        "content-digest",
      ])
        headers.delete(k);
      const native = new Request(target, {
        method: request.method,
        headers,
        ...(request.method === "POST" ? { body: source } : {}),
        signal: request.signal,
      });
      const requestState: RequestState = {
        path,
        cleanupPath:
          path === "/oauth2/revoke" ||
          (path === "/oauth2/token" && body.grant_type === "refresh_token"),
        revokePath: path === "/oauth2/revoke",
        clientId:
          typeof body.client_id === "string" ? body.client_id : undefined,
        users: new Map(),
        credentials: new Map(),
        admissions: new Map(),
      };
      state = requestState;
      const response = await transport.run(requestState, async () => {
        stage = "native";
        const response = await provider.handler(native);
        if (
          response.status < 400 &&
          requestState.linkedSubject &&
          requestState.securitySession &&
          requestState.linkedIdentity
        ) {
          stage = "admission";
          await admit(
            requestState.linkedSubject,
            requestState.securitySession.id,
            hash(
              JSON.stringify([
                "native-link",
                requestState.linkedSubject,
                requestState.securitySession.id,
                path,
                requestState.linkedIdentity.provider,
                requestState.linkedIdentity.subject,
              ]),
            ),
          );
        }
        stage = response.status >= 500 ? "native" : "mail_capture";
        if (
          response.status >= 500 ||
          requestState.mailFault ||
          (requestState.mailExpected && !requestState.mail)
        )
          throw authError("native_mail_or_handler_failure");
        const generic =
          [
            "/sign-up/email",
            "/send-verification-email",
            "/request-password-reset",
          ].includes(path) &&
          (response.ok ||
            (path === "/send-verification-email" &&
              response.status === 400 &&
              ((await response.clone().json()) as { code?: string }).code ===
                "EMAIL_ALREADY_VERIFIED"));
        if (generic || requestState.mail) {
          // Native work is done, and the domain lookup can wait up to 2 s on
          // a name an attacker serves, so acceptance holds no native slot.
          // Its two statements are still bounded by the pool.
          if (acquired) {
            inFlight--;
            acquired = false;
          }
          stage = "mail_queue";
          await acceptMail(pool, config, requestState, {
            domain: options.boundaries?.mailDomain ?? ((d) => mailDomain(d)),
            requested: typeof body.email === "string" ? body.email : undefined,
            kind: path === "/request-password-reset" ? "reset" : "verify",
          });
        }
        if (generic)
          return json({
            message:
              "If this address can receive a message, check your email. You can retry shortly.",
          });
        return response;
      });
      stage = "response";
      // Native's own refusal (an expired token, an ended session, a DPoP
      // scheme) is answered as the wrapper's is, so every refused token gets
      // one answer.
      if (path === "/oauth2/userinfo" && response.status === 401) {
        await response.body?.cancel();
        return refusedToken();
      }
      if (path.startsWith("/.well-known/") && response.ok) {
        const metadata = (await response.json()) as Record<string, unknown>;
        metadata.token_endpoint_auth_methods_supported = [
          "none",
          "client_secret_basic",
          "client_secret_post",
        ];
        metadata.introspection_endpoint_auth_methods_supported = [
          "client_secret_post",
        ];
        // A public client revokes its own token with its client ID alone.
        metadata.revocation_endpoint_auth_methods_supported = [
          "none",
          "client_secret_basic",
          "client_secret_post",
        ];
        // The wrapper refuses the claims parameter above. Native refuses
        // prompt=select_account (no account chooser), and sends
        // prompt=create to sign-in, not account creation.
        metadata.claims_parameter_supported = false;
        metadata.prompt_values_supported = ["login", "consent", "none"];
        delete metadata.dpop_signing_alg_values_supported;
        delete metadata.token_endpoint_auth_signing_alg_values_supported;
        delete metadata.introspection_endpoint_auth_signing_alg_values_supported;
        delete metadata.revocation_endpoint_auth_signing_alg_values_supported;
        metadata.backchannel_logout_supported = false;
        metadata.backchannel_logout_session_supported = false;
        return json(metadata);
      }
      if (
        response.ok &&
        [
          "/get-session",
          "/list-sessions",
          "/sign-in/email",
          "/sign-in/social",
          "/change-password",
        ].includes(path) &&
        response.headers.get("content-type")?.includes("application/json")
      ) {
        const clean = (value: unknown): unknown =>
          Array.isArray(value)
            ? value.map(clean)
            : value && typeof value === "object"
              ? Object.fromEntries(
                  Object.entries(value)
                    .filter(
                      ([key]) =>
                        ![
                          "token",
                          "password",
                          "accessToken",
                          "refreshToken",
                          "idToken",
                        ].includes(key),
                    )
                    .map(([key, v]) => [key, clean(v)]),
                )
              : value;
        const data = clean(await response.json());
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        return new Response(JSON.stringify(data), {
          status: response.status,
          headers,
        });
      }
      if (response.status >= 500)
        return json({ error: "retryable_dependency_failure" }, 503);
      return response;
    } catch (error) {
      // The link handoff's admission runs after native answers, outside its
      // error handling, so its final refusal is answered here.
      if (
        error instanceof APIError &&
        (error.body as { error?: unknown } | undefined)?.error ===
          ACCOUNT_DELETING.error
      )
        return json(ACCOUNT_DELETING, 403);
      logLine("auth_request", {
        ...safeError(error),
        where: state?.admissionFailed ? "admission" : stage,
      });
      return json({ error: "retryable_dependency_failure" }, 503);
    } finally {
      if (acquired) inFlight--;
    }
  }
  return {
    provider,
    pool,
    handler,
    /** Set only when Turnstile guards sign-up; the page renders its widget. */
    turnstileSiteKey: config.AUTH_TURNSTILE_SECRET_KEY
      ? config.AUTH_TURNSTILE_SITE_KEY
      : undefined,
  };
}
export type AuthService = ReturnType<typeof createProvider>;
