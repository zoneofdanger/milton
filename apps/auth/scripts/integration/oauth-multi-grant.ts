import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { decodeJwt } from "jose";
import pg from "pg";
import { AUTH_ORIGIN, ISSUER } from "../../src/config.ts";
import {
  secret,
  TEST_PEER,
  type AuthIntegrationContext,
  type OAuthClient,
} from "./context.ts";
import type { IntegrationStage } from "../../../../scripts/integration-runner.mts";

async function withMultiApprovalHarness(
  ctx: AuthIntegrationContext,
  body: (h: {
    shared: OAuthClient;
    other: OAuthClient;
    scope: string;
    writeScope: string;
    mcp: string;
    secretWord: string;
    reset: () => Promise<unknown>;
    signUp: (address: string) => Promise<void>;
    begin: (
      c: OAuthClient,
      chosen?: string,
    ) => Promise<{
      c: OAuthClient;
      verifier: string;
      target: URL;
      chosen: string;
    }>;
    accept: (b: {
      c: OAuthClient;
      verifier: string;
      target: URL;
      chosen: string;
    }) => Promise<{
      access_token: string;
      refresh_token?: string;
      id_token?: string;
      binding: string;
    }>;
    approve: (c: OAuthClient) => Promise<{
      access_token: string;
      refresh_token?: string;
      id_token?: string;
      binding: string;
    }>;
    states: (references: string[]) => Promise<string[]>;
    pendingOf: (subject: string) => Promise<string[]>;
    userInfoStatus: (accessToken: string) => Promise<number>;
    refresh: (
      c: OAuthClient,
      refreshToken: string,
      extra?: Record<string, string>,
    ) => Promise<Response>;
  }) => Promise<void>,
) {
  const service = await ctx.ensureService();
  const { p, call, cookies, mail, token } = ctx;
  const jar = new Map(cookies),
    jarHeader = ctx.cookie;
  cookies.clear();
  ctx.cookie = "";
  try {
    const reset = () =>
      p.owner.query(
        'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
      );
    await reset();
    const scope = "openid offline_access milton:read";
    const writeScope = scope + " milton:write";
    const mcp = "https://mcp.meetmilton.com/mcp";
    const registered: OAuthClient[] = [];
    for (const name of ["shared", "other"]) {
      const r = await call("/oauth2/register", {
        client_name: "Fictional approvals assistant " + name,
        redirect_uris: ["https://assistant.example.invalid/callback"],
        token_endpoint_auth_method: "client_secret_post",
        scope: writeScope,
        grant_types: ["authorization_code", "refresh_token"],
      });
      assert.equal(r.status, 201);
      registered.push((await r.json()) as OAuthClient);
    }
    const [shared, other] = registered as [OAuthClient, OAuthClient];
    const secretWord = "Fictional approvals binding password";
    const signUp = async (address: string) => {
      await reset();
      await call("/sign-up/email", {
        email: address,
        password: secretWord,
        name: "Fictional approvals person",
      });
      await service.handler(
        new Request(
          mail.findLast((m) => m.kind === "verify" && m.to === address)!.url,
        ),
        TEST_PEER,
      );
      assert.equal(
        (await call("/sign-in/email", { email: address, password: secretWord }))
          .status,
        200,
      );
    };
    // An authorize left at the consent screen (its binding pending), and its
    // accept and code exchange.
    const begin = async (c: OAuthClient, chosen = scope) => {
      const verifier = secret();
      const q = new URLSearchParams({
        client_id: c.client_id,
        redirect_uri: "https://assistant.example.invalid/callback",
        response_type: "code",
        scope: chosen,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: secret(),
        nonce: secret(),
        resource: mcp,
      });
      const r = await call("/oauth2/authorize?" + q.toString());
      const target = new URL(r.headers.get("location")!, AUTH_ORIGIN);
      assert.equal(target.pathname, "/consent");
      return { c, verifier, target, chosen };
    };
    const accept = async ({
      c,
      verifier,
      target,
      chosen: chosenScope,
    }: Awaited<ReturnType<typeof begin>>) => {
      const chosen = await call("/oauth2/consent", {
        accept: true,
        scope: chosenScope,
        oauth_query: target.searchParams.toString(),
      });
      assert.equal(chosen.status, 200);
      const code = new URL(
        ((await chosen.json()) as { url: string }).url,
      ).searchParams.get("code");
      assert(code);
      const t = await token(
        {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: "https://assistant.example.invalid/callback",
          resource: mcp,
        },
        c,
      );
      return { ...t, binding: String(decodeJwt(t.access_token).miltonBinding) };
    };
    const approve = async (c: OAuthClient) => accept(await begin(c));
    const states = async (references: string[]) =>
      (
        await p.owner.query<{ state: string }>(
          "select state from milton_guard.authorization_binding b join unnest($1::text[]) with ordinality r(reference,n) using (reference) order by n",
          [references],
        )
      ).rows.map((r) => r.state);
    const pendingOf = async (subject: string) =>
      (
        await p.owner.query<{ reference: string }>(
          "select reference from milton_guard.authorization_binding where origin_user=$1 and client_id=$2 and state='pending'",
          [subject, shared.client_id],
        )
      ).rows.map((r) => r.reference);
    const userInfoStatus = async (accessToken: string) =>
      (
        await call("/oauth2/userinfo", undefined, {
          authorization: "Bearer " + accessToken,
        })
      ).status;
    const refresh = (
      c: OAuthClient,
      refreshToken: string,
      extra: Record<string, string> = {},
    ) =>
      service.handler(
        new Request(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: c.client_id,
            client_secret: c.client_secret,
            refresh_token: refreshToken,
            resource: mcp,
            ...extra,
          }),
        }),
        TEST_PEER,
      );
    await body({
      shared,
      other,
      scope,
      writeScope,
      mcp,
      secretWord,
      reset,
      signUp,
      begin,
      accept,
      approve,
      states,
      pendingOf,
      userInfoStatus,
      refresh,
    });
  } finally {
    await call("/sign-out", {}).catch(() => {});
    cookies.clear();
    for (const [k, v] of jar) cookies.set(k, v);
    ctx.cookie = jarHeader;
  }
}

export const oauthMultiGrantStages: readonly IntegrationStage<AuthIntegrationContext>[] =
  [
    {
      name: "multi-approval-cap-and-disconnect",
      description:
        "several approvals per account and client: up to 10 stay active, the least recently used goes first, pending ones survive, a disconnect ends them all and none slides",
      run: async (ctx) => {
        const { p, appPool, mcpPool, call } = ctx;
        await withMultiApprovalHarness(
          ctx,
          async ({
            shared,
            other,
            mcp,
            reset,
            signUp,
            begin,
            accept,
            approve,
            states,
            pendingOf,
            userInfoStatus,
            refresh,
          }) => {
            // Another account's approval of the same client.
            await signUp("approvals-elsewhere@example.com");
            const elsewhere = await approve(shared);
            await call("/sign-out", {});
            await signUp("approvals@example.com");
            const otherClient = await approve(other);
            const subject = String(decodeJwt(otherClient.access_token).sub);
            const incarnation = String(
              decodeJwt(otherClient.access_token).miltonIdentityIncarnation,
            );
            // Two approvals of one client both stay active, and both refresh and
            // read UserInfo.
            const approvals = [await approve(shared), await approve(shared)];
            assert.deepEqual(
              await states(approvals.map((a) => a.binding)),
              ["active", "active"],
              "a second approval keeps the first",
            );
            for (const a of approvals) {
              const r = await refresh(shared, a.refresh_token!);
              assert.equal(r.status, 200, "each approval refreshes");
              const t = (await r.json()) as {
                access_token: string;
                refresh_token: string;
              };
              assert.equal(await userInfoStatus(t.access_token), 200);
              Object.assign(a, t);
            }
            // A pending approval survives another approval's consent, then is
            // approved itself.
            const pending = await begin(shared);
            const [pendingRef] = await pendingOf(subject);
            assert(pendingRef);
            approvals.push(await approve(shared));
            assert.deepEqual(
              await pendingOf(subject),
              [pendingRef],
              "another consent leaves a pending approval",
            );
            approvals.push(await accept(pending));
            assert.equal(approvals.at(-1)!.binding, pendingRef);
            await reset();
            while (approvals.length < 10) approvals.push(await approve(shared));
            assert.deepEqual(
              await states(approvals.map((a) => a.binding)),
              Array(10).fill("active"),
              "ten approvals stay active",
            );
            // An eleventh revokes exactly the oldest.
            approvals.push(await approve(shared));
            assert.deepEqual(
              await states(approvals.map((a) => a.binding)),
              ["revoked", ...Array(10).fill("active")],
              "an eleventh approval revokes exactly the oldest",
            );
            const [oldest, used, unused, ...rest] = approvals as [
              (typeof approvals)[number],
              (typeof approvals)[number],
              (typeof approvals)[number],
              ...typeof approvals,
            ];
            assert.equal(await userInfoStatus(oldest.access_token), 401);
            assert.notEqual(
              (await refresh(shared, oldest.refresh_token!)).status,
              200,
              "a revoked approval's refresh token is refused",
            );
            assert.equal(await userInfoStatus(used.access_token), 200);
            // A refresh slides its approval's expiry, so past 10 the least
            // recently refreshed goes, not the earliest made.
            const slid = await refresh(shared, used.refresh_token!);
            assert.equal(slid.status, 200);
            Object.assign(used, await slid.json());
            approvals.push(await approve(shared));
            assert.deepEqual(
              await states(approvals.map((a) => a.binding)),
              ["revoked", "active", "revoked", ...Array(9).fill("active")],
              "a twelfth approval revokes the least recently refreshed",
            );
            assert.equal(await userInfoStatus(unused.access_token), 401);
            const kept = [used, ...rest, approvals.at(-1)!];
            const expiries = async () =>
              (
                await p.owner.query<{ expires_at: string }>(
                  "select expires_at::text from milton_guard.authorization_binding where reference=any($1::text[]) order by reference",
                  [kept.map((a) => a.binding)],
                )
              ).rows;
            assert.deepEqual(
              await states([otherClient.binding, elsewhere.binding]),
              ["active", "active"],
              "another client's and another account's approvals are untouched",
            );
            // A disconnect revokes all ten, and only them.
            const operation = randomUUID();
            await appPool.query(
              "select milton_guard.begin_operation($1,$2,$3,$4,$5)",
              [operation, subject, incarnation, shared.client_id, "disconnect"],
            );
            assert.deepEqual(
              await states(kept.map((a) => a.binding)),
              Array(10).fill("revoked"),
              "a disconnect revokes every approval of the client",
            );
            for (const a of kept)
              assert.equal(await userInfoStatus(a.access_token), 401);
            const disconnected = await expiries();
            assert.notEqual(
              (await refresh(shared, used.refresh_token!)).status,
              200,
              "a refresh after a disconnect is refused",
            );
            assert.deepEqual(
              await expiries(),
              disconnected,
              "a disconnected approval is not extended",
            );
            assert.deepEqual(
              await states([otherClient.binding, elsewhere.binding]),
              ["active", "active"],
            );
            for (let n = 0; n < 64; n++) {
              const r = await appPool.query(
                "select milton_guard.cleanup_operation($1,16) as progress",
                [operation],
              );
              if (r.rows[0].progress === "complete") break;
              if (n === 63) throw new Error("bounded_cleanup_did_not_finish");
            }
          },
        );
      },
    },
    {
      name: "multi-approval-coexistence-and-concurrency",
      description:
        "approvals of one client: Read only and Read and write coexist without widening, a replay retires only its own, a security change ends all, concurrent consents keep exactly 10",
      run: async (ctx) => {
        const { p, pools, authPool, mcpPool, call } = ctx;
        await withMultiApprovalHarness(
          ctx,
          async ({
            shared,
            scope,
            writeScope,
            mcp,
            secretWord,
            reset,
            signUp,
            begin,
            accept,
            approve,
            states,
            userInfoStatus,
            refresh,
          }) => {
            // Mixed access, a refresh replay and a security change, on a fresh
            // account. Under 008 each later consent revoked the earlier approval.
            await call("/sign-out", {});
            await signUp("approvals-cases@example.com");
            const readWrite = await accept(await begin(shared, writeScope));
            const readOnly = await approve(shared);
            const caseSubject = String(decodeJwt(readWrite.access_token).sub);
            const live = async (binding: string, scopes = ["milton:read"]) =>
              (
                await mcpPool.query(
                  "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
                  [binding, caseSubject, shared.client_id, scopes, [mcp]],
                )
              ).rows[0].binding !== null;
            // (b) A Read only approval leaves another machine's Read and write, and
            // its own refresh cannot gain milton:write.
            assert.deepEqual(
              [
                await live(readWrite.binding, ["milton:read", "milton:write"]),
                await live(readOnly.binding),
                await live(readOnly.binding, ["milton:read", "milton:write"]),
              ],
              [true, true, false],
              "Read only and Read and write approvals of one client coexist",
            );
            const widened = await refresh(shared, readOnly.refresh_token!, {
              scope: writeScope,
            });
            assert.deepEqual(
              [
                widened.status,
                ((await widened.json()) as { error?: string }).error,
              ],
              [400, "invalid_scope"],
              "a Read only approval's refresh cannot gain milton:write",
            );
            assert.equal(await live(readOnly.binding), true);
            // (c) A replayed refresh token retires its own approval only.
            assert.deepEqual(
              await states([readWrite.binding, readOnly.binding]),
              ["active", "active"],
            );
            // Each retirement logs one identity-free line; a rotation none.
            const retired: unknown[][] = [];
            const original = console.error;
            console.error = (...args: unknown[]) => {
              if (args[0] === "auth_token_family_retired") retired.push(args);
              else original(...args);
            };
            let replayed: Response;
            try {
              const rotated = await refresh(shared, readWrite.refresh_token!);
              assert.equal(rotated.status, 200);
              assert.deepEqual(retired, [], "a rotation retires nothing");
              replayed = await refresh(shared, readWrite.refresh_token!);
            } finally {
              console.error = original;
            }
            assert.deepEqual(
              retired,
              [["auth_token_family_retired", '{"cause":"replay"}']],
              "a replay logs one fixed line",
            );
            assert.notEqual(
              replayed.status,
              200,
              "a replayed refresh token is refused",
            );
            assert.deepEqual(
              await states([readWrite.binding, readOnly.binding]),
              ["revoked", "active"],
              "a replay retires only its own approval",
            );
            const readOnlyRefreshed = await refresh(
              shared,
              readOnly.refresh_token!,
            );
            assert.equal(
              readOnlyRefreshed.status,
              200,
              "the other approval refreshes",
            );
            Object.assign(readOnly, await readOnlyRefreshed.json());
            // (d) A security-generation change ends every approval of the client.
            const another = await approve(shared);
            assert.deepEqual(
              [await live(readOnly.binding), await live(another.binding)],
              [true, true],
            );
            assert.equal(
              (
                await call("/change-password", {
                  currentPassword: secretWord,
                  newPassword: "Fictional approvals changed password",
                })
              ).status,
              200,
            );
            for (const a of [readOnly, another]) {
              assert.equal(
                await live(a.binding),
                false,
                "a security change ends it",
              );
              assert.equal(await userInfoStatus(a.access_token), 401);
              assert.notEqual(
                (await refresh(shared, a.refresh_token!)).status,
                200,
              );
            }
            // (a) Two consents of one client at once, on two connections, with nine
            // approvals active and every expiry tied: the second waits for the first
            // (the account row lock), and exactly the smallest reference other than
            // the second's own is revoked, leaving 10 active.
            await call("/sign-out", {});
            await signUp("approvals-concurrent@example.com");
            await reset();
            const nine: string[] = [];
            while (nine.length < 9) nine.push((await approve(shared)).binding);
            const concurrentSubject = String(
              (
                await p.owner.query(
                  "select origin_user from milton_guard.authorization_binding where reference=$1",
                  [nine[0]],
                )
              ).rows[0].origin_user,
            );
            await begin(shared);
            await begin(shared);
            const [firstRef, secondRef] = (
              await p.owner.query<{ reference: string }>(
                "select reference from milton_guard.authorization_binding where origin_user=$1 and client_id=$2 and state='pending' order by reference",
                [concurrentSubject, shared.client_id],
              )
            ).rows.map((r) => r.reference) as [string, string];
            assert(firstRef && secondRef);
            await p.owner.query(
              "update milton_guard.authorization_binding set expires_at=date_trunc('second',now())+interval '30 days' where origin_user=$1 and client_id=$2",
              [concurrentSubject, shared.client_id],
            );
            const evicted = (
              await p.owner.query<{ reference: string }>(
                "select reference from unnest($1::text[]) reference order by reference limit 1",
                [[...nine, firstRef]],
              )
            ).rows[0]!.reference;
            // Two owner connections of their own (p.owner holds one), watched by
            // the cluster's superuser, who alone sees the owner sessions' waits.
            const racers = new pg.Pool({ ...p.configs.owner, max: 2 });
            const watcher = new pg.Pool({
              host: "127.0.0.1",
              port: p.configs.owner!.port,
              user: "disposable_cluster",
              database: p.configs.owner!.database,
              max: 1,
            });
            pools.push(racers, watcher);
            const one = await racers.connect(),
              two = await racers.connect();
            try {
              const consent = (connection: pg.PoolClient, reference: string) =>
                connection.query(
                  `insert into milton_auth."oauthConsent"(id,"clientId","userId","referenceId",resources,scopes,"createdAt","updatedAt") values($1,$2,$3,$4,$5::jsonb,$6::jsonb,now(),now())`,
                  [
                    randomUUID(),
                    shared.client_id,
                    concurrentSubject,
                    reference,
                    JSON.stringify([mcp]),
                    JSON.stringify(scope.split(" ")),
                  ],
                );
              const twoPid = (await two.query("select pg_backend_pid() as pid"))
                .rows[0].pid;
              await one.query("begin");
              await two.query("begin");
              await consent(one, firstRef);
              const second = consent(two, secondRef);
              let waited = false;
              for (let n = 0; n < 400 && !waited; n++) {
                waited =
                  (
                    await watcher.query(
                      "select count(*)::int n from pg_stat_activity where pid=$1 and wait_event_type='Lock'",
                      [twoPid],
                    )
                  ).rows[0].n === 1;
                if (!waited) await new Promise((r) => setTimeout(r, 25));
              }
              assert(waited, "the second consent waits for the first");
              await one.query("commit");
              await second;
              await two.query("commit");
            } catch (error) {
              await one.query("rollback").catch(() => {});
              await two.query("rollback").catch(() => {});
              throw error;
            } finally {
              one.release();
              two.release();
            }
            const all = [...nine, firstRef, secondRef];
            assert.deepEqual(
              await states(all),
              all.map((r) => (r === evicted ? "revoked" : "active")),
              "two concurrent consents leave exactly 10 active, the tied oldest by reference revoked",
            );
            await call("/sign-out", {});
          },
        );
      },
    },
    {
      name: "recovery-invalidates-grants-offline-refresh",
      description:
        "real password recovery invalidates existing native grants; bounded session expiry preserves independent offline refresh",
      dependsOn: ["oauth-code-pkce-jwt-disconnect"],
      run: async (ctx) => {
        const service = await ctx.ensureService();
        const assistant = ctx.assistant!;
        const fresh = ctx.fresh!;
        const reconnect = ctx.reconnect!;
        const session = ctx.session!;
        const { p, mcpPool, call, mail, tokenOf, authorize, token, email } =
          ctx;
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        const freshStatus = () =>
          mcpPool.query(
            "select milton_guard.binding_status($1,$2,$3,$4,$5) as binding",
            [
              fresh.payload.miltonBinding,
              fresh.payload.sub,
              assistant.client_id,
              ["milton:read"],
              ["https://mcp.meetmilton.com/mcp"],
            ],
          );
        assert((await freshStatus()).rows[0].binding);
        await call("/request-password-reset", { email });
        const grantReset = mail.findLast(
          (v) => v.kind === "reset" && v.to === email,
        );
        assert(grantReset);
        assert.equal(
          (
            await call("/reset-password", {
              token: tokenOf(grantReset.url),
              newPassword: "Final fictional recovered password 432",
            })
          ).status,
          200,
        );
        ctx.password = "Final fictional recovered password 432";
        assert.equal((await freshStatus()).rows[0].binding, null);
        const oldRefresh = await service.handler(
          new Request(ISSUER + "/oauth2/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              client_id: assistant.client_id,
              client_secret: assistant.client_secret,
              refresh_token: reconnect.refresh_token!,
              resource: "https://mcp.meetmilton.com/mcp",
            }),
          }),
          TEST_PEER,
        );
        assert(oldRefresh.status >= 400);
        assert.equal(
          (await call("/sign-in/email", { email, password: ctx.password }))
            .status,
          200,
        );
        const maintenanceGrant = await authorize(
          assistant,
          "openid offline_access milton:read",
          "https://mcp.meetmilton.com/mcp",
        );
        assert(maintenanceGrant.refresh_token);
        await p.owner.query(
          `update milton_auth.session set "expiresAt"=now()-interval '2 days' where "userId"=$1`,
          [session.user.id],
        );
        assert(
          (await p.owner.query("select milton_guard.cleanup_expired(16) as n"))
            .rows[0].n > 0,
        );
        await token({
          grant_type: "refresh_token",
          refresh_token: maintenanceGrant.refresh_token!,
          resource: "https://mcp.meetmilton.com/mcp",
        });
      },
    },
    {
      name: "basic-auth-refresh-preserves-caller",
      description:
        "native Basic client authentication keeps original caller/reference across refresh without body client_id",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const { p, call, authorize, token, email } = ctx;
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        assert.equal(
          (await call("/sign-in/email", { email, password: ctx.password }))
            .status,
          200,
        );
        const basicRegistration = await call("/oauth2/register", {
          client_name: "Fictional basic assistant",
          redirect_uris: ["https://assistant.example.invalid/callback"],
          token_endpoint_auth_method: "client_secret_basic",
          scope: "openid offline_access milton:read",
          grant_types: ["authorization_code", "refresh_token"],
        });
        assert.equal(basicRegistration.status, 201);
        const basic = {
          ...((await basicRegistration.json()) as {
            client_id: string;
            client_secret: string;
          }),
          basic: true,
        };
        const basicGrant = await authorize(
          basic,
          "openid offline_access milton:read",
          "https://mcp.meetmilton.com/mcp",
        );
        assert(basicGrant.refresh_token);
        await token(
          {
            grant_type: "refresh_token",
            refresh_token: basicGrant.refresh_token!,
            resource: "https://mcp.meetmilton.com/mcp",
          },
          basic,
        );
      },
    },
    {
      name: "dynamic-registration-without-app-type",
      description:
        "dynamic registration without application_type: loopback and private-use redirects register native and complete a PKCE flow on a port chosen at authorize; dangerous schemes and web loopback stay refused",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const { p, call } = ctx;
        // A dynamic registration that leaves out application_type, as MCP clients
        // written before the 2026-07-28 revision do, is native when any redirect is
        // loopback http or a private-use scheme (Better Auth's "infer"), and every
        // redirect then meets native's rules. A sent application_type still decides.
        {
          await p.owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
          const mcp = "https://mcp.meetmilton.com/mcp";
          const scope = "openid offline_access milton:read";
          const register = (body: Record<string, unknown>) =>
            call("/oauth2/register", {
              client_name: "Fictional native assistant",
              token_endpoint_auth_method: "none",
              scope,
              grant_types: ["authorization_code", "refresh_token"],
              ...body,
            });
          const shapes: [string[], string][] = [
            [["http://localhost/callback"], "http://localhost:49231/callback"],
            [
              ["http://127.0.0.1:33418/callback"],
              "http://127.0.0.1:50412/callback",
            ],
            [
              ["cursor://anysphere.cursor-mcp/oauth/callback"],
              "cursor://anysphere.cursor-mcp/oauth/callback",
            ],
            [
              ["http://127.0.0.1:33418", "https://vscode.dev/redirect"],
              "http://127.0.0.1:61007",
            ],
          ];
          for (const [redirect_uris, redirect_uri] of shapes) {
            const r = await register({ redirect_uris });
            assert.equal(r.status, 201, redirect_uris.join(" "));
            const registered = (await r.json()) as {
              client_id: string;
              application_type?: string;
            };
            assert.equal(registered.application_type, "native");
            // Authorize with PKCE on a loopback port chosen now, consent, then
            // exchange the code as a public client: client_id and verifier only.
            const verifier = secret();
            const q = new URLSearchParams({
              client_id: registered.client_id,
              redirect_uri,
              response_type: "code",
              scope,
              code_challenge: createHash("sha256")
                .update(verifier)
                .digest("base64url"),
              code_challenge_method: "S256",
              state: secret(),
              resource: mcp,
            });
            const started = await call("/oauth2/authorize?" + q.toString());
            const consent = new URL(
              started.headers.get("location")!,
              AUTH_ORIGIN,
            );
            assert.equal(consent.pathname, "/consent", redirect_uri);
            const chosen = await call("/oauth2/consent", {
              accept: true,
              scope,
              oauth_query: consent.searchParams.toString(),
            });
            assert.equal(chosen.status, 200);
            const back = new URL(
              ((await chosen.json()) as { url: string }).url,
            );
            const bare = (u: string) => {
              const url = new URL(u);
              url.search = "";
              return url.href;
            };
            assert.equal(bare(back.href), bare(redirect_uri));
            const code = back.searchParams.get("code");
            assert(code);
            const exchanged = await service.handler(
              new Request(ISSUER + "/oauth2/token", {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                  grant_type: "authorization_code",
                  client_id: registered.client_id,
                  code,
                  code_verifier: verifier,
                  redirect_uri,
                  resource: mcp,
                }),
              }),
              TEST_PEER,
            );
            assert.equal(exchanged.status, 200, redirect_uri);
            const issued = (await exchanged.json()) as {
              access_token: string;
              refresh_token?: string;
            };
            assert.equal(
              decodeJwt(issued.access_token).client_id,
              registered.client_id,
            );
            assert(issued.refresh_token);
            // Revocation takes the public client's ID alone.
            const revoke = await service.handler(
              new Request(ISSUER + "/oauth2/revoke", {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                  client_id: registered.client_id,
                  token: issued.refresh_token,
                  token_type_hint: "refresh_token",
                }),
              }),
              TEST_PEER,
            );
            assert.equal(revoke.status, 200);
            const refreshed = await service.handler(
              new Request(ISSUER + "/oauth2/token", {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                  grant_type: "refresh_token",
                  client_id: registered.client_id,
                  refresh_token: issued.refresh_token,
                  resource: mcp,
                }),
              }),
              TEST_PEER,
            );
            assert.equal(refreshed.status, 400);
          }
          // Refused as today: dangerous or non-domain schemes whether
          // application_type is left out or native, http off loopback, and
          // loopback for a client that says it is web.
          for (const uri of [
            "javascript://anysphere.cursor-mcp/%0aalert(1)",
            "data://anysphere.cursor-mcp/text",
            "file:///etc/passwd",
            "file://anysphere.cursor-mcp/callback",
            "vbscript://anysphere.cursor-mcp/callback",
            "blob://anysphere.cursor-mcp/callback",
            "about://anysphere.cursor-mcp/callback",
            "view-source://anysphere.cursor-mcp/callback",
            "ws://127.0.0.1:33418/callback",
            "myapp:/callback",
            "http://assistant.example.invalid/callback",
          ]) {
            // Registration allows 20 a minute per network; reset fixture windows.
            await p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            for (const declared of [{}, { application_type: "native" }]) {
              const r = await register({ redirect_uris: [uri], ...declared });
              assert.deepEqual(
                [r.status, ((await r.json()) as { error?: string }).error],
                [400, "invalid_redirect_uri"],
                `${uri} ${JSON.stringify(declared)}`,
              );
            }
          }
          const web = await register({
            application_type: "web",
            redirect_uris: ["http://127.0.0.1:33418/callback"],
          });
          assert.equal(web.status, 400);
          // An https-only registration is web, byte for byte as before but for
          // its new client ID and issue time, and milton:voice, which native
          // stores on every registration but only a voice sign-in may ask for.
          const https = await register({
            redirect_uris: ["https://assistant.example.invalid/callback"],
          });
          assert.equal(https.status, 201);
          const { client_id, client_id_issued_at, ...rest } =
            (await https.json()) as {
              client_id: string;
              client_id_issued_at: number;
            };
          assert(client_id && client_id_issued_at);
          assert.equal(
            JSON.stringify(rest),
            JSON.stringify({
              scope:
                "openid offline_access milton:read profile email milton:write milton:voice",
              client_name: "Fictional native assistant",
              redirect_uris: ["https://assistant.example.invalid/callback"],
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              application_type: "web",
              disabled: false,
              dpop_bound_access_tokens: false,
              resources: [mcp],
            }),
          );
        }
      },
    },
    {
      name: "github-social-sessions-freshness",
      description:
        "native GitHub callback, social first password, sanitized session inventory/revocation and stale freshness refusal",
      run: async (ctx) => {
        const service = await ctx.ensureService();
        const context = await service.provider.$context;
        const { p, authPool, appPool, call, mail, tokenOf } = ctx;
        // Independent session/social-only group uses real native state, with the external profile/token boundary mocked.
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        const github = context.socialProviders.find((v) => v.id === "github");
        assert(github);
        github.validateAuthorizationCode = async () => ({
          accessToken: "fictional-github-boundary",
          scopes: ["read:user", "user:email"],
        });
        github.getUserInfo = async () => ({
          user: {
            email: "social-only@example.com",
            emailVerified: true,
            name: "Fictional Social",
          },
          data: { id: 71001, login: "fictional-social" },
        });
        await call("/sign-out", {});
        const githubStart = await call("/sign-in/social", {
          provider: "github",
          callbackURL: AUTH_ORIGIN + "/security",
        });
        assert.equal(githubStart.status, 200);
        const githubState = new URL(
          ((await githubStart.json()) as { url: string }).url,
        ).searchParams.get("state");
        assert(githubState);
        assert.equal(
          (
            await call(
              "/callback/github?code=fictional-github-code&state=" +
                encodeURIComponent(githubState),
            )
          ).status,
          302,
        );
        const socialUser = (await (await call("/get-session")).json()) as {
          user: { id: string };
          session: { id: string };
        };
        ctx.socialUser = socialUser;
        assert(socialUser.user.id);
        await call("/request-password-reset", {
          email: "social-only@example.com",
        });
        const firstPasswordMail = mail.findLast(
          (v) => v.to === "social-only@example.com" && v.kind === "reset",
        );
        assert(firstPasswordMail);
        const firstPasswordToken = tokenOf(firstPasswordMail.url);
        assert(firstPasswordToken);
        assert.equal(
          (
            await call("/reset-password", {
              token: firstPasswordToken,
              newPassword: "First fictional social password 321",
            })
          ).status,
          200,
        );
        assert.equal(await (await call("/get-session")).json(), null);
        assert.equal(
          (
            await call("/sign-in/email", {
              email: "social-only@example.com",
              password: "First fictional social password 321",
            })
          ).status,
          200,
        );
        const firstNative = (await (await call("/get-session")).json()) as {
          user: { id: string };
          session: { id: string };
        };
        assert.equal(firstNative.user.id, socialUser.user.id);
        assert.equal(
          (
            await call("/sign-in/email", {
              email: "social-only@example.com",
              password: "First fictional social password 321",
            })
          ).status,
          200,
        );
        const listed = (await (await call("/list-sessions")).json()) as {
          id: string;
          token?: string;
        }[];
        assert(listed.length >= 2);
        assert(listed.every((v) => !v.token));
        assert.equal((await call("/revoke-other-sessions", {})).status, 200);
        assert.equal(
          ((await (await call("/list-sessions")).json()) as unknown[]).length,
          1,
        );
        const currentSocial = (await (await call("/get-session")).json()) as {
          session: { id: string };
        };
        await p.owner.query(
          `update milton_auth.session set "createdAt"=now()-interval '6 minutes' where id=$1`,
          [currentSocial.session.id],
        );
        assert.equal((await call("/revoke-other-sessions", {})).status, 403);
      },
    },
  ];
