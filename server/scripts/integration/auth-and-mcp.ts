import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as oidc from "openid-client";
import { AUTH_ORIGIN, ISSUER } from "../../../apps/auth/src/config";
import { withNext } from "../../src/mcp-outcomes";
import { database, lockActiveAccount } from "../../src/store";
import {
  backgroundSettled,
  postgresDatabase,
  type StoreDatabase,
  type StoreSession,
} from "../../src/store/database";
import { REPLAYED } from "../../src/store/save";
import { recordToolUsage, USAGE_RETRY_MS } from "../../src/store/usage";
import {
  lookupFixtureAssistant,
  storeForCurrentRequest,
} from "../../test/store-fixtures";
import type { ServerIntegrationContext } from "./context";
import type { IntegrationStage } from "../../../scripts/integration-runner.mts";

/** A newly registered AI client, and its authorization of the signed-in
 * person (consenting when asked) for `scope`. */
export async function registerAssistant(
  ctx: ServerIntegrationContext,
  clientName: string,
) {
  const { native, transport, config, request, authCookies } = ctx;
  const registration = await request(
    native.handler,
    ISSUER + "/oauth2/register",
    authCookies,
    {
      client_name: clientName,
      redirect_uris: ["https://assistant.example.invalid/callback"],
      token_endpoint_auth_method: "client_secret_post",
      scope: "openid offline_access milton:read milton:write",
      grant_types: ["authorization_code", "refresh_token"],
    },
  );
  assert.equal(registration.status, 201);
  const assistant = (await registration.json()) as {
    client_id: string;
    client_secret: string;
  };
  const assistantClient = await oidc.discovery(
    new URL(ISSUER),
    assistant.client_id,
    { id_token_signed_response_alg: "EdDSA" },
    oidc.ClientSecretPost(assistant.client_secret),
    {
      [oidc.customFetch]: transport,
      execute: [oidc.enableNonRepudiationChecks],
      timeout: 5,
    },
  );
  const authorizeAssistant = async (scope: string) => {
    const state = oidc.randomState(),
      nonce = oidc.randomNonce(),
      verifier = oidc.randomPKCECodeVerifier();
    const authorize = oidc.buildAuthorizationUrl(assistantClient, {
      redirect_uri: "https://assistant.example.invalid/callback",
      scope,
      resource: config.resource,
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    const response = await request(native.handler, authorize.href, authCookies);
    let destination = response.headers.get("Location");
    if (!destination)
      destination = ((await response.json()) as { url: string }).url;
    assert(destination);
    if (new URL(destination, AUTH_ORIGIN).pathname === "/consent") {
      const choice = await request(
        native.handler,
        ISSUER + "/oauth2/consent",
        authCookies,
        {
          accept: true,
          scope,
          oauth_query: new URL(
            destination,
            AUTH_ORIGIN,
          ).searchParams.toString(),
        },
      );
      assert.equal(choice.status, 200);
      destination = ((await choice.json()) as { url: string }).url;
    }
    return oidc.authorizationCodeGrant(
      assistantClient,
      new URL(destination, AUTH_ORIGIN),
      {
        expectedState: state,
        expectedNonce: nonce,
        pkceCodeVerifier: verifier,
      },
      { resource: config.resource },
    );
  };
  return { assistant, assistantClient, authorizeAssistant };
}

export const authAndMcpStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "native-signup-signin",
      description:
        "actual native verified password signup/signin establishes independent host-only auth cookie",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const { native, request, authCookies, mail, password } = ctx;
        assert.equal(
          (
            await request(
              native.handler,
              ISSUER + "/sign-up/email",
              authCookies,
              {
                name: "Fictional Person",
                email: "person@example.com",
                password,
              },
            )
          ).status,
          200,
        );
        assert.equal(authCookies.size, 0);
        assert.equal(
          (await native.handler(new Request(mail[0]!.url))).status,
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
        const session = (await (
          await request(native.handler, ISSUER + "/get-session", authCookies)
        ).json()) as { user: { id: string }; session: { id: string } };
        assert(session.user.id && session.session.id);
        ctx.session = session;
      },
    },
    {
      name: "app-callback-admission",
      description:
        "actual product callback, app-only cookie, writing read, one-use replay and concurrent admission/one trial",
      dependsOn: ["native-signup-signin"],
      run: async (ctx) => {
        const {
          app,
          native,
          config,
          request,
          authCookies,
          appCookies,
          stripe,
        } = ctx;
        const login = await request(
          app,
          "https://app.meetmilton.com/login",
          appCookies,
        );
        assert.equal(login.status, 303);
        const authorized = await request(
          native.handler,
          login.headers.get("Location")!,
          authCookies,
        );
        assert(
          [302, 303].includes(authorized.status),
          "native admission and fixed-app authorization must succeed (verifiedIdentities contract required)",
        );
        const callback = authorized.headers.get("Location");
        assert(
          callback && callback.startsWith(config.appOrigin + "/auth/callback?"),
        );
        const returned = await request(app, callback, appCookies);
        assert.equal(
          returned.status,
          303,
          "actual maintained-client native callback",
        );
        assert([...appCookies.keys()].includes("__Host-milton-session"));
        assert(![...appCookies.keys()].some((k) => authCookies.has(k)));
        assert.equal(
          (await request(app, config.appOrigin + "/tps-report", appCookies))
            .status,
          200,
        );
        assert.equal((await request(app, callback, appCookies)).status, 401);
        assert.equal(stripe.customers, 1);
        assert.equal(stripe.subscriptions, 1);
      },
    },
    {
      name: "mcp-refusal-receipt-lock",
      description:
        "a removed-field refusal's receipt lookup takes the account lock, waits for a same-id save holding it on another connection, and then sees its receipt",
      dependsOn: ["app-callback-admission"],
      run: async (ctx) => {
        const {
          owner,
          mcpPool,
          native,
          transport,
          config,
          mcpConfig,
          request,
          authCookies,
          rpc,
          result,
        } = ctx;
        await owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        const { assistant, assistantClient, authorizeAssistant } =
          await registerAssistant(ctx, "Fictional controlled assistant");
        const grant = await authorizeAssistant(
          "openid offline_access milton:read milton:write",
        );
        assert(grant.refresh_token);
        ctx.assistant = assistant;
        ctx.assistantClient = assistantClient;
        ctx.authorizeAssistant = authorizeAssistant;
        ctx.grant = grant;

        const list = await rpc(grant.access_token, "tools/list");
        assert.equal(
          list.status,
          200,
          "actual native JWT profile and MCP role",
        );
        // The memo tools and the three transcript tools (docs/mcp.md).
        assert.equal((await result(list)).result.tools?.length, 5);

        const retired = await result(
          await rpc(grant.access_token, "tools/call", {
            name: "get_cover_sheet",
            arguments: {},
          }),
        );
        assert.equal(retired.result.isError, true);
        assert.equal(
          (JSON.parse(retired.result.content![0]!.text) as { error: string })
            .error,
          "tool_replaced",
        );

        const served = await result(
          await rpc(grant.access_token, "tools/call", {
            name: "get_report",
            arguments: {
              intent: {
                situation: "arranging a fictional pickup",
                medium: "email",
                audience: "a neighbor",
                purpose: "arrange a pickup",
              },
            },
          }),
        );
        assert.equal(served.result.isError, undefined, "real-role report read");
        assert.equal(
          (JSON.parse(served.result.content![0]!.text) as { memos: number })
            .memos,
          0,
          "the real role reads the memo count",
        );

        // A memo with a new kind and its request, so code stores its changes, then
        // writing the person gave: every memo table the MCP role writes now.
        for (const change of [
          {
            memo: {
              final: "Collect the fictional trays on Saturday.",
              first_draft: "Hi! Hope you're well. Collect the fictional trays.",
              mode: "draft",
              new_kind: "fictional note",
              request: "Write a fictional pickup note for the trays.",
              context: { summary: "Fictional pickup note", medium: "email" },
            },
          },
          {
            memo: {
              final: "Keep fictional measurements explicit.",
              context: { summary: "Fictional note of my own", medium: "email" },
            },
          },
        ]) {
          const save = await result(
            await rpc(grant.access_token, "tools/call", {
              name: "create_memo",
              arguments: { ...change, request_id: crypto.randomUUID() },
            }),
          );
          assert.equal(
            save.result.isError,
            undefined,
            "real-role model-free memo save",
          );
          assert.equal(
            (JSON.parse(save.result.content![0]!.text) as { status: string })
              .status,
            "saved",
          );
        }

        // As the real MCP role: each admitted call appended one row (drained here
        // only so a slow first connection cannot flake this check), and the role
        // can neither read nor change the rows.
        await backgroundSettled();
        const usage = (
          await owner.query("SELECT user_id,tool FROM usage_calls ORDER BY at")
        ).rows as { user_id: string; tool: string }[];
        assert.deepEqual(
          usage.map((r) => r.tool),
          ["get_report", "create_memo", "create_memo"],
        );
        const usageUser = usage[0]!.user_id;
        for (const statement of [
          "SELECT * FROM usage_calls",
          "UPDATE usage_calls SET tool=tool",
          "DELETE FROM usage_calls",
        ])
          await assert.rejects(mcpPool.query(statement), /permission denied/);
        // No usage statement is ever waiting on a row lock.
        const usageLockWaiters = async () =>
          (
            await owner.query(
              "SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'WITH r AS%usage_calls%'",
            )
          ).rows[0].n as number;
        const within = <T>(work: Promise<T>, ms: number) =>
          Promise.race([
            work,
            new Promise<"waited">((resolve) =>
              setTimeout(() => resolve("waited"), ms),
            ),
          ]);
        const usageDb = () => database(mcpConfig);
        const usageRows = async (...ids: string[]) =>
          (
            await owner.query(
              "SELECT user_id FROM usage_calls WHERE user_id = ANY($1) ORDER BY user_id",
              [ids],
            )
          ).rows.map((r: { user_id: string }) => r.user_id);

        {
          // The deletion holds the doomed account's FOR UPDATE. One batch for both
          // accounts lands the other account's row at once and skips the doomed
          // one, which skips again on its retry and is dropped; nothing waits.
          const doomed = "m_00000000-0000-4000-8000-0000000000c3",
            kept = "m_00000000-0000-4000-8000-0000000000c4";
          await owner.query("INSERT INTO users(id) VALUES($1),($2)", [
            doomed,
            kept,
          ]);
          const deletion = await owner.connect();
          let settled: unknown,
            landed: string[] = [],
            waiters = -1;
          try {
            await deletion.query("BEGIN");
            await deletion.query(
              "SELECT id FROM users WHERE id=$1 FOR UPDATE",
              [doomed],
            );
            const appended = Promise.all([
              recordToolUsage(
                mcpConfig.DATABASE_URL,
                usageDb,
                doomed,
                "get_report",
              ),
              recordToolUsage(
                mcpConfig.DATABASE_URL,
                usageDb,
                kept,
                "get_report",
              ),
            ]);
            settled = await within(appended, 1000);
            waiters = await usageLockWaiters();
            landed = await usageRows(doomed, kept);
            await deletion.query("DELETE FROM users WHERE id=$1", [doomed]);
            await deletion.query("COMMIT");
          } finally {
            deletion.release();
          }
          await backgroundSettled();
          assert.equal(waiters, 0, "no usage statement waits on a lock");
          assert.notEqual(
            settled,
            "waited",
            "the batch settles while deletion is open",
          );
          assert.deepEqual(
            landed,
            [kept],
            "the other account's row lands at once",
          );
          assert.deepEqual(await usageRows(doomed, kept), [kept]);
          await owner.query("DELETE FROM users WHERE id=$1", [kept]);
        }

        {
          // Two accounts under short FOR UPDATEs (as a sign-in holds it), skipped
          // at different times. Each row retries USAGE_RETRY_MS after its own skip:
          // the first lands once its lock ends; the second, skipped while the first
          // was waiting, must not retry with the first (its lock is still held
          // then), and lands after its own lock ends. Observed events force that
          // order, not sleeps: a fresh writer's database records each statement it
          // sends (the accounts carried, the accounts written) and holds each retry
          // until the lock it needs has been released.
          const first = "m_00000000-0000-4000-8000-0000000000c7",
            second = "m_00000000-0000-4000-8000-0000000000c8";
          await owner.query("INSERT INTO users(id) VALUES($1),($2)", [
            first,
            second,
          ]);
          const [lockFirst, lockSecond] = [
            await owner.connect(),
            await owner.connect(),
          ];
          const event = () => {
            let happen!: () => void;
            const happened = new Promise<void>((resolve) => (happen = resolve));
            return { happen, happened };
          };
          const happens = async (
            what: string,
            { happened }: { happened: Promise<void> },
          ) => {
            if ((await within(happened, 5000)) === "waited")
              throw new Error(`${what} never happened`);
          };
          // The second row has arrived after the first's skip; the first's retry
          // has returned; each account's lock has ended.
          const secondArrived = event(),
            firstRetried = event(),
            firstReleased = event(),
            secondReleased = event();
          const statements: { carried: string[]; wrote: string[] }[] = [];
          const dialect = new PgDialect();
          const base = usageDb();
          let sent = 0,
            secondAt = 0,
            secondRow: Promise<void> = Promise.resolve();
          const observed: StoreDatabase = {
            ...base,
            async query<Row extends Record<string, unknown>>(statement: SQL) {
              const n = sent++;
              // The first's retry, then the second's, waits for its own lock to end.
              if (n === 2) await firstReleased.happened;
              if (n === 3) await secondReleased.happened;
              const rows = await base.query<Row>(statement);
              statements.push({
                carried: [
                  ...(dialect.sqlToQuery(statement).params[0] as string[]),
                ].sort(),
                wrote: rows.map((r) => r.id as string).sort(),
              });
              if (n === 0)
                // The first's skip: the second arrives just after it, in the same
                // turn of the event loop and before any timer can run, so the
                // writer is waiting for the first's retry, which is not yet due.
                // The test goes on only from here, so none of its own work runs
                // between the skip and the second's arrival.
                setImmediate(() => {
                  secondAt = Date.now();
                  secondRow = record(second);
                  secondArrived.happen();
                });
              if (n === 1) {
                // The second's skip returns once the first's retry is due: retry
                // times are wall-clock, and the first's is at most USAGE_RETRY_MS
                // after the second arrived. Waiting longer only widens the gap
                // between the two retries.
                const due = secondAt + USAGE_RETRY_MS;
                while (Date.now() < due)
                  await new Promise((resolve) =>
                    setTimeout(resolve, due - Date.now()),
                  );
              }
              if (n === 2) firstRetried.happen();
              return rows;
            },
          };
          // Its own writer, so every statement goes through `observed`.
          const writer = Symbol("usage retries");
          const record = (id: string) =>
            recordToolUsage(writer, () => observed, id, "get_report");
          let firstRow: Promise<void> = Promise.resolve();
          try {
            for (const [client, id] of [
              [lockFirst, first],
              [lockSecond, second],
            ] as const) {
              await client.query("BEGIN");
              await client.query(
                "SELECT id FROM users WHERE id=$1 FOR UPDATE",
                [id],
              );
            }
            firstRow = record(first);
            await happens("the second row's arrival", secondArrived);
            await lockFirst.query("COMMIT");
            firstReleased.happen();
            await happens("the first row's retry", firstRetried);
            // The first row's retry has landed; the second's is still to come.
            assert.deepEqual(
              await usageRows(first, second),
              [first],
              "the first lands on its retry while the second is locked",
            );
            await lockSecond.query("COMMIT");
            secondReleased.happen();
          } finally {
            // Never leave the writer held, even when a step above failed.
            firstReleased.happen();
            secondReleased.happen();
            lockFirst.release();
            lockSecond.release();
          }
          await Promise.all([firstRow, secondRow]);
          assert.deepEqual(
            statements,
            [
              { carried: [first], wrote: [] },
              { carried: [second], wrote: [] },
              { carried: [first], wrote: [first] },
              { carried: [second], wrote: [second] },
            ],
            "each skip and each retry is its own statement, in order",
          );
          assert.deepEqual(
            await usageRows(first, second),
            [first, second].sort(),
            "each lands on its own retry",
          );
          await owner.query("DELETE FROM users WHERE id IN ($1,$2)", [
            first,
            second,
          ]);
        }

        {
          // B's deletion holds B's FOR UPDATE, and A's save is paused holding its
          // FOR NO KEY UPDATE on A. A usage batch for A and B then lands A at once
          // (a key share does not conflict with the save's lock) and skips B, with
          // no statement waiting. A's save then finishes, and A's FOR UPDATE (as
          // sign-in, eligibility, lifecycle and deletion take it) follows promptly.
          const saverId = "m_00000000-0000-4000-8000-0000000000c5",
            leaving = "m_00000000-0000-4000-8000-0000000000c6";
          await owner.query("INSERT INTO users(id) VALUES($1),($2)", [
            saverId,
            leaving,
          ]);
          await owner.query(
            "INSERT INTO identities(provider,subject,user_id) VALUES('fictional-usage','saver',$1)",
            [saverId],
          );
          await owner.query(
            "INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES($1,now(),'active')",
            [saverId],
          );
          // The MCP database, pausing a save right after it takes its account lock.
          const dialect = new PgDialect();
          const base = postgresDatabase(mcpConfig.DATABASE_URL);
          let pauseSave = false;
          let locked!: () => void, resume!: () => void;
          const saveLocked = new Promise<void>((resolve) => (locked = resolve));
          const resumed = new Promise<void>((resolve) => (resume = resolve));
          const pausing = (session: StoreSession): StoreSession => ({
            async query<Row extends Record<string, unknown>>(statement: SQL) {
              const rows = await session.query<Row>(statement);
              if (
                pauseSave &&
                / FOR NO KEY UPDATE$/.test(dialect.sqlToQuery(statement).sql)
              ) {
                pauseSave = false;
                locked();
                await resumed;
              }
              return rows;
            },
          });
          const saverDb: StoreDatabase = {
            ...base,
            transaction: (work) => base.transaction((tx) => work(pausing(tx))),
          };
          const saver = await storeForCurrentRequest(
            { ...mcpConfig, storeDatabase: saverDb },
            await lookupFixtureAssistant(mcpConfig, {
              provider: "fictional-usage",
              subject: "saver",
            }),
            { issuer: "fixture", clientId: "fictional-saver" },
          );
          const deletion = await owner.connect();
          let saved: unknown, lockedA: unknown, usageSettled: unknown;
          let landedDuringSave: string[] = [],
            waiters = -1;
          try {
            await deletion.query("BEGIN");
            await deletion.query(
              "SELECT id FROM users WHERE id=$1 FOR UPDATE",
              [leaving],
            );
            pauseSave = true;
            const saving = saver
              .saveMemo({
                request_id: randomUUID(),
                memo: {
                  final: "Keep fictional measurements explicit.",
                  context: {
                    summary: "Fictional note of my own",
                    medium: "email",
                  },
                },
              })
              .then((outcome) => outcome.status);
            await saveLocked;
            usageSettled = await within(
              Promise.all([
                recordToolUsage(
                  mcpConfig.DATABASE_URL,
                  usageDb,
                  saverId,
                  "get_report",
                ),
                recordToolUsage(
                  mcpConfig.DATABASE_URL,
                  usageDb,
                  leaving,
                  "get_report",
                ),
              ]),
              1000,
            );
            landedDuringSave = await usageRows(saverId, leaving);
            waiters = await usageLockWaiters();
            resume();
            saved = await within(saving, 3000);
            lockedA = await within(
              database(config).transaction((tx) =>
                lockActiveAccount(tx, "fictional-usage", "saver"),
              ),
              3000,
            );
            await deletion.query("DELETE FROM users WHERE id=$1", [leaving]);
            await deletion.query("COMMIT");
          } finally {
            resume();
            deletion.release();
          }
          await backgroundSettled();
          assert.notEqual(
            usageSettled,
            "waited",
            "the batch settles during the save",
          );
          assert.deepEqual(
            landedDuringSave,
            [saverId],
            "A lands while A's save holds its lock",
          );
          assert.equal(waiters, 0, "no usage statement waits on a lock");
          assert.equal(saved, "saved", "A's save never waits on B's deletion");
          assert.equal(
            lockedA,
            saverId,
            "A's FOR UPDATE never waits on B's deletion",
          );
          assert.deepEqual(await usageRows(saverId, leaving), [saverId]);
          await owner.query("DELETE FROM users WHERE id=$1", [saverId]);
        }

        {
          // A save holds the account lock under a request id, paused before its
          // receipt is written. A stale save under the same id is refused for a
          // removed field; its receipt lookup takes the same lock, so it waits for
          // the save, then sees the receipt and keeps the ask-the-person words.
          const racer = "m_00000000-0000-4000-8000-0000000000c9";
          await owner.query("INSERT INTO users(id) VALUES($1)", [racer]);
          await owner.query(
            "INSERT INTO identities(provider,subject,user_id) VALUES('fictional-race','racer',$1)",
            [racer],
          );
          await owner.query(
            "INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES($1,now(),'active')",
            [racer],
          );
          const dialect = new PgDialect();
          const base = postgresDatabase(mcpConfig.DATABASE_URL);
          let pauseSave = true;
          let locked!: () => void, resume!: () => void;
          const saveLocked = new Promise<void>((resolve) => (locked = resolve));
          const resumed = new Promise<void>((resolve) => (resume = resolve));
          const pausing = (session: StoreSession): StoreSession => ({
            async query<Row extends Record<string, unknown>>(statement: SQL) {
              const rows = await session.query<Row>(statement);
              if (
                pauseSave &&
                / FOR NO KEY UPDATE$/.test(dialect.sqlToQuery(statement).sql)
              ) {
                pauseSave = false;
                locked();
                await resumed;
              }
              return rows;
            },
          });
          const auth = await lookupFixtureAssistant(mcpConfig, {
            provider: "fictional-race",
            subject: "racer",
          });
          const actor = { issuer: "fixture", clientId: "fictional-racer" };
          const saver = await storeForCurrentRequest(
            {
              ...mcpConfig,
              storeDatabase: {
                ...base,
                transaction: (work) =>
                  base.transaction((tx) => work(pausing(tx))),
              },
            },
            auth,
            actor,
          );
          const stale = await storeForCurrentRequest(mcpConfig, auth, actor);
          const requestId = randomUUID();
          const context = {
            summary: "Fictional race note",
            medium: "email" as const,
          };
          const saving = saver.saveMemo({
            request_id: requestId,
            memo: { final: "Fictional raced final.", context },
          });
          await saveLocked;
          const refusal = stale
            .saveMemo({
              request_id: requestId,
              memo: { final: "Fictional raced final.", context, rounds: 1 },
            } as never)
            .then(
              () => "saved",
              (error: { details?: { field?: string } }) => error.details?.field,
            );
          const early = await within(refusal, 500);
          resume();
          assert.equal(early, "waited", "the lookup waits for the save's lock");
          assert.equal((await saving).status, "saved");
          assert.equal(
            await refusal,
            "removed",
            "after the save commits, the lookup sees its receipt",
          );
          await owner.query("DELETE FROM users WHERE id=$1", [racer]);
        }
        ctx.usageUser = usageUser;
      },
    },
    {
      name: "mcp-replace-and-forget-race",
      description:
        "a replace runs as the MCP role, keeping the id and creation time; a replace racing a forget waits on the account lock, then is refused as replace_unknown",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const { owner, mcpConfig } = ctx;
        const within = <T>(work: Promise<T>, ms: number) =>
          Promise.race([
            work,
            new Promise<"waited">((resolve) =>
              setTimeout(() => resolve("waited"), ms),
            ),
          ]);
        {
          // A replace runs as the MCP runtime role: it deletes the memo and
          // inserts the new final under the same id and creation time, with its
          // changes. Then a forget holds the account lock; a replace of the same
          // memo on another connection waits for it, then finds the memo gone.
          const replacer = "m_00000000-0000-4000-8000-0000000000ca";
          await owner.query("INSERT INTO users(id) VALUES($1)", [replacer]);
          await owner.query(
            "INSERT INTO identities(provider,subject,user_id) VALUES('fictional-replace','replacer',$1)",
            [replacer],
          );
          await owner.query(
            "INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES($1,now(),'active')",
            [replacer],
          );
          const dialect = new PgDialect();
          const base = postgresDatabase(mcpConfig.DATABASE_URL);
          let pauseSave = false;
          let locked!: () => void, resume!: () => void;
          const saveLocked = new Promise<void>((resolve) => (locked = resolve));
          const resumed = new Promise<void>((resolve) => (resume = resolve));
          const pausing = (session: StoreSession): StoreSession => ({
            async query<Row extends Record<string, unknown>>(statement: SQL) {
              const rows = await session.query<Row>(statement);
              if (
                pauseSave &&
                / FOR NO KEY UPDATE$/.test(dialect.sqlToQuery(statement).sql)
              ) {
                pauseSave = false;
                locked();
                await resumed;
              }
              return rows;
            },
          });
          const auth = await lookupFixtureAssistant(mcpConfig, {
            provider: "fictional-replace",
            subject: "replacer",
          });
          const actor = { issuer: "fixture", clientId: "fictional-replacer" };
          const forgetter = await storeForCurrentRequest(
            {
              ...mcpConfig,
              storeDatabase: {
                ...base,
                transaction: (work) =>
                  base.transaction((tx) => work(pausing(tx))),
              },
            },
            auth,
            actor,
          );
          const store = await storeForCurrentRequest(mcpConfig, auth, actor);
          const first_draft = "Hi Dana! Sadly we can't make Thursday.";
          const memo = (final: string, replaces?: string) => ({
            request_id: randomUUID(),
            memo: {
              first_draft,
              final,
              mode: "draft" as const,
              context: {
                summary: "Fictional replaced note",
                medium: "email" as const,
              },
              ...(replaces ? { replaces } : {}),
            },
          });
          const id = (await store.saveMemo(memo("Dana, not Thursday."))).memo!
            .memo_id;
          const row = async () =>
            (
              await owner.query(
                `SELECT m.id,m.created_at::text AS at,m.final,
            (SELECT count(*)::int FROM memo_changes c WHERE c.user_id=m.user_id AND c.memo_id=m.id) AS changes
          FROM memos m WHERE m.user_id=$1`,
                [replacer],
              )
            ).rows;
          const [before] = await row();
          const replaced = await store.saveMemo(
            memo("Dana, Thursday doesn't work for us.", id),
          );
          assert.equal(replaced.status, "saved");
          assert.equal(replaced.replaced, true);
          assert.equal(replaced.memo?.memo_id, id);
          assert.equal(replaced.receipt, undefined);
          const [after] = await row();
          assert.deepEqual(
            { ...after, changes: after.changes > 0 },
            {
              id,
              at: before.at,
              final: "Dana, Thursday doesn't work for us.",
              changes: true,
            },
            "the MCP role replaces the memo in place",
          );
          pauseSave = true;
          const forgetting = forgetter.saveMemo({
            request_id: randomUUID(),
            forget_memos: [id],
          });
          await saveLocked;
          const racing = store
            .saveMemo(memo("Dana, Thursday is out; next week?", id))
            .then((outcome) => outcome.error ?? outcome.status);
          const early = await within(racing, 500);
          resume();
          assert.equal(
            early,
            "waited",
            "the replace waits for the forget's lock",
          );
          assert.equal((await forgetting).status, "saved");
          assert.equal(
            await racing,
            "replace_unknown",
            "after the forget commits, the replace finds no memo",
          );
          assert.deepEqual(await row(), [], "nothing was saved as new");
          await owner.query("DELETE FROM users WHERE id=$1", [replacer]);
        }
      },
    },
    {
      name: "mcp-readonly-grant",
      description:
        "actual native controlled code/refresh grant reaches scoped product MCP: five/four tools, the retired tool refused, a report and model-free memo saves",
      dependsOn: ["mcp-refusal-receipt-lock"],
      run: async (ctx) => {
        const authorizeAssistant = ctx.authorizeAssistant!;
        const { authOwner, app, config, request, appCookies, rpc, result } =
          ctx;
        const readGrant = await authorizeAssistant(
          "openid offline_access milton:read",
        );
        const roList = await rpc(readGrant.access_token, "tools/list");
        assert.equal(roList.status, 200);
        assert.equal((await result(roList)).result.tools?.length, 4);
        assert.equal(
          (
            await rpc(readGrant.access_token, "tools/call", {
              name: "create_memo",
              arguments: {},
            })
          ).status,
          403,
        );
        await authOwner.query(
          "REVOKE EXECUTE ON FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) FROM milton_mcp_runtime",
        );
        assert.equal(
          (await rpc(readGrant.access_token, "tools/list")).status,
          503,
        );
        await authOwner.query(
          "GRANT EXECUTE ON FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) TO milton_mcp_runtime",
        );
        assert.equal(
          (await rpc(readGrant.access_token, "tools/list")).status,
          200,
        );
        await authOwner.query(
          "REVOKE EXECUTE ON FUNCTION milton_guard.app_status(text,text,text,text,text,text) FROM milton_app_runtime",
        );
        assert.equal(
          (await request(app, config.appOrigin + "/tps-report", appCookies))
            .status,
          503,
        );
        await authOwner.query(
          "GRANT EXECUTE ON FUNCTION milton_guard.app_status(text,text,text,text,text,text) TO milton_app_runtime",
        );
        assert.equal(
          (await request(app, config.appOrigin + "/tps-report", appCookies))
            .status,
          200,
        );
        {
          // A T3-shaped AI: a public client registered with no scope, asking
          // for exactly the protected resource's scopes. Its approval still
          // gets a refresh token, a refresh rotates it, and both access tokens
          // reach the MCP tools.
          const { native, transport, authCookies } = ctx;
          const registration = await request(
            native.handler,
            ISSUER + "/oauth2/register",
            authCookies,
            {
              client_name: "Fictional T3-shaped assistant",
              redirect_uris: ["https://assistant.example.invalid/callback"],
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code", "refresh_token"],
            },
          );
          assert.equal(registration.status, 201);
          const t3 = (await registration.json()) as { client_id: string };
          const t3Client = await oidc.discovery(
            new URL(ISSUER),
            t3.client_id,
            { id_token_signed_response_alg: "EdDSA" },
            oidc.None(),
            {
              [oidc.customFetch]: transport,
              execute: [oidc.enableNonRepudiationChecks],
              timeout: 5,
            },
          );
          const verifier = oidc.randomPKCECodeVerifier(),
            state = oidc.randomState();
          const authorize = oidc.buildAuthorizationUrl(t3Client, {
            redirect_uri: "https://assistant.example.invalid/callback",
            scope: "milton:read milton:write",
            resource: config.resource,
            state,
            code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
            code_challenge_method: "S256",
          });
          const asked = await request(
            native.handler,
            authorize.href,
            authCookies,
          );
          const consent = new URL(asked.headers.get("Location")!, AUTH_ORIGIN);
          assert.equal(consent.pathname, "/consent");
          // Read and write, the screen's value: the signed query's scope.
          const choice = await request(
            native.handler,
            ISSUER + "/oauth2/consent",
            authCookies,
            {
              accept: true,
              scope: consent.searchParams.get("scope"),
              oauth_query: consent.searchParams.toString(),
            },
          );
          assert.equal(choice.status, 200);
          const t3Grant = await oidc.authorizationCodeGrant(
            t3Client,
            new URL(((await choice.json()) as { url: string }).url),
            { expectedState: state, pkceCodeVerifier: verifier },
            { resource: config.resource },
          );
          assert(t3Grant.refresh_token, "a T3-shaped approval's refresh token");
          const t3List = await rpc(t3Grant.access_token, "tools/list");
          assert.equal(t3List.status, 200);
          assert.equal((await result(t3List)).result.tools?.length, 5);
          const rotated = await oidc.refreshTokenGrant(
            t3Client,
            t3Grant.refresh_token,
            { resource: config.resource },
          );
          assert(rotated.refresh_token);
          assert.notEqual(rotated.refresh_token, t3Grant.refresh_token);
          assert.equal(
            (await rpc(rotated.access_token, "tools/list")).status,
            200,
          );
          // A client that names its scope on refresh, without offline_access,
          // still gets a refresh token on every rotation, not just the first.
          let held = rotated.refresh_token;
          for (const n of [1, 2]) {
            const scoped = await oidc.refreshTokenGrant(t3Client, held, {
              resource: config.resource,
              scope: "milton:read milton:write",
            });
            assert(scoped.refresh_token, `scoped refresh ${n}'s refresh token`);
            held = scoped.refresh_token;
          }
        }
        ctx.readGrant = readGrant;
      },
    },
  ];
