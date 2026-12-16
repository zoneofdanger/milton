import { databaseOptions } from "./database.ts";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { betterAuth } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
  setShouldSkipSessionRefresh,
} from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
import type { fetchClientMetadataResource } from "@better-auth/cimd/node";
import type { DBFieldAttribute } from "@better-auth/core/db";
import { PostgresDialect } from "kysely";
import pg from "pg";
import {
  AUTH_ORIGIN,
  FRESH_SESSION_MS,
  ISSUER,
  MCP_RESOURCE,
  MCP_SCOPES,
  SCOPES,
  VOICE_RESOURCE,
  VOICE_SCOPES,
  authError,
  logLine,
  safeError,
  type Config,
} from "./config.ts";
import { credentialAdapter, transport, type RequestState } from "./adapter.ts";
import { SESSION_RENEWAL_OFF_PATHS } from "./adapter-credentials.ts";
import { acceptMail, stashMail } from "./mail.ts";
import { mailDomain, type MailDomain } from "./mail-domain.ts";
import { admissionClient } from "./admission.ts";
import { validPassword } from "./password.ts";
import { APP_SCHEME_ERROR, json, nativeEndpointEnabled } from "./http.ts";
import { createTurnstileVerifier } from "./turnstile.ts";
import {
  ACCOUNT_DELETING,
  appSchemeError,
  buildNativeRequest,
  invalid,
  prepareNativeRequest,
  projectWellKnownMetadata,
  refusedTokenResponse,
  scrubSensitiveJson,
} from "./provider-guards.ts";
import {
  checkRateGate,
  createRateSigner,
  extractCallerCredentials,
  storedHash,
} from "./provider-rate-gate.ts";
import {
  createBindingAuthority,
  createClientDocuments,
} from "./provider-oauth.ts";

export {
  appSchemeError,
  metadataDocumentUrlAllowed,
} from "./provider-guards.ts";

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

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const SENSITIVE_JSON_PATHS = new Set([
  "/get-session",
  "/list-sessions",
  "/sign-in/email",
  "/sign-in/social",
  "/change-password",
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
  const rate = createRateSigner(config.AUTH_RATE_SECRET);
  const networkFetch = options.boundaries?.fetch ?? fetch;
  const admissionCall = admissionClient(config, networkFetch);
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
  const { correlate, claims, admit, liveBinding } = createBindingAuthority({
    pool,
    config,
    admission,
    invokeNative: (request: Request) => provider.handler(request),
  });
  const clientDocuments = createClientDocuments(
    options.boundaries?.clientDocument,
  );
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
        // Authorize, consent and continue use the session as it is. A renewal
        // here would set the session cookie, and native's oauth-provider then
        // runs authorize again after the first run has spent the request,
        // answering a JSON caller with that second run's refusal. handler()
        // renews before an authorize; consent and continue follow it within
        // 10 minutes.
        if (SESSION_RENEWAL_OFF_PATHS.includes(ctx.path))
          await setShouldSkipSessionRefresh(true);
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
            Date.now() - new Date(session.session.createdAt).getTime() >
              FRESH_SESSION_MS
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
        // Native seeds each resource's row once and never updates it, so the
        // MCP row keeps the six scopes it was seeded with, and MCP_SCOPES is
        // those six. The voice API is its own resource with its own scope
        // (docs/voice.md): an MCP grant can never reach it, nor a voice grant
        // MCP. Both last one hour, the longest server/src/token.ts accepts.
        resources: [
          {
            identifier: MCP_RESOURCE,
            allowedScopes: MCP_SCOPES,
            accessTokenTtl: 3600,
          },
          {
            identifier: VOICE_RESOURCE,
            allowedScopes: VOICE_SCOPES,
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
        // A registration is linked to MCP, and to voice only when its body
        // names voice in `resources`; a metadata document client is linked to
        // the defaults alone, so it can never ask for voice (docs/accounts.md).
        clientRegistrationDefaultResources: options.owner ? [] : [MCP_RESOURCE],
        clientRegistrationAllowedResources: [MCP_RESOURCE, VOICE_RESOURCE],
        clientRegistrationRequirePKCE: true,
        dpop: { signingAlgorithms: [] },
        // Discovery lists only what an AI may ask for: never milton:voice.
        advertisedMetadata: {
          scopes_supported: MCP_SCOPES,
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
  const turnstile = createTurnstileVerifier(networkFetch);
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
    // A session a day past its last renewal is renewed before an authorize
    // reads it, through native's own lookup, and the renewed cookie (or the
    // clearing of an expired one) goes out ahead of the authorize's own.
    // The authorize itself never renews (the before-hook above).
    let renewal: string[] = [];
    if (
      new URL(request.url).pathname === "/api/auth/oauth2/authorize" &&
      request.headers.get("cookie")?.includes("session_token=")
    ) {
      const lookup = await respond(
        new Request(ISSUER + "/get-session", { headers: request.headers }),
        peer,
      ).catch(() => undefined);
      renewal = lookup?.headers.getSetCookie() ?? [];
      await lookup?.body?.cancel();
    }
    const answered = await respond(request, peer);
    let response = answered;
    if (renewal.length) {
      const headers = new Headers(answered.headers);
      headers.delete("set-cookie");
      for (const cookie of [...renewal, ...answered.headers.getSetCookie()])
        headers.append("set-cookie", cookie);
      response = new Response(answered.body, {
        status: answered.status,
        statusText: answered.statusText,
        headers,
      });
    }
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
    const prepared = await prepareNativeRequest(request, config);
    if (prepared instanceof Response) return prepared;
    const { path, body, turnstileOn, malformed } = prepared;
    if (inFlight >= 4) return json({ error: "busy_retry" }, 429);
    inFlight++;
    let acquired = true;
    const ip = isIP(peer) ? peer : "127.0.0.1";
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
    try {
      const credentials = extractCallerCredentials(request, path, body);
      const { bearer } = credentials;
      const rateDenied = await checkRateGate({
        pool,
        appClientId: config.AUTH_APP_CLIENT_ID,
        rate,
        path,
        ip,
        body,
        credentials,
        turnstileOn,
        malformed,
      });
      if (rateDenied) return rateDenied;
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
        !(await liveBinding(bearer, bearer ? storedHash(bearer) : ""))
      )
        return refusedTokenResponse(bearer);
      const native = buildNativeRequest(request, prepared, ip);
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
        return refusedTokenResponse(bearer);
      }
      if (path.startsWith("/.well-known/") && response.ok) {
        const metadata = (await response.json()) as Record<string, unknown>;
        return json(projectWellKnownMetadata(metadata));
      }
      if (
        response.ok &&
        SENSITIVE_JSON_PATHS.has(path) &&
        response.headers.get("content-type")?.includes("application/json")
      ) {
        const data = scrubSensitiveJson(await response.json());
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
