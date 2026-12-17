import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from "jose";
import { transport } from "../../src/adapter.ts";
import { AUTH_ORIGIN, ISSUER } from "../../src/config.ts";
import { APP_SCHEME_ERROR } from "../../src/http.ts";
import { createProvider } from "../../src/provider.ts";
import {
  requestWheres,
  secret,
  TEST_PEER,
  type AuthIntegrationContext,
  type OAuthClient,
} from "./context.ts";
import type { IntegrationStage } from "../../../../scripts/integration-runner.mts";

export const oauthCoreStages: readonly IntegrationStage<AuthIntegrationContext>[] =
  [
    {
      name: "authorize-consent-admit-binding",
      description:
        "one authorize and one consent accept each admit once and bind at each ask; refusals and changed inputs refuse",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const client = await ctx.ensureFixedClient();
        const { p, authPool, call, authorize, admissions } = ctx;
        const register = await call("/oauth2/register", {
          client_name: "Fictional assistant",
          redirect_uris: ["https://assistant.example.invalid/callback"],
          token_endpoint_auth_method: "client_secret_post",
          scope: "openid offline_access milton:read milton:write",
          grant_types: ["authorization_code", "refresh_token"],
        });
        assert.equal(register.status, 201);
        const assistant = (await register.json()) as {
          client_id: string;
          client_secret: string;
          basic?: boolean;
        };
        ctx.assistant = assistant;
        {
          // Native asks for the flow twice in one authorize (postLogin.shouldRedirect,
          // then consentReferenceId) and twice in one consent accept. Each request
          // admits once (one admission_identity, one POST to the app) and binds at
          // each ask. A refused admission still refuses, the next request admits
          // afresh, and a differing input in the same request admits afresh.
          const statements: string[] = [];
          const query = authPool.query;
          authPool.query = ((...args: [string, unknown[]]) => {
            statements.push(args[0]);
            return query.apply(authPool, args as never);
          }) as never;
          const counted = async (run: () => Promise<Response>) => {
            statements.length = 0;
            const before = admissions.length;
            const response = await run();
            const of = (name: string) =>
              statements.filter((s) => s.includes(`milton_guard.${name}(`))
                .length;
            return {
              response,
              admits: admissions.length - before,
              identity: of("admission_identity"),
              bind: of("bind_flow"),
            };
          };
          const once = { admits: 1, identity: 1, bind: 2 };
          const scope = "openid offline_access milton:read";
          const start = () =>
            new URLSearchParams({
              client_id: assistant.client_id,
              redirect_uri: "https://assistant.example.invalid/callback",
              response_type: "code",
              scope,
              code_challenge: createHash("sha256")
                .update(secret())
                .digest("base64url"),
              code_challenge_method: "S256",
              state: secret(),
              nonce: secret(),
              resource: "https://mcp.meetmilton.com/mcp",
            });
          try {
            ctx.admitStatus = 503;
            const { result: refused, wheres } = await requestWheres(() =>
              counted(() => call("/oauth2/authorize?" + start().toString())),
            );
            ctx.admitStatus = 204;
            assert.deepEqual(wheres, ["admission"]);
            assert.equal(refused.response.status, 503);
            assert.equal(refused.response.headers.get("location"), null);
            // Refused at the app, before any binding, and never asked again.
            const { response: _, ...tried } = refused;
            assert.deepEqual(tried, { admits: 1, identity: 1, bind: 0 });
            const first = await counted(() =>
              call("/oauth2/authorize?" + start().toString()),
            );
            const { response, ...counts } = first;
            assert.deepEqual(counts, once);
            const target = new URL(
              response.headers.get("location")!,
              AUTH_ORIGIN,
            );
            assert.equal(target.pathname, "/consent");
            assert.equal(
              target.searchParams.get("scope"),
              scope,
              "a request already holding offline_access is signed unchanged",
            );
            const { response: chosen, ...accepted } = await counted(() =>
              call("/oauth2/consent", {
                accept: true,
                scope,
                oauth_query: target.searchParams.toString(),
              }),
            );
            assert.equal(chosen.status, 200);
            assert(
              new URL(
                ((await chosen.json()) as { url: string }).url,
              ).searchParams.get("code"),
            );
            assert.deepEqual(accepted, once);
            // The first ask's admission leaves a newer security generation in this
            // request's snapshot: the second ask admits afresh, and is refused.
            ctx.onAdmit = (subject) => {
              const state = transport.getStore()!;
              state.users.set(subject, {
                ...state.users.get(subject)!,
                miltonSecurityGeneration: "fictional-advanced-generation",
              });
            };
            const { response: changed, ...rechecked } = await counted(() =>
              call("/oauth2/authorize?" + start().toString()),
            );
            ctx.onAdmit = undefined;
            assert.equal(changed.status, 400);
            assert.deepEqual(rechecked, { admits: 1, identity: 2, bind: 1 });
          } finally {
            ctx.admitStatus = 204;
            ctx.onAdmit = undefined;
            authPool.query = query;
          }
        }
      },
    },
    {
      name: "authorize-error-app-scheme-refusal",
      description:
        "an authorize error is sent to an https or loopback client as native sends it, never to an app's own scheme; Deny and Allow still answer the app; one native cannot send to the client gets consent's restart page",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const client = await ctx.ensureFixedClient();
        const service = await ctx.ensureService();
        const { p, call, cookies } = ctx;
        {
          // An authorize error reaches the client's redirect URI only when it is
          // https or http on loopback, byte for byte as native sends it. One bound
          // for an app's own scheme is thrown (the app shows its error page; see the
          // HTTP fixture), whatever the error, the scheme's case, or whether native
          // answers with a Location or JSON. Deny and a code after Allow still go.
          const clear = () =>
            p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
          const nav = { accept: "text/html", "sec-fetch-mode": "navigate" };
          const clients = new Map<string, string>();
          for (const uri of [
            "ms-msdt://host/x",
            "Ms-Msdt://host/x",
            "search-ms://host/x",
            "itms-services://host/x",
            "tel://x/y",
            "smb://host/share",
            "intent://host/x",
            "cursor://anysphere.cursor-mcp/oauth/callback",
            "com.example.app:/callback",
            "http://127.0.0.1:33418/callback",
            "https://assistant.example.invalid/callback",
            "HTTPS://upper.example.invalid/callback",
          ]) {
            await clear();
            const r = await call("/oauth2/register", {
              client_name: "Fictional native assistant",
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code"],
              redirect_uris: [uri],
              ...(/^https:/i.test(uri) ? {} : { application_type: "native" }),
            });
            assert.equal(r.status, 201, uri);
            clients.set(
              uri,
              ((await r.json()) as { client_id: string }).client_id,
            );
          }
          const ask = (uri: string, change: Record<string, string> = {}) => {
            const q = new URLSearchParams({
              client_id: clients.get(uri)!,
              redirect_uri: uri,
              response_type: "code",
              scope: "openid offline_access milton:read",
              code_challenge: createHash("sha256")
                .update("fictional verifier")
                .digest("base64url"),
              code_challenge_method: "S256",
              state: "fictional-state",
              resource: "https://mcp.meetmilton.com/mcp",
            });
            for (const [k, v] of Object.entries(change))
              if (v) q.set(k, v);
              else q.delete(k);
            return "/oauth2/authorize?" + q.toString();
          };
          const iss =
            "&state=fictional-state&iss=https%3A%2F%2Fauth.meetmilton.com%2Fapi%2Fauth";
          // Each request shape, and the error native sends a web client for it.
          const shapes: [Record<string, string>, string][] = [
            [
              { prompt: "none" },
              "?error=login_required&error_description=authentication+required",
            ],
            [
              { scope: "milton:admin" },
              "?error=invalid_scope&error_description=The+following+scopes+are+invalid%3A+milton%3Aadmin",
            ],
            [
              { response_type: "token" },
              "#error=unsupported_response_type&error_description=response_type+must+be+one+of%3A+code",
            ],
            [
              { code_challenge: "", code_challenge_method: "" },
              "?error=invalid_request&error_description=pkce+is+required+for+public+clients",
            ],
            [
              { resource: "https://other.example.invalid/mcp" },
              "?error=invalid_target&error_description=requested+resource+https%3A%2F%2Fother.example.invalid%2Fmcp+is+not+configured",
            ],
            [
              { prompt: "bogus" },
              "?error=invalid_request&error_description=prompt%3A+unsupported+prompt+value%3A+bogus",
            ],
            [
              { max_age: "abc" },
              "?error=invalid_request&error_description=max_age%3A+max_age+must+be+a+non-negative+integer",
            ],
          ];
          const refused = async (
            path: string,
            headers: Record<string, string> = nav,
          ) => {
            await clear();
            await assert.rejects(call(path, undefined, headers), {
              message: APP_SCHEME_ERROR,
            });
          };
          const sent = async (
            path: string,
            headers: Record<string, string> = nav,
          ) => {
            await clear();
            const r = await call(path, undefined, headers);
            return (
              r.headers.get("location") ??
              ((await r.json()) as { url: string }).url
            );
          };
          const jar = new Map(cookies),
            jarHeader = ctx.cookie;
          cookies.clear();
          ctx.cookie = "";
          // Signed out: a plain link, no Milton screen first.
          for (const uri of clients.keys())
            if (!/^https?:/i.test(uri))
              await refused(ask(uri, { prompt: "none" }));
          for (const [change, error] of shapes) {
            await refused(ask("ms-msdt://host/x", change));
            for (const uri of [
              "http://127.0.0.1:33418/callback",
              "https://assistant.example.invalid/callback",
            ])
              assert.equal(await sent(ask(uri, change)), uri + error + iss);
          }
          // The fragment keeps the registered scheme's case.
          await refused(ask("Ms-Msdt://host/x", { response_type: "token" }));
          assert.equal(
            await sent(
              ask("HTTPS://upper.example.invalid/callback", {
                response_type: "token",
              }),
            ),
            "HTTPS://upper.example.invalid/callback" + shapes[2]![1] + iss,
          );
          // Native answers a JSON caller with the url instead of a Location.
          const json = { accept: "application/json" };
          await refused(ask("ms-msdt://host/x", { prompt: "none" }), json);
          assert.equal(
            await sent(
              ask("https://assistant.example.invalid/callback", {
                prompt: "none",
              }),
              json,
            ),
            "https://assistant.example.invalid/callback" + shapes[0]![1] + iss,
          );
          // Registration refuses a redirect URI whose query already has an `error`
          // key (read as the error it would carry) or with a character outside
          // printable ASCII (no Location header carries it as written).
          for (const uri of [
            "ms-msdt://host/x?error=0",
            "https://assistant.example.invalid/callback?state=s&error",
            "http://127.0.0.1:33418/callback?%65rror=x",
            "https://assistant.example.invalid/call\u0001back",
            "ms-msdt://host/\u007fx",
            "http://127.0.0.1:33418/call\tback",
            "https://assistant.example.invalid/日本",
          ]) {
            await clear();
            const r = await call("/oauth2/register", {
              client_name: "Fictional native assistant",
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code"],
              application_type: "native",
              redirect_uris: ["ms-msdt://host/x", uri],
            });
            assert.equal(r.status, 400, JSON.stringify(uri));
            assert.equal(
              ((await r.json()) as { error: string }).error,
              "invalid_redirect_uri",
            );
          }
          // A client registered before that rule keeps its URI, and its own
          // `error=access_denied` exempts nothing: only a Deny on consent is.
          const earlier = "ms-msdt://host/x?error=access_denied";
          clients.set(earlier, clients.get("search-ms://host/x")!);
          await p.owner.query(
            `update milton_auth."oauthClient" set "redirectUris"=$1 where "clientId"=$2`,
            [JSON.stringify([earlier]), clients.get(earlier)],
          );
          await refused(ask(earlier, { prompt: "none" }));
          for (const [k, v] of jar) cookies.set(k, v);
          ctx.cookie = jarHeader;
          // Signed in, no approval yet: prompt=none is consent_required.
          await refused(
            ask("cursor://anysphere.cursor-mcp/oauth/callback", {
              prompt: "none",
            }),
          );
          assert.equal(
            await sent(
              ask("http://127.0.0.1:33418/callback", { prompt: "none" }),
            ),
            "http://127.0.0.1:33418/callback?error=consent_required&error_description=End-User+consent+is+required" +
              iss,
          );
          // The consent screen's Deny and Allow still answer the waiting app.
          for (const accept of [false, true]) {
            await clear();
            const screen = new URL(
              (
                await call(
                  ask("ms-msdt://host/x", { state: `chose-${accept}` }),
                  undefined,
                  nav,
                )
              ).headers.get("location")!,
              AUTH_ORIGIN,
            );
            assert.equal(screen.pathname, "/consent");
            const chosen = await call(
              "/oauth2/consent",
              {
                accept,
                scope: "openid offline_access milton:read",
                oauth_query: screen.searchParams.toString(),
              },
              nav,
            );
            assert.equal(chosen.status, 200);
            const url = ((await chosen.json()) as { url: string }).url;
            if (accept)
              assert.match(
                url,
                /^ms-msdt:\/\/host\/x\?code=[^&]+&state=chose-true&iss=/,
              );
            else
              assert.equal(
                url,
                "ms-msdt://host/x?error=access_denied&error_description=User+denied+access&state=chose-false&iss=https%3A%2F%2Fauth.meetmilton.com%2Fapi%2Fauth",
              );
          }
          await clear();
          // An authorize native cannot answer at the client's redirect URI (no
          // client ID, an unknown one, a redirect URI never registered) lands on
          // consent's restart page, status 400, not on a bare sign-in page, and
          // shows nothing from the query. A plain visit to / still signs in.
          const pages = await ctx.ensurePages();
          const restart =
            "<p>Expired or interrupted request? Start the connection again from your AI.</p>";
          for (const change of [
            { client_id: "" },
            { client_id: "fictional-unknown-client" },
            { redirect_uri: "https://elsewhere.example.invalid/callback" },
          ] as Record<string, string>[]) {
            await clear();
            const r = await pages.request(
              ISSUER +
                ask("https://assistant.example.invalid/callback", change),
              { headers: nav },
            );
            const html = await r.text();
            assert.equal(r.status, 400, JSON.stringify(change));
            assert(html.includes(restart), JSON.stringify(change));
            assert(!/fictional-unknown|elsewhere|client not found/.test(html));
          }
          const home = await pages.request(AUTH_ORIGIN + "/");
          assert.equal(home.status, 303);
          assert.equal(home.headers.get("location"), "/login");
        }
      },
    },
    {
      name: "oauth-code-pkce-jwt-disconnect",
      description:
        "native code/S256/JWT/identity-only app; offline logout and durable disconnect/reconnect containment",
      run: async (ctx) => {
        const assistant = await ctx.ensureAssistant();
        const client = await ctx.ensureFixedClient();
        const service = await ctx.ensureService();
        const { p, authPool, appPool, mcpPool, call, authorize, token, email } =
          ctx;
        const password = ctx.password;
        const grants = await authorize(
          assistant,
          "openid offline_access milton:read milton:write",
          "https://mcp.meetmilton.com/mcp",
        );
        assert(grants.refresh_token);
        const jwks = await (await call("/jwks")).json();
        ctx.jwks = jwks;
        const verified = await jwtVerify(
          grants.access_token,
          createLocalJWKSet(jwks),
          {
            issuer: ISSUER,
            audience: "https://mcp.meetmilton.com/mcp",
            algorithms: ["EdDSA"],
            typ: "at+jwt",
          },
        );
        assert.equal(verified.payload.client_id, assistant.client_id);
        assert.equal(verified.payload.azp, assistant.client_id);
        const claims = verified.payload;
        const status = () =>
          mcpPool.query(
            "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
            [
              claims.miltonBinding,
              claims.sub,
              assistant.client_id,
              ["milton:read"],
              ["https://mcp.meetmilton.com/mcp"],
            ],
          );
        assert((await status()).rows[0].binding);
        {
          // An approval yields one code: a second code row naming the consumed
          // binding is refused by code_gate, however it is written.
          const origin = (
            await p.owner.query(
              "select origin_session from milton_guard.authorization_binding where reference=$1",
              [claims.miltonBinding],
            )
          ).rows[0].origin_session;
          await assert.rejects(
            authPool.query(
              `insert into milton_auth.verification(id,identifier,value,"expiresAt","createdAt","updatedAt") values($1,$1,$2,now()+interval '10 minutes',now(),now())`,
              [
                "fictional-second-code",
                JSON.stringify({
                  type: "authorization_code",
                  userId: claims.sub,
                  sessionId: origin,
                  referenceId: claims.miltonBinding,
                  query: {
                    client_id: assistant.client_id,
                    scope: "openid milton:read",
                  },
                  resource: ["https://mcp.meetmilton.com/mcp"],
                }),
              ],
            ),
            { code: "23514" },
            "a second code for a consumed approval",
          );
        }
        {
          // A code lasts 10 minutes: one issued 11 minutes ago is refused.
          const verifier = secret();
          const q = new URLSearchParams({
            client_id: assistant.client_id,
            redirect_uri: "https://assistant.example.invalid/callback",
            response_type: "code",
            scope: "openid milton:read",
            resource: "https://mcp.meetmilton.com/mcp",
            code_challenge: createHash("sha256")
              .update(verifier)
              .digest("base64url"),
            code_challenge_method: "S256",
            state: secret(),
          });
          const asked = await call("/oauth2/authorize?" + q.toString());
          const consent = new URL(
            asked.headers.get("location") ??
              ((await asked.json()) as { url: string }).url,
            AUTH_ORIGIN,
          );
          const chosen = await call("/oauth2/consent", {
            accept: true,
            scope: "openid milton:read",
            oauth_query: consent.searchParams.toString(),
          });
          const code = new URL(
            ((await chosen.json()) as { url: string }).url,
          ).searchParams.get("code");
          assert(code);
          // Only this flow's code, found by its state.
          const backdated = await p.owner.query(
            `update milton_auth.verification set "expiresAt"="expiresAt"-interval '11 minutes' where (case when value like '{%' then value::jsonb else '{}'::jsonb end)->'query'->>'state'=$1`,
            [q.get("state")],
          );
          assert.equal(backdated.rowCount, 1);
          const late = await service.handler(
            new Request(ISSUER + "/oauth2/token", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                code,
                code_verifier: verifier,
                redirect_uri: q.get("redirect_uri")!,
                resource: "https://mcp.meetmilton.com/mcp",
                client_id: assistant.client_id,
                client_secret: assistant.client_secret,
              }),
            }),
            TEST_PEER,
          );
          assert.equal(late.status, 400);
        }
        {
          // Revoking a refresh token retires its approval at once, so its JWT
          // access tokens stop working before they expire.
          const revoking = await authorize(
            assistant,
            "openid offline_access milton:read",
            "https://mcp.meetmilton.com/mcp",
          );
          const { miltonBinding } = decodeJwt(revoking.access_token);
          const live = async () =>
            (
              await mcpPool.query(
                "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
                [
                  miltonBinding,
                  claims.sub,
                  assistant.client_id,
                  ["milton:read"],
                  ["https://mcp.meetmilton.com/mcp"],
                ],
              )
            ).rows[0].binding;
          assert(await live());
          // The revoke makes several adapter calls, each retiring the family;
          // the request logs one line.
          const retired: unknown[][] = [];
          const original = console.error;
          console.error = (...args: unknown[]) => {
            if (args[0] === "auth_token_family_retired") retired.push(args);
            else original(...args);
          };
          const revoked = await service
            .handler(
              new Request(ISSUER + "/oauth2/revoke", {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                  token: revoking.refresh_token!,
                  token_type_hint: "refresh_token",
                  client_id: assistant.client_id,
                  client_secret: assistant.client_secret,
                }),
              }),
              TEST_PEER,
            )
            .finally(() => (console.error = original));
          assert.deepEqual(
            retired,
            [["auth_token_family_retired", '{"cause":"revoke"}']],
            "a revoke logs one fixed line",
          );
          assert.equal(revoked.status, 200);
          assert.equal(
            await live(),
            null,
            "the approval after its refresh revoke",
          );
        }
        // A T3-shaped AI registers with no scope and asks for exactly the
        // protected resource's scopes, never offline_access. Every MCP
        // authorization gets a refresh token anyway, whichever permission the
        // person chooses on the consent screen.
        const t3Register = await call("/oauth2/register", {
          client_name: "Fictional T3-shaped assistant",
          redirect_uris: ["https://assistant.example.invalid/callback"],
          token_endpoint_auth_method: "client_secret_post",
          grant_types: ["authorization_code", "refresh_token"],
        });
        assert.equal(t3Register.status, 201);
        const t3 = (await t3Register.json()) as OAuthClient;
        const mcp = "https://mcp.meetmilton.com/mcp";
        const t3Authorize = async (readOnly: boolean) => {
          const verifier = secret();
          const q = new URLSearchParams({
            client_id: t3.client_id,
            redirect_uri: "https://assistant.example.invalid/callback",
            response_type: "code",
            scope: "milton:read milton:write",
            code_challenge: createHash("sha256")
              .update(verifier)
              .digest("base64url"),
            code_challenge_method: "S256",
            state: secret(),
            resource: mcp,
          });
          const asked = await call("/oauth2/authorize?" + q.toString());
          const consent = new URL(asked.headers.get("location")!, AUTH_ORIGIN);
          assert.equal(consent.pathname, "/consent");
          // The screen's two choices, from the signed query (screens.tsx).
          const offered = consent.searchParams.get("scope")!.split(" ");
          const chosen = await call("/oauth2/consent", {
            accept: true,
            scope: (readOnly
              ? offered.filter((s) => s !== "milton:write")
              : offered
            ).join(" "),
            oauth_query: consent.searchParams.toString(),
          });
          assert.equal(chosen.status, 200);
          const code = new URL(
            ((await chosen.json()) as { url: string }).url,
          ).searchParams.get("code");
          assert(code);
          const grant = await token(
            {
              grant_type: "authorization_code",
              code,
              code_verifier: verifier,
              redirect_uri: q.get("redirect_uri")!,
              resource: mcp,
            },
            t3,
          );
          return { grant, offered };
        };
        const t3Write = await t3Authorize(false);
        assert(t3Write.grant.refresh_token, "a T3-shaped request's refresh");
        assert.deepEqual(t3Write.offered, [
          "milton:read",
          "milton:write",
          "offline_access",
        ]);
        const t3Read = await t3Authorize(true);
        assert(t3Read.grant.refresh_token, "a Read only approval's refresh");
        assert(
          !String(decodeJwt(t3Read.grant.access_token).scope).includes(
            "milton:write",
          ),
        );
        const rotated = await token(
          {
            grant_type: "refresh_token",
            refresh_token: t3Write.grant.refresh_token!,
            resource: mcp,
          },
          t3,
        );
        assert(rotated.refresh_token, "a refresh rotates");
        assert.notEqual(rotated.refresh_token, t3Write.grant.refresh_token);
        const rotatedClaims = decodeJwt(rotated.access_token);
        assert(
          (
            await mcpPool.query(
              "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
              [
                rotatedClaims.miltonBinding,
                rotatedClaims.sub,
                t3.client_id,
                ["milton:read", "milton:write"],
                [mcp],
              ],
            )
          ).rows[0].binding,
          "the rotated access token passes MCP's check",
        );
        {
          // Sliding approval: each new refresh token moves its approval's
          // expiry to 30 days on. A refused refresh extends nothing.
          const reference = String(rotatedClaims.miltonBinding);
          const binding = async () =>
            (
              await p.owner.query(
                "select expires_at::text expires,expires_at>now()+interval '29 days' as slid from milton_guard.authorization_binding where reference=$1",
                [reference],
              )
            ).rows[0] as { expires: string; slid: boolean };
          const setBinding = (set: string) =>
            p.owner.query(
              `update milton_guard.authorization_binding set ${set} where reference=$1`,
              [reference],
            );
          const refreshStatus = async (refreshToken: string) =>
            (
              await service.handler(
                new Request(ISSUER + "/oauth2/token", {
                  method: "POST",
                  headers: {
                    "content-type": "application/x-www-form-urlencoded",
                  },
                  body: new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token: refreshToken,
                    resource: mcp,
                    client_id: t3.client_id,
                    client_secret: t3.client_secret,
                  }),
                }),
                TEST_PEER,
              )
            ).status;
          await setBinding("expires_at=now()+interval '1 day'");
          const slid = await token(
            {
              grant_type: "refresh_token",
              refresh_token: rotated.refresh_token!,
              resource: mcp,
            },
            t3,
          );
          assert.equal((await binding()).slid, true, "a refresh slides");
          for (const [set, why] of [
            ["expires_at=now()-interval '1 second'", "an expired approval"],
            [
              "expires_at=now()+interval '1 day',state='revoked'",
              "a revoked approval",
            ],
          ] as const) {
            await setBinding(set);
            const before = await binding();
            assert.notEqual(await refreshStatus(slid.refresh_token!), 200);
            assert.deepEqual(await binding(), before, why + " is not extended");
          }
        }
        const appGrant = await authorize(
          {
            client_id: client.AUTH_APP_CLIENT_ID,
            client_secret: client.AUTH_APP_CLIENT_SECRET,
          },
          "openid profile email",
          undefined,
          false,
        );
        assert.equal(appGrant.refresh_token, undefined);
        assert(!appGrant.access_token.includes("."));
        const identity = await jwtVerify(
          appGrant.id_token!,
          createLocalJWKSet(jwks),
          {
            issuer: ISSUER,
            audience: client.AUTH_APP_CLIENT_ID,
            algorithms: ["EdDSA"],
          },
        );
        assert(identity.payload.sid);
        assert.equal(
          (
            await appPool.query(
              "select milton_guard.app_status($1,$2,$3,$4,$5,$6) as active",
              [
                identity.payload.miltonBinding,
                identity.payload.sub,
                client.AUTH_APP_CLIENT_ID,
                identity.payload.sid,
                identity.payload.miltonIdentityIncarnation,
                identity.payload.miltonSecurityGeneration,
              ],
            )
          ).rows[0].active,
          true,
        );
        {
          // The app session lives only while its native session does.
          const expire = (at: string) =>
            p.owner.query(
              `update milton_auth.session set "expiresAt"=${at} where id=$1`,
              [identity.payload.sid],
            );
          await expire("now()-interval '1 second'");
          assert.equal(
            (
              await appPool.query(
                "select milton_guard.app_status($1,$2,$3,$4,$5,$6) as active",
                [
                  identity.payload.miltonBinding,
                  identity.payload.sub,
                  client.AUTH_APP_CLIENT_ID,
                  identity.payload.sid,
                  identity.payload.miltonIdentityIncarnation,
                  identity.payload.miltonSecurityGeneration,
                ],
              )
            ).rows[0].active,
            false,
            "the app session after its native session expired",
          );
          await expire("now()+interval '1 day'");
        }
        await call("/sign-out", {});
        await token({
          grant_type: "refresh_token",
          refresh_token: grants.refresh_token!,
          resource: "https://mcp.meetmilton.com/mcp",
        });
        assert(
          (
            await token(
              {
                grant_type: "refresh_token",
                refresh_token: t3Read.grant.refresh_token!,
                resource: mcp,
              },
              t3,
            )
          ).refresh_token,
          "a T3-shaped approval refreshes after the person signs out",
        );
        assert((await status()).rows[0].binding);
        const operation = randomUUID();
        await appPool.query(
          "select milton_guard.begin_operation($1,$2,$3,$4,$5)",
          [
            operation,
            claims.sub,
            claims.miltonIdentityIncarnation,
            assistant.client_id,
            "disconnect",
          ],
        );
        assert.equal((await status()).rows[0].binding, null);
        // 010: malformed verification values starting with '{' (invalid syntax,
        // \u0000 escape, overflowing exponent) must not abort cleanup_operation; the
        // valid matching row still goes while the malformed rows stay untouched.
        const targetRef: string = (
          await p.owner.query(
            "select targets[1] as ref from milton_guard.security_operation where operation_id=$1",
            [operation],
          )
        ).rows[0]?.ref;
        assert(targetRef, "disconnect operation captured a target reference");
        const badIds = [
          "fictional-cleanup-bad-brace",
          "fictional-cleanup-bad-nul",
          "fictional-cleanup-bad-overflow",
        ];
        const validMatchId = "fictional-cleanup-valid-match";
        try {
          await p.owner.query(
            `insert into milton_auth.verification(id,identifier,value,"expiresAt","createdAt","updatedAt") values
        ($1,$1,'{',now()+interval '1 hour',now(),now()),
        ($2,$2,'placeholder',now()+interval '1 hour',now(),now()),
        ($3,$3,'placeholder',now()+interval '1 hour',now(),now()),
        ($4,$4,$5,now()+interval '1 hour',now(),now())`,
            [
              badIds[0],
              badIds[1],
              badIds[2],
              validMatchId,
              JSON.stringify({ referenceId: targetRef }),
            ],
          );
          await p.owner.query(
            "update milton_auth.verification set value=$1 where id=$2",
            [String.raw`{"referenceId":"\u0000"}`, badIds[1]],
          );
          await p.owner.query(
            "update milton_auth.verification set value=$1 where id=$2",
            ['{"n":1e200000}', badIds[2]],
          );
          for (let n = 0; n < 64; n++) {
            const r = await appPool.query(
              "select milton_guard.cleanup_operation($1,2) as progress",
              [operation],
            );
            if (r.rows[0].progress === "complete") break;
            if (n === 63) throw new Error("bounded_cleanup_did_not_finish");
          }
          assert.deepEqual(
            (
              await p.owner.query(
                "select id,value from milton_auth.verification where id=any($1::text[]) order by id",
                [[...badIds, validMatchId]],
              )
            ).rows,
            [
              { id: badIds[0], value: "{" },
              { id: badIds[1], value: String.raw`{"referenceId":"\u0000"}` },
              { id: badIds[2], value: '{"n":1e200000}' },
            ],
            "cleanup_operation deletes the valid matching verification row and leaves malformed rows untouched",
          );
        } finally {
          await p.owner.query(
            "delete from milton_auth.verification where id=any($1::text[])",
            [[...badIds, validMatchId]],
          );
        }
        assert.equal(
          (await call("/sign-in/email", { email, password })).status,
          200,
        );
        const reconnect = await authorize(
          assistant,
          "openid offline_access milton:read",
          "https://mcp.meetmilton.com/mcp",
        );
        assert(reconnect.refresh_token);
        await appPool.query("select milton_guard.cleanup_operation($1,2)", [
          operation,
        ]);
        assert.equal((await status()).rows[0].binding, null);
        const fresh = await jwtVerify(
          reconnect.access_token,
          createLocalJWKSet(jwks),
          {
            issuer: ISSUER,
            audience: "https://mcp.meetmilton.com/mcp",
            algorithms: ["EdDSA"],
            typ: "at+jwt",
          },
        );
        assert(!String(fresh.payload.scope).includes("milton:write"));
        ctx.reconnect = reconnect;
        ctx.fresh = fresh;
      },
    },
    {
      name: "userinfo-refuses-after-disconnect-delete",
      description:
        "UserInfo refuses a JWT (with or without sid) or opaque token at once after a disconnect or a begun deletion",
      run: async (ctx) => {
        const service = await ctx.ensureService();
        const {
          p,
          authPool,
          appPool,
          mcpPool,
          call,
          cookies,
          mail,
          authorize,
          token,
        } = ctx;
        // UserInfo reads an account's claims only while the token's binding is
        // live: a disconnect (a), or a begun deletion that revokes every binding
        // and advances the generation while the native user still exists (b),
        // refuses at once a JWT access token with a live session, one with no
        // session and an opaque token, each answered with claims just before.
        // One binding per account and client, so each kind has its own client.
        {
          const jar = new Map(cookies),
            jarHeader = ctx.cookie;
          cookies.clear();
          ctx.cookie = "";
          const scope = "openid offline_access milton:read";
          const mcp = "https://mcp.meetmilton.com/mcp";
          const clients: OAuthClient[] = [];
          for (const kind of ["no-sid", "sid", "opaque"]) {
            const r = await call("/oauth2/register", {
              client_name: "Fictional UserInfo assistant " + kind,
              redirect_uris: ["https://assistant.example.invalid/callback"],
              token_endpoint_auth_method: "client_secret_post",
              scope,
              grant_types: ["authorization_code", "refresh_token"],
            });
            assert.equal(r.status, 201);
            clients.push((await r.json()) as OAuthClient);
          }
          const [noSidClient, sidClient, opaqueClient] = clients as [
            OAuthClient,
            OAuthClient,
            OAuthClient,
          ];
          const connect = async (address: string) => {
            await p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            const secretWord = "Fictional UserInfo binding password";
            const signIn = async () =>
              assert.equal(
                (
                  await call("/sign-in/email", {
                    email: address,
                    password: secretWord,
                  })
                ).status,
                200,
              );
            await call("/sign-up/email", {
              email: address,
              password: secretWord,
              name: "Fictional UserInfo person",
            });
            await service.handler(
              new Request(
                mail.findLast((m) => m.kind === "verify" && m.to === address)!
                  .url,
              ),
              TEST_PEER,
            );
            await signIn();
            const offline = await authorize(noSidClient, scope, mcp);
            await call("/sign-out", {});
            // Refreshed after sign-out, the JWT names no session, so native's own
            // session check cannot refuse it.
            const noSid = await token(
              {
                grant_type: "refresh_token",
                refresh_token: offline.refresh_token!,
                resource: mcp,
              },
              noSidClient,
            );
            await signIn();
            const withSid = await authorize(sidClient, scope, mcp);
            const opaque = await authorize(opaqueClient, scope);
            const claims = decodeJwt(withSid.access_token);
            assert(!decodeJwt(noSid.access_token).sid);
            assert(claims.sid);
            assert(!opaque.access_token.includes("."));
            return {
              subject: String(claims.sub),
              incarnation: String(claims.miltonIdentityIncarnation),
              tokens: [noSid, withSid, opaque].map((t) => t.access_token),
            };
          };
          const userInfo = async (tokens: string[]) => {
            const outcomes: {
              status: number;
              challenge: string | null;
              body: Record<string, unknown>;
            }[] = [];
            for (const t of tokens) {
              const r = await call("/oauth2/userinfo", undefined, {
                authorization: "Bearer " + t,
              });
              outcomes.push({
                status: r.status,
                challenge:
                  r.status === 401 ? r.headers.get("www-authenticate") : null,
                body: (await r.json()) as Record<string, unknown>,
              });
            }
            return outcomes;
          };
          const answered = async (tokens: string[], subject: string) => {
            for (const r of await userInfo(tokens)) {
              assert.equal(r.status, 200);
              assert.equal(r.body.sub, subject);
            }
          };
          // RFC 6750 §3: each refusal carries the Bearer challenge.
          const refused = Array(3).fill({
            status: 401,
            challenge: 'Bearer error="invalid_token"',
            body: { error: "invalid_token" },
          });
          const operations: string[] = [];
          const disconnected = await connect("userinfo-disconnect@example.com");
          await answered(disconnected.tokens, disconnected.subject);
          // A JWT whose signature fails gets the same refusal, byte for byte,
          // whether or not its unverified claims name a live binding.
          {
            const [head, , signature] = disconnected.tokens[1]!.split(".");
            const live = decodeJwt(disconnected.tokens[1]!);
            const forged = (claims: Record<string, unknown>) =>
              [
                head,
                Buffer.from(JSON.stringify(claims)).toString("base64url"),
                "A".repeat(signature!.length),
              ].join(".");
            const raw = async (t: string) => {
              const r = await call("/oauth2/userinfo", undefined, {
                authorization: "Bearer " + t,
              });
              return [
                r.status,
                r.headers.get("www-authenticate"),
                await r.text(),
              ];
            };
            const unknown = await raw(
              forged({ ...live, miltonBinding: "fictional-unknown-binding" }),
            );
            assert.deepEqual(unknown, [
              401,
              'Bearer error="invalid_token"',
              '{"error":"invalid_token"}',
            ]);
            assert.deepEqual(
              await raw(forged(live)),
              unknown,
              "a forged token naming a live binding gets the same refusal",
            );
            // Its signature is checked before the binding lookup, so a forged
            // token never reaches it; the real token does.
            const lookups = async (t: string) => {
              const statements: string[] = [];
              const query = authPool.query;
              authPool.query = ((...a: Parameters<typeof query>) => {
                const q = a[0] as unknown;
                statements.push(
                  typeof q === "string"
                    ? q
                    : String((q as { text?: string }).text),
                );
                return (query as (...b: unknown[]) => unknown).apply(
                  authPool,
                  a,
                );
              }) as typeof query;
              try {
                await raw(t);
              } finally {
                authPool.query = query;
              }
              return statements.filter((q) =>
                q.startsWith("SELECT milton_guard.binding_status("),
              ).length;
            };
            assert.equal(await lookups(forged(live)), 0);
            assert.equal(await lookups(disconnected.tokens[1]!), 1);
            // The service's clock (it runs in this process) held at one instant,
            // and the key reads and logs of what runs meanwhile: a key read is
            // native's JWKS route called by the wrapper itself, not through it.
            const RealDate = Date;
            const observe = async <T>(
              at: number,
              run: () => Promise<T>,
              failKeys = false,
              alterKeys?: (keys: { kid: string }[]) => { kid: string }[],
            ) => {
              class At extends RealDate {
                constructor(...args: unknown[]) {
                  // @ts-expect-error every Date form passes through unchanged
                  super(...(args.length ? args : [at]));
                }
                static override now() {
                  return at;
                }
              }
              const native = service.provider as {
                handler: (r: Request) => Promise<Response>;
              };
              const nativeHandler = native.handler;
              const logError = console.error;
              let reads = 0;
              const logs: unknown[] = [];
              native.handler = (r: Request) => {
                if (
                  new URL(r.url).pathname.endsWith("/jwks") &&
                  !r.headers.has("x-milton-transport-ip")
                ) {
                  reads++;
                  if (failKeys)
                    return Promise.resolve(
                      Response.json(
                        { error: "fictional_outage" },
                        { status: 500 },
                      ),
                    );
                  if (alterKeys)
                    return nativeHandler
                      .call(service.provider, r)
                      .then(async (served) =>
                        Response.json({
                          keys: alterKeys(
                            (
                              (await served.json()) as {
                                keys: { kid: string }[];
                              }
                            ).keys,
                          ),
                        }),
                      );
                }
                return nativeHandler.call(service.provider, r);
              };
              console.error = (...a: unknown[]) => void logs.push(a[0]);
              globalThis.Date = At as DateConstructor;
              try {
                return { result: await run(), reads, logs };
              } finally {
                globalThis.Date = RealDate;
                console.error = logError;
                native.handler = nativeHandler;
              }
            };
            const b64 = (v: unknown) =>
              Buffer.from(JSON.stringify(v)).toString("base64url");
            const header = JSON.parse(
              Buffer.from(head!, "base64url").toString(),
            );
            const payload = b64({ ...live, jti: "fictional-other-key" });
            const keyless = (kid: string) =>
              [
                b64({ ...header, kid }),
                payload,
                "A".repeat(signature!.length),
              ].join(".");
            // A token in another algorithm (none; HS256 keyed with the public key;
            // ES256) is refused before any key read or lookup.
            const publicKey = (
              (await (await call("/jwks")).json()) as {
                keys: { x: string }[];
              }
            ).keys[0]!.x;
            const hs256 = b64({ ...header, alg: "HS256" }) + "." + payload;
            for (const t of [
              [b64({ ...header, alg: "none" }), payload, ""].join("."),
              hs256 +
                "." +
                createHmac("sha256", publicKey)
                  .update(hs256)
                  .digest("base64url"),
              [b64({ ...header, alg: "ES256" }), payload, "A".repeat(86)].join(
                ".",
              ),
            ]) {
              const seen = await observe(RealDate.now() + 5000, async () => [
                await raw(t),
                await lookups(t),
              ]);
              assert.deepEqual(seen.result, [unknown, 0]);
              assert.equal(seen.reads, 0);
            }
            // Two tokens naming unknown key IDs at one instant: one key read. Two
            // real tokens: none, the keys being cached.
            const t0 = RealDate.now() + 10000;
            const unknownKeys = await observe(t0, async () => [
              await raw(keyless("fictional-unknown-key-1")),
              await raw(keyless("fictional-unknown-key-2")),
            ]);
            assert.deepEqual(unknownKeys.result, [unknown, unknown]);
            assert.equal(unknownKeys.reads, 1);
            assert.equal(
              (
                await observe(t0, () =>
                  answered(disconnected.tokens, disconnected.subject),
                )
              ).reads,
              0,
            );
            // A new signing key: a token it signed is accepted on its first
            // request, 1.5 s after the last key read; older keys still verify.
            const ctx = await service.provider.$context;
            const { symmetricEncrypt } = await import("better-auth/crypto");
            const pair = await generateKeyPair("EdDSA", {
              crv: "Ed25519",
              extractable: true,
            });
            await p.owner.query(
              `insert into milton_auth.jwks (id,"publicKey","privateKey","createdAt",alg,crv) values ($1,$2,$3,now(),'EdDSA','Ed25519')`,
              [
                "fictional-rotated-" + randomBytes(9).toString("base64url"),
                JSON.stringify(await exportJWK(pair.publicKey)),
                JSON.stringify(
                  await symmetricEncrypt({
                    key: ctx.secretConfig,
                    data: JSON.stringify(await exportJWK(pair.privateKey)),
                  }),
                ),
              ],
            );
            const rotated = await connect("userinfo-rotated-key@example.com");
            assert.match(
              decodeProtectedHeader(rotated.tokens[1]!).kid ?? "",
              /^fictional-rotated-/,
            );
            const accepted = await observe(t0 + 1500, async () => {
              await answered(rotated.tokens, rotated.subject);
              await answered(disconnected.tokens, disconnected.subject);
            });
            assert.equal(accepted.reads, 1);
            // Tokens jose refuses for their form get the one 401 and no log line:
            // no key ID once two keys exist, an unknown critical header, no JSON.
            for (const t of [
              [b64({ alg: "EdDSA" }), payload, "A".repeat(86)].join("."),
              [
                b64({ ...header, crit: ["zz"], zz: 1 }),
                payload,
                "A".repeat(86),
              ].join("."),
              "a.b.c",
            ]) {
              const seen = await observe(t0 + 3000, () => raw(t));
              assert.deepEqual([seen.result, seen.logs], [unknown, []]);
            }
            // Keys that cannot be read are the request's 503 with one log line,
            // never a refusal: a key ID not cached, and keys 11 minutes old.
            for (const [at, t] of [
              [t0 + 4000, keyless("fictional-unknown-key-3")],
              [t0 + 11 * 60000, disconnected.tokens[1]!],
            ] as const) {
              const failed = await observe(at, () => raw(t), true);
              assert.deepEqual(failed.result, [
                503,
                null,
                '{"error":"retryable_dependency_failure"}',
              ]);
              assert.deepEqual(
                [failed.reads, failed.logs],
                [1, ["auth_request"]],
              );
            }
            // A key set serving the real token's key ID twice is a fault of the
            // keys, not the token: 503 with one log line, never a silent 401.
            const realKid = decodeProtectedHeader(disconnected.tokens[1]!).kid;
            const doubled = await observe(
              t0 + 22 * 60000,
              () => raw(disconnected.tokens[1]!),
              false,
              (keys) => [...keys, ...keys.filter((k) => k.kid === realKid)],
            );
            assert.deepEqual(
              [doubled.result, doubled.reads, doubled.logs],
              [
                [503, null, '{"error":"retryable_dependency_failure"}'],
                1,
                ["auth_request"],
              ],
            );
            // The real token after its expiry (a minute past exp) gets the one
            // refusal: native refuses it, and its binding is still live.
            assert.deepEqual(
              (
                await observe((Number(live.exp) + 60) * 1000, () =>
                  raw(disconnected.tokens[1]!),
                )
              ).result,
              unknown,
              "an expired token",
            );
            await answered(disconnected.tokens, disconnected.subject);
          }
          for (const c of clients) {
            operations.push(randomUUID());
            await appPool.query(
              "select milton_guard.begin_operation($1,$2,$3,$4,$5)",
              [
                operations.at(-1),
                disconnected.subject,
                disconnected.incarnation,
                c.client_id,
                "disconnect",
              ],
            );
          }
          const afterDisconnect = await userInfo(disconnected.tokens);
          const deleting = await connect("userinfo-deletion@example.com");
          await answered(deleting.tokens, deleting.subject);
          operations.push(randomUUID());
          await appPool.query(
            "select milton_guard.begin_operation($1,$2,$3,null,'delete')",
            [operations.at(-1), deleting.subject, deleting.incarnation],
          );
          assert.equal(
            (
              await authPool.query(
                'select count(*)::int as n from milton_auth."user" where id=$1',
                [deleting.subject],
              )
            ).rows[0].n,
            1,
          );
          // Each case lists the no-sid JWT, the sid JWT and the opaque token.
          assert.deepEqual(
            {
              disconnect: afterDisconnect,
              deletion: await userInfo(deleting.tokens),
            },
            { disconnect: refused, deletion: refused },
            "UserInfo refuses with no claims once the binding is revoked",
          );
          // The begun deletion advanced the generation, so the browser session it
          // left behind is stale and native no longer answers with it.
          assert.notEqual(
            (await call("/get-session")).status,
            200,
            "the session a deletion left behind",
          );
          // Nor can the person sign in again while the deletion is under way.
          const sessions = async () =>
            (
              await p.owner.query(
                'select count(*)::int as n from milton_auth.session where "userId"=$1',
                [deleting.subject],
              )
            ).rows[0].n;
          const before = await sessions();
          assert.notEqual(
            (
              await call("/sign-in/email", {
                email: "userinfo-deletion@example.com",
                password: "Fictional UserInfo binding password",
              })
            ).status,
            200,
            "a sign-in during a deletion",
          );
          assert.equal(await sessions(), before);
          // One row a call: the account goes only after every token, consent and
          // code of its approvals is gone, however many calls that takes.
          for (const operation of operations)
            for (let n = 0; n < 64; n++) {
              const r = await appPool
                .query(
                  "select milton_guard.cleanup_operation($1,1) as progress",
                  [operation],
                )
                .catch((e) =>
                  assert.fail("cleanup refused mid-way: " + e.code),
                );
              if (r.rows[0].progress === "complete") break;
              if (n === 63) throw new Error("bounded_cleanup_did_not_finish");
            }
          cookies.clear();
          for (const [k, v] of jar) cookies.set(k, v);
          ctx.cookie = jarHeader;
        }
      },
    },
    {
      name: "client-metadata-document-flow",
      description:
        "a client metadata document client authorizes, exchanges its code without a secret and reads UserInfo; its document is fetched once",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const { p, call, documentClient, documentAuthorize, documentFetches } =
          ctx;
        {
          await p.owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
          const id = await documentClient("honest");
          const { r, q, verifier } = await documentAuthorize(id);
          const target = new URL(r.headers.get("location")!, AUTH_ORIGIN);
          assert.equal(target.pathname, "/consent");
          const chosen = await call("/oauth2/consent", {
            accept: true,
            scope: q.get("scope"),
            oauth_query: target.searchParams.toString(),
          });
          assert.equal(chosen.status, 200);
          const code = new URL(
            ((await chosen.json()) as { url: string }).url,
          ).searchParams.get("code");
          assert(code);
          const exchanged = await service.handler(
            new Request(ISSUER + "/oauth2/token", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                code,
                code_verifier: verifier,
                redirect_uri: q.get("redirect_uri")!,
                client_id: id,
                resource: q.get("resource")!,
              }),
            }),
            TEST_PEER,
          );
          assert.equal(exchanged.status, 200);
          const tokens = (await exchanged.json()) as { access_token: string };
          assert.equal(decodeJwt(tokens.access_token).azp, id);
          const read = await call("/oauth2/userinfo", undefined, {
            authorization: "Bearer " + tokens.access_token,
          });
          assert.equal(read.status, 200);
          assert.deepEqual(
            documentFetches.filter((u) => u === id),
            [id],
          );
        }
      },
    },
    {
      name: "document-client-offers-none",
      description:
        "a document offering none beside private_key_jwt connects as a public client; one offering only private_key_jwt is refused at authorize; a stale private_key_jwt row ends as none",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const { p, call, clientDocuments, documentFetches } = ctx;
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        // The rule (docs/accounts.md): a document offers none when its
        // token_endpoint_auth_method is none or absent, or is exactly
        // "private_key_jwt" with token_endpoint_auth_methods_supported an array
        // of strings holding "none". Only that last one is rewritten: stored as
        // none, its jwks and jwks_uri dropped and never fetched. A document
        // offering only private_key_jwt is refused at authorize (400
        // invalid_client, no sign-in or consent); a secret method stays refused
        // whatever it lists. A stored row still marked private_key_jwt ends as
        // none, with no keys, the next time it is resolved.
        const host = "https://documents.example.invalid";
        const keys = host + "/oauth/keys.json";
        const document = (name: string, fields: Record<string, unknown>) => {
          const id = `${host}/${name}.json`;
          clientDocuments.set(id, {
            client_id: id,
            client_name: "Fictional document assistant " + name,
            redirect_uris: [host + "/callback"],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            ...fields,
          });
          return id;
        };
        // Shaped like the document a popular AI publishes: it registers
        // private_key_jwt but offers none too.
        const offersBoth = {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
          token_endpoint_auth_signing_alg: "RS256",
          jwks_uri: keys,
          grant_types: [
            "authorization_code",
            "refresh_token",
            "urn:ietf:params:oauth:grant-type:jwt-bearer",
          ],
        };
        const row = async (id: string) =>
          (
            await p.owner.query(
              'select "tokenEndpointAuthMethod" as method, jwks, "jwksUri" as "jwksUri" from milton_auth."oauthClient" where "clientId"=$1',
              [id],
            )
          ).rows[0];
        const publicRow = { method: "none", jwks: null, jwksUri: null };
        // An authorize sent straight to one service, as documentAuthorize asks.
        const authorize = (
          via: { handler: typeof service.handler },
          id: string,
          headers: Record<string, string>,
        ) =>
          via.handler(
            new Request(
              ISSUER +
                "/oauth2/authorize?" +
                new URLSearchParams({
                  client_id: id,
                  redirect_uri: host + "/callback",
                  response_type: "code",
                  scope: "openid offline_access milton:read",
                  code_challenge: createHash("sha256")
                    .update(secret())
                    .digest("base64url"),
                  code_challenge_method: "S256",
                  state: secret(),
                  resource: "https://mcp.meetmilton.com/mcp",
                }),
              { headers: { origin: AUTH_ORIGIN, ...headers } },
            ),
            TEST_PEER,
          );
        const connect = async (id: string) => {
          const { r, q, verifier } = await ctx.documentAuthorize(id);
          const target = new URL(r.headers.get("location")!, AUTH_ORIGIN);
          assert.equal(target.pathname, "/consent");
          const chosen = await call("/oauth2/consent", {
            accept: true,
            scope: q.get("scope"),
            oauth_query: target.searchParams.toString(),
          });
          assert.equal(chosen.status, 200);
          const code = new URL(
            ((await chosen.json()) as { url: string }).url,
          ).searchParams.get("code");
          assert(code);
          const token = (body: Record<string, string>) =>
            service.handler(
              new Request(ISSUER + "/oauth2/token", {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                  client_id: id,
                  resource: q.get("resource")!,
                  ...body,
                }),
              }),
              TEST_PEER,
            );
          const exchanged = await token({
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: q.get("redirect_uri")!,
          });
          assert.equal(exchanged.status, 200);
          const { refresh_token } = (await exchanged.json()) as {
            refresh_token: string;
          };
          assert(refresh_token);
          const refreshed = await token({
            grant_type: "refresh_token",
            refresh_token,
          });
          assert.equal(refreshed.status, 200);
        };
        // Accepted: both methods offered, no method, and none.
        const both = document("offers-both", offersBoth);
        await connect(both);
        assert.deepEqual(await row(both), publicRow);
        for (const fields of [{}, { token_endpoint_auth_method: "none" }]) {
          const id = document(
            "public-" + (Object.keys(fields).length ? "none" : "absent"),
            fields,
          );
          await connect(id);
          assert.deepEqual(await row(id), publicRow);
        }
        // Refused at authorize, signed in or not, before sign-in or consent.
        const refusals = [
          { token_endpoint_auth_method: "private_key_jwt", jwks_uri: keys },
          { ...offersBoth, token_endpoint_auth_methods_supported: "none" },
          { ...offersBoth, token_endpoint_auth_methods_supported: ["none", 7] },
          {
            ...offersBoth,
            token_endpoint_auth_methods_supported: ["private_key_jwt"],
          },
          {
            token_endpoint_auth_method: "client_secret_post",
            token_endpoint_auth_methods_supported: [
              "none",
              "client_secret_post",
            ],
          },
        ];
        for (const [k, fields] of refusals.entries()) {
          const { r } = await ctx.documentAuthorize(
            document("refused-" + k, fields),
          );
          assert.deepEqual(
            [
              r.status,
              r.headers.get("location"),
              ((await r.json()) as { error: string }).error,
            ],
            [400, null, "invalid_client"],
          );
        }
        // A signed-out person's browser gets the same JSON, never a redirect.
        const browser = await authorize(service, host + "/refused-0.json", {
          accept: "text/html",
          "sec-fetch-mode": "navigate",
        });
        assert.deepEqual(
          [
            browser.status,
            browser.headers.get("location"),
            browser.headers.get("content-type"),
            await browser.text(),
          ],
          [
            400,
            null,
            "application/json",
            JSON.stringify({
              error: "invalid_client",
              error_description:
                "the client metadata document offers no token endpoint authentication method this server supports (none)",
            }),
          ],
        );
        // A row still marked private_key_jwt, with its key address, ends as
        // none with no keys: in a new process (the document is fetched again
        // and native's update skips the keys it is not given), and in this one,
        // where the cached document returns the stored row as it is.
        const stale = async () =>
          p.owner.query(
            `update milton_auth."oauthClient" set "tokenEndpointAuthMethod"='private_key_jwt', "jwksUri"=$2 where "clientId"=$1`,
            [both, keys],
          );
        await stale();
        const restarted = createProvider(ctx.config, {
          pool: ctx.authPool,
          boundaries: ctx.boundaries,
        });
        const fetched = documentFetches.filter((u) => u === both).length;
        const afresh = await authorize(restarted, both, {
          cookie: ctx.cookie,
        });
        assert.equal(
          new URL(afresh.headers.get("location")!, AUTH_ORIGIN).pathname,
          "/consent",
        );
        assert.deepEqual(await row(both), publicRow);
        assert.equal(
          documentFetches.filter((u) => u === both).length,
          fetched + 1,
        );
        await stale();
        await connect(both);
        assert.deepEqual(await row(both), publicRow);
        assert.equal(
          documentFetches.filter((u) => u === both).length,
          fetched + 1,
        );
        assert(!documentFetches.includes(keys), "no key set is ever fetched");
        // A race: this process resolves the stale row to none, keys still
        // stored, and just before it clears them another process stores a
        // newer document offering only private_key_jwt. The clear then matches
        // no row, and the authorization is refused rather than sent to consent.
        // The other process's write is forced in front of the clearing UPDATE
        // by a pool that runs it first, so no timing is involved.
        await stale();
        let raced = false;
        const racingPool = new Proxy(ctx.authPool, {
          get(pool, key) {
            if (key !== "connect") {
              const value = Reflect.get(pool, key) as unknown;
              return typeof value === "function" ? value.bind(pool) : value;
            }
            return async () => {
              const client = await pool.connect();
              return new Proxy(client, {
                get(target, name) {
                  const value = Reflect.get(target, name) as unknown;
                  if (typeof value !== "function") return value;
                  if (name !== "query") return value.bind(target);
                  return async (text: unknown, values?: unknown[]) => {
                    if (
                      !raced &&
                      typeof text === "string" &&
                      /"oauthClient" set "jwks" = \$1, "jwksUri" = \$2 where/.test(
                        text,
                      )
                    ) {
                      raced = true;
                      await p.owner.query(
                        `update milton_auth."oauthClient" set "tokenEndpointAuthMethod"='private_key_jwt' where "clientId"=$1`,
                        [both],
                      );
                    }
                    return target.query(text as string, values);
                  };
                },
              });
            };
          },
        });
        const racing = createProvider(ctx.config, {
          pool: racingPool,
          boundaries: ctx.boundaries,
        });
        const refused = await authorize(racing, both, { cookie: ctx.cookie });
        assert(raced, "the other process's write ran before the clear");
        assert.deepEqual(
          [refused.status, refused.headers.get("location")],
          [400, null],
        );
        assert.equal(
          ((await refused.json()) as { error: string }).error,
          "invalid_client",
        );
        assert.deepEqual(await row(both), {
          method: "private_key_jwt",
          jwks: null,
          jwksUri: keys,
        });
      },
    },
    {
      name: "invalid-client-id-budget-protection",
      description:
        "client IDs no document could be fetched for are refused without spending the document fetch budget; a new document client still connects",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const { p, documentClient, documentAuthorize } = ctx;
        // A client ID no document could ever be fetched for gets the refusal it
        // always got, without spending the process's per-minute document fetch
        // budget (120) or its per-origin one (30), so a new honest document client
        // still connects afterwards. 125 public IP literals fail only Milton's
        // rule; 35 dot-segment paths on one DNS host fail only the plugin's.
        {
          await p.owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
          const answers = new Set<string>();
          for (let k = 0; k < 160; k++) {
            const r = await service.handler(
              new Request(ISSUER + "/oauth2/token", {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                  grant_type: "authorization_code",
                  code: "fictional-code",
                  code_verifier: secret(),
                  redirect_uri: "https://documents.example.invalid/callback",
                  client_id:
                    k < 125
                      ? `https://93.184.216.${k}/never.json`
                      : `https://documents.example.invalid/never/../${k}.json`,
                }),
              }),
              `198.51.100.${20 + (k % 8)}`,
            );
            answers.add(
              `${r.status} ${((await r.json()) as { error?: string }).error}`,
            );
          }
          assert.deepEqual([...answers], ["400 invalid_client"]);
          const { r } = await documentAuthorize(
            await documentClient("afterwards"),
          );
          assert.equal(
            new URL(r.headers.get("location") ?? "/", AUTH_ORIGIN).pathname,
            "/consent",
          );
        }
      },
    },
    {
      name: "end-session-refuses-document-client",
      description:
        "end-session refuses a document client's https client ID before native, fetching nothing",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const { call, documentFetches } = ctx;
        // A document client can never end a session: the plugin refuses a
        // document holding enable_end_session and never sets it on a refresh. So
        // end-session refuses an https client ID before native runs, with
        // native's own refusal of an unknown logout client, and fetches nothing:
        // the connected client above, an unknown one, an unfetchable one.
        {
          const fetched = documentFetches.length;
          for (const id of [
            "https://documents.example.invalid/honest.json",
            "https://documents.example.invalid/unknown.json",
            "https://127.0.0.1/never.json",
          ]) {
            const r = await call(
              "/oauth2/end-session?" + new URLSearchParams({ client_id: id }),
            );
            assert.deepEqual(
              [r.status, r.headers.get("pragma"), await r.json()],
              [
                400,
                "no-cache",
                {
                  error: "invalid_client",
                  error_description: "The logout client does not exist",
                },
              ],
            );
            // A person's browser sent there gets native's logout error page.
            const page = await call(
              "/oauth2/end-session?" + new URLSearchParams({ client_id: id }),
              undefined,
              { accept: "text/html", "sec-fetch-mode": "navigate" },
            );
            assert.deepEqual(
              [
                page.status,
                page.headers.get("content-type"),
                await page.text(),
              ],
              [
                400,
                "text/html; charset=utf-8",
                '<!doctype html><html><head><meta charset="utf-8"><title>Logout error</title></head><body><main><h1>Logout error</h1><p data-oidc-logout-state="error">The logout client does not exist</p></main></body></html>',
              ],
            );
          }
          // A repeated client_id keeps native's own refusal, before any fetch.
          const repeated = await call(
            "/oauth2/end-session?" +
              new URLSearchParams([
                ["client_id", "https://documents.example.invalid/honest.json"],
                ["client_id", "fictional-other-client"],
              ]),
            undefined,
            { accept: "text/html", "sec-fetch-mode": "navigate" },
          );
          assert.deepEqual(
            [repeated.status, await repeated.json()],
            [
              400,
              {
                error: "invalid_request",
                error_description: "client_id must not appear more than once",
              },
            ],
          );
          assert.equal(documentFetches.length, fetched);
        }
      },
    },
    {
      name: "voice-resource-loopback-app-only",
      description:
        "the voice resource reaches only a client that registered for it, asking for it alone from 127.0.0.1 on any port; discovery never lists milton:voice; an MCP client, an MCP refresh and a document client cannot reach it; a voice token reaches neither MCP's binding nor UserInfo",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const assistant = await ctx.ensureAssistant();
        const service = await ctx.ensureService();
        const { call, authorize, mcpPool } = ctx;
        const voice = "https://voice.meetmilton.com";
        const mcp = "https://mcp.meetmilton.com/mcp";
        const rawToken = (body: Record<string, string>) =>
          service.handler(
            new Request(ISSUER + "/oauth2/token", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams(body),
            }),
            TEST_PEER,
          );
        const errorOf = async (r: Response) => {
          const at = r.headers.get("location");
          if (at) return new URL(at, AUTH_ORIGIN).searchParams.get("error");
          return ((await r.json()) as { error?: string }).error;
        };
        const ask = (
          clientId: string,
          redirect: string,
          scope: string,
          resource: string,
          verifier = secret(),
        ) =>
          call(
            "/oauth2/authorize?" +
              new URLSearchParams({
                client_id: clientId,
                redirect_uri: redirect,
                response_type: "code",
                scope,
                code_challenge: createHash("sha256")
                  .update(verifier)
                  .digest("base64url"),
                code_challenge_method: "S256",
                state: secret(),
                resource,
              }),
          );

        // Discovery lists only the MCP scopes.
        for (const path of [
          "/.well-known/oauth-authorization-server",
          "/.well-known/openid-configuration",
        ])
          assert.deepEqual(
            (
              (await (await call(path)).json()) as {
                scopes_supported: string[];
              }
            ).scopes_supported,
            [
              "openid",
              "profile",
              "email",
              "offline_access",
              "milton:read",
              "milton:write",
            ],
            path,
          );

        // A client registered for MCP alone cannot ask for voice, and its MCP
        // grant cannot be refreshed into a voice token.
        assert.equal(
          await errorOf(
            await ask(
              assistant.client_id,
              "https://assistant.example.invalid/callback",
              "offline_access milton:voice",
              voice,
            ),
          ),
          "invalid_target",
        );
        const mcpGrant = await authorize(
          assistant,
          "openid offline_access milton:read milton:write",
          mcp,
        );
        const widened = await rawToken({
          grant_type: "refresh_token",
          refresh_token: mcpGrant.refresh_token!,
          client_id: assistant.client_id,
          client_secret: assistant.client_secret,
          resource: voice,
        });
        assert.equal(widened.status, 400);
        assert.equal(await errorOf(widened), "invalid_target");
        // Nor can a document client, which is linked to MCP only.
        const document = await ctx.documentClient("voice-ask");
        assert.equal(
          await errorOf(
            await ask(
              document,
              "https://documents.example.invalid/callback",
              "offline_access milton:voice",
              voice,
            ),
          ),
          "invalid_target",
        );

        // The Mac app, exactly as it registers, signs in and refreshes, on
        // another port than it registered.
        const registered = await call("/oauth2/register", {
          application_type: "native",
          client_name: "Milton Voice for Mac",
          grant_types: ["authorization_code", "refresh_token"],
          redirect_uris: ["http://127.0.0.1:53124/callback"],
          resources: [voice],
          response_types: ["code"],
          scope: "offline_access milton:voice",
          token_endpoint_auth_method: "none",
        });
        assert.equal(registered.status, 201);
        const mac = (await registered.json()) as {
          client_id: string;
          resources: string[];
        };
        assert(mac.resources.includes(voice));
        // A Mac client asking for anything more, or for MCP with
        // milton:voice, is refused before any code.
        for (const [scope, resource] of [
          ["openid offline_access milton:voice", voice],
          ["offline_access milton:voice", mcp],
        ] as const)
          assert.equal(
            (
              await ask(
                mac.client_id,
                "http://127.0.0.1:61001/callback",
                scope,
                resource,
              )
            ).status,
            400,
            `${scope} for ${resource}`,
          );
        const verifier = secret();
        const redirect = "http://127.0.0.1:61000/callback";
        const asked = await ask(
          mac.client_id,
          redirect,
          "offline_access milton:voice",
          voice,
          verifier,
        );
        const consent = new URL(asked.headers.get("location")!, AUTH_ORIGIN);
        assert.equal(consent.pathname, "/consent");
        assert.equal(
          consent.searchParams.get("scope"),
          "offline_access milton:voice",
        );
        // Allow posts no scope: the request's own.
        const allowed = await call("/oauth2/consent", {
          accept: true,
          oauth_query: consent.searchParams.toString(),
        });
        assert.equal(allowed.status, 200);
        const back = new URL(((await allowed.json()) as { url: string }).url);
        assert.equal(back.origin + back.pathname, redirect);
        const exchanged = await rawToken({
          grant_type: "authorization_code",
          code: back.searchParams.get("code")!,
          redirect_uri: redirect,
          client_id: mac.client_id,
          code_verifier: verifier,
          resource: voice,
        });
        assert.equal(exchanged.status, 200);
        const grant = (await exchanged.json()) as {
          access_token: string;
          refresh_token?: string;
          id_token?: string;
          scope: string;
        };
        assert(grant.refresh_token, "a voice sign-in's refresh token");
        assert.equal(grant.id_token, undefined);
        const claims = decodeJwt(grant.access_token);
        assert.equal(claims.aud, voice);
        assert.equal(claims.scope, "offline_access milton:voice");
        assert.equal(claims.iss, ISSUER);
        const status = (resource: string) =>
          mcpPool
            .query(
              "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
              [
                claims.miltonBinding,
                claims.sub,
                mac.client_id,
                ["milton:voice"],
                [resource],
              ],
            )
            .then((r) => r.rows[0].binding);
        assert(await status(voice), "the voice API's check passes");
        assert.equal(await status(mcp), null, "MCP's check refuses it");
        const userinfo = await service.handler(
          new Request(ISSUER + "/oauth2/userinfo", {
            headers: { authorization: "Bearer " + grant.access_token },
          }),
          TEST_PEER,
        );
        assert.notEqual(userinfo.status, 200, "UserInfo refuses it");
        await userinfo.body?.cancel();
        const rotated = await rawToken({
          grant_type: "refresh_token",
          refresh_token: grant.refresh_token,
          client_id: mac.client_id,
          resource: voice,
        });
        assert.equal(rotated.status, 200);
        assert.equal(
          decodeJwt(
            ((await rotated.json()) as { access_token: string }).access_token,
          ).aud,
          voice,
        );
      },
    },
  ];
