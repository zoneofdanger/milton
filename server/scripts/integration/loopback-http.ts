import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { connect } from "node:net";
import { join } from "node:path";
import * as oidc from "openid-client";
import { AUTH_ORIGIN, ISSUER } from "../../../apps/auth/src/config";
import { advanceOperation } from "../../src/auth-lifecycle";
import { hash } from "../../src/auth-oidc";
import { lookupIdentityAccount } from "../../src/store";
import { createConnectionKey } from "../../src/store/connection-keys";
import { backgroundSettled, postgresDatabase } from "../../src/store/database";
import { readSecrets } from "../e2e";
import { finishPurge, RUN_DEADLINE_MS } from "../finish";
import {
  browser,
  CheckError,
  PRODUCTION,
  signIn,
  type Fetch,
} from "../e2e-http";
import { mintKey, provisionTestAccount } from "../test-account";
import { ADMIT_ORIGIN, secret, type ServerIntegrationContext } from "./context";
import type { IntegrationStage } from "../../../scripts/integration-runner.mts";

const SURFACE_NAMES = ["get_report", "download", "web"] as const;
type Surface = (typeof SURFACE_NAMES)[number];
type Surfaces = Record<Surface, string>;
type Outcome = {
  status?: string;
  error?: string;
  memo?: { memo_id: string; kind_id?: string };
};
type Side = {
  marker: string;
  cookies: Map<string, string>;
  web: Fetch;
  userId: string;
  subject: string;
  email: string;
  password: string;
  key: string;
  browser: ReturnType<typeof browser>;
  signedIn: () => Promise<ReturnType<typeof browser>>;
};

interface LoopbackAccountsState {
  intent: {
    readonly situation: string;
    readonly medium: string;
    readonly audience: string;
    readonly purpose: string;
  };
  alder: Side;
  birch: Side;
  both: Side[];
  ids: Map<Side, { one: string; two: string; kind: string }>;
  settled: Map<Side, Surfaces>;
  mcpPost: (key: string, method: string, params: unknown) => Promise<Response>;
  callTool: (
    key: string,
    name: string,
    args?: object,
  ) => Promise<{ text: string; isError: boolean }>;
  save: (s: Side, args: object) => Promise<Outcome>;
  surfaces: (s: Side) => Promise<Surfaces>;
  served: (seen: Surfaces) => string;
  isolated: (s: Side, seen: Surfaces, when: string) => void;
}

export const loopbackHttpStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "propagation-read-surfaces",
      description:
        "over loopback HTTP to the production app, auth and MCP wrappers: a memo's context corrected and a memo forgotten reach get_report, the TPS.md download and the web TPS page: the old text is gone from all, the new text shows where it belongs",
      run: async (ctx) => {
        const env = await ctx.ensureTestAccountEnv();
        const lb = await ctx.ensureLoopbackServers();
        const { owner, root, config, result, mail, drainMail } = ctx;
        const { owners } = env;
        const { loopback, clearRates, outbound } = lb;
        const intent = {
          situation: "declining a fictional vendor's meeting request",
          medium: "email",
          audience: "a vendor",
          purpose: "decline",
        } as const;
        const surfaceNames = ["get_report", "download", "web"] as const;
        type Surface = (typeof surfaceNames)[number];
        type Surfaces = Record<Surface, string>;
        // Each call is its own client behind the load balancer, so the key-lookup
        // limits never refuse one.
        let clients = 0;
        const mcpPost = (key: string, method: string, params: unknown) => {
          const n = ++clients;
          return loopback(`198.18.${n >> 8}.${n & 255}`)(config.resource, {
            method: "POST",
            headers: {
              Authorization: "Bearer " + key,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          });
        };
        const callTool = async (
          key: string,
          name: string,
          args: object = {},
        ) => {
          const reply = (
            await result(
              await mcpPost(key, "tools/call", { name, arguments: args }),
            )
          ).result;
          return {
            text: reply.content![0]!.text,
            isError: reply.isError === true,
          };
        };
        const readTool = async (
          key: string,
          name: string,
          args: object = {},
        ) => {
          const reply = await callTool(key, name, args);
          assert(!reply.isError, `${name} reads`);
          return reply.text;
        };
        // One person's browser traffic, from its own client address: every cookie
        // it is sent, by host, is kept so a session can be replayed after the
        // browser itself has dropped it.
        const person = (name: string, from: string) => {
          const cookies = new Map<string, string>();
          const web: Fetch = async (target, init) => {
            const response = await loopback(from)(target, init);
            for (const cookie of response.headers.getSetCookie()) {
              const pair = cookie.split(";")[0]!;
              const i = pair.indexOf("=");
              cookies.set(
                `${new URL(target).host}\t${pair.slice(0, i)}`,
                pair.slice(i + 1),
              );
            }
            return response;
          };
          return { marker: `${name.toUpperCase()}MARK`, cookies, web };
        };
        const side = async (
          p: ReturnType<typeof person>,
          email: string,
          password: string,
          // Known in advance, or found once the first sign-in has made it.
          account: () => Promise<{ userId: string; subject: string }>,
          key?: string,
        ) => {
          const signedIn = async () => {
            const b = browser(PRODUCTION, p.web);
            await signIn(b, PRODUCTION, email, password);
            return b;
          };
          const b = await signedIn();
          return {
            ...p,
            ...(await account()),
            email,
            password,
            key: key ?? (await mintKey(b, PRODUCTION, "Fictional propagation")),
            browser: b,
            signedIn,
          };
        };
        // Alder, the account deleted later, signs up as a person does (an
        // example.com address, so native queues its mail), with a trial; Birch is
        // provisioned as the test account is.
        await clearRates();
        const alder = await (async () => {
          const p = person("alder", "203.0.113.11");
          const email = "propagation-alder@example.com",
            password = "Fictional alder propagation password 518";
          const json = (path: string, body: object) =>
            p.web(ISSUER + path, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Origin: AUTH_ORIGIN,
              },
              body: JSON.stringify(body),
            });
          const signedUp = await json("/sign-up/email", {
            name: "Fictional Alder",
            email,
            password,
          });
          assert.equal(signedUp.status, 200, "native sign-up");
          await drainMail();
          // The mailed link shows a page; its button's POST verifies.
          const page = await p.web(
            mail.findLast((m) => m.kind === "verify")!.url,
            {
              method: "GET",
            },
          );
          assert.equal(page.status, 200, "verification link");
          const token = /name="token" value="([^"]*)"/.exec(
            await page.text(),
          )?.[1];
          assert(token, "verification page");
          const verified = await p.web(AUTH_ORIGIN + "/form/verify-email", {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Origin: AUTH_ORIGIN,
            },
            body: new URLSearchParams({ token }),
          });
          assert.equal(verified.status, 200, "verification");
          assert(
            (await verified.text()).includes(
              "<title>Email verified · Milton</title>",
            ),
            "verification answers with the verified page",
          );
          const subject = (
            await owner.query<{ id: string }>(
              'SELECT id FROM milton_auth."user" WHERE email=$1',
              [email],
            )
          ).rows[0]!.id;
          return side(p, email, password, async () => ({
            subject,
            userId: (
              await lookupIdentityAccount(config, { provider: ISSUER, subject })
            ).userId,
          }));
        })();
        const birch = await (async () => {
          const p = person("birch", "203.0.113.12");
          const email = "propagation-birch@milton-test.invalid";
          const output = join(root, "propagation-birch.env");
          const account = await provisionTestAccount({
            email,
            output,
            owners,
            fetch: p.web,
            report: () => {},
          });
          const { key, password } = await readSecrets(output);
          return side(p, email, password, async () => account, key);
        })();
        type Side = typeof alder | typeof birch;
        const both = [alder, birch];
        const other = (s: Side) => (s === alder ? birch : alder);
        const surfaces = async (s: Side): Promise<Surfaces> => {
          const seen = {
            get_report: await readTool(s.key, "get_report", { intent }),
          } as Surfaces;
          const download = await s.browser.go(PRODUCTION.app + "/download");
          assert.equal(download.status, 200, "TPS.md download");
          seen.download = await download.text();
          const web = await s.browser.follow(PRODUCTION.app + "/tps-report");
          assert.equal(web.status, 200, "web TPS page");
          seen.web = web.html;
          return seen;
        };
        // What the AI surfaces and the download serve, byte for byte (the web
        // page also prints a random joke).
        const served = (seen: Surfaces) =>
          JSON.stringify(
            surfaceNames.filter((s) => s !== "web").map((s) => seen[s]),
          );
        type Outcome = {
          status?: string;
          error?: string;
          memo?: { memo_id: string; kind_id?: string };
        };
        const save = async (s: Side, args: object) =>
          JSON.parse(
            (
              await callTool(s.key, "create_memo", {
                request_id: randomUUID(),
                ...args,
              })
            ).text,
          ) as Outcome;
        // Where each kind of filed text shows: a final in the report and
        // TPS.md; a memo's summary also on the web page.
        const final: Surface[] = ["get_report", "download"];
        const listed: Surface[] = ["get_report", "download", "web"];
        const drafted = (m: string, n: "one" | "two", body: string) => ({
          memo: {
            final: `Fictional ${m} memo ${n}: ${body}`,
            first_draft: `Hi! Hope you are well. Fictional ${m} draft ${n}.`,
            mode: "draft",
            new_kind: "fictional note",
            context: {
              summary: `${m} summary ${n === "one" ? "old" : "two"}`,
              medium: "email",
              audience: "a vendor",
              purpose: "decline",
            },
          },
        });
        // Each filed text and the surfaces that must show it.
        const filed = (m: string): [string, Surface[]][] => [
          [`${m} memo one`, final],
          [`${m} summary old`, listed],
          [`${m} memo two`, final],
          [`${m} summary two`, listed],
        ];
        // After memo one's context corrected and memo two forgotten.
        const edited = (m: string): [string, Surface[]][] => [
          [`${m} memo one`, final],
          [`${m} summary new`, listed],
        ];
        const removed = (m: string) => [
          `${m} summary old`,
          `${m} memo two`,
          `${m} summary two`,
        ];
        // Every miss at once, as surface and text, so a failure names them all.
        const shows = (
          seen: Surfaces,
          texts: [string, Surface[]][],
          when: string,
        ) =>
          assert.deepEqual(
            texts.flatMap(([text, where]) =>
              where
                .filter((s) => !seen[s].includes(text))
                .map((s) => `missing from ${s}: ${text}`),
            ),
            [],
            `${when}: each surface shows the text it should`,
          );
        const never = (seen: Surfaces, texts: string[], when: string) =>
          assert.deepEqual(
            texts.flatMap((text) =>
              surfaceNames
                .filter((s) => seen[s].includes(text))
                .map((s) => `${s}: ${text}`),
            ),
            [],
            `${when}: no surface shows the text`,
          );
        // Nothing of the other account: its marker, account id, native subject or
        // email.
        const isolated = (s: Side, seen: Surfaces, when: string) => {
          const o = other(s);
          never(
            seen,
            [o.marker, o.userId, o.subject, o.email],
            when + " isolation",
          );
        };
        const ids = new Map<Side, { one: string; two: string; kind: string }>();
        for (const s of both) {
          const m = s.marker;
          const one = await save(
            s,
            drafted(m, "one", "the ladder hangs in the barn."),
          );
          const two = await save(
            s,
            drafted(m, "two", "the gate sticks after rain."),
          );
          assert.deepEqual([one.status, two.status], ["saved", "saved"]);
          ids.set(s, {
            one: one.memo!.memo_id,
            two: two.memo!.memo_id,
            kind: one.memo!.kind_id!,
          });
        }
        for (const s of both) {
          const seen = await surfaces(s);
          shows(seen, filed(s.marker), "filed");
          isolated(s, seen, "filed");
        }
        for (const s of both) {
          const m = s.marker;
          const own = ids.get(s)!;
          for (const outcome of [
            await save(s, {
              memo_context: {
                memo_id: own.one,
                context: {
                  summary: `${m} summary new`,
                  medium: "email",
                  audience: "a vendor",
                  purpose: "decline",
                },
              },
            }),
            await save(s, { forget_memos: [own.two] }),
          ])
            assert.equal(outcome.status, "saved");
        }
        const settled = new Map<Side, Surfaces>();
        for (const s of both) {
          const seen = await surfaces(s);
          shows(seen, edited(s.marker), "edited");
          never(seen, removed(s.marker), "edited");
          isolated(s, seen, "edited");
          settled.set(s, seen);
        }
        const state: LoopbackAccountsState = {
          intent,
          alder,
          birch,
          both,
          ids,
          settled,
          mcpPost,
          callTool,
          save,
          surfaces,
          served,
          isolated,
        };
        ctx.loopbackAccounts = state as unknown as Record<string, unknown>;
      },
    },
    {
      name: "isolation-between-accounts",
      description:
        "two accounts' reads (the report, TPS.md, web) never show each other's markers, ids or emails, before or after a forget and a context edit; one account's key cannot correct, forget, file under or read another's memos or kind, and its session cannot name another account or open its memo",
      dependsOn: ["propagation-read-surfaces"],
      run: async (ctx) => {
        const state = ctx.loopbackAccounts as unknown as LoopbackAccountsState;
        const {
          intent,
          alder,
          birch,
          both,
          ids,
          settled,
          callTool,
          save,
          surfaces,
          served,
          isolated,
        } = state;
        {
          // Alder's key aims at Birch's memo and kind; Alder's session names
          // Birch's account and memo. Nothing lands, nothing leaks, and both
          // accounts still serve exactly what they did.
          const target = ids.get(birch)!;
          const context = {
            summary: "Fictional takeover",
            medium: "email",
          };
          const takeover = { final: "Fictional takeover.", context };
          for (const [args, error] of [
            [
              { memo_context: { memo_id: target.one, context } },
              "invalid_memo",
            ],
            [{ forget_memos: [target.one] }, "invalid_memo"],
            [{ memo: { ...takeover, kind_id: target.kind } }, "invalid_kind"],
          ] as const) {
            const outcome = await save(alder, args);
            assert.deepEqual(
              [outcome.status, outcome.error],
              ["failed", error],
              "a save never reaches another account's memos or kinds",
            );
          }
          const aimed = await callTool(alder.key, "get_report", {
            intent: { ...intent, kind_id: target.kind },
          });
          assert.deepEqual(
            [aimed.isError, (JSON.parse(aimed.text) as Outcome).error],
            [true, "invalid_kind"],
            "another account's kind is refused on read",
          );
          assert(
            !aimed.text.includes(birch.marker),
            "another account's kind serves nothing of it",
          );
          const memoPath = `/tps/memo/${target.one}`;
          const own = await birch.browser.follow(PRODUCTION.app + memoPath);
          assert(
            own.status === 200 && own.html.includes(`${birch.marker} memo one`),
            "the memo page shows its own account's memo",
          );
          for (const path of ["/download", "/tps-report", memoPath]) {
            const page = await alder.browser.follow(
              `${PRODUCTION.app}${path}?user=${birch.userId}&subject=${birch.subject}`,
            );
            assert(
              !page.html.includes(birch.marker),
              `${path} names no other account`,
            );
          }
          for (const s of both) {
            const seen = await surfaces(s);
            isolated(s, seen, "after foreign attempts");
            assert.equal(
              served(seen),
              served(settled.get(s)!),
              "both accounts serve exactly what they did",
            );
          }
        }
      },
    },
    {
      name: "account-deletion-leaves-nothing",
      description:
        "account deletion through the app leaves no row referencing the account or its native user (catalog-derived, every one populated first, one listed exclusion), no sign-in grant binding, only pinned id-only leftovers (table, column, rows) and none of its email or text; its key, assistant grant, unredeemed code, app session, native session and password stop working; the assistant registration only it authorized is deleted and a shared one keeps working for the other account without its name or contacts; the other account is untouched",
      dependsOn: ["propagation-read-surfaces"],
      run: async (ctx) => {
        const lb = await ctx.ensureLoopbackServers();
        const {
          owner,
          authOwner,
          appPool,
          url,
          config,
          stripe,
          mail,
          drainMail,
          result,
        } = ctx;
        const { loopback, clearRates, outbound } = lb;
        const state = ctx.loopbackAccounts as unknown as LoopbackAccountsState;
        const {
          intent,
          alder,
          birch,
          ids,
          settled,
          mcpPost,
          callTool,
          surfaces,
          served,
          isolated,
        } = state;
        {
          // Every foreign key to an account (public.users) or to a native user,
          // read from the catalog, so a new table is covered without a list here.
          const references = (
            await owner.query<{
              tbl: string;
              col: string;
              to: "writing" | "native";
              width: number;
            }>(
              `SELECT format('%I.%I',n.nspname,c.relname) tbl, format('%I',a.attname) col,
            CASE WHEN k.confrelid='public.users'::regclass THEN 'writing' ELSE 'native' END "to",
            cardinality(k.conkey) width
          FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
          JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=k.conkey[1]
          WHERE k.contype='f' AND k.confrelid IN ('public.users'::regclass,'milton_auth."user"'::regclass)
          ORDER BY 1,2`,
            )
          ).rows;
          assert(
            references.every((r) => r.width === 1),
            "every account reference is one column",
          );
          const owned = async (s: Side) =>
            Object.fromEntries(
              await Promise.all(
                references.map(async (r) => [
                  `${r.tbl}.${r.col}`,
                  (
                    await owner.query<{ n: number }>(
                      `SELECT count(*)::int n FROM ${r.tbl} WHERE ${r.col}=$1`,
                      [r.to === "writing" ? s.userId : s.subject],
                    )
                  ).rows[0]!.n,
                ]),
              ),
            ) as Record<string, number>;
          // Every column of every base table in every schema, as text, for the
          // account id, the native subject, the email and the marker: a count per
          // column and value. This also finds what a table without a foreign key
          // keeps, but only when it holds rows of this account: a user-owned table
          // with no foreign key that these fixtures never fill is not caught.
          const columns = (
            await owner.query<{ tbl: string; col: string }>(
              `SELECT format('%I.%I',c.table_schema,c.table_name) tbl, format('%I',c.column_name) col
          FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema,table_name)
          WHERE t.table_type='BASE TABLE' AND c.table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2`,
            )
          ).rows;
          const needles = ["account", "subject", "email", "marker"] as const;
          type Found = Partial<Record<(typeof needles)[number], number>>;
          const scan = async (s: Side) => {
            const rows = (
              await owner.query<
                Record<(typeof needles)[number], number> & { at: string }
              >(
                columns
                  .map(
                    ({ tbl, col }) =>
                      `SELECT '${`${tbl}.${col}`.replaceAll("'", "''")}' AS at,` +
                      needles
                        .map(
                          (needle, i) =>
                            `count(*) FILTER (WHERE strpos(${col}::text,$${i + 1})>0)::int ${needle}`,
                        )
                        .join(",") +
                      ` FROM ${tbl}`,
                  )
                  .join(" UNION ALL "),
                [s.userId, s.subject, s.email, s.marker],
              )
            ).rows;
            return Object.fromEntries(
              rows
                .map(
                  (r) =>
                    [
                      r.at,
                      Object.fromEntries(
                        needles.filter((n) => r[n] > 0).map((n) => [n, r[n]]),
                      ) as Found,
                    ] as const,
                )
                .filter(([, found]) => Object.keys(found).length),
            );
          };
          // What these flows leave empty: the Keep memos switch; an AI connected
          // through native OAuth (its client, consent and tokens); a
          // password-reset mail (its mail job and reset proof).
          await owner.query(
            "INSERT INTO memo_settings(user_id,keep_memos) VALUES($1,false)",
            [alder.userId],
          );
          // No voice code writes yet (0019): one recording with every voice row
          // and the marker in its words, so erasure must cascade through each
          // composite foreign key.
          const recording = randomUUID(),
            person = randomUUID(),
            speaker = randomUUID();
          for (const [statement, params] of [
            ["INSERT INTO voice_accounts(user_id) VALUES($1)", []],
            [
              "INSERT INTO voice_byok_keys(user_id,provider,key_version,wrapped_dek,ciphertext,nonce,last4) VALUES($1,'deepgram',1,'\\x01','\\x02',decode(repeat('00',12),'hex'),'wxyz')",
              [],
            ],
            [
              "INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds) VALUES($1,'trial',60)",
              [],
            ],
            [
              "INSERT INTO voice_people(id,user_id,canonical_name) VALUES($2,$1,'Fictional Teammate')",
              [person],
            ],
            [
              "INSERT INTO voice_recordings(id,user_id,sync_seq,title,capture_mode,audio_retention,status,recorded_at) VALUES($2,$1,1,'Fictional standup','dual_track','keep','ready',now())",
              [recording],
            ],
            [
              "INSERT INTO voice_usage_reservations(recording_id,user_id,period_key,reserved_seconds) VALUES($2,$1,'trial',60)",
              [recording],
            ],
            [
              "INSERT INTO voice_stt_jobs(user_id,recording_id,track_role,provider,status) VALUES($1,$2,'system','gemini','completed')",
              [recording],
            ],
            [
              "INSERT INTO voice_speakers(id,user_id,recording_id,raw_label,role,person_id) VALUES($3,$1,$2,'A','remote',$4)",
              [recording, speaker, person],
            ],
            [
              "INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text) VALUES($1,$2,$3,0,0,1000,$4)",
              [recording, speaker, alder.marker],
            ],
            [
              "INSERT INTO voice_chunks(user_id,recording_id,chunk_index,kind,start_ms,end_ms,content) VALUES($1,$2,0,'transcript',0,1000,$3)",
              [recording, alder.marker],
            ],
            [
              "INSERT INTO voice_summaries(user_id,recording_id,version,markdown) VALUES($1,$2,1,$3)",
              [recording, alder.marker],
            ],
          ] as const)
            await owner.query(statement, [alder.userId, ...params]);
          const authCookie = (s: Side) =>
            [...s.cookies]
              .filter(([k, v]) => k.startsWith("auth.meetmilton.com\t") && v)
              .map(([k, v]) => `${k.split("\t")[1]}=${v}`)
              .join("; ");
          const nativeJson = (s: Side, path: string, body: object) =>
            s.web(ISSUER + path, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Origin: AUTH_ORIGIN,
                Cookie: authCookie(s),
              },
              body: JSON.stringify(body),
            });
          // An anonymous registration with a name and a contact, as an assistant
          // registers itself.
          const register = async (client_name: string, contact: string) => {
            await clearRates();
            const registered = await nativeJson(alder, "/oauth2/register", {
              client_name,
              contacts: [contact],
              redirect_uris: ["https://assistant.example.invalid/callback"],
              token_endpoint_auth_method: "client_secret_post",
              scope: "openid offline_access milton:read milton:write",
              grant_types: ["authorization_code", "refresh_token"],
            });
            assert.equal(registered.status, 201, `${client_name} registers`);
            const registration = (await registered.json()) as {
              client_id: string;
              client_secret: string;
            };
            const oauth = await oidc.discovery(
              new URL(ISSUER),
              registration.client_id,
              { id_token_signed_response_alg: "EdDSA" },
              oidc.ClientSecretPost(registration.client_secret),
              {
                [oidc.customFetch]: (target, options) =>
                  loopback("203.0.113.13")(target, options as RequestInit),
                execute: [oidc.enableNonRepudiationChecks],
                timeout: 5,
              },
            );
            return { clientId: registration.client_id, oauth };
          };
          type Registration = Awaited<ReturnType<typeof register>>;
          const assistantScope =
            "openid offline_access milton:read milton:write";
          // One authorization by `s`, consent included, up to the code it returns.
          const authorize = async (s: Side, client: Registration) => {
            await clearRates();
            const state = oidc.randomState(),
              nonce = oidc.randomNonce(),
              pkce = oidc.randomPKCECodeVerifier();
            const authorization = await s.web(
              oidc.buildAuthorizationUrl(client.oauth, {
                redirect_uri: "https://assistant.example.invalid/callback",
                scope: assistantScope,
                resource: config.resource,
                state,
                nonce,
                code_challenge: await oidc.calculatePKCECodeChallenge(pkce),
                code_challenge_method: "S256",
              }).href,
              {
                method: "GET",
                headers: { Accept: "text/html", Cookie: authCookie(s) },
              },
            );
            let destination =
              authorization.headers.get("Location") ??
              ((await authorization.json()) as { url: string }).url;
            if (new URL(destination, AUTH_ORIGIN).pathname === "/consent") {
              // The page shows the request authorize signed, and its form's Deny
              // goes back to the AI; the same query with client_id changed under
              // the old signature gets no form and no client.
              const page = (url: URL) =>
                s.web(url.href, {
                  method: "GET",
                  headers: { Accept: "text/html", Cookie: authCookie(s) },
                });
              const signed = new URL(destination, AUTH_ORIGIN);
              const shown = await page(signed);
              assert.equal(shown.status, 200, "the signed consent page");
              const form = await shown.text();
              assert(
                form.includes(client.clientId),
                "the page names the client",
              );
              const hidden = /name="oauth_query" value="([^"]*)"/.exec(
                form,
              )?.[1];
              assert(hidden, "the form carries the signed query");
              const denied = await s.web(AUTH_ORIGIN + "/form/consent", {
                method: "POST",
                headers: {
                  Accept: "text/html",
                  Origin: AUTH_ORIGIN,
                  Cookie: authCookie(s),
                },
                body: new URLSearchParams({
                  oauth_query: hidden.replaceAll("&amp;", "&"),
                  scope: assistantScope,
                  accept: "false",
                }),
              });
              assert.equal(denied.status, 200, "Deny from the page");
              assert(
                (await denied.text()).includes(
                  "https://assistant.example.invalid/callback?error=access_denied",
                ),
                "Deny returns to the AI",
              );
              const altered = new URL(signed);
              altered.searchParams.set("client_id", "fictional-impostor");
              const refused = await page(altered);
              assert.equal(refused.status, 400, "an altered consent query");
              const refusal = await refused.text();
              assert(
                !refusal.includes("<form") &&
                  !refusal.includes("fictional-impostor") &&
                  !refusal.includes(client.clientId),
                "no form and no client for an altered query",
              );
              const choice = await nativeJson(s, "/oauth2/consent", {
                accept: true,
                scope: assistantScope,
                oauth_query: new URL(
                  destination,
                  AUTH_ORIGIN,
                ).searchParams.toString(),
              });
              assert.equal(choice.status, 200, "assistant consent");
              destination = ((await choice.json()) as { url: string }).url;
            }
            const callback = new URL(destination, AUTH_ORIGIN);
            assert(callback.searchParams.get("code"), "an authorization code");
            return () =>
              oidc.authorizationCodeGrant(
                client.oauth,
                callback,
                {
                  expectedState: state,
                  expectedNonce: nonce,
                  pkceCodeVerifier: pkce,
                },
                { resource: config.resource },
              );
          };
          const connect = async (s: Side, client: Registration) => {
            const grant = await (await authorize(s, client))();
            const refresh_token = grant.refresh_token;
            assert(refresh_token, "an offline assistant grant");
            return { access_token: grant.access_token, refresh_token };
          };
          // A JWT at MCP: its verifier fetches native's JWKS, from the local listener.
          const toolsWith = async (accessToken: string) => {
            const response = await mcpPost(accessToken, "tools/list", {});
            assert.deepEqual(outbound, [], "no request left the machine");
            return response.status === 200
              ? (await result(response)).result.tools?.length
              : response.status;
          };
          // Three registrations: one only this account authorizes, one Birch
          // authorizes too, and one this account disconnected long ago. Alder
          // connects the first and holds an unredeemed code for the second.
          const solo = await register(
            "Fictional propagation assistant",
            "solo-assistant@example.invalid",
          );
          const shared = await register(
            "Fictional shared assistant",
            "shared-assistant@example.invalid",
          );
          const gone = await register(
            "Fictional disconnected assistant",
            "gone-assistant@example.invalid",
          );
          const grant = await connect(alder, solo);
          const outstandingCode = await authorize(alder, shared);
          const birchGrant = await connect(birch, shared);
          // The third is disconnected, and its binding then expires and is swept,
          // as if a month had passed: no consent, token or binding of it is left,
          // and the account's link to it alone remains.
          await connect(alder, gone);
          const disconnect = randomUUID();
          await owner.query(
            `SELECT milton_guard.begin_operation($1,id,"miltonIdentityIncarnation",$2,'disconnect') FROM milton_auth."user" WHERE id=$3`,
            [disconnect, gone.clientId, alder.subject],
          );
          for (let n = 0; ; n++) {
            const { progress } = (
              await owner.query<{ progress: string }>(
                "SELECT milton_guard.cleanup_operation($1,16) AS progress",
                [disconnect],
              )
            ).rows[0]!;
            if (progress === "complete") break;
            assert(n < 8, "the disconnect's cleanup finishes");
          }
          await owner.query(
            "UPDATE milton_guard.authorization_binding SET expires_at=now()-interval '2 days' WHERE client_id=$1",
            [gone.clientId],
          );
          await owner.query("SELECT milton_guard.cleanup_expired(64)");
          assert.deepEqual(
            (
              await owner.query(
                `SELECT (SELECT count(*) FROM milton_guard.authorization_binding WHERE client_id=$1)::int bindings,
             (SELECT count(*) FROM milton_auth."oauthConsent" WHERE "clientId"=$1)::int consents,
             (SELECT count(*) FROM milton_auth."oauthRefreshToken" WHERE "clientId"=$1)::int refresh,
             (SELECT count(*) FROM milton_guard.client_link WHERE client_id=$1)::int links`,
                [gone.clientId],
              )
            ).rows[0],
            { bindings: 0, consents: 0, refresh: 0, links: 1 },
            "after disconnect and expiry only the account's link names the registration",
          );
          const registrations = async () =>
            (
              await owner.query<{
                clientId: string;
                name: string | null;
                contacts: unknown;
              }>(
                'SELECT "clientId",name,contacts FROM milton_auth."oauthClient" WHERE "clientId"=ANY($1) ORDER BY name NULLS LAST',
                [[solo.clientId, shared.clientId, gone.clientId]],
              )
            ).rows;
          assert.deepEqual(
            await registrations(),
            [
              {
                clientId: gone.clientId,
                name: "Fictional disconnected assistant",
                contacts: ["gone-assistant@example.invalid"],
              },
              {
                clientId: solo.clientId,
                name: "Fictional propagation assistant",
                contacts: ["solo-assistant@example.invalid"],
              },
              {
                clientId: shared.clientId,
                name: "Fictional shared assistant",
                contacts: ["shared-assistant@example.invalid"],
              },
            ],
            "every registration keeps the name and contact it sent",
          );
          const soloDependents = async () =>
            (
              await owner.query<Record<string, number>>(
                `SELECT (SELECT count(*) FROM milton_auth."oauthClientResource" WHERE "clientId"=$1)::int resources,
             (SELECT count(*) FROM milton_auth."oauthConsent" WHERE "clientId"=$1)::int consents,
             (SELECT count(*) FROM milton_auth."oauthRefreshToken" WHERE "clientId"=$1)::int refresh,
             (SELECT count(*) FROM milton_guard.authorization_binding WHERE client_id=$1)::int bindings`,
                [solo.clientId],
              )
            ).rows[0]!;
          assert(
            Object.values(await soloDependents()).every((n) => n > 0),
            "the solo registration has dependents before deletion",
          );
          const userInfo = async () =>
            (
              await alder.web(ISSUER + "/oauth2/userinfo", {
                method: "GET",
                headers: { Authorization: "Bearer " + grant.access_token },
              })
            ).status;
          assert.equal(await userInfo(), 200, "the assistant's token works");
          const assistantTools = () => toolsWith(grant.access_token);
          assert.equal(await assistantTools(), 5, "the assistant reaches MCP");
          assert.equal(
            await toolsWith(birchGrant.access_token),
            5,
            "Birch's assistant reaches MCP",
          );
          assert.equal(
            (
              await nativeJson(alder, "/request-password-reset", {
                email: alder.email,
              })
            ).status,
            200,
            "a reset mail",
          );
          await drainMail();
          // Every reference to an account or native user, from the catalog, holds
          // rows of this one, and so do the account-linked columns that have no
          // foreign key; these listed ones only appear during the deletion itself.
          const unreferenced = [
            "milton_app.admission.subject",
            "milton_app.admission.user_id",
            "milton_app.session.subject",
            "milton_auth.verification.value",
            "milton_guard.authorization_binding.origin_user",
            "milton_guard.mail_job.origin_user",
          ];
          // Excluded, with the reason: only native's user-owned client creation
          // sets it, and no exposed endpoint offers that (dynamic registration is
          // anonymous, so the assistant's client above has no owner).
          const unreachable = ['milton_auth."oauthClient"."userId"'];
          const found = await scan(alder);
          assert.deepEqual(
            [
              ...Object.entries(await owned(alder))
                .filter(([at, n]) => n === 0 && !unreachable.includes(at))
                .map(([column]) => column),
              ...unreferenced.filter((at) => !found[at]),
            ],
            [],
            "every account table and column holds rows of it before deletion, so the checks below are not vacuous",
          );
          assert(
            found["public.memos.final"]?.marker &&
              found['milton_auth."user".email']?.email,
            "before deletion the scan finds the account's text and email",
          );
          const birchRows = await owned(birch);
          // The browser session, as the deletion form needs it fresh, kept for replay.
          await clearRates();
          const deleting = await alder.signedIn();
          const held = new Map(alder.cookies);
          const replay = async (target: string) => {
            const u = new URL(target);
            const cookie = [...held]
              .filter(([k, v]) => k.startsWith(u.host + "\t") && v)
              .map(([k, v]) => `${k.slice(u.host.length + 1)}=${v}`)
              .join("; ");
            const response = await loopback("203.0.113.14")(target, {
              method: "GET",
              headers: { Accept: "text/html", Cookie: cookie },
            });
            return { status: response.status, body: await response.text() };
          };
          const download = await replay(PRODUCTION.app + "/download");
          assert(
            download.status === 200 && download.body.includes(alder.marker),
            "replayed session reads",
          );
          assert(
            (await replay(ISSUER + "/get-session")).body.includes(
              alder.subject,
            ),
            "replayed native session",
          );
          const confirm = await deleting.follow(
            PRODUCTION.app + "/account/delete",
          );
          assert.equal(confirm.status, 200, "the deletion page");
          const field = (name: string) =>
            new RegExp(`name="${name}" value="([^"]+)"`).exec(
              confirm.html,
            )![1]!;
          const operation = field("operation");
          // The account holds voice rows, so the app's request ends Stripe
          // and stops; milton-finish's step purges through a stand-in worker
          // that reports nothing left (voice-deletion-purge runs the real
          // one), then erases.
          const started = await deleting.follow(
            PRODUCTION.app + "/account/delete",
            {
              csrf: field("csrf"),
              operation,
              confirm: "delete my account",
            },
          );
          assert.equal(started.status, 202, "the app's request stops");
          const phases: string[] = [];
          const [stalled] = (
            await owner.query<{
              operation_id: string;
              requester_hash: string;
            }>(
              "SELECT operation_id,requester_hash FROM milton_app.lifecycle WHERE operation_id=$1",
              [operation],
            )
          ).rows;
          const finished = await advanceOperation(
            lb.appConfig,
            stalled!,
            undefined,
            finishPurge(
              {
                url: "http://127.0.0.1:9",
                secret: "fictional-voice-purge-secret-0123456789",
                fetch: async (_input, init) => {
                  phases.push(
                    (JSON.parse(String(init.body)) as { phase: string }).phase,
                  );
                  return Response.json({ finished: true });
                },
              },
              Date.now() + RUN_DEADLINE_MS,
            ),
          );
          assert.equal(finished.progress, "complete");
          await backgroundSettled();
          assert.deepEqual(phases, ["pre-erase", "post-erase"]);
          assert.equal(
            (
              await owner.query(
                "SELECT progress FROM milton_app.lifecycle WHERE operation_id=$1",
                [operation],
              )
            ).rows[0].progress,
            "complete",
          );
          // The key, the assistant's grant, the app session and the native session
          // no longer authenticate.
          for (const [method, params] of [
            ["tools/list", {}],
            ["tools/call", { name: "get_report", arguments: { intent } }],
          ] as const) {
            const response = await mcpPost(alder.key, method, params);
            assert.equal(
              response.status,
              401,
              `the deleted account's key: ${method}`,
            );
            assert(
              !(await response.text()).includes(alder.marker),
              `${method} serves nothing of it`,
            );
          }
          assert.notEqual(await userInfo(), 200, "the assistant's token");
          assert.equal(await assistantTools(), 401, "the assistant at MCP");
          await assert.rejects(
            oidc.refreshTokenGrant(solo.oauth, grant.refresh_token, {
              resource: config.resource,
            }),
            "the assistant's refresh token",
          );
          await assert.rejects(outstandingCode(), "the unredeemed code");
          for (const path of ["/", "/tps-report", "/download"]) {
            const page = await replay(PRODUCTION.app + path);
            if (path !== "/")
              assert.notEqual(
                page.status,
                200,
                `the deleted account's session: ${path}`,
              );
            assert(
              !page.body.includes(alder.marker),
              `${path} serves nothing of it`,
            );
          }
          const nativeSession = (await replay(ISSUER + "/get-session")).body;
          assert(
            !nativeSession.includes(alder.subject) &&
              !nativeSession.includes(alder.email),
            "native session ended",
          );
          await clearRates();
          await assert.rejects(
            signIn(
              browser(PRODUCTION, loopback("203.0.113.15")),
              PRODUCTION,
              alder.email,
              alder.password,
            ),
            (e) => e instanceof CheckError && e.code === "sign_in_refused",
            "the deleted account's password signs in to nothing",
          );
          // No row references the account, and only what deletion keeps by design
          // still names it, by its opaque ids alone (never its email or text).
          assert.deepEqual(
            Object.entries(await owned(alder)).filter(([, n]) => n > 0),
            [],
            "no row in a table referencing the account or its native user remains",
          );
          // Each column that may still name it, with its row count: one admission
          // per sign-in and assistant authorization, one mail job per mail sent
          // (verification and reset). No sign-in grant binding remains. Any other
          // column, or another row, fails.
          assert.deepEqual(
            await scan(alder),
            {
              // Admission correlations, reclaimed by later logins after 24 hours.
              "milton_app.admission.subject": { subject: 5 },
              "milton_app.admission.user_id": { account: 5 },
              // The original deletion operation, kept so a retry stays safe.
              "milton_app.lifecycle.subject": { subject: 1 },
              "milton_app.lifecycle.user_id": { account: 1 },
              // Its voice purge record, kept with the operation for the
              // post-erase sweep.
              "milton_app.voice_purge.user_id": { account: 1 },
              // The trial-eligibility fingerprint's first claimant.
              "milton_app.trial_fingerprint.first_user_id": { account: 1 },
              // Sent mail jobs, their payloads already cleared; owner maintenance
              // clears their receipts after 24 hours.
              "milton_guard.mail_job.origin_user": { subject: 2 },
              // Native's records of the deletion and the earlier disconnect.
              "milton_guard.security_operation.origin_user": { subject: 2 },
            },
            "nothing else names the account or holds its text",
          );
          // The registrations only it authorized, the long-disconnected one
          // included, are gone with their dependents; the one Birch also
          // authorized stays, without its name or contact.
          assert.deepEqual(
            await registrations(),
            [{ clientId: shared.clientId, name: null, contacts: null }],
            "the solo and disconnected registrations are deleted and the shared one cleared",
          );
          // A metadata-document refresh writing them back keeps them cleared.
          await owner.query(
            `UPDATE milton_auth."oauthClient" SET name='Fictional restored name',contacts='["restored@example.invalid"]' WHERE "clientId"=$1`,
            [shared.clientId],
          );
          assert.deepEqual(
            await registrations(),
            [{ clientId: shared.clientId, name: null, contacts: null }],
            "a cleared registration stays cleared",
          );
          // So does a deleted one stored again under its client ID, as a client
          // metadata document's rediscovery would.
          await owner.query(
            `INSERT INTO milton_auth."oauthClient"(id,"clientId","redirectUris",name,contacts) VALUES($1,$1,'[]','Fictional restored name','["restored@example.invalid"]')`,
            [solo.clientId],
          );
          assert.deepEqual(
            (
              await owner.query(
                `SELECT name,contacts FROM milton_auth."oauthClient" WHERE "clientId"=$1`,
                [solo.clientId],
              )
            ).rows,
            [{ name: null, contacts: null }],
            "a deleted registration stored again gets no name or contacts",
          );
          await owner.query(
            `DELETE FROM milton_auth."oauthClient" WHERE "clientId"=$1`,
            [solo.clientId],
          );
          assert.deepEqual(
            await soloDependents(),
            { resources: 0, consents: 0, refresh: 0, bindings: 0 },
            "nothing of the solo registration remains",
          );
          // The other account is untouched.
          assert.deepEqual(
            await owned(birch),
            birchRows,
            "the other account keeps every row",
          );
          const seen = await surfaces(birch);
          isolated(birch, seen, "after deletion");
          assert.equal(
            served(seen),
            served(settled.get(birch)!),
            "the other account serves exactly what it did",
          );
          // Birch's connection through the cleared registration keeps working, and
          // Birch can authorize it again.
          assert.equal(
            await toolsWith(birchGrant.access_token),
            5,
            "Birch's assistant still reaches MCP",
          );
          const refreshed = await oidc.refreshTokenGrant(
            shared.oauth,
            birchGrant.refresh_token,
            { resource: config.resource },
          );
          assert.equal(
            await toolsWith(refreshed.access_token),
            5,
            "Birch's refreshed token reaches MCP",
          );
          assert.equal(
            await toolsWith((await connect(birch, shared)).access_token),
            5,
            "Birch reconnects the cleared registration",
          );
          assert.deepEqual(outbound, [], "no request left the machine");
          assert(
            lb.getAdmittedOverLoopback() > 0,
            "sign-ins admitted through milton-admit",
          );
        }
      },
    },
    {
      name: "client-mistake-real-http",
      description:
        "over real HTTP under Node, TRACE on the app gets each route's answer to PUT, a request target with credentials gets a 400 on the app, MCP and admit, and a body that breaks off (a reset, a close mid-body, a malformed chunk) on each gets a 400 or no answer; nothing is logged",
      run: async (ctx) => {
        const lb = await ctx.ensureLoopbackServers();
        const { config, idToken, nativeConfig } = ctx;
        const { ports } = lb;
        {
          // Raw bytes on a socket, as an anonymous client can send them: TRACE,
          // which Node's Request cannot carry, and bodies that break off (a reset,
          // a close mid-body, a malformed chunk). The answer is a 4xx, or none
          // when the client is gone, and nothing is logged at all.
          const logged: string[] = [];
          const saved = { ...console };
          const capture = (...args: unknown[]) => {
            logged.push(args.map(String).join(" "));
          };
          Object.assign(console, {
            error: capture,
            info: capture,
            warn: capture,
            log: capture,
          });
          const send = (
            origin: string,
            head: string[],
            body: string,
            end: "reset" | "close" | "none",
          ) =>
            new Promise<string>((resolve) => {
              const socket = connect(ports.get(origin)!, "127.0.0.1");
              const chunks: Buffer[] = [];
              socket.on("data", (chunk: Buffer) => chunks.push(chunk));
              socket.on("error", () => {});
              socket.on("close", () =>
                resolve(
                  Buffer.concat(chunks)
                    .toString("latin1")
                    .split("\r\n\r\n")[0]!,
                ),
              );
              socket.write(
                [...head, `Host: ${new URL(origin).host}`, "", body].join(
                  "\r\n",
                ),
                () =>
                  setTimeout(() => {
                    if (end === "reset") socket.resetAndDestroy();
                    if (end === "close") socket.end();
                  }, 100),
              );
            });
          const status = (head: string) =>
            /^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? "none";
          const mcpOrigin = new URL(config.resource).origin;
          const posts: [string, string, string[]][] = [
            [config.appOrigin, "/", ["Content-Type: text/plain"]],
            [mcpOrigin, "/mcp", ["Content-Type: application/json"]],
            [
              ADMIT_ORIGIN,
              "/internal/auth/admit",
              [
                `X-Serverless-Authorization: Bearer ${idToken}`,
                `Authorization: Bearer ${nativeConfig.AUTH_ADMISSION_SECRET}`,
                "Content-Type: application/json",
              ],
            ],
          ];
          const seen: string[] = [];
          try {
            // TRACE gets what each route answers any method it does not serve:
            // the same status and Allow as PUT.
            const answer = (head: string) =>
              `${status(head)} allow=${/\r\nallow: ([^\r]*)/i.exec(head)?.[1] ?? "none"}`;
            for (const path of [
              "/tps-report",
              "/health",
              "/milton.css",
              "/.well-known/oauth-protected-resource",
              "/billing/webhook",
              "/no-such-page",
            ]) {
              const asked = (method: string) =>
                send(
                  config.appOrigin,
                  [
                    `${method} ${path} HTTP/1.1`,
                    "Content-Length: 0",
                    "Connection: close",
                  ],
                  "",
                  "none",
                ).then(answer);
              assert.equal(
                await asked("TRACE"),
                await asked("PUT"),
                `TRACE ${path}`,
              );
            }
            // A request target with credentials: Node's Request refuses the URL,
            // as it refuses TRACE, so it is the client's 400 on every role.
            for (const [origin, path, headers] of posts)
              seen.push(
                status(
                  await send(
                    origin,
                    [
                      `POST ${new URL(origin).protocol}//u:p@${new URL(origin).host}${path} HTTP/1.1`,
                      ...headers,
                      "Content-Length: 2",
                      "Connection: close",
                    ],
                    "{}",
                    "none",
                  ),
                ),
              );
            for (const [origin, path, headers] of posts) {
              const post = [`POST ${path} HTTP/1.1`, ...headers];
              const declared = [...post, "Content-Length: 1000"];
              const chunked = [...post, "Transfer-Encoding: chunked"];
              seen.push(
                status(await send(origin, declared, '{"a":', "reset")),
                status(await send(origin, declared, '{"a":', "close")),
                status(
                  await send(origin, chunked, "3\r\n{}\n\r\nzz\r\n", "none"),
                ),
              );
            }
            // Logging follows the closed socket.
            await new Promise((resolve) => setTimeout(resolve, 500));
          } finally {
            Object.assign(console, saved);
          }
          assert.deepEqual(
            seen,
            [
              "400",
              "400",
              "400",
              ...Array(3).fill(["none", "400", "400"]).flat(),
            ],
            "a target with credentials is a 400; a broken body gets a 400 or no answer",
          );
          assert.deepEqual(logged, [], "a client's mistake logs nothing");
        }
      },
    },
  ];
