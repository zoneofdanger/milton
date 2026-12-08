import { createHash } from "node:crypto";
import { APIError } from "better-auth/api";
import { getCurrentAuthEndpointContext } from "@better-auth/core/context";
import { getOAuthProviderState } from "@better-auth/oauth-provider";
import {
  createCimdClientDiscovery,
  validateClientIdUrl,
} from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import {
  compactVerify,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  errors,
} from "jose";
import type pg from "pg";
import { APP_ORIGIN, ISSUER, MCP_RESOURCE, type Config } from "./config.ts";
import { transport } from "./adapter-state.ts";
import { unusableInput } from "./http.ts";
import type { AdmissionPath } from "./admission.ts";
import {
  accountDeleting,
  invalid,
  metadataDocumentUrlAllowed,
} from "./provider-guards.ts";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

// jose's refusals of a token, as MCP lists them; any other failure is the
// keys', not the token's. Several matching keys is the token's fault only
// when it names no key ID; under one key ID it is the key set's.
const TOKEN_REFUSALS = new Set([
  "ERR_JWT_INVALID",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWKS_NO_MATCHING_KEY",
]);

type AdmissionCall = (
  path: AdmissionPath,
  body: unknown,
) => Promise<boolean | "deleting">;

type Identity = {
  verifiedEmail: string;
  verifiedIdentities: { provider: "google" | "github"; subject: string }[];
};

export function createClientDocuments(
  clientDocument: typeof fetchClientMetadataResource = fetchClientMetadataResource,
) {
  // Client metadata documents (an https client ID is its document's URL).
  // The resolver takes a fetch permit (its per-minute, per-origin and
  // concurrency budgets) before it checks the URL, so a client ID no
  // document could ever be fetched for is refused here first, with the
  // refusal the fetch would have given, and spends none of them.
  const documents = createCimdClientDiscovery({
    fetchClientMetadataResource: clientDocument,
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
  return clientDocuments;
}

export function createBindingAuthority({
  pool,
  config,
  admission,
  invokeNative,
}: {
  pool: pg.Pool;
  config: Pick<Config, "AUTH_APP_CLIENT_ID">;
  admission: AdmissionCall;
  invokeNative: (request: Request) => Promise<Response>;
}) {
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
    const query = new URLSearchParams(oauth?.query);
    const tuple = [
      query.get("client_id"),
      query.get("redirect_uri"),
      query.get("code_challenge"),
      query.get("code_challenge_method"),
      query.getAll("resource").sort(),
      query.get("state"),
      query.get("nonce"),
    ];
    if (!tuple[0] || !tuple[1] || !tuple[2] || tuple[3] !== "S256")
      throw invalid();
    if (
      tuple[0] === config.AUTH_APP_CLIENT_ID &&
      (query.get("redirect_uri") !== APP_ORIGIN + "/auth/callback" ||
        query.getAll("resource").length ||
        context.scopes.some(
          (scope) => !["openid", "profile", "email"].includes(scope),
        ))
    )
      throw invalid();
    if (
      query.getAll("resource").includes(MCP_RESOURCE) &&
      !context.scopes.includes("milton:read")
    )
      throw invalid();
    const continuation = hash(JSON.stringify(tuple));
    const state = transport.getStore();
    if (!state) throw invalid();
    const user = context.user.id;
    const sid = context.session.id;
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
      const result = await pool.query<{ reference: string }>(
        "SELECT * FROM milton_guard.bind_flow($1,$2,$3,$4,$5,$6,$7)",
        [continuation, user, sid, tuple[0], tuple[4], context.scopes, create],
      );
      if (!result.rows[0]) throw invalid();
      return result.rows[0].reference;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["23514", "P0002"].includes(String(error.code))
      )
        throw invalid();
      throw error;
    }
  }

  async function claims(input: {
    referenceId?: string;
    user?: { id: string } | null;
    client: { clientId: string };
    scopes: string[];
    resources?: string[];
  }) {
    const result = await pool.query<{ binding: Record<string, string> | null }>(
      "SELECT milton_guard.binding_status($1,$2,$3,$4,$5) AS binding",
      [
        input.referenceId ?? "",
        input.user?.id ?? "",
        input.client.clientId,
        input.scopes,
        input.resources ?? [],
      ],
    );
    const binding = result.rows[0]?.binding;
    if (!binding) throw invalid();
    return {
      miltonBinding: binding.reference,
      miltonIdentityIncarnation: binding.miltonIdentityIncarnation,
      miltonSecurityGeneration: binding.miltonSecurityGeneration,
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
            () => invokeNative(new Request(url)),
          )
          .then(resolve, reject);
      }),
  });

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
      let decoded: Record<string, unknown>;
      try {
        await compactVerify(token, signingKeys, { algorithms: ["EdDSA"] });
        decoded = decodeJwt(token);
      } catch (error) {
        if (
          error instanceof errors.JOSEError &&
          (TOKEN_REFUSALS.has(error.code) ||
            (error.code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS" &&
              typeof decodeProtectedHeader(token).kid !== "string"))
        )
          return false;
        throw error;
      }
      // A claim PostgreSQL cannot take as sent is unreadable too.
      const text = (value: unknown) =>
        typeof value === "string" && value && !unusableInput(value)
          ? value
          : null;
      const [binding, subject, client, scope, incarnation, generation] = [
        decoded.miltonBinding,
        decoded.sub,
        decoded.azp,
        decoded.scope,
        decoded.miltonIdentityIncarnation,
        decoded.miltonSecurityGeneration,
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
      const result = await pool.query<{ b: Record<string, string> | null }>(
        "SELECT milton_guard.binding_status($1,$2,$3,$4,ARRAY[]::text[]) AS b",
        [binding, subject, client, scope.split(" ")],
      );
      const live = result.rows[0]?.b;
      return (
        live?.reference === binding &&
        live.miltonIdentityIncarnation === incarnation &&
        live.miltonSecurityGeneration === generation
      );
    }
    const result = await pool.query<{ live: boolean }>(
      `SELECT exists(SELECT 1 FROM milton_auth."oauthAccessToken" t WHERE t."token"=$1 AND milton_guard.binding_status(coalesce(t."referenceId",''),coalesce(t."userId",''),t."clientId",array(SELECT jsonb_array_elements_text(t."scopes")),array(SELECT jsonb_array_elements_text(t."resources"))) IS NOT NULL) AS live`,
      [stored],
    );
    return result.rows[0]?.live === true;
  }

  return { correlate, claims, admit, liveBinding };
}
