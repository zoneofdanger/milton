import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as oidc from "openid-client";
import { AUTH_ORIGIN, ISSUER } from "../../../apps/auth/src/config";
import { appActive } from "../../src/auth-authority";
import type { VoicePurgeConfig } from "../../src/config";
import { advanceOperation, connections } from "../../src/auth-lifecycle";
import { ensureSubscription } from "../../src/stripe";
import { lookupIdentityAccount, StoreError } from "../../src/store";
import { createConnectionKey } from "../../src/store/connection-keys";
import { postgresDatabase } from "../../src/store/database";
import { secret, type ServerIntegrationContext } from "./context";
import type { IntegrationStage } from "../../../scripts/integration-runner.mts";
import {
  finishPurge,
  finishStalled,
  RUN_DEADLINE_MS,
  runFinish,
} from "../finish";
import { registerAssistant } from "./auth-and-mcp";

/** The app session a native sign-in makes now: its authority, its session
 * token and the lifecycle calls that session can make. */
async function appSession(ctx: ServerIntegrationContext) {
  const { appPool, app, native, config, request, authCookies, appCookies } =
    ctx;
  const start = await request(app, config.appOrigin + "/login", appCookies);
  const authorized = await request(
    native.handler,
    start.headers.get("Location")!,
    authCookies,
  );
  assert.equal(
    (await request(app, authorized.headers.get("Location")!, appCookies))
      .status,
    303,
  );
  const authority = (
    await appPool.query(
      "select subject,sid,binding,incarnation,generation from milton_app.session order by created_at desc limit 1",
    )
  ).rows[0];
  const user = { ...authority, id: authority.subject };
  const token = appCookies.get("__Host-milton-session")!;
  return { user, token, deletions: ctx.lifecycleFor(user, token) };
}

/** A new verified person, signed in to native and the app, with an account. */
export async function freshAccount(
  ctx: ServerIntegrationContext,
  email: string,
) {
  const { owner, native, config, request, authCookies, appCookies, mail } = ctx;
  await owner.query(
    'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
  );
  authCookies.clear();
  appCookies.clear();
  const password = "Fictional deletion race password";
  await request(native.handler, ISSUER + "/sign-up/email", authCookies, {
    email,
    password,
    name: "Fictional race",
  });
  await native.handler(
    new Request(mail.findLast((m) => m.kind === "verify")!.url),
  );
  assert.equal(
    (
      await request(native.handler, ISSUER + "/sign-in/email", authCookies, {
        email,
        password,
      })
    ).status,
    200,
  );
  const session = await appSession(ctx);
  const { userId } = await lookupIdentityAccount(config, {
    provider: ISSUER,
    subject: session.user.subject,
  });
  const erased = async () =>
    (
      await owner.query("select count(*)::int n from users where id=$1", [
        userId,
      ])
    ).rows[0].n === 0;
  return { ...session, userId, erased };
}

/** Until `n` lock requests are waiting. */
async function waitForLocks(
  owner: ServerIntegrationContext["owner"],
  n: number,
  what: string,
) {
  for (let waited = 0; ; waited += 20) {
    const waiting = (
      await owner.query<{ n: number }>(
        "select count(*)::int n from pg_locks where not granted",
      )
    ).rows[0]!.n;
    if (waiting >= n) return;
    assert(waited < 5000, what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open: () => open(), opened };
};

export const lifecycleAndBillingStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "disconnect-reconnect-containment",
      description:
        "app-owned persisted disconnect/reconnect retries cannot revive old bindings or remove a new grant",
      dependsOn: ["mcp-readonly-grant"],
      run: async (ctx) => {
        const {
          owner,
          authOwner,
          appPool,
          url,
          app,
          config,
          request,
          appCookies,
          rpc,
          lifecycleFor,
        } = ctx;
        const session = ctx.session!;
        const assistant = ctx.assistant!;
        const authorizeAssistant = ctx.authorizeAssistant!;
        const grant = ctx.grant!;
        const readGrant = ctx.readGrant!;
        let keyClients = 0;
        const keyCall = async (key: string) => {
          const response = await rpc(
            key,
            "tools/list",
            {},
            { "X-Forwarded-For": `198.51.100.${++keyClients}, 192.0.2.1` },
          );
          await response.body?.cancel();
          return response.status;
        };
        const appKey = async (name: string) => {
          await request(app, config.appOrigin + "/assistants", appCookies);
          const created = await request(
            app,
            config.appOrigin + "/assistants/keys",
            appCookies,
            {
              csrf: appCookies.get("__Host-milton-csrf")!,
              name,
              scope: "read_write",
              expiry: "never",
            },
            true,
          );
          assert.equal(
            created.status,
            200,
            "app creates a key from a fresh session",
          );
          return /mk_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}/.exec(
            await created.text(),
          )![0];
        };
        // A key row as it would be committed, with any binding (owner fixture only).
        const storedKey = async (
          userId: string,
          b: { subject: string; incarnation: string; generation: string },
        ) => {
          const id = randomBytes(16).toString("base64url"),
            keySecret = randomBytes(32).toString("base64url");
          await owner.query(
            "INSERT INTO connection_keys(id,user_id,issuer,subject,incarnation,generation,secret_hash,name,scope) VALUES($1,$2,$3,$4,$5,$6,$7,'Fictional fixture','read')",
            [
              id,
              userId,
              ISSUER,
              b.subject,
              b.incarnation,
              b.generation,
              createHash("sha256").update(keySecret).digest("hex"),
            ],
          );
          return `mk_${id}_${keySecret}`;
        };
        const keyRevoked = async (key: string) =>
          (
            await owner.query(
              "SELECT revoked_at IS NOT NULL AS revoked FROM connection_keys WHERE id=$1",
              [key.slice(3, 25)],
            )
          ).rows[0].revoked as boolean;
        const personAccount = await lookupIdentityAccount(config, {
          provider: ISSUER,
          subject: session.user.id,
        });
        const racedKeys: string[] = [];
        const beforeRecoveryKey = await appKey("Fictional nightly job");
        assert.equal(await keyCall(beforeRecoveryKey), 200);
        // An unrelated account, with its own native subject and key.
        const unrelated = (
          await authOwner.query<{
            id: string;
            incarnation: string;
            generation: string;
          }>(
            `INSERT INTO milton_auth."user"(id,name,email,"emailVerified") VALUES('fictional-unrelated-subject','Fictional','unrelated@example.com',true) RETURNING id,"miltonIdentityIncarnation" incarnation,"miltonSecurityGeneration" generation`,
          )
        ).rows[0]!;
        const unrelatedUser = "m_00000000-0000-4000-8000-0000000000c1";
        await owner.query("INSERT INTO users(id) VALUES($1)", [unrelatedUser]);
        await owner.query(
          "INSERT INTO identities(provider,subject,user_id) VALUES($1,$2,$3)",
          [ISSUER, unrelated.id, unrelatedUser],
        );
        const unrelatedKey = (
          await createConnectionKey(
            postgresDatabase(url("app")),
            unrelatedUser,
            {
              issuer: ISSUER,
              subject: unrelated.id,
              incarnation: unrelated.incarnation,
              generation: unrelated.generation,
            },
            { name: "Fictional unrelated", scope: "read", expiry: null },
          )
        ).key;
        assert.equal(await keyCall(unrelatedKey), 200);
        let row = (
          await appPool.query(
            "SELECT subject,sid,binding,incarnation,generation FROM milton_app.session ORDER BY created_at DESC LIMIT 1",
          )
        ).rows[0];
        assert(row);
        assert(await appActive(config, row));
        let user = { ...row, id: row.subject };
        let token = appCookies.get("__Host-milton-session")!;
        const disconnect = crypto.randomUUID();
        const disconnects = lifecycleFor(user, token);
        assert.equal(
          (
            await disconnects.run(
              "disconnect",
              disconnect,
              (await connections(config, user)).items.find(
                (c) => c.client_id === assistant.client_id,
              )?.reference,
            )
          ).operation.progress,
          "complete",
        );
        assert.equal((await rpc(grant.access_token, "tools/list")).status, 401);
        assert.equal(
          (await rpc(readGrant.access_token, "tools/list")).status,
          401,
        );
        const reconnect = await authorizeAssistant(
          "openid offline_access milton:read",
        );
        assert(reconnect.refresh_token);
        assert.equal(
          (await disconnects.run("disconnect", disconnect)).operation.progress,
          "complete",
        );
        assert.equal(
          (await rpc(reconnect.access_token, "tools/list")).status,
          200,
        );
        assert.equal((await rpc(grant.access_token, "tools/list")).status, 401);
        ctx.keyCall = keyCall;
        ctx.appKey = appKey;
        ctx.storedKey = storedKey;
        ctx.keyRevoked = keyRevoked;
        ctx.personAccount = personAccount;
        ctx.racedKeys = racedKeys;
        ctx.beforeRecoveryKey = beforeRecoveryKey;
        ctx.unrelatedKey = unrelatedKey;
        ctx.row = row;
        ctx.user = user;
        ctx.token = token;
        ctx.reconnect = reconnect;
      },
    },
    {
      name: "logout-recovery-fence",
      description:
        "actual offline refresh survives browser logout (Switch account reaches native sign-in); native recovery fences access and refresh",
      dependsOn: ["disconnect-reconnect-containment"],
      run: async (ctx) => {
        const {
          app,
          native,
          config,
          request,
          authCookies,
          appCookies,
          rpc,
          mail,
        } = ctx;
        const row = ctx.row!;
        const assistantClient = ctx.assistantClient!;
        const reconnect = ctx.reconnect!;
        const keyCall = ctx.keyCall!;
        const beforeRecoveryKey = ctx.beforeRecoveryKey!;
        const unrelatedKey = ctx.unrelatedKey!;
        // Ordinary native logout must leave offline assistants independent of sid.
        // "Switch account" is that logout carrying native's echoed fixed state.
        await request(app, config.appOrigin + "/tps-report", appCookies);
        const logout = await request(
          app,
          config.appOrigin + "/logout",
          appCookies,
          { csrf: appCookies.get("__Host-milton-csrf")!, next: "login" },
          true,
        );
        assert.equal(logout.status, 200);
        const logoutUrl = /content="0;url=([^"]+)"/
          .exec(await logout.text())?.[1]
          ?.replaceAll("&amp;", "&");
        assert(logoutUrl);
        assert.equal(
          new URL(logoutUrl).searchParams.get("post_logout_redirect_uri"),
          config.appOrigin + "/auth/logged-out",
        );
        const confirmation = await request(
          native.handler,
          logoutUrl,
          authCookies,
        );
        assert.equal(confirmation.status, 200);
        const completed = await request(
          native.handler,
          ISSUER + "/oauth2/end-session/confirm",
          authCookies,
          { action: "confirm" },
          true,
        );
        assert.equal(completed.status, 302);
        assert.equal(
          completed.headers.get("Location"),
          config.appOrigin + "/auth/logged-out?state=switch-account",
        );
        assert.equal(await appActive(config, row), false);
        assert.equal(
          (await request(app, config.appOrigin + "/tps-report", appCookies))
            .status,
          403,
        );
        const switched = await request(
          app,
          completed.headers.get("Location")!,
          appCookies,
        );
        assert.equal(switched.status, 303);
        assert.equal(
          switched.headers.get("Location"),
          config.appOrigin + "/login?fresh=1",
        );
        const chooser = await request(
          app,
          switched.headers.get("Location")!,
          appCookies,
        );
        assert.equal(chooser.status, 303);
        const chooserAuthorize = new URL(chooser.headers.get("Location")!);
        assert.equal(chooserAuthorize.searchParams.get("prompt"), "login");
        const chooserPage = await request(
          native.handler,
          chooserAuthorize.href,
          authCookies,
        );
        assert.equal(
          new URL(chooserPage.headers.get("Location")!, ISSUER).pathname,
          "/login",
          "switch account reaches the native sign-in page",
        );
        const refreshed = await oidc.refreshTokenGrant(
          assistantClient,
          reconnect.refresh_token!,
          { resource: config.resource },
        );
        assert.equal(
          (await rpc(refreshed.access_token, "tools/list")).status,
          200,
        );
        await request(
          native.handler,
          ISSUER + "/request-password-reset",
          authCookies,
          { email: "person@example.com" },
        );
        const reset = mail.findLast((m) => m.kind === "reset");
        assert(reset);
        const recovery = decodeURIComponent(
          new URL(reset.url).pathname.split("/").at(-1)!,
        );
        assert(recovery);
        const nextPassword = "A new fictional forest password 974";
        assert.equal(
          (
            await request(
              native.handler,
              ISSUER + "/reset-password",
              authCookies,
              {
                token: recovery,
                newPassword: nextPassword,
              },
            )
          ).status,
          200,
        );
        assert.equal(
          (await rpc(refreshed.access_token, "tools/list")).status,
          401,
        );
        await assert.rejects(
          oidc.refreshTokenGrant(assistantClient, refreshed.refresh_token!, {
            resource: config.resource,
          }),
        );
        // Recovery fences connection keys too, and only this account's.
        assert.equal(await keyCall(beforeRecoveryKey), 401);
        assert.equal(await keyCall(unrelatedKey), 200);
        ctx.nextPassword = nextPassword;
      },
    },
    {
      name: "connection-keys-native-authority",
      description:
        "connection keys follow native authority: recovery, a generation change, a creation race and a begun deletion each refuse; dead keys retire; an unrelated account's key keeps working",
      dependsOn: ["logout-recovery-fence"],
      run: async (ctx) => {
        const {
          owner,
          authOwner,
          appPool,
          url,
          app,
          native,
          config,
          request,
          authCookies,
          appCookies,
          stripe,
          lifecycleFor,
        } = ctx;
        const session = ctx.session!;
        const nextPassword = ctx.nextPassword!;
        const personAccount = ctx.personAccount!;
        const racedKeys = ctx.racedKeys!;
        const beforeRecoveryKey = ctx.beforeRecoveryKey!;
        const unrelatedKey = ctx.unrelatedKey!;
        const keyCall = ctx.keyCall!;
        const appKey = ctx.appKey!;
        const storedKey = ctx.storedKey!;
        const keyRevoked = ctx.keyRevoked!;
        let row = ctx.row!;
        let user = ctx.user!;
        let token = ctx.token!;
        assert.equal(
          (
            await request(
              native.handler,
              ISSUER + "/sign-in/email",
              authCookies,
              {
                email: "person@example.com",
                password: nextPassword,
              },
            )
          ).status,
          200,
        );
        // Owner fixture ages only the original native session; the new app cookie
        // must not turn this old SSO proof into a fresh destructive-action proof.
        await authOwner.query(
          `UPDATE milton_auth.session SET "createdAt"=now()-interval '10 minutes' WHERE "userId"=$1`,
          [session.user.id],
        );
        const newLogin = await request(
          app,
          config.appOrigin + "/login",
          appCookies,
        );
        assert.equal(newLogin.status, 303);
        const newAuthorization = await request(
          native.handler,
          newLogin.headers.get("Location")!,
          authCookies,
        );
        const newCallback = newAuthorization.headers.get("Location");
        assert(newCallback);
        assert.equal((await request(app, newCallback, appCookies)).status, 303);
        row = (
          await appPool.query(
            "SELECT subject,sid,binding,incarnation,generation FROM milton_app.session ORDER BY created_at DESC LIMIT 1",
          )
        ).rows[0];
        assert(row);
        user = { ...row, id: row.subject };
        token = appCookies.get("__Host-milton-session")!;
        const firstDeletePage = await request(
          app,
          config.appOrigin + "/account/delete",
          appCookies,
        );
        assert.equal(firstDeletePage.status, 200);
        const firstDeleteHtml = await firstDeletePage.text();
        assert(
          firstDeleteHtml.includes(
            'href="/login?fresh=1&amp;next=/account/delete"',
          ),
          "stale delete page asks for a fresh sign-in up front",
        );
        assert(
          !firstDeleteHtml.includes('name="operation"'),
          "stale delete page hides the confirmation form",
        );
        const deleteForm = (operation: string) => ({
          csrf: appCookies.get("__Host-milton-csrf")!,
          operation,
          confirm: "delete my account",
        });
        assert.equal(
          (
            await request(
              app,
              config.appOrigin + "/account/delete",
              appCookies,
              deleteForm(randomUUID()),
              true,
            )
          ).status,
          403,
          "new local cookie cannot freshen old native SSO",
        );
        assert.equal(
          (
            await appPool.query(
              "SELECT count(*)::int n FROM milton_app.lifecycle WHERE kind='delete'",
            )
          ).rows[0].n,
          0,
        );
        {
          // A security-generation change (as the native credential/method triggers
          // make it) stops a key; a key created racing it is refused at creation, and
          // one whose insert committed after the change never authenticates.
          const snapshot = {
            issuer: ISSUER,
            subject: row.subject,
            incarnation: row.incarnation,
            generation: row.generation,
          };
          const appDb = postgresDatabase(url("app"));
          const current = await createConnectionKey(
            appDb,
            personAccount.userId,
            snapshot,
            { name: "Fictional current", scope: "read", expiry: 30 },
          );
          assert.equal(await keyCall(current.key), 200);
          await authOwner.query(
            `UPDATE milton_auth."user" SET "miltonSecurityGeneration"=milton_credential.next_fence() WHERE id=$1`,
            [row.subject],
          );
          assert.equal(await keyCall(current.key), 401);
          await assert.rejects(
            createConnectionKey(appDb, personAccount.userId, snapshot, {
              name: "Fictional racing",
              scope: "read",
              expiry: 30,
            }),
            (e) => e instanceof StoreError && e.code === "session_required",
          );
          const committedLate = await storedKey(personAccount.userId, snapshot);
          assert.equal(await keyCall(committedLate), 401);
          assert.equal(await keyCall(unrelatedKey), 200);
          racedKeys.push(current.key, committedLate);
        }
        assert.equal(
          (
            await request(
              native.handler,
              ISSUER + "/sign-in/email",
              authCookies,
              {
                email: "person@example.com",
                password: nextPassword,
              },
            )
          ).status,
          200,
        );
        const freshLogin = await request(
          app,
          config.appOrigin + "/login",
          appCookies,
        );
        const freshAuthorization = await request(
          native.handler,
          freshLogin.headers.get("Location")!,
          authCookies,
        );
        assert.equal(
          (
            await request(
              app,
              freshAuthorization.headers.get("Location")!,
              appCookies,
            )
          ).status,
          303,
        );
        row = (
          await appPool.query(
            "SELECT subject,sid,binding,incarnation,generation FROM milton_app.session ORDER BY created_at DESC LIMIT 1",
          )
        ).rows[0];
        assert(row);
        token = appCookies.get("__Host-milton-session")!;
        // A fresh session after the changes creates a working key; doing so retires
        // the keys bound to earlier generations, which can never work again.
        const deletionKey = await appKey("Fictional after recovery");
        assert.equal(await keyCall(deletionKey), 200);
        for (const dead of [beforeRecoveryKey, ...racedKeys])
          assert.equal(await keyRevoked(dead), true, "dead key retired");
        assert.equal(await keyRevoked(unrelatedKey), false);
        const deletePage = await request(
          app,
          config.appOrigin + "/account/delete",
          appCookies,
        );
        assert.equal(deletePage.status, 200);
        const operation = /name="operation" value="([^"]+)"/.exec(
          await deletePage.text(),
        )?.[1];
        assert(operation);
        assert.equal(
          (
            await request(
              app,
              config.appOrigin + "/account/delete",
              appCookies,
              { ...deleteForm(operation), confirm: "wrong confirmation" },
              true,
            )
          ).status,
          400,
        );
        stripe.deleteDown = true;
        const failedDeletion = await request(
          app,
          config.appOrigin + "/account/delete",
          appCookies,
          deleteForm(operation),
          true,
        );
        assert.equal(failedDeletion.status, 503);
        await failedDeletion.body?.cancel();
        const deletions = lifecycleFor(user, token);
        const [deletion] = await deletions.pending("delete");
        assert(deletion);
        const retry = await request(
          app,
          config.appOrigin + "/account/delete",
          appCookies,
        );
        assert.equal(retry.status, 503);
        assert((await retry.text()).includes(operation));
        assert.equal(
          (
            await owner.query("SELECT count(*)::int n FROM users WHERE id=$1", [
              deletion.user_id,
            ])
          ).rows[0].n,
          1,
          "Stripe failure preserves writing account",
        );
        // Deletion has begun natively; the writing account is still active, yet
        // the key is refused, as is a key bound to the post-deletion snapshot.
        assert.equal(
          (
            await owner.query("SELECT status FROM users WHERE id=$1", [
              deletion.user_id,
            ])
          ).rows[0].status,
          "active",
        );
        assert.equal(await keyCall(deletionKey), 401);
        const afterBegin = (
          await authOwner.query<{ incarnation: string; generation: string }>(
            `SELECT "miltonIdentityIncarnation" incarnation,"miltonSecurityGeneration" generation FROM milton_auth."user" WHERE id=$1 AND "emailVerified"`,
            [row.subject],
          )
        ).rows[0]!;
        assert.equal(
          await keyCall(
            await storedKey(deletion.user_id, {
              subject: row.subject,
              ...afterBegin,
            }),
          ),
          401,
          "pending deletion refuses even an exactly current snapshot",
        );
        assert.equal(await keyCall(unrelatedKey), 200);
        ctx.row = row;
        ctx.user = user;
        ctx.token = token;
        ctx.deleteForm = deleteForm;
        ctx.operation = operation;
        ctx.deletions = deletions;
        ctx.deletion = deletion;
        ctx.deletionKey = deletionKey;
      },
    },
    {
      name: "stripe-delete-retry-cleanup",
      description:
        "Stripe-first failure/retry preserves writing, then actual native refusal/cleanup keeps the original operation",
      dependsOn: ["connection-keys-native-authority"],
      run: async (ctx) => {
        const { owner, appPool, app, config, request, appCookies, stripe } =
          ctx;
        const row = ctx.row!;
        const deleteForm = ctx.deleteForm!;
        const operation = ctx.operation!;
        const deletions = ctx.deletions!;
        const deletion = ctx.deletion!;
        const usageUser = ctx.usageUser!;
        assert.equal(
          (
            await appPool.query(
              "SELECT progress FROM milton_app.lifecycle WHERE operation_id=$1",
              [deletion.operation_id],
            )
          ).rows[0].progress,
          "refused",
        );
        stripe.deleteDown = false;
        // The account used voice (voice-api-real-roles), so the person's
        // request ends Stripe and stops (202), for milton-finish to purge.
        const started = await request(
          app,
          config.appOrigin + "/account/delete",
          appCookies,
          deleteForm(operation),
          true,
        );
        assert.equal(started.status, 202);
        assert(
          (await started.text()).includes(
            "Milton finishes it on its own within about half an hour",
          ),
        );
        const progress = async () =>
          (
            await appPool.query(
              "SELECT progress FROM milton_app.lifecycle WHERE operation_id=$1",
              [deletion.operation_id],
            )
          ).rows[0].progress;
        assert.equal(await progress(), "stripe-ended");
        // milton-finish's step for it: with no purge configured it fails
        // closed, erasing nothing.
        const [stalled] = (
          await appPool.query<{ operation_id: string; requester_hash: string }>(
            "SELECT operation_id,requester_hash FROM milton_app.lifecycle WHERE operation_id=$1",
            [deletion.operation_id],
          )
        ).rows;
        const finish = (voicePurge?: VoicePurgeConfig) =>
          advanceOperation(
            config,
            stalled!,
            undefined,
            finishPurge(voicePurge, Date.now() + RUN_DEADLINE_MS),
          );
        await assert.rejects(finish());
        assert.equal(
          await progress(),
          "stripe-ended",
          "a required purge that is not configured erases nothing",
        );
        // A stand-in worker; the voice-deletion-purge stage runs the real one.
        const phases: string[] = [];
        const finished = await finish({
          url: "http://127.0.0.1:9",
          secret: "fictional-voice-purge-secret-0123456789",
          fetch: async (_input, init) => {
            phases.push(
              (JSON.parse(String(init.body)) as { phase: string }).phase,
            );
            return Response.json({ finished: true });
          },
        });
        assert.equal(finished.progress, "complete");
        assert.deepEqual(phases, ["pre-erase", "post-erase"]);
        assert.equal(await appActive(config, row), false);
        assert.equal(
          (
            await owner.query(
              'SELECT count(*)::int n FROM milton_auth."user" WHERE id=$1',
              [row.subject],
            )
          ).rows[0].n,
          0,
        );
        assert.equal(
          (
            await appPool.query(
              "SELECT progress FROM milton_app.lifecycle WHERE operation_id=$1",
              [deletion.operation_id],
            )
          ).rows[0].progress,
          "complete",
        );
        assert.equal(
          (await deletions.run("delete", deletion.operation_id)).operation
            .progress,
          "complete",
        );
        assert(stripe.deleted);
        assert.equal(
          (
            await owner.query(
              "SELECT count(*)::int n FROM usage_calls WHERE user_id=$1",
              [usageUser],
            )
          ).rows[0].n,
          0,
          "account erasure deletes its usage rows",
        );
      },
    },
    {
      name: "delete-recreate-trial-eligibility",
      description:
        "auth deletion/recreation keeps trial eligibility and replay cannot target the replacement account",
      dependsOn: ["stripe-delete-retry-cleanup"],
      run: async (ctx) => {
        const {
          owner,
          authPool,
          appPool,
          app,
          native,
          config,
          request,
          authCookies,
          appCookies,
          mail,
          stripe,
          password,
        } = ctx;
        const row = ctx.row!;
        const deletions = ctx.deletions!;
        const deletion = ctx.deletion!;
        await owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        assert.equal(
          (
            await request(
              native.handler,
              ISSUER + "/sign-up/email",
              authCookies,
              {
                name: "Fictional replacement",
                email: "person@example.com",
                password,
              },
            )
          ).status,
          200,
        );
        const newMail = mail.findLast((m) => m.kind === "verify");
        assert(newMail);
        assert.equal(
          (await native.handler(new Request(newMail.url))).status,
          302,
        );
        assert.equal(
          (
            await request(
              native.handler,
              ISSUER + "/sign-in/email",
              authCookies,
              {
                email: "person@example.com",
                password,
              },
            )
          ).status,
          200,
        );
        const replacement = (await (
          await request(native.handler, ISSUER + "/get-session", authCookies)
        ).json()) as { user: { id: string } };
        assert.notEqual(replacement.user.id, row.subject);
        const replacementLogin = await request(
          app,
          config.appOrigin + "/login",
          appCookies,
        );
        const replacementAuth = await request(
          native.handler,
          replacementLogin.headers.get("Location")!,
          authCookies,
        );
        assert.equal(
          (
            await request(
              app,
              replacementAuth.headers.get("Location")!,
              appCookies,
            )
          ).status,
          303,
        );
        const replacementAccount = await lookupIdentityAccount(config, {
          provider: ISSUER,
          subject: replacement.user.id,
        });
        assert.notEqual(replacementAccount.userId, deletion.user_id);
        assert.equal(
          (
            await appPool.query(
              "SELECT subscription_status FROM trial_accounts WHERE user_id=$1",
              [replacementAccount.userId],
            )
          ).rows[0].subscription_status,
          "canceled",
        );
        assert.equal(stripe.customers, 1);
        assert.equal(stripe.subscriptions, 1);
        assert.equal(
          (await deletions.run("delete", deletion.operation_id)).operation
            .progress,
          "complete",
        );
        assert.equal(
          (
            await authPool.query(
              'SELECT count(*)::int n FROM milton_auth."user" WHERE id=$1',
              [replacement.user.id],
            )
          ).rows[0].n,
          1,
        );
      },
    },
    {
      name: "unlink-eligibility-preservation",
      description:
        "lost native link notification -> unlink -> delete -> changed-email recreation preserves trial eligibility; callback uncertainty is safe and native-only unlink admits nobody",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const {
          owner,
          authPool,
          appPool,
          app,
          native,
          config,
          request,
          authCookies,
          appCookies,
          mail,
          stripe,
          lifecycleFor,
        } = ctx;
        {
          const clearRates = () =>
            owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
          const freshEmail = "unlink-preserve@example.com";
          const identity = "fictional-unlink-stable-google";
          const freshPassword = "Fictional unlink preservation password";
          authCookies.clear();
          appCookies.clear();
          const signIn = async (address = freshEmail) => {
            assert.equal(
              (
                await request(
                  native.handler,
                  ISSUER + "/sign-in/email",
                  authCookies,
                  { email: address, password: freshPassword },
                )
              ).status,
              200,
            );
          };
          const appLogin = async () => {
            const start = await request(
              app,
              config.appOrigin + "/login",
              appCookies,
            );
            const authorized = await request(
              native.handler,
              start.headers.get("Location")!,
              authCookies,
            );
            assert.equal(
              (
                await request(
                  app,
                  authorized.headers.get("Location")!,
                  appCookies,
                )
              ).status,
              303,
            );
          };
          await clearRates();
          await request(
            native.handler,
            ISSUER + "/sign-up/email",
            authCookies,
            {
              email: freshEmail,
              password: freshPassword,
              name: "Fictional unlink",
            },
          );
          await native.handler(
            new Request(mail.findLast((m) => m.kind === "verify")!.url),
          );
          await signIn();
          await appLogin();
          const original = (
            await appPool.query(
              "select subject from milton_app.session order by created_at desc limit 1",
            )
          ).rows[0].subject;
          const originalAccount = await lookupIdentityAccount(config, {
            provider: ISSUER,
            subject: original,
          });
          const trialBefore = stripe.subscriptions;
          const nativeContext = await native.provider.$context;
          const google = nativeContext.socialProviders.find(
            (p) => p.id === "google",
          )!;
          google.validateAuthorizationCode = async () => ({
            accessToken: "fictional-only",
            scopes: ["openid", "email", "profile"],
          });
          let socialEmail = freshEmail;
          google.getUserInfo = async () => ({
            user: {
              email: socialEmail,
              emailVerified: true,
              name: "Fictional social",
            },
            data: { sub: identity, email: socialEmail, email_verified: true },
          });
          const social = async (link: boolean) => {
            const start = await request(
              native.handler,
              ISSUER + (link ? "/link-social" : "/sign-in/social"),
              authCookies,
              { provider: "google", callbackURL: AUTH_ORIGIN + "/security" },
            );
            assert.equal(start.status, 200);
            const state = new URL(
              ((await start.json()) as { url: string }).url,
            ).searchParams.get("state");
            return request(
              native.handler,
              ISSUER +
                "/callback/google?code=fictional-code&state=" +
                encodeURIComponent(state!),
              authCookies,
            );
          };
          ctx.dropLinkNotification = true;
          assert.equal((await social(true)).status, 503);
          ctx.dropLinkNotification = false;
          const linked = (
            await authPool.query(
              `select id from milton_auth.account where "userId"=$1 and "providerId"='google'`,
              [original],
            )
          ).rows[0];
          assert(linked, "link committed despite lost notification");
          await owner.query(
            "update trial_accounts set subscription_status='canceled' where user_id=$1",
            [originalAccount.userId],
          );
          const eligibilityCount = async () =>
            (
              await appPool.query(
                "select count(*)::int n from milton_app.account_fingerprint where user_id=$1",
                [originalAccount.userId],
              )
            ).rows[0].n;
          const beforePreservation = await eligibilityCount();
          ctx.preservationFailure = "before";
          assert.equal(
            (
              await request(
                native.handler,
                ISSUER + "/unlink-account",
                authCookies,
                {
                  accountId: linked.id,
                },
              )
            ).status,
            503,
          );
          assert.equal(await eligibilityCount(), beforePreservation);
          ctx.preservationFailure = "after";
          assert.equal(
            (
              await request(
                native.handler,
                ISSUER + "/unlink-account",
                authCookies,
                {
                  accountId: linked.id,
                },
              )
            ).status,
            503,
          );
          const afterPreservation = await eligibilityCount();
          assert(
            afterPreservation > beforePreservation,
            "callback committed eligibility before response was lost",
          );
          assert.equal(
            (
              await authPool.query(
                "select count(*)::int n from milton_auth.account where id=$1",
                [linked.id],
              )
            ).rows[0].n,
            1,
          );
          ctx.preservationFailure = "none";
          assert.equal(
            (
              await request(
                native.handler,
                ISSUER + "/unlink-account",
                authCookies,
                {
                  accountId: linked.id,
                },
              )
            ).status,
            200,
            "expired billing cannot prevent security removal",
          );
          assert.equal(
            await eligibilityCount(),
            afterPreservation,
            "retry is idempotent",
          );
          await clearRates();
          await signIn();
          await appLogin();
          const authority = (
            await appPool.query(
              "select subject,sid,binding,incarnation,generation from milton_app.session order by created_at desc limit 1",
            )
          ).rows[0];
          assert.equal(
            (
              await lifecycleFor(
                { ...authority, id: authority.subject },
                appCookies.get("__Host-milton-session")!,
              ).run("delete", randomUUID())
            ).operation.progress,
            "complete",
          );
          authCookies.clear();
          appCookies.clear();
          socialEmail = "unlink-changed@example.com";
          await clearRates();
          assert.equal((await social(false)).status, 302);
          await appLogin();
          const recreated = (
            await appPool.query(
              "select subject from milton_app.session order by created_at desc limit 1",
            )
          ).rows[0].subject;
          assert.notEqual(recreated, original);
          const recreatedAccount = await lookupIdentityAccount(config, {
            provider: ISSUER,
            subject: recreated,
          });
          assert.notEqual(
            recreatedAccount.userId,
            originalAccount.userId,
            "provider eligibility never merges writing",
          );
          assert.equal(
            (
              await appPool.query(
                "select subscription_status from trial_accounts where user_id=$1",
                [recreatedAccount.userId],
              )
            ).rows[0].subscription_status,
            "canceled",
            "removed stable identity must survive lost link notification and changed email",
          );
          assert.equal(stripe.subscriptions, trialBefore, "no second trial");
          // Unadmitted native-only subject: callback uncertainty cannot create writing or a trial.
          await clearRates();
          authCookies.clear();
          appCookies.clear();
          const nativeOnly = "unlink-native-only@example.com";
          await request(
            native.handler,
            ISSUER + "/sign-up/email",
            authCookies,
            {
              email: nativeOnly,
              password: freshPassword,
              name: "Fictional native only",
            },
          );
          await native.handler(
            new Request(mail.findLast((m) => m.kind === "verify")!.url),
          );
          await signIn(nativeOnly);
          socialEmail = nativeOnly;
          google.getUserInfo = async () => ({
            user: {
              email: socialEmail,
              emailVerified: true,
              name: "Fictional only",
            },
            data: {
              sub: "fictional-native-only-google",
              email: socialEmail,
              email_verified: true,
            },
          });
          ctx.dropLinkNotification = true;
          assert.equal((await social(true)).status, 503);
          ctx.dropLinkNotification = false;
          const only = (
            await authPool.query(
              `select u.id,a.id as account from milton_auth."user" u join milton_auth.account a on a."userId"=u.id where u.email=$1 and a."providerId"='google'`,
              [nativeOnly],
            )
          ).rows[0];
          const counts = async () =>
            JSON.stringify(
              (
                await owner.query(
                  "select (select count(*) from users) as users,(select count(*) from trial_accounts) as trials,(select count(*) from milton_app.trial_fingerprint) as fingerprints",
                )
              ).rows,
            );
          const unchanged = await counts();
          for (const failure of ["before", "after"] as const) {
            ctx.preservationFailure = failure;
            assert.equal(
              (
                await request(
                  native.handler,
                  ISSUER + "/unlink-account",
                  authCookies,
                  { accountId: only.account },
                )
              ).status,
              503,
            );
            assert.equal(
              (
                await authPool.query(
                  "select count(*)::int n from milton_auth.account where id=$1",
                  [only.account],
                )
              ).rows[0].n,
              1,
            );
            assert.equal(await counts(), unchanged);
          }
          ctx.preservationFailure = "none";
          assert.equal(
            (
              await request(
                native.handler,
                ISSUER + "/unlink-account",
                authCookies,
                {
                  accountId: only.account,
                },
              )
            ).status,
            200,
          );
          assert.equal(await counts(), unchanged);
          assert(ctx.preservationCalls >= 4);
          // One cached ID token served every admission and preservation call.
          assert.equal(ctx.identityCalls, 1);
        }
      },
    },
    {
      name: "deletion-during-enrolment-checkout",
      description:
        "a deletion that begins while an enrolment holds the account's billing row waits for it and deletes the customer it linked; an enrolment or checkout whose link comes after it begins links nothing, deletes its new customer and answers 409",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const {
          owner,
          url,
          app,
          native,
          config,
          request,
          authCookies,
          appCookies,
          stripe,
          lifecycleFor,
        } = ctx;
        {
          const signedUp = async (email: string) => {
            const { userId, user, token, erased } = await freshAccount(
              ctx,
              email,
            );
            // Waiting for its trial, as the subscription backfill finds an account.
            await owner.query(
              "update trial_accounts set stripe_customer_id=null,stripe_subscription_id=null,subscription_status=null where user_id=$1",
              [userId],
            );
            return { userId, deletions: lifecycleFor(user, token), erased };
          };
          const lockWaiters = (n: number, what: string) =>
            waitForLocks(owner, n, what);
          // The Stripe stub for these cases: each call is recorded, and a customer or
          // subscription create awaits its hook before it answers.
          const billing = config.billing!;
          const shared = billing.fetch;
          const calls: string[] = [];
          const hooks = {
            customer: async () => {},
            subscription: async () => {},
          };
          const stub: typeof shared = async (input, init) => {
            const path = new URL(input).pathname;
            calls.push(`${init.method} ${path}`);
            if (path === "/v1/customers" && init.method === "POST") {
              await hooks.customer();
              return Response.json({ id: "cus_race" });
            }
            if (path === "/v1/subscriptions" && init.method === "GET")
              return Response.json({ data: [] });
            if (path === "/v1/checkout/sessions" && init.method === "POST")
              return Response.json({
                id: "cs_test_race",
                url: "https://checkout.stripe.com/c/pay/cs_test_race",
              });
            if (path === "/v1/checkout/sessions/cs_test_race/expire")
              return Response.json({ id: "cs_test_race", status: "expired" });
            if (path === "/v1/subscriptions" && init.method === "POST") {
              await hooks.subscription();
              const now = Math.floor(Date.now() / 1000);
              return Response.json({
                id: "sub_race",
                status: "trialing",
                created: now,
                trial_end: now + 30 * 86400,
                items: {
                  data: [
                    {
                      current_period_start: now,
                      current_period_end: now + 30 * 86400,
                    },
                  ],
                },
              });
            }
            if (path === "/v1/customers/cus_race" && init.method === "DELETE")
              return Response.json({ id: "cus_race", deleted: true });
            throw new Error("unexpected_fictional_stripe_request");
          };
          // The enrolment has linked its customer and is starting the trial,
          // uncommitted, when the deletion reads the customer.
          const raceEmail = "deletion-race@example.com";
          const {
            userId: raceUser,
            deletions,
            erased,
          } = await signedUp(raceEmail);
          const subscribing = gate();
          const release = gate();
          hooks.subscription = async () => {
            subscribing.open();
            await release.opened;
          };
          calls.length = 0;
          billing.fetch = stub;
          try {
            const enrolment = ensureSubscription(
              config,
              raceUser,
              raceEmail,
            ).then(
              () => true,
              () => false,
            );
            await subscribing.opened;
            const id = randomUUID();
            const deletion = deletions.run("delete", id);
            // The deletion reaches a row the enrolment holds, then the trial starts.
            await lockWaiters(1, "the deletion waits on a row lock");
            release.open();
            const enrolled = await enrolment;
            const first = await deletion;
            // A failed deletion gets the retry its page offers.
            const { operation } = first.failed
              ? await deletions.run("delete", id)
              : first;
            assert.equal(operation.progress, "complete");
            assert.deepEqual(
              calls,
              [
                "POST /v1/customers",
                "GET /v1/subscriptions",
                "POST /v1/subscriptions",
                "DELETE /v1/customers/cus_race",
              ],
              "the deletion deletes the customer the enrolment linked",
            );
            // Neither side deadlocks: the deletion waits for the enrolment's row.
            assert.equal(enrolled, true, "the enrolment commits");
            assert.equal(
              first.failed,
              false,
              "the deletion finishes first time",
            );
            assert(await erased());
          } finally {
            release.open();
            hooks.subscription = async () => {};
            billing.fetch = shared;
          }
          // The enrolment is creating its customer, not yet linked, when the
          // deletion begins: its link is refused, it deletes that customer and says
          // the account is being deleted, not to try again.
          {
            const email = "enrolment-race@example.com";
            const { userId, deletions, erased } = await signedUp(email);
            const creating = gate();
            const release = gate();
            hooks.customer = async () => {
              creating.open();
              await release.opened;
            };
            calls.length = 0;
            billing.fetch = stub;
            try {
              const enrolment = ensureSubscription(config, userId, email).then(
                () => undefined,
                (error: unknown) => error,
              );
              await creating.opened;
              const deletion = deletions.run("delete", randomUUID());
              await lockWaiters(1, "the deletion waits on the enrolment's row");
              release.open();
              const refusal = (await enrolment) as
                { code?: string; status?: number } | undefined;
              assert.deepEqual(
                [refusal?.code, refusal?.status],
                ["account_deleting", 409],
                "the enrolment answers that the account is being deleted",
              );
              const { operation, failed } = await deletion;
              assert.equal(failed, false);
              assert.equal(operation.progress, "complete");
              assert.deepEqual(calls, [
                "POST /v1/customers",
                "DELETE /v1/customers/cus_race",
              ]);
              assert(await erased());
            } finally {
              release.open();
              hooks.customer = async () => {};
              billing.fetch = shared;
            }
          }
          // The same through a native sign-in: its admission is enrolling the account
          // when the deletion begins, and native refuses the sign-in as an account
          // being deleted rather than asking for a retry.
          {
            const { deletions, erased } = await signedUp(
              "signin-race@example.com",
            );
            const start = await request(
              app,
              config.appOrigin + "/login",
              appCookies,
            );
            const creating = gate();
            const release = gate();
            hooks.customer = async () => {
              creating.open();
              await release.opened;
            };
            calls.length = 0;
            billing.fetch = stub;
            try {
              const authorizing = request(
                native.handler,
                start.headers.get("Location")!,
                authCookies,
              );
              // Native sends each admission twice at once (see the harness above):
              // one holds the row while Stripe creates its customer, the other waits.
              await creating.opened;
              await lockWaiters(1, "the second admission waits on the row");
              const deletion = deletions.run("delete", randomUUID());
              await lockWaiters(2, "the deletion waits on the admission's row");
              release.open();
              const refused = await authorizing;
              const answer = await refused.text();
              assert.deepEqual(
                [refused.status, answer.includes("account_deleting")],
                [403, true],
                `native refuses the sign-in as an account being deleted: ${refused.status} ${answer.slice(0, 200)}`,
              );
              const { operation, failed } = await deletion;
              assert.equal(failed, false);
              assert.equal(operation.progress, "complete");
              // Each admission's link is refused and it deletes its own customer.
              assert.deepEqual(calls, [
                "POST /v1/customers",
                "DELETE /v1/customers/cus_race",
                "POST /v1/customers",
                "DELETE /v1/customers/cus_race",
              ]);
              assert(await erased());
            } finally {
              release.open();
              hooks.customer = async () => {};
              billing.fetch = shared;
            }
          }
          // A checkout's link waits behind a row another transaction holds while the
          // deletion begins: it reads the deletion once it has the row, so it links
          // nothing and opens no session.
          {
            const { userId, deletions, erased } = await signedUp(
              "checkout-race@example.com",
            );
            await owner.query(
              "update trial_accounts set subscription_status='canceled' where user_id=$1",
              [userId],
            );
            await request(
              app,
              config.appOrigin + "/account/delete",
              appCookies,
            );
            const holder = await owner.connect();
            calls.length = 0;
            billing.fetch = stub;
            try {
              await holder.query("begin");
              await holder.query(
                "select 1 from trial_accounts where user_id=$1 for update",
                [userId],
              );
              const checkout = request(
                app,
                config.appOrigin + "/billing/checkout",
                appCookies,
                { csrf: appCookies.get("__Host-milton-csrf")! },
                true,
              );
              await lockWaiters(1, "the checkout's link waits on the held row");
              const deletion = deletions.run("delete", randomUUID());
              await lockWaiters(2, "the deletion waits on it too");
              await holder.query("commit");
              const answer = await checkout;
              assert.equal(answer.status, 409);
              await answer.body?.cancel();
              const { operation, failed } = await deletion;
              assert.equal(failed, false);
              assert.equal(operation.progress, "complete");
              assert.deepEqual(
                calls,
                ["POST /v1/customers", "DELETE /v1/customers/cus_race"],
                "the link sees the deletion: nothing is linked and no session opens",
              );
              assert(await erased());
            } finally {
              await holder.query("rollback").catch(() => {});
              holder.release();
              billing.fetch = shared;
            }
          }
        }
      },
    },
    {
      name: "deletion-start-one-transaction",
      description:
        "a deletion whose start fails inside begin_operation, as the app's real login, leaves no lifecycle row, no native refusal and a working session, and the person's next attempt from a new session finishes",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const { owner, authOwner, config } = ctx;
        const person = await freshAccount(ctx, "start-outage@example.com");
        const generation = async () =>
          (
            await authOwner.query(
              'select "miltonSecurityGeneration" g from milton_auth."user" where id=$1',
              [person.user.id],
            )
          ).rows[0].g as string;
        const before = await generation();
        await owner.query(
          "create function milton_guard.fixture_begin_outage() returns trigger language plpgsql as $$ begin raise exception 'fictional begin_operation outage'; end $$",
        );
        await owner.query(
          "create trigger fixture_begin_outage before insert on milton_guard.security_operation for each row execute function milton_guard.fixture_begin_outage()",
        );
        let outcome: unknown;
        try {
          outcome = await person.deletions.run("delete", randomUUID()).then(
            ({ operation, failed }) => ({
              progress: operation.progress,
              failed,
            }),
            (error: { status?: number }) => error.status,
          );
        } finally {
          await owner.query(
            "drop trigger fixture_begin_outage on milton_guard.security_operation; drop function milton_guard.fixture_begin_outage()",
          );
        }
        const recorded = async () =>
          (
            await owner.query(
              "select count(*)::int n from milton_app.lifecycle where subject=$1",
              [person.user.id],
            )
          ).rows[0].n as number;
        assert.equal(await recorded(), 0, "a failed start leaves no row");
        assert.equal(outcome, 503, "a failed start answers 503");
        assert.equal(
          (
            await owner.query(
              "select count(*)::int n from milton_guard.security_operation where origin_user=$1",
              [person.user.id],
            )
          ).rows[0].n,
          0,
          "nor any native refusal",
        );
        assert.equal(await generation(), before);
        assert(await appActive(config, person.user), "the session still works");
        // The cookie is gone; a new session starts again and finishes.
        const again = await appSession(ctx);
        assert.notEqual(again.token, person.token);
        const { operation, failed } = await again.deletions.run(
          "delete",
          randomUUID(),
        );
        assert.deepEqual([operation.progress, failed], ["complete", false]);
        assert.equal(await recorded(), 1);
        assert(await person.erased());
      },
    },
    {
      name: "finish-job-stalled-operations",
      description:
        "the finish job, as the app's real login with admission's settings, leaves a new operation alone, counts a failing Stripe step and exits 0, reports one stalled past 24 hours, then finishes the deletion whose cookie is gone; a person's retry racing it deletes the Stripe customer once; a stalled disconnect finishes without touching the AI the person reconnected",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const { owner, authOwner, config, admitConfig, url, rpc, appCookies } =
          ctx;
        // Stripe for these cases: one customer per account, each delete counted;
        // `down` fails deletes, and `hold` runs inside a delete before it answers.
        const billing = config.billing!;
        const shared = billing.fetch;
        let customers = 0;
        const deletes = new Map<string, number>();
        const stripe = {
          down: false,
          hold: undefined as (() => Promise<void>) | undefined,
        };
        billing.fetch = async (input, init) => {
          const path = new URL(input).pathname;
          const customer = /^\/v1\/customers\/(cus_finish\d+)$/.exec(path)?.[1];
          if (path === "/v1/customers" && init.method === "POST")
            return Response.json({ id: `cus_finish${++customers}` });
          if (path === "/v1/subscriptions" && init.method === "GET")
            return Response.json({ data: [] });
          if (path === "/v1/subscriptions" && init.method === "POST") {
            const now = Math.floor(Date.now() / 1000);
            return Response.json({
              id: `sub_finish${customers}`,
              status: "trialing",
              created: now,
              trial_end: now + 30 * 86400,
              items: {
                data: [
                  {
                    current_period_start: now,
                    current_period_end: now + 30 * 86400,
                  },
                ],
              },
            });
          }
          if (customer && init.method === "DELETE") {
            if (stripe.down) return Response.json({}, { status: 503 });
            await stripe.hold?.();
            deletes.set(customer, (deletes.get(customer) ?? 0) + 1);
            return Response.json({ id: customer, deleted: true });
          }
          if (customer && init.method === "GET")
            return Response.json({ deleted: deletes.has(customer) });
          throw new Error("unexpected_fictional_stripe_request");
        };
        const progress = async (id: string) =>
          (
            await owner.query(
              "select progress from milton_app.lifecycle where operation_id=$1",
              [id],
            )
          ).rows[0].progress as string;
        const age = (id: string, interval: string) =>
          owner.query(
            "update milton_app.lifecycle set created_at=now()-$2::interval where operation_id=$1",
            [id, interval],
          );
        const customerOf = async (userId: string) =>
          (
            await owner.query(
              "select stripe_customer_id c from trial_accounts where user_id=$1",
              [userId],
            )
          ).rows[0].c as string;
        try {
          // A deletion whose Stripe step fails, and whose person leaves.
          const left = await freshAccount(ctx, "finish-left@example.com");
          const leftCustomer = await customerOf(left.userId);
          assert.match(leftCustomer, /^cus_finish\d+$/);
          stripe.down = true;
          const leftId = randomUUID();
          const first = await left.deletions.run("delete", leftId);
          assert.deepEqual(
            [first.failed, first.operation.progress],
            [true, "refused"],
          );
          appCookies.clear();
          assert.equal(
            (
              await owner.query(
                "select count(*)::int n from milton_app.lifecycle where progress<>'complete'",
              )
            ).rows[0].n,
            1,
            "no other operation is incomplete",
          );
          // A request may still be at work for 10 minutes.
          assert.deepEqual(await finishStalled(admitConfig), {
            found: 0,
            finished: 0,
            failed: 0,
            oldest_minutes: 0,
            stalled: 0,
          });
          await age(leftId, "11 minutes");
          // Stripe still failing: the row stays and counts as failed.
          assert.deepEqual(await finishStalled(admitConfig), {
            found: 1,
            finished: 0,
            failed: 1,
            oldest_minutes: 11,
            stalled: 0,
          });
          assert.equal(await progress(leftId), "refused");
          assert.equal(await left.erased(), false);
          // The job's own run, from its environment with no Stripe key: the
          // step fails, the run exits 0, and 25 hours old it reports the stall.
          await age(leftId, "25 hours");
          const lines: string[] = [];
          assert.equal(
            await runFinish(
              {
                NODE_ENV: "production",
                AUTH_ISSUER: ISSUER,
                DATABASE_URL: url("app"),
                AUTH_ADMISSION_SECRET: admitConfig.admissionSecret,
                MILTON_TRIAL_FINGERPRINT_KEY: admitConfig.trialFingerprintKey,
              },
              (line) => lines.push(line),
            ),
            0,
          );
          assert.deepEqual(
            lines.map((line) => JSON.parse(line)),
            [
              {
                message: "lifecycle_finish",
                found: 1,
                finished: 0,
                failed: 1,
                oldest_minutes: 1500,
              },
              { severity: "ERROR", message: "lifecycle_stalled", count: 1 },
            ],
          );
          // Stripe answers: one run ends the customer, erases the account and
          // completes, and nothing is left stalled.
          stripe.down = false;
          assert.deepEqual(await finishStalled(admitConfig), {
            found: 1,
            finished: 1,
            failed: 0,
            oldest_minutes: 1500,
            stalled: 0,
          });
          assert.equal(await progress(leftId), "complete");
          assert(await left.erased());
          assert.equal(deletes.get(leftCustomer), 1);
          assert.equal(
            (
              await authOwner.query(
                'select count(*)::int n from milton_auth."user" where id=$1',
                [left.user.id],
              )
            ).rows[0].n,
            0,
            "the native user is gone",
          );

          // A person's retry and a job run on one deletion: the first to lock
          // the row deletes the customer, the other waits and finds it done.
          const racing = await freshAccount(ctx, "finish-race@example.com");
          const racingCustomer = await customerOf(racing.userId);
          stripe.down = true;
          const raceId = randomUUID();
          assert.equal(
            (await racing.deletions.run("delete", raceId)).failed,
            true,
          );
          await age(raceId, "11 minutes");
          stripe.down = false;
          const inside = gate();
          const release = gate();
          stripe.hold = async () => {
            inside.open();
            await release.opened;
          };
          let retried, finished;
          try {
            const retry = racing.deletions.run("delete", raceId);
            const job = finishStalled(admitConfig);
            await inside.opened;
            await waitForLocks(
              owner,
              1,
              "the other side waits on the operation's row",
            );
            release.open();
            [retried, finished] = await Promise.all([retry, job]);
          } finally {
            release.open();
            stripe.hold = undefined;
          }
          assert.deepEqual(
            [retried.failed, retried.operation.progress],
            [false, "complete"],
          );
          assert.deepEqual(finished, {
            found: 1,
            finished: 1,
            failed: 0,
            oldest_minutes: 11,
            stalled: 0,
          });
          assert.equal(deletes.get(racingCustomer), 1, "one Stripe delete");
          assert(await racing.erased());

          // A disconnect whose native cleanup fails after the AI's access is
          // stopped; the person reconnects the same AI, then leaves.
          const person = await freshAccount(
            ctx,
            "finish-disconnect@example.com",
          );
          // Its own AI: an earlier deletion removed the suite's shared one.
          const { assistant, authorizeAssistant } = await registerAssistant(
            ctx,
            "Fictional finishing assistant",
          );
          const before = await authorizeAssistant(
            "openid offline_access milton:read",
          );
          assert.equal(
            (await rpc(before.access_token, "tools/list")).status,
            200,
          );
          const reference = (await connections(config, person.user)).items.find(
            (c) => c.client_id === assistant.client_id,
          )?.reference;
          assert(reference);
          await owner.query(
            "create function milton_guard.fixture_cleanup_outage() returns trigger language plpgsql as $$ begin raise exception 'fictional cleanup outage'; end $$",
          );
          await owner.query(
            "create trigger fixture_cleanup_outage before update on milton_guard.security_operation for each row execute function milton_guard.fixture_cleanup_outage()",
          );
          const disconnectId = randomUUID();
          let stalled;
          try {
            stalled = await person.deletions.run(
              "disconnect",
              disconnectId,
              reference,
            );
          } finally {
            await owner.query(
              "drop trigger fixture_cleanup_outage on milton_guard.security_operation; drop function milton_guard.fixture_cleanup_outage()",
            );
          }
          assert.deepEqual(
            [stalled.failed, stalled.operation.progress],
            [true, "refused"],
          );
          assert.equal(
            (await rpc(before.access_token, "tools/list")).status,
            401,
          );
          const after = await authorizeAssistant(
            "openid offline_access milton:read",
          );
          assert.equal(
            (await rpc(after.access_token, "tools/list")).status,
            200,
          );
          appCookies.clear();
          await age(disconnectId, "11 minutes");
          assert.deepEqual(await finishStalled(admitConfig), {
            found: 1,
            finished: 1,
            failed: 0,
            oldest_minutes: 11,
            stalled: 0,
          });
          assert.equal(await progress(disconnectId), "complete");
          assert.equal(
            (
              await authOwner.query(
                'select count(*)::int n from milton_auth."oauthAccessToken" where "referenceId"=$1',
                [reference],
              )
            ).rows[0].n,
            0,
            "the stopped approval's tokens are cleaned",
          );
          assert.equal(
            (await rpc(after.access_token, "tools/list")).status,
            200,
            "the reconnected AI keeps working",
          );
          assert.equal(
            (await rpc(before.access_token, "tools/list")).status,
            401,
          );
        } finally {
          stripe.down = false;
          billing.fetch = shared;
        }
      },
    },
  ];
