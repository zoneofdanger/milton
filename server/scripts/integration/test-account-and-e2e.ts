import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { ISSUER } from "../../../apps/auth/src/config";
import { createConnectionKey } from "../../src/store/connection-keys";
import { backgroundSettled, postgresDatabase } from "../../src/store/database";
import { readSecrets, runE2E, type Line } from "../e2e";
import {
  browser,
  CheckError,
  PRODUCTION,
  signIn,
  type Fetch,
} from "../e2e-http";
import { mintKey, provisionTestAccount, TEST_EMAIL } from "../test-account";
import type { ServerIntegrationContext } from "./context";
import type { IntegrationStage } from "./runner";

const CHECK_INTENT = {
  situation: "fictional e2e check",
  medium: "chat",
  audience: "a colleague",
  purpose: "confirm",
};

function testAccountValues(secretsPath: string) {
  return Object.fromEntries(
    readFileSync(secretsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  ) as Record<string, string>;
}

function makeTestMcpHelpers(ctx: ServerIntegrationContext, key: string) {
  const env = ctx.testAccountEnv!;
  const testKeyCall = async (name: string, args: object) => {
    const response = await env.dispatch(PRODUCTION.mcp, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return JSON.parse((await ctx.result(response)).result.content![0]!.text);
  };
  const testSave = async (args: object) =>
    testKeyCall("create_memo", { request_id: randomUUID(), ...args });
  return { testKeyCall, testSave };
}

export const testAccountAndE2eStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "test-account-provisioning",
      description:
        "test account provisioning: verified .invalid user, no mail, no Stripe call, marked active account with no trial, 0600 file; refuses existing email, existing file and real addresses",
      run: async (ctx) => {
        const env = await ctx.ensureTestAccountEnv();
        const { owner, root } = ctx;
        const { dispatch, owners, quiet } = env;
        await owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        const before = await quiet();
        const secrets = join(root, "test-account.env");
        const lines: string[] = [];
        const provisioned = await provisionTestAccount({
          email: TEST_EMAIL,
          output: secrets,
          owners,
          fetch: dispatch,
          report: (...step) => lines.push(JSON.stringify(step)),
        });
        // No mail queued or sent and no Stripe call; exactly one marked account.
        assert.equal(
          await quiet(),
          before.replace('"marked":"0"', '"marked":"1"'),
          "provisioning queues no mail and calls no Stripe API",
        );
        assert.equal(statSync(secrets).mode & 0o777, 0o600);
        const values = Object.fromEntries(
          readFileSync(secrets, "utf8")
            .trim()
            .split("\n")
            .map((l) => [
              l.slice(0, l.indexOf("=")),
              l.slice(l.indexOf("=") + 1),
            ]),
        );
        assert.deepEqual(Object.keys(values), [
          "E2E_EMAIL",
          "E2E_PASSWORD",
          "E2E_CONNECTION_KEY",
        ]);
        assert.equal(values.E2E_EMAIL, TEST_EMAIL);
        assert.match(values.E2E_CONNECTION_KEY!, /^mk_/);
        assert(
          !lines.some(
            (l) =>
              l.includes(values.E2E_PASSWORD!) ||
              l.includes(values.E2E_CONNECTION_KEY!.slice(26)),
          ),
          "steps print no password or key",
        );
        assert.deepEqual(
          (
            await owner.query(
              `select n."emailVerified" verified,u.status,u.test_account marked,t.subscription_status status_value,t.user_id is null no_trial
         from milton_auth."user" n join identities i on i.provider=$1 and i.subject=n.id
         join users u on u.id=i.user_id left join trial_accounts t on t.user_id=u.id
         where n.email=$2`,
              [ISSUER, TEST_EMAIL],
            )
          ).rows,
          [
            {
              verified: true,
              status: "active",
              marked: true,
              status_value: null,
              no_trial: true,
            },
          ],
        );
        assert.equal(provisioned.subject.length, 32);
        // Refusals, each before any write: an existing email, an existing file and
        // an address outside .invalid.
        const unchanged = await quiet();
        for (const [email, output, code] of [
          [TEST_EMAIL, join(root, "again.env"), "test_email_exists"],
          ["other@milton-test.invalid", secrets, "output_exists"],
          [
            "person@example.com",
            join(root, "real.env"),
            "test_email_must_end_invalid",
          ],
        ] as const) {
          await assert.rejects(
            provisionTestAccount({
              email,
              output,
              owners,
              fetch: dispatch,
              report: () => {},
            }),
            (e) => e instanceof CheckError && e.code === code,
            code,
          );
          assert.equal(await quiet(), unchanged);
        }
        assert(
          !existsSync(join(root, "again.env")) &&
            !existsSync(join(root, "real.env")),
        );
        ctx.testAccountProvisioned = { secrets, provisioned };
      },
    },
    {
      name: "test-account-partial-provisioning",
      description:
        "partial provisioning before or between the commits leaves no account anyone can sign in to, a lost native commit acknowledgment leaves it marked; --resume converges on the marked, trial-free account",
      run: async (ctx) => {
        const env = await ctx.ensureTestAccountEnv();
        const { owner, root, stripe } = ctx;
        const { dispatch, owners, quiet } = env;
        {
          const refused = new Error("fictional_connection_lost");
          const broken = (pool: pg.Pool) =>
            ({
              query: pool.query.bind(pool),
              connect: async () => {
                throw refused;
              },
            }) as unknown as pg.Pool;
          const counts = async () =>
            JSON.stringify(
              (
                await owner.query(
                  "select (select count(*) from users where not test_account) unmarked,(select count(*) from trial_accounts t join users u on u.id=t.user_id where u.test_account) trials",
                )
              ).rows[0],
            ) + JSON.stringify([stripe.customers, stripe.subscriptions]);
          const held = await counts();
          for (const side of ["writing", "native"] as const) {
            const email = `e2e-partial-${side}@milton-test.invalid`;
            const file = join(root, `partial-${side}.env`);
            await assert.rejects(
              provisionTestAccount({
                email,
                output: file,
                owners: { ...owners, [side]: broken(owners[side]) },
                fetch: dispatch,
                report: () => {},
              }),
              (e) => e === refused,
            );
            await owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            const password = /^E2E_PASSWORD=(.+)$/m.exec(
              readFileSync(file, "utf8"),
            )![1]!;
            await assert.rejects(
              signIn(
                browser(PRODUCTION, dispatch),
                PRODUCTION,
                email,
                password,
              ),
              (e) => e instanceof CheckError && e.code === "sign_in_refused",
              `${side}: nobody can sign in after a partial run`,
            );
            assert.equal(await counts(), held, `${side}: no unmarked account`);
            await provisionTestAccount({
              email,
              output: file,
              owners,
              fetch: dispatch,
              report: () => {},
              resume: true,
            });
            assert.match(
              readFileSync(file, "utf8"),
              /^E2E_CONNECTION_KEY=mk_/m,
            );
          }
          // The native COMMIT succeeds but its acknowledgment is lost: the native
          // user exists, already bound to the marked account, and --resume takes the
          // existing-user branch without creating another.
          // The pool keeps its clients, so each patched query is restored afterwards.
          const patched: [pg.PoolClient, pg.PoolClient["query"]][] = [];
          const ackLost = {
            query: owners.native.query.bind(owners.native),
            connect: async () => {
              const client = await owners.native.connect();
              patched.push([client, client.query]);
              const query = client.query.bind(client) as (
                ...args: unknown[]
              ) => Promise<unknown>;
              return Object.assign(client, {
                query: async (...args: unknown[]) => {
                  const done = await query(...args);
                  if (args[0] === "commit") throw refused;
                  return done;
                },
              });
            },
          } as unknown as pg.Pool;
          const lostEmail = "e2e-partial-ack@milton-test.invalid";
          const lostFile = join(root, "partial-ack.env");
          try {
            await assert.rejects(
              provisionTestAccount({
                email: lostEmail,
                output: lostFile,
                owners: { ...owners, native: ackLost },
                fetch: dispatch,
                report: () => {},
              }),
              (e) => e === refused,
            );
          } finally {
            for (const [client, query] of patched) client.query = query;
          }
          const nativeRows = async () =>
            (
              await owner.query(
                `select u.test_account marked,exists(select 1 from trial_accounts t where t.user_id=u.id) trial
           from milton_auth."user" n join identities i on i.provider=$1 and i.subject=n.id
           join users u on u.id=i.user_id where n.email=$2`,
                [ISSUER, lostEmail],
              )
            ).rows;
          assert.deepEqual(await nativeRows(), [
            { marked: true, trial: false },
          ]);
          assert.equal(await counts(), held, "ack lost: no unmarked account");
          await owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
          const steps: [string, boolean, object?][] = [];
          await provisionTestAccount({
            email: lostEmail,
            output: lostFile,
            owners,
            fetch: dispatch,
            report: (step, ok, _ms, extra) => steps.push([step, ok, extra]),
            resume: true,
          });
          assert.deepEqual(
            steps.find(([step]) => step === "native_user"),
            ["native_user", true, { created: false }],
          );
          assert.deepEqual(await nativeRows(), [
            { marked: true, trial: false },
          ]);
          assert.match(
            readFileSync(lostFile, "utf8"),
            /^E2E_CONNECTION_KEY=mk_/m,
          );
          assert.equal(await counts(), held, "resumed accounts stay marked");
          assert.equal(
            (
              await owner.query(
                `select count(*)::int n from users u join identities i on i.user_id=u.id
           where u.test_account and not exists(select 1 from milton_auth."user" n where n.id=i.subject)`,
              )
            ).rows[0].n,
            0,
            "no marked account is left without its native user",
          );
        }
      },
    },
    {
      name: "e2e-check",
      description:
        "e2e check: browser sign-in, MCP key, two tools, the memo-count gate, a marked memo saved and read fresh, a marked drafted memo saved with its one change listed on its page, both forgotten, restored baseline; bounded per-run footprint with no served reports; marked leftovers forgotten, one left mid-run included; expiring key warns; an unmarked memo of its kind, hidden (untouched, oversized) memos, six leftovers, a duplicated id, malformed or missing counts and the old listing refused without writing; legacy rows kept and unread",
      dependsOn: ["test-account-provisioning"],
      run: async (ctx) => {
        const env = await ctx.ensureTestAccountEnv();
        const unrelatedKey = await ctx.ensureUnrelatedKey();
        const { owner, root, url, rpc, result } = ctx;
        const { dispatch, quiet } = env;
        const { secrets, provisioned } = ctx.testAccountProvisioned!;
        const values = testAccountValues(secrets);
        const footprint = async () =>
          (
            await owner.query(
              `select (select count(*) from memos where user_id=$1)::int memos,
          (select count(*) from memo_kinds where user_id=$1)::int kinds,
          (select count(*) from tweaks where user_id=$1)::int tweaks,
          (select count(*) from memo_changes where user_id=$1)::int changes,
          (select count(*) from tweak_citations where user_id=$1)::int citations,
          (select count(*) from cover_sheets where user_id=$1)::int covers,
          (select count(*) from served_reports where user_id=$1)::int reports,
          (select count(*) from save_requests where user_id=$1)::int receipts,
          (select count(*) from usage_calls where user_id=$1)::int usage`,
              [provisioned.userId],
            )
          ).rows[0] as Record<string, number>;
        const grew = (a: Record<string, number>, b: Record<string, number>) =>
          Object.fromEntries(Object.keys(a).map((k) => [k, b[k]! - a[k]!]));
        const checkLines: Line[] = [];
        const check = async (fetcher = dispatch) => {
          await owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
          env.nextCheckClient();
          checkLines.length = 0;
          const counted = await footprint();
          try {
            await runE2E({
              secrets,
              fetch: fetcher,
              report: (l) => checkLines.push(l),
            });
          } finally {
            await backgroundSettled();
          }
          return grew(counted, await footprint());
        };
        // A run leaves no memo behind: it saves two and forgets them, with the
        // drafted one's change. Its receipts (two saves, forget) stay; its four
        // report reads record usage and nothing else.
        const perRun = {
          memos: 0,
          kinds: 0,
          tweaks: 0,
          changes: 0,
          citations: 0,
          covers: 0,
          reports: 0,
          receipts: 3,
          usage: 7,
        };
        const none = Object.fromEntries(Object.keys(perRun).map((k) => [k, 0]));
        // First run: the kind is made once; every later run reuses it.
        assert.deepEqual(await check(), { ...perRun, kinds: 1 });
        assert.deepEqual(
          checkLines.map((l) => [l.step, l.ok]),
          [
            "secrets",
            "sign_in",
            "key_owner",
            "mcp_connect",
            "safety_gate",
            "forget_leftovers",
            "baseline",
            "save_memo",
            "fresh_read",
            "save_drafted",
            "drafted_changes",
            "forget_memo",
            "cleanup",
            "done",
          ].map((step) => [step, true]),
        );
        assert.deepEqual(await check(), perRun);
        // Node's fetch (production's runtime) sends Sec-Fetch-Mode: cors whatever the
        // caller sets, so native answers some hops with JSON instead of a redirect.
        assert.deepEqual(
          await check((target, init) => {
            const headers = new Headers(init.headers);
            headers.set("Sec-Fetch-Mode", "cors");
            return dispatch(target, { ...init, headers });
          }),
          perRun,
          "the check passes when every request says Sec-Fetch-Mode: cors, as Node's fetch does",
        );
        const printed = JSON.stringify(checkLines);
        assert(
          !printed.includes(values.E2E_PASSWORD!) &&
            !printed.includes(values.E2E_CONNECTION_KEY!.slice(26)) &&
            !printed.includes("tide table"),
          "lines carry no password, key or memo text",
        );
        // A crashed run's marked leftover is forgotten first and reported, and a key
        // under 30 days from expiry warns without failing.
        const checkIntent = {
          situation: "confirming what is on file",
          medium: "email",
          audience: "the person",
          purpose: "check",
        };
        const testKeyCall = async (name: string, args: object) =>
          JSON.parse(
            (
              await result(
                await rpc(
                  values.E2E_CONNECTION_KEY!,
                  "tools/call",
                  { name, arguments: args },
                  { "X-Forwarded-For": "198.51.100.199, 192.0.2.1" },
                ),
              )
            ).result.content![0]!.text,
          );
        const testSave = async (args: object) =>
          assert.equal(
            (
              await testKeyCall("create_memo", {
                request_id: randomUUID(),
                ...args,
              })
            ).status,
            "saved",
          );
        await testSave({
          memo: {
            final: "Fictional leftover the crashed run saved.",
            context: {
              summary: "Milton e2e check, run crashed0",
              medium: "document",
            },
            new_kind: "e2e check",
          },
        });
        await owner.query(
          "update connection_keys set expires_at=now()+interval '20 days' where user_id=$1",
          [provisioned.userId],
        );
        assert.equal(
          (await check()).memos,
          -1,
          "leftover forgotten, then the run",
        );
        const owned = checkLines.find((l) => l.step === "key_owner")!;
        assert.deepEqual(
          [owned.severity, owned.warning, owned.key_days_left],
          ["WARNING", "key_expires_within_30_days", 19],
        );
        assert.equal(
          checkLines.find((l) => l.step === "safety_gate")!.leftovers,
          1,
        );
        assert.equal(
          checkLines.find((l) => l.step === "forget_leftovers")!.forgotten,
          1,
        );
        assert.equal(checkLines.at(-1)!.step, "done");
        // Another account's key, supplied by mistake with the test account's
        // password, is refused before any MCP request, so that key is never used.
        const foreignSecrets = join(root, "foreign-key.env");
        writeFileSync(
          foreignSecrets,
          `E2E_EMAIL=${values.E2E_EMAIL}\nE2E_PASSWORD=${values.E2E_PASSWORD}\nE2E_CONNECTION_KEY=${unrelatedKey}\n`,
          { mode: 0o600 },
        );
        await owner.query(
          "update connection_keys set last_used_at=now()-interval '1 day' where id=$1",
          [unrelatedKey.slice(3, 25)],
        );
        const foreignUse = async () =>
          (
            await owner.query(
              "select last_used_at from connection_keys where id=$1",
              [unrelatedKey.slice(3, 25)],
            )
          ).rows[0].last_used_at.getTime();
        const foreignBefore = await foreignUse();
        const mcpBefore = env.getMcpRequests();
        await owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        checkLines.length = 0;
        await assert.rejects(
          runE2E({
            secrets: foreignSecrets,
            fetch: dispatch,
            report: (l) => checkLines.push(l),
          }),
          (e) => e instanceof CheckError && e.code === "key_not_on_account",
        );
        assert.deepEqual(
          [env.getMcpRequests() - mcpBefore, await foreignUse()],
          [0, foreignBefore],
          "a foreign key makes no MCP request and is never touched",
        );
        // A memo of the check's kind without the run marker is the person's, not a
        // leftover: the gate refuses and forgets nothing.
        const unmarked = (
          await testKeyCall("create_memo", {
            request_id: randomUUID(),
            memo: {
              final: "Fictional note someone filed under the check's kind.",
              context: {
                summary: "Fictional notes on the e2e check",
                medium: "document",
              },
              new_kind: "e2e check",
            },
          })
        ).memo.memo_id as string;
        const beforeUnmarked = await footprint();
        await assert.rejects(
          check(),
          (e) =>
            e instanceof CheckError && e.code === "account_holds_foreign_data",
        );
        assert.equal(
          grew(beforeUnmarked, await footprint()).memos,
          0,
          "an unmarked memo of the check's kind is not forgotten",
        );
        await testSave({ forget_memos: [unmarked] });
        // A run refused before any write: its only footprint is the gate's report
        // read, and its last line names the gate.
        const refused = async (
          fetcher: Fetch,
          code: string,
          last = "safety_gate",
        ) => {
          const held = await footprint();
          await assert.rejects(
            check(fetcher),
            (e) => e instanceof CheckError && e.code === code,
            code,
          );
          assert.deepEqual(
            { ...grew(held, await footprint()), usage: 0 },
            none,
            `${code}: refused without writing`,
          );
          assert.deepEqual(
            [
              checkLines.at(-1)!.step,
              checkLines.at(-1)!.ok,
              checkLines.at(-1)!.error,
            ],
            [last, false, code],
          );
        };
        // Every memo the account holds must be served and recognized: a foreign
        // memo no report serves (untouched, or a final over 128 KiB) still counts,
        // so the gate refuses even when the memo carries the run marker and kind.
        const marked = {
          context: {
            summary: "Milton e2e check, run hidden00",
            medium: "document",
          },
          new_kind: "e2e check",
        };
        const hidden = [
          {
            ...marked,
            first_draft: "Fictional note an AI drafted and nobody changed.",
            final: "Fictional note an AI drafted and nobody changed.",
            mode: "draft",
          },
          {
            ...marked,
            final: "Fictional long note for the check. ".repeat(4000),
          },
        ];
        for (const memo of hidden) {
          await owner.query(
            'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
          );
          const id = (
            await testKeyCall("create_memo", { request_id: randomUUID(), memo })
          ).memo.memo_id as string;
          await refused(dispatch, "account_holds_foreign_data");
          await testSave({ forget_memos: [id] });
        }
        // More than five marked leftovers is not crashed runs: refused, none
        // forgotten.
        const many: string[] = [];
        for (let i = 0; i < 6; i++)
          many.push(
            (
              await testKeyCall("create_memo", {
                request_id: randomUUID(),
                memo: {
                  ...marked,
                  context: {
                    ...marked.context,
                    summary: `Milton e2e check, run many0000`,
                  },
                  final: `Fictional leftover ${i} of a crashed run.`,
                },
              })
            ).memo.memo_id,
          );
        await refused(dispatch, "account_holds_foreign_data");
        await testSave({ forget_memos: many });
        // Another MCP's answers, for the transition and malformed cases: each
        // tools/list or tools/call reply the check reads passes through `change`.
        const altered =
          (
            change: (
              method: string,
              name: string | undefined,
              value: Record<string, any>,
            ) => Record<string, unknown>,
          ): Fetch =>
          async (target, init) => {
            const response = await dispatch(target, init);
            if (
              new URL(target).host !== "mcp.meetmilton.com" ||
              typeof init.body !== "string"
            )
              return response;
            const sent = JSON.parse(init.body);
            if (sent.method !== "tools/list" && sent.method !== "tools/call")
              return response;
            const edit = (m: Record<string, any>) => {
              if (m.id !== sent.id || !m.result) return m;
              if (sent.method === "tools/list")
                return {
                  ...m,
                  result: change(sent.method, undefined, m.result),
                };
              const [content] = m.result.content;
              const value = change(
                sent.method,
                sent.params.name,
                JSON.parse(content.text),
              );
              return {
                ...m,
                result: {
                  ...m.result,
                  content: [{ ...content, text: JSON.stringify(value) }],
                },
              };
            };
            const text = await response.text();
            const body =
              text.startsWith("event:") || text.startsWith("data:")
                ? text
                    .split("\n")
                    .map((l) =>
                      l.startsWith("data: ")
                        ? "data: " +
                          JSON.stringify(edit(JSON.parse(l.slice(6))))
                        : l,
                    )
                    .join("\n")
                : JSON.stringify(edit(JSON.parse(text)));
            const headers = new Headers(response.headers);
            headers.delete("content-length");
            return new Response(body, { status: response.status, headers });
          };
        const reportAs = (
          memos: (v: Record<string, any>) => Record<string, unknown>,
        ) =>
          altered((method, name, v) =>
            method === "tools/call" && name === "get_report" ? memos(v) : v,
          );
        // A new check against an old MCP fails closed before writing: the old
        // listing (with get_cover_sheet), or a report without the memo count.
        await refused(
          altered((method, _name, v) =>
            method === "tools/list"
              ? {
                  ...v,
                  tools: [
                    ...v.tools,
                    { ...v.tools[0], name: "get_cover_sheet" },
                  ],
                }
              : v,
          ),
          "tools_unexpected",
          "mcp_connect",
        );
        await refused(
          reportAs(({ memos: _memos, ...v }) => v),
          "memo_count_unreadable",
        );
        // A malformed count is no count.
        for (const memos of ["0", -1, 1.5, null])
          await refused(
            reportAs((v) => ({ ...v, memos })),
            "memo_count_unreadable",
          );
        // One leftover listed twice is not two leftovers: the gate refuses and
        // forgets nothing.
        await testSave({
          memo: {
            ...marked,
            context: {
              ...marked.context,
              summary: "Milton e2e check, run twice000",
            },
            final: "Fictional leftover a crashed run saved once.",
          },
        });
        await refused(
          reportAs((v) => {
            if (v.examples.length !== 1) return v;
            const section = v.text.slice(v.text.indexOf("## 1. "));
            return {
              ...v,
              text: `${v.text}\n\n${section.replace("## 1. ", "## 2. ")}`,
              examples: [v.examples[0], v.examples[0]],
              memos: 2,
            };
          }),
          "account_holds_foreign_data",
        );
        // A run caught mid-way by a change of MCP (here an old receipt after its
        // first save) fails after writing, having forgotten the leftover above; its
        // own marked memo is the next run's leftover, forgotten before that run
        // passes.
        await assert.rejects(
          check(
            altered((method, name, v) =>
              method === "tools/call" && name === "create_memo" && v.memo
                ? { ...v, receipt: "Kept memo: e2e check, your words." }
                : v,
            ),
          ),
          (e) => e instanceof CheckError && e.code === "memo_not_saved_as_sent",
        );
        assert.equal(checkLines.at(-1)!.step, "save_memo");
        assert.equal(
          (await check()).memos,
          -1,
          "leftover forgotten, then the run",
        );
        assert.equal(
          checkLines.find((l) => l.step === "safety_gate")!.leftovers,
          1,
        );
        // Legacy writing an earlier version left (a cover sheet, a note from edits,
        // a served report, a receipt with rounds) is outside the report's gate: the
        // release's owner preflight covers it. A run never reads it and adds only
        // its receipts; the uncited note goes with the run's forget, as any forget
        // removes uncited notes (docs/deletion.md).
        await owner.query(
          `INSERT INTO cover_sheets(user_id,version,text,actor_json) VALUES ($1,1,'Fictional foreign line.','{"kind":"ai"}')`,
          [provisioned.userId],
        );
        await owner.query(
          `INSERT INTO tweaks(user_id,id,text,norm,client_json) VALUES ($1,gen_random_uuid()::text,'Fictional old note.','fictional old note.','{"issuer":"fixture","client_id":"fixture"}')`,
          [provisioned.userId],
        );
        await owner.query(
          "INSERT INTO served_reports(user_id,id,tweak_ids) VALUES ($1,gen_random_uuid()::text,'{}')",
          [provisioned.userId],
        );
        await owner.query(
          `INSERT INTO save_requests(user_id,request_id,input_hash,result_json) VALUES ($1,gen_random_uuid()::text,repeat('a',64),'{"status":"saved","memo":{"memo_id":"m","tier":"steered","rounds":2,"tweaks":[]},"receipt":"Kept memo: email, 2 rounds."}')`,
          [provisioned.userId],
        );
        assert.deepEqual(
          await check(),
          { ...perRun, tweaks: -1 },
          "legacy rows kept, none added",
        );
        assert(
          !JSON.stringify(checkLines).includes("Fictional foreign line"),
          "legacy text is never read into the run",
        );
        for (const table of ["cover_sheets", "served_reports"])
          await owner.query(`delete from ${table} where user_id=$1`, [
            provisioned.userId,
          ]);
      },
    },
    {
      name: "test-account-trial-billing-exempt",
      description:
        "test accounts are exempt from trials and billing: repeated sign-ins past 30 days make no trial or Stripe request; a stray trial row neither starts a subscription, closes access, offers a notice nor opens checkout",
      dependsOn: ["test-account-provisioning"],
      run: async (ctx) => {
        const env = await ctx.ensureTestAccountEnv();
        const { owner, stripe } = ctx;
        const { dispatch } = env;
        const { secrets, provisioned } = ctx.testAccountProvisioned!;
        const values = testAccountValues(secrets);
        const checkIntent = CHECK_INTENT;
        const { testKeyCall, testSave } = makeTestMcpHelpers(
          ctx,
          values.E2E_CONNECTION_KEY!,
        );
        {
          const testUser = provisioned.userId;
          const signedIn = async () => {
            await owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            const b = browser(PRODUCTION, dispatch);
            await signIn(b, PRODUCTION, TEST_EMAIL, values.E2E_PASSWORD!);
            return b;
          };
          const trialRow = async () =>
            (
              await owner.query(
                "select subscription_status status from trial_accounts where user_id=$1",
                [testUser],
              )
            ).rows;
          const requests = stripe.requests;
          await owner.query(
            "update users set created_at=now()-interval '31 days' where id=$1",
            [testUser],
          );
          for (let n = 0; n < 3; n++) await signedIn();
          assert.deepEqual(await trialRow(), []);
          await testSave({
            memo: {
              final: "Fictional memo after 31 days.",
              context: {
                summary: "Fictional note after 31 days",
                medium: "chat",
              },
            },
          });
          await owner.query(
            "insert into trial_accounts(user_id,started_at) values($1,now()-interval '31 days')",
            [testUser],
          );
          const b = await signedIn();
          assert.deepEqual(
            await trialRow(),
            [{ status: null }],
            "no trial started",
          );
          await owner.query(
            "update trial_accounts set subscription_status='canceled' where user_id=$1",
            [testUser],
          );
          await testSave({
            memo: {
              final: "Fictional memo after an ended status.",
              context: {
                summary: "Fictional note after an ended status",
                medium: "chat",
              },
            },
          });
          await owner.query(
            "update trial_accounts set subscription_status='trialing',trial_end=now()+interval '12 hours' where user_id=$1",
            [testUser],
          );
          assert.equal(
            (await testKeyCall("get_report", { intent: checkIntent })).notice,
            undefined,
            "no trial notice",
          );
          const page = await b.follow(PRODUCTION.app + "/assistants");
          const checkout = await b.go(PRODUCTION.app + "/billing/checkout", {
            csrf: /name="csrf" value="([A-Za-z0-9_-]{43})"/.exec(
              page.html,
            )![1]!,
          });
          await checkout.body?.cancel();
          assert.equal(checkout.status, 409, "checkout refuses a test account");
          assert.equal(stripe.requests, requests, "no Stripe request at all");
        }
      },
    },
  ];
