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
import {
  APP_ORIGIN,
  ISSUER,
  MCP_RESOURCE,
  VOICE_RESOURCE,
  VOICE_SCOPES,
  type Config,
} from "./config.ts";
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

// The plugin's own size limit for a document (MAX_RESPONSE_BYTES) and its
// test for a JSON media type, both in @better-auth/cimd.
const DOCUMENT_BYTES = 5120;
const JSON_MEDIA = /^application\/(?:[-\w.]+\+)?json\s*(?:;|$)/i;

// A document client authenticates at the token endpoint with `none` only
// (docs/accounts.md). A document offers none when its
// token_endpoint_auth_method is none or absent, or is exactly
// "private_key_jwt" with token_endpoint_auth_methods_supported an array of
// strings holding "none". Only that last kind is rewritten, to none without
// its jwks or jwks_uri; every other document reaches the plugin unchanged, so
// a secret method stays refused whatever it lists, and one offering only
// private_key_jwt is refused at authorize.
function offersNoneBesideKeys(
  document: unknown,
): document is Record<string, unknown> {
  if (!document || typeof document !== "object") return false;
  const method = (document as Record<string, unknown>)
    .token_endpoint_auth_method;
  const offered = (document as Record<string, unknown>)
    .token_endpoint_auth_methods_supported;
  return (
    method === "private_key_jwt" &&
    Array.isArray(offered) &&
    offered.every((m) => typeof m === "string") &&
    offered.includes("none")
  );
}

// Reads a body as the plugin does, but at most one chunk past its limit, so
// the plugin still refuses an over-size document; an abort (the plugin's
// timeout) ends the read.
async function readDocument(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal | null,
) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let abort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason);
  });
  aborted.catch(() => {});
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    while (size <= DOCUMENT_BYTES) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.cancel().catch(() => {});
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export function createClientDocuments(
  clientDocument: typeof fetchClientMetadataResource = fetchClientMetadataResource,
) {
  // The document fetch, and only it: a redirected, non-200 or non-JSON
  // response, or one declaring more than the limit, passes through untouched;
  // a document that offers none beside private_key_jwt is served as a public
  // client's, with no content-length; any other body passes as it came.
  const offerNone: typeof fetchClientMetadataResource = async (input, init) => {
    const response = await clientDocument(input, init);
    const declared = Number.parseInt(
      response.headers.get("content-length") ?? "",
      10,
    );
    if (
      response.redirected ||
      response.status !== 200 ||
      !JSON_MEDIA.test(response.headers.get("content-type") ?? "") ||
      !response.body ||
      declared > DOCUMENT_BYTES
    )
      return response;
    const body = await readDocument(response.body, init?.signal);
    const as = (text: BodyInit, headers: Headers) =>
      new Response(text, {
        status: 200,
        statusText: response.statusText,
        headers,
      });
    let document: unknown;
    try {
      document =
        body.byteLength > DOCUMENT_BYTES
          ? null
          : JSON.parse(new TextDecoder().decode(body));
    } catch {
      document = null;
    }
    if (!offersNoneBesideKeys(document)) return as(body, response.headers);
    const { jwks: _jwks, jwks_uri: _jwksUri, ...kept } = document;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return as(
      JSON.stringify({ ...kept, token_endpoint_auth_method: "none" }),
      headers,
    );
  };
  // Client metadata documents (an https client ID is its document's URL).
  // The resolver takes a fetch permit (its per-minute, per-origin and
  // concurrency budgets) before it checks the URL, so a client ID no
  // document could ever be fetched for is refused here first, with the
  // refusal the fetch would have given, and spends none of them.
  const documents = createCimdClientDiscovery({
    fetchClientMetadataResource: offerNone,
    originBoundFields: ["post_logout_redirect_uris"],
    metadataProfile: "mcp-2026-07-28",
    isMetadataDocumentUrlAllowed: metadataDocumentUrlAllowed,
  });
  const clientDocuments: typeof documents = {
    ...documents,
    // The plugin fetches a client's jwks_uri through this one, unchanged.
    fetchClientMetadataResource: clientDocument,
    resolve: async (ctx, clientId, existing) => {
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
      // A stored row that is not a public client's (one stored before this
      // rule, or by another process) is resolved as absent, so the document
      // is applied to it again even while the plugin's cached copy is fresh.
      const current =
        existing?.tokenEndpointAuthMethod === "none" &&
        !existing.jwks &&
        !existing.jwksUri
          ? existing
          : null;
      const client = await documents.resolve(ctx, clientId, current);
      if (!client) return client;
      if (client.tokenEndpointAuthMethod !== "none")
        throw new APIError("BAD_REQUEST", {
          error: "invalid_client",
          error_description:
            "the client metadata document offers no token endpoint authentication method this server supports (none)",
        });
      if (!client.jwks && !client.jwksUri) return client;
      // The plugin's update skips the keys a public client's document lacks.
      // This never returns a document client that is not none or that holds
      // keys: the clear matches only a row still none, so a row another
      // process changed in between (or deleted) is refused, not returned.
      const cleared = await ctx.context.adapter.update<typeof client>({
        model: "oauthClient",
        where: [
          { field: "clientId", value: clientId },
          { field: "clientDiscoveryId", value: client.clientDiscoveryId! },
          { field: "tokenEndpointAuthMethod", value: "none" },
        ],
        update: { jwks: null, jwksUri: null },
      });
      if (!cleared)
        throw new APIError("BAD_REQUEST", {
          error: "invalid_client",
          error_description:
            "client no longer exists or no longer authenticates with none",
        });
      return cleared;
    },
  };
  return clientDocuments;
}

/** Whether an authorization request that mentions Milton Voice breaks the
 * voice rule (docs/accounts.md). A request naming the voice resource or
 * asking for milton:voice must name that resource alone, ask for exactly
 * offline_access and milton:voice, and send its code to one loopback
 * `http://127.0.0.1` address, so a code can reach only an app on the
 * person's own computer and the grant can reach nothing else. `scopes` are
 * the scopes native resolved, a client's registered ones when the request
 * named none. A request mentioning neither is not this rule's. */
export function voiceRequestRefused(query: URLSearchParams, scopes: string[]) {
  const resources = query.getAll("resource");
  if (!resources.includes(VOICE_RESOURCE) && !scopes.includes("milton:voice"))
    return false;
  const redirects = query.getAll("redirect_uri");
  const to =
    redirects.length === 1 && URL.canParse(redirects[0]!)
      ? new URL(redirects[0]!)
      : null;
  return !(
    resources.length === 1 &&
    resources[0] === VOICE_RESOURCE &&
    scopes.length === VOICE_SCOPES.length &&
    VOICE_SCOPES.every((scope) => scopes.includes(scope)) &&
    to?.protocol === "http:" &&
    to.hostname === "127.0.0.1" &&
    !to.username &&
    !to.password
  );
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
    if (voiceRequestRefused(query, context.scopes)) throw invalid();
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
