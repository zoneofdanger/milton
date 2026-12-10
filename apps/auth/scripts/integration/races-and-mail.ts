import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createEmailVerificationToken } from "better-auth/api";
import { transport } from "../../src/adapter.ts";
import { AUTH_ORIGIN, ISSUER } from "../../src/config.ts";
import {
  deliverMail,
  openMail,
  verificationLinkFits,
  type MailJob,
} from "../../src/mail.ts";
import { createProvider } from "../../src/provider.ts";
import {
  digest,
  requestWheres,
  secret,
  TEST_PEER,
  type AuthIntegrationContext,
} from "./context.ts";
import type { IntegrationStage } from "../../../../scripts/integration-runner.mts";

export const racesAndMailStages: readonly IntegrationStage<AuthIntegrationContext>[] =
  [
    {
      name: "verification-read-delete-recreate-race",
      description:
        "verification read/delete/recreate race and retained old proof cannot verify replacement",
      run: async (ctx) => {
        const service = await ctx.ensureService();
        const context = await service.provider.$context;
        const { p, authPool, appPool, call, mail } = ctx;
        // PR-02: pause only the real native user lookup, after adapter provenance capture.
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        await call("/sign-up/email", {
          email: "verification-race@example.com",
          password: "Fictional verification race password",
          name: "Fictional race",
        });
        const verificationMail = mail.findLast(
          (m) =>
            m.kind === "verify" && m.to === "verification-race@example.com",
        );
        assert(verificationMail);
        const originalUser = (
          await authPool.query(
            'select id,"miltonIdentityIncarnation" as incarnation from milton_auth."user" where email=$1',
            ["verification-race@example.com"],
          )
        ).rows[0];
        assert(originalUser);
        let reached!: () => void, release!: () => void;
        const atRead = new Promise<void>((r) => {
            reached = r;
          }),
          continueRead = new Promise<void>((r) => {
            release = r;
          });
        const originalFind = context.internalAdapter.findUserByEmail;
        context.internalAdapter.findUserByEmail = async (...args) => {
          const result = await originalFind(...args);
          if (args[0] === "verification-race@example.com") {
            reached();
            await continueRead;
          }
          return result;
        };
        const pending = service.handler(
          new Request(verificationMail.url),
          TEST_PEER,
        );
        await atRead;
        const deletion = randomUUID();
        await appPool.query(
          "select milton_guard.begin_operation($1,$2,$3,null,$4)",
          [deletion, originalUser.id, originalUser.incarnation, "delete"],
        );
        for (let n = 0; n < 8; n++) {
          const r = await appPool.query(
            "select milton_guard.cleanup_operation($1,2) as progress",
            [deletion],
          );
          if (r.rows[0].progress === "complete") break;
          if (n === 7) throw new Error("race_fixture_cleanup_bound");
        }
        await p.owner.query(
          `insert into milton_auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") values('replacement-race','Fictional replacement','verification-race@example.com',false,now(),now())`,
        );
        release();
        await pending;
        context.internalAdapter.findUserByEmail = originalFind;
        assert.equal(
          (
            await authPool.query(
              'select "emailVerified" as verified from milton_auth."user" where id=$1',
              ["replacement-race"],
            )
          ).rows[0].verified,
          false,
        );
        await service.handler(new Request(verificationMail.url), TEST_PEER);
        assert.equal(
          (
            await authPool.query(
              'select "emailVerified" as verified from milton_auth."user" where id=$1',
              ["replacement-race"],
            )
          ).rows[0].verified,
          false,
        );
      },
    },
    {
      name: "reset-issuance-provenance-rollback",
      description:
        "reset issuance provenance, all generation advances, independence and atomic consumption rollback",
      dependsOn: ["github-social-sessions-freshness"],
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const context = await service.provider.$context;
        const socialUser = ctx.socialUser!;
        const { p, authPool, appPool, mail, drain, tokenOf, email } = ctx;
        // PR-03: actual native requests; private barriers/faults wrap native methods only.
        {
          const target = "reset-fence@example.com";
          let current = "Fictional reset fence original password";
          const resetCall = async (
            path: string,
            body: Record<string, unknown>,
            attached = "",
          ) => {
            const response = await service.handler(
              new Request(ISSUER + path, {
                method: "POST",
                headers: {
                  origin: AUTH_ORIGIN,
                  "content-type": "application/json",
                  cookie: attached,
                },
                body: JSON.stringify(body),
              }),
              TEST_PEER,
            );
            await drain();
            return response;
          };
          const clearRates = () =>
            p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
          const issue = async (address = target) => {
            assert.equal(
              (
                await resetCall(
                  "/request-password-reset",
                  { email: address },
                  ctx.cookie,
                )
              ).status,
              200,
            );
            const message = mail.findLast(
              (m) => m.to === address && m.kind === "reset",
            );
            assert(message);
            return tokenOf(message.url);
          };
          const redeem = (
            token: string,
            next = "Fictional reset fence replacement password",
          ) =>
            resetCall(
              "/reset-password",
              { token, newPassword: next },
              ctx.cookie,
            );
          const signin = async () => {
            const response = await resetCall("/sign-in/email", {
              email: target,
              password: current,
            });
            assert.equal(response.status, 200);
            return response.headers
              .getSetCookie()
              .map((v) => v.split(";")[0])
              .join("; ");
          };
          await clearRates();
          await resetCall("/sign-up/email", {
            email: target,
            password: current,
            name: "Fictional reset fence",
          });
          await service.handler(
            new Request(
              mail.findLast((m) => m.to === target && m.kind === "verify")!.url,
            ),
            TEST_PEER,
          );
          const targetId = (
            await authPool.query(
              'select id from milton_auth."user" where email=$1',
              [target],
            )
          ).rows[0].id;
          const first = await issue(),
            second = await issue();
          const attached = await signin();
          assert.equal(
            (
              await resetCall(
                "/change-password",
                {
                  currentPassword: current,
                  newPassword: "Fictional reset fence changed password",
                },
                attached,
              )
            ).status,
            200,
          );
          current = "Fictional reset fence changed password";
          assert.equal(
            (await redeem(first)).status,
            400,
            "older unused link must not undo a later native password change",
          );
          assert.equal((await redeem(second)).status, 400);
          await clearRates();
          const sibling = await issue(),
            winner = await issue();
          assert.equal((await redeem(winner)).status, 200);
          current = "Fictional reset fence replacement password";
          assert.equal(
            (await redeem(sibling)).status,
            400,
            "native reset invalidates sibling link",
          );
          // A request paused after the original native user read cannot restamp authority.
          await clearRates();
          const originalLookup = context.internalAdapter.findUserByEmail;
          let read!: () => void, resume!: () => void;
          const atRead = new Promise<void>((r) => {
            read = r;
          });
          const continued = new Promise<void>((r) => {
            resume = r;
          });
          context.internalAdapter.findUserByEmail = async (...args) => {
            const result = await originalLookup(...args);
            if (args[0] === target) {
              read();
              await continued;
            }
            return result;
          };
          const before = mail.length;
          const late = resetCall("/request-password-reset", { email: target });
          await atRead;
          context.internalAdapter.findUserByEmail = originalLookup;
          try {
            const freshCookie = await signin();
            assert.equal(
              (
                await resetCall(
                  "/change-password",
                  {
                    currentPassword: current,
                    newPassword: "Fictional reset fence latest password",
                  },
                  freshCookie,
                )
              ).status,
              200,
            );
            current = "Fictional reset fence latest password";
          } finally {
            resume();
          }
          const lateResult = await late;
          assert(lateResult.status >= 400, "late issuance must refuse");
          assert.equal(mail.length, before, "stale issuance sends no proof");
          // A redemption that already read its row must still consume under the parent lock.
          await clearRates();
          const racing = await issue();
          const originalVerification =
            context.internalAdapter.findVerificationValue;
          let proofRead!: () => void, proofResume!: () => void;
          const proofBarrier = new Promise<void>((r) => {
            proofRead = r;
          });
          const proofContinued = new Promise<void>((r) => {
            proofResume = r;
          });
          context.internalAdapter.findVerificationValue = async (...args) => {
            const result = await originalVerification(...args);
            if (args[0] === "reset-password:" + racing) {
              proofRead();
              await proofContinued;
            }
            return result;
          };
          const pausedRedemption = redeem(racing);
          await proofBarrier;
          context.internalAdapter.findVerificationValue = originalVerification;
          try {
            const latestCookie = await signin();
            assert.equal(
              (
                await resetCall(
                  "/change-password",
                  {
                    currentPassword: current,
                    newPassword: "Fictional reset race winning password",
                  },
                  latestCookie,
                )
              ).status,
              200,
            );
            current = "Fictional reset race winning password";
          } finally {
            proofResume();
          }
          assert.equal(
            (await pausedRedemption).status,
            400,
            "already-read proof is invalidated before consumption",
          );
          // Another user's proof survives; failed post-write transaction restores all state.
          await clearRates();
          const independent = await issue(email);
          const retry = await issue(),
            retained = await issue();
          await signin();
          const snapshot = async () =>
            (
              await p.owner.query(
                `select
      (select row_to_json(u) from milton_auth."user" u where id=$1) as u,
      (select jsonb_agg(to_jsonb(a) order by id) from milton_auth.account a where "userId"=$1) as a,
      (select jsonb_agg(to_jsonb(s) order by id) from milton_auth.session s where "userId"=$1) as s,
      (select jsonb_agg(to_jsonb(v) order by id) from milton_auth.verification v where value=$1) as v`,
                [targetId],
              )
            ).rows;
          const beforeRollback = digest(await snapshot());
          const updatePassword = context.internalAdapter.updatePassword;
          context.internalAdapter.updatePassword = async (...args) => {
            await updatePassword(...args);
            throw new Error("fictional_post_write_failure");
          };
          try {
            assert.equal((await redeem(retry)).status, 503);
          } finally {
            context.internalAdapter.updatePassword = updatePassword;
          }
          assert.equal(
            digest(await snapshot()),
            beforeRollback,
            "consumption/password/generation/sessions/siblings rollback together",
          );
          assert.equal((await redeem(retry)).status, 200);
          assert.equal((await redeem(retained)).status, 400);
          assert.equal(
            (
              await redeem(
                independent,
                "Fictional independent recovered password",
              )
            ).status,
            200,
            "unrelated SSO cookie does not bind public recovery target",
          );
          // First password and unlink are real native handlers too.
          await clearRates();
          const firstEmail = "social-only@example.com";
          const login = await resetCall("/sign-in/email", {
            email: firstEmail,
            password: "First fictional social password 321",
          });
          assert.equal(login.status, 200);
          const socialCookie = login.headers
            .getSetCookie()
            .map((v) => v.split(";")[0])
            .join("; ");
          const socialMethods = (
            await authPool.query(
              'select id,"providerId" as provider from milton_auth.account where "userId"=$1',
              [socialUser.user.id],
            )
          ).rows;
          const oldCredential = socialMethods.find(
            (v) => v.provider === "credential",
          );
          assert(oldCredential);
          const preUnlink = [await issue(firstEmail), await issue(firstEmail)];
          assert.equal(
            (
              await resetCall(
                "/unlink-account",
                { accountId: oldCredential.id },
                socialCookie,
              )
            ).status,
            200,
          );
          for (const token of preUnlink)
            assert.equal((await redeem(token)).status, 400);
          await clearRates();
          const preFirst = await issue(firstEmail),
            firstPassword = await issue(firstEmail);
          assert.equal(
            (
              await redeem(
                firstPassword,
                "Fictional fresh first social password",
              )
            ).status,
            200,
          );
          assert.equal((await redeem(preFirst)).status, 400);
          await clearRates();
          const providerLogin = await resetCall("/sign-in/email", {
            email: firstEmail,
            password: "Fictional fresh first social password",
          });
          assert.equal(providerLogin.status, 200);
          const providerCookie = providerLogin.headers
            .getSetCookie()
            .map((v) => v.split(";")[0])
            .join("; ");
          const githubMethod = (
            await authPool.query(
              `select id from milton_auth.account where "userId"=$1 and "providerId"='github'`,
              [socialUser.user.id],
            )
          ).rows[0];
          assert(githubMethod);
          const preProviderUnlink = [
            await issue(firstEmail),
            await issue(firstEmail),
          ];
          assert.equal(
            (
              await resetCall(
                "/unlink-account",
                { accountId: githubMethod.id },
                providerCookie,
              )
            ).status,
            200,
          );
          for (const token of preProviderUnlink)
            assert.equal(
              (await redeem(token)).status,
              400,
              "native provider unlink retires retained proofs",
            );
          await clearRates();
          const preGlobal = await issue();
          await p.owner.query(
            'update milton_auth."user" set "miltonSecurityGeneration"=milton_credential.next_fence() where id=$1',
            [targetId],
          );
          assert.equal(
            (await redeem(preGlobal)).status,
            400,
            "all global generation paths invalidate reset proof",
          );
          const preDelete = await issue();
          const inc = (
            await authPool.query(
              'select "miltonIdentityIncarnation" as i from milton_auth."user" where id=$1',
              [targetId],
            )
          ).rows[0].i;
          // Seventeen sessions and a grant binding, so bounded cleanup takes more
          // than one call: no call may leave the user without its binding.
          const fixture = await p.owner.connect();
          try {
            await fixture.query("begin");
            await fixture.query(
              "select set_config('credential.locked',$1,true)",
              [targetId],
            );
            await fixture.query(
              `insert into milton_auth.session(id,"expiresAt",token,"createdAt","updatedAt","userId","miltonIdentityIncarnation","miltonSecurityGeneration") select 'fictional-cleanup-'||g,now()+interval '1 day','fictional-cleanup-'||g,now(),now(),u.id,u."miltonIdentityIncarnation",u."miltonSecurityGeneration" from milton_auth."user" u,generate_series(1,17) g where u.id=$1`,
              [targetId],
            );
            await fixture.query(
              `insert into milton_guard.authorization_binding(flow_key,origin_user,origin_session,"miltonIdentityIncarnation","miltonSecurityGeneration",client_id,resources,requested_scopes,state) select 'fictional-cleanup-flow',id,'fictional-cleanup-1',"miltonIdentityIncarnation","miltonSecurityGeneration",'fictional-cleanup-client','{}','{}','active' from milton_auth."user" where id=$1`,
              [targetId],
            );
            await fixture.query("commit");
          } finally {
            fixture.release();
          }
          const operation = randomUUID();
          await appPool.query(
            "select milton_guard.begin_operation($1,$2,$3,null,'delete')",
            [operation, targetId, inc],
          );
          const left = async () =>
            (
              await p.owner.query(
                `select exists(select 1 from milton_auth."user" where id=$1) as "user",(select count(*)::int from milton_guard.authorization_binding where origin_user=$1) as bindings`,
                [targetId],
              )
            ).rows[0] as { user: boolean; bindings: number };
          let calls = 0;
          for (let n = 0; n < 8; n++) {
            calls++;
            const done =
              (
                await appPool.query(
                  "select milton_guard.cleanup_operation($1,16) as p",
                  [operation],
                )
              ).rows[0].p === "complete";
            const state = await left();
            assert(
              state.user ? state.bindings >= 1 : state.bindings === 0,
              "bindings go only with the user",
            );
            if (done) break;
          }
          assert(calls > 1, "the cleanup ran in parts");
          assert.equal(
            (
              await authPool.query(
                "select count(*)::int as n from milton_auth.verification where value=$1",
                [targetId],
              )
            ).rows[0].n,
            0,
          );
          assert.equal((await redeem(preDelete)).status, 400);
        }
      },
    },
    {
      name: "durable-mail-receipts-delivery-retention",
      description:
        "uniform durable native mail receipts, swallowed-callback/commit faults, social registration, bounded leased delivery/retry/fence/retention and real-role refusal",
      run: async (ctx) => {
        const service = await ctx.ensureService();
        const {
          p,
          authPool,
          appPool,
          mcpPool,
          config,
          boundaries,
          mailDomain,
          mail,
          drain,
          tokenOf,
        } = ctx;
        // A callback at the mail step's link limit signs up, and its mail carries
        // the security page (every mailed link's callbackURL is rewritten to it);
        // one character more is refused before native, and no account is made.
        // Apostrophes, which the link carries encoded, then letters to the limit.
        {
          const base = AUTH_ORIGIN + "/security?" + "'".repeat(2600);
          const address = "callback-limit@example.com";
          let pad = 0;
          while (
            await verificationLinkFits(base + "a".repeat(pad + 1), address)
          )
            pad++;
          const signUp = async (email: string, callbackURL: string) => {
            await p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            return service.handler(
              new Request(ISSUER + "/sign-up/email", {
                method: "POST",
                headers: {
                  origin: AUTH_ORIGIN,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  email,
                  password: "Fictional callback limit password",
                  name: "Fictional limit",
                  callbackURL,
                }),
              }),
              TEST_PEER,
            );
          };
          const users = async (email: string) =>
            (
              await p.owner.query(
                'select count(*)::int n from milton_auth."user" where email=$1',
                [email],
              )
            ).rows[0].n;
          const over = await signUp(address, base + "a".repeat(pad + 1));
          assert.equal(over.status, 400);
          assert.deepEqual(await over.json(), { error: "invalid_body" });
          assert.equal(await users(address), 0);
          const fits = await signUp(address, base + "a".repeat(pad));
          assert.equal(fits.status, 200);
          assert.equal(await users(address), 1);
          await drain();
          const mailed = mail.findLast((m) => m.to === address);
          assert(mailed);
          assert.equal(
            new URL(mailed.url).searchParams.get("callbackURL"),
            AUTH_ORIGIN + "/security",
          );
        }
        // AR-01: one grouped real-native/PG regression; external provider only is fake.
        {
          const known = "mail-known@example.com",
            unverified = "mail-unverified@example.com";
          const probePassword = "Fictional mail acceptance password";
          const clearRates = () =>
            p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
          const post = async (
            handler: typeof service.handler,
            path: string,
            address: string,
          ) => {
            await clearRates();
            return handler(
              new Request(ISSUER + path, {
                method: "POST",
                headers: {
                  origin: AUTH_ORIGIN,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  email: address,
                  password: probePassword,
                  name: "Fictional mail",
                }),
              }),
              TEST_PEER,
            );
          };
          let providerCalls = 0;
          const noNetwork = createProvider(config, {
            pool: authPool,
            boundaries: {
              mailDomain,
              fetch: async () => {
                providerCalls++;
                throw new Error("request_delivery_forbidden");
              },
            },
          });
          await post(noNetwork.handler, "/sign-up/email", known);
          await post(noNetwork.handler, "/sign-up/email", unverified);
          const last = async () =>
            (
              await p.owner.query<MailJob>(
                "select * from milton_guard.mail_job order by created_at desc,id desc limit 1",
              )
            ).rows[0]!;
          const knownJob = (
            await p.owner.query<MailJob>(
              'select j.* from milton_guard.mail_job j join milton_auth."user" u on u.id=j.origin_user where u.email=$1 order by j.created_at desc limit 1',
              [known],
            )
          ).rows[0]!;
          const knownMessage = await openMail(config.AUTH_SECRET, knownJob);
          const knownURL = knownMessage.text
            .split("\n")[0]!
            .split(": ")
            .slice(1)
            .join(": ");
          assert.equal(
            (await noNetwork.handler(new Request(knownURL), TEST_PEER)).status,
            302,
          );
          const states = (suffix: string) =>
            [
              ["reset-known", "/request-password-reset", known, true],
              [
                "reset-unknown",
                "/request-password-reset",
                "mail-unknown@example.com",
                false,
              ],
              ["reset-unverified", "/request-password-reset", unverified, true],
              [
                "reset-social",
                "/request-password-reset",
                "social-only@example.com",
                true,
              ],
              ["verify-known", "/send-verification-email", known, false],
              [
                "verify-unknown",
                "/send-verification-email",
                "mail-unknown@example.com",
                false,
              ],
              [
                "verify-unverified",
                "/send-verification-email",
                unverified,
                true,
              ],
              ["signup-duplicate-verified", "/sign-up/email", known, false],
              [
                "signup-duplicate-unverified",
                "/sign-up/email",
                unverified,
                false,
              ],
              [
                "signup-new",
                "/sign-up/email",
                `mail-new-${suffix}@example.com`,
                true,
              ],
            ] as const;
          let neutral = "";
          for (const [_label, path, address, real] of states("accepted")) {
            const before = (
              await p.owner.query(
                "select count(*)::int n from milton_guard.mail_job",
              )
            ).rows[0].n;
            const r = await post(noNetwork.handler, path, address);
            assert.equal(r.status, 200);
            const text = await r.text();
            if (!neutral) neutral = text;
            assert.equal(text, neutral);
            assert.equal(
              (
                await p.owner.query(
                  "select count(*)::int n from milton_guard.mail_job",
                )
              ).rows[0].n,
              before + 1,
            );
            const job = await last();
            assert.equal(job.payload !== null, real);
            if (real) {
              assert(job.payload.startsWith("$ba$1$"));
              await openMail(config.AUTH_SECRET, job);
            } else {
              assert.equal(job.state, "noop");
              assert.equal(job.origin_user, null);
            }
          }
          assert.equal(providerCalls, 0);
          // Actual acceptance EXECUTE loss fails for all states, including native paths
          // that swallow callback exceptions and otherwise return generic success.
          const acceptSignature =
            "milton_guard.accept_mail(uuid,text,text,text,text,timestamptz,text)";
          await p.owner.query(
            `revoke execute on function ${acceptSignature} from milton_auth_runtime`,
          );
          try {
            const before = (
              await p.owner.query(
                "select count(*)::int n from milton_guard.mail_job",
              )
            ).rows[0].n;
            for (const [_label, path, address] of states("db-failure")) {
              const { result: r, wheres } = await requestWheres(() =>
                post(noNetwork.handler, path, address),
              );
              assert.deepEqual(wheres, ["mail_queue"]);
              assert.equal(r.status, 503);
              assert.deepEqual(await r.json(), {
                error: "retryable_dependency_failure",
              });
            }
            assert.equal(
              (
                await p.owner.query(
                  "select count(*)::int n from milton_guard.mail_job",
                )
              ).rows[0].n,
              before,
            );
          } finally {
            await p.owner.query(
              `grant execute on function ${acceptSignature} to milton_auth_runtime`,
            );
          }
          for (const fault of [
            "missing",
            "duplicate",
            "invalid",
            "throw",
          ] as const) {
            const faulty = createProvider(config, {
              pool: authPool,
              boundaries: {
                mailDomain,
                beforeMailStash: (s) => {
                  if (fault === "missing") s.users.clear();
                  else if (fault === "duplicate")
                    s.mail = {} as NonNullable<typeof s.mail>;
                  else if (fault === "invalid")
                    s.resetMailProof = { identifier: "wrong", expiresAt: NaN };
                  else throw new Error("fictional_swallowed_callback");
                },
              },
            });
            const { result: r, wheres } = await requestWheres(() =>
              post(faulty.handler, "/request-password-reset", known),
            );
            assert.equal(r.status, 503);
            assert.deepEqual(wheres, ["mail_capture"]);
          }
          const nativeContext = await noNetwork.provider.$context;
          const originalSend =
            nativeContext.options.emailVerification!.sendVerificationEmail;
          nativeContext.options.emailVerification!.sendVerificationEmail =
            async () => {};
          try {
            assert.equal(
              (
                await post(
                  noNetwork.handler,
                  "/sign-up/email",
                  "mail-missing-callback@example.com",
                )
              ).status,
              503,
            );
          } finally {
            nativeContext.options.emailVerification!.sendVerificationEmail =
              originalSend;
          }
          assert.equal(providerCalls, 0);
          // Isolate delivery cases; all fictional earlier jobs become terminal.
          const clearJobs = () =>
            p.owner.query(
              "update milton_guard.mail_job set state='failed',payload=null,lease=null,lease_until=null where state='pending'; update milton_guard.mail_delivery set paused_until='-infinity'",
            );
          const issue = async (address = known) => {
            assert.equal(
              (
                await post(
                  noNetwork.handler,
                  "/request-password-reset",
                  address,
                )
              ).status,
              200,
            );
            return last();
          };
          const due = async (id: string) =>
            p.owner.query(
              "update milton_guard.mail_job set next_at=clock_timestamp()-interval '1 second',lease_until=case when lease is null then null else clock_timestamp()-interval '1 second' end where id=$1",
              [id],
            );
          const worker = (
            send: (
              input: string | URL | Request,
              init?: RequestInit,
            ) => Promise<Response>,
          ) => deliverMail(authPool, config, send);
          // No mail ever goes to a reserved .invalid address, such as the end-to-end
          // test account: a reset for an existing verified one answers exactly as any
          // reset does but queues only the no-op receipt, so delivery sends nothing.
          await clearJobs();
          const reserved = "reserved-reset@milton-test.invalid";
          await p.owner.query(
            `insert into milton_auth."user"(id,name,email,"emailVerified") values('fictional-reserved-user','Fictional',$1,true)`,
            [reserved],
          );
          const reservedReply = await post(
            noNetwork.handler,
            "/request-password-reset",
            reserved,
          );
          assert.equal(reservedReply.status, 200);
          assert.equal(await reservedReply.text(), neutral);
          const reservedReceipt = await last();
          assert.deepEqual(
            [
              reservedReceipt.state,
              reservedReceipt.payload,
              reservedReceipt.origin_user,
            ],
            ["noop", null, null],
            "a reserved recipient's reset queues no message",
          );
          let reservedSends = 0;
          const reservedPass = await worker(async () => {
            reservedSends++;
            return new Response(null, { status: 200 });
          });
          assert.deepEqual([reservedPass.claimed, reservedSends], [0, 0]);
          // A sign-up, then a reset, at a domain DNS says takes no mail answer
          // exactly as any does and queue only the no-op receipt.
          for (const path of ["/sign-up/email", "/request-password-reset"]) {
            const reply = await post(
              noNetwork.handler,
              path,
              "mail-new@no-mail.example",
            );
            assert.equal(reply.status, 200);
            assert.equal(await reply.text(), neutral);
            const receipt = await last();
            assert.deepEqual(
              [receipt.state, receipt.payload],
              ["noop", null],
              `an undeliverable domain queues no message (${path})`,
            );
          }
          // The fourth reset in an hour for one address, each from its own network,
          // answers the same and queues only the no-op receipt.
          await clearRates();
          const queuedResets: boolean[] = [];
          for (const n of [1, 2, 3, 4]) {
            const reply = await noNetwork.handler(
              new Request(ISSUER + "/request-password-reset", {
                method: "POST",
                headers: {
                  origin: AUTH_ORIGIN,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ email: known }),
              }),
              `192.0.2.${n}`,
            );
            assert.equal(reply.status, 200);
            assert.equal(await reply.text(), neutral);
            queuedResets.push((await last()).payload !== null);
          }
          assert.deepEqual(queuedResets, [true, true, true, false]);
          // With Turnstile on, only a token siteverify (faked; no network) passes
          // creates the account and queues its verification.
          let verifications = 0;
          const guarded = createProvider(
            {
              ...config,
              AUTH_TURNSTILE_SITE_KEY: "fictional-site-key",
              AUTH_TURNSTILE_SECRET_KEY: "fictional-turnstile-secret",
            },
            {
              pool: authPool,
              boundaries: {
                mailDomain,
                fetch: async (input, init) => {
                  assert.equal(
                    String(input),
                    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
                  );
                  const { response } = JSON.parse(String(init?.body));
                  verifications++;
                  return Response.json(
                    response === "fictional-pass"
                      ? {
                          success: true,
                          hostname: "auth.meetmilton.com",
                          action: "signup",
                        }
                      : {
                          success: false,
                          "error-codes": ["invalid-input-response"],
                        },
                  );
                },
              },
            },
          );
          {
            for (const [token, status, created] of [
              [undefined, 400, false],
              ["fictional-fail", 403, false],
              ["fictional-pass", 200, true],
            ] as const) {
              await clearRates();
              const address = `turnstile-${token ?? "none"}@example.com`;
              const reply = await guarded.handler(
                new Request(ISSUER + "/sign-up/email", {
                  method: "POST",
                  headers: {
                    origin: AUTH_ORIGIN,
                    "content-type": "application/json",
                    ...(token ? { "x-captcha-response": token } : {}),
                  },
                  body: JSON.stringify({
                    email: address,
                    password: probePassword,
                    name: "Fictional mail",
                  }),
                }),
                TEST_PEER,
              );
              assert.equal(reply.status, status);
              if (created) assert.equal(await reply.text(), neutral);
              const users = await p.owner.query(
                'select id from milton_auth."user" where email=$1',
                [address],
              );
              assert.equal(users.rows.length, created ? 1 : 0);
              if (created) {
                const job = await last();
                assert.equal(job.origin_user, users.rows[0].id);
                assert.equal(job.state, "pending");
              }
            }
            // One network reaches siteverify at most 3 times in 10 s, whatever
            // addresses it names; the fourth is refused before Cloudflare.
            await clearRates();
            const before = verifications;
            const statuses: number[] = [];
            for (const n of [1, 2, 3, 4]) {
              const reply = await guarded.handler(
                new Request(ISSUER + "/sign-up/email", {
                  method: "POST",
                  headers: {
                    origin: AUTH_ORIGIN,
                    "content-type": "application/json",
                    "x-captcha-response": "fictional-fail",
                  },
                  body: JSON.stringify({
                    email: `turnstile-burst-${n}@example.com`,
                    password: probePassword,
                    name: "Fictional mail",
                  }),
                }),
                "192.0.2.77",
              );
              statuses.push(reply.status);
            }
            assert.deepEqual(statuses, [403, 403, 403, 429]);
            assert.equal(verifications - before, 3);
            // One effective sign-up limit (round 3): three sign-ups enter at 0 s
            // and pass siteverify at 4 s, so a native bucket would open 4 s after
            // the wrapper's. At 10 s the wrapper's window has reopened, and nothing
            // else refuses: a fourth gets in, and only the wrapper's limit (3 a
            // window) refuses after that.
            await clearRates();
            const burst = (n: number) =>
              guarded.handler(
                new Request(ISSUER + "/sign-up/email", {
                  method: "POST",
                  headers: {
                    origin: AUTH_ORIGIN,
                    "content-type": "application/json",
                    "x-captcha-response": "fictional-pass",
                  },
                  body: JSON.stringify({
                    email: `turnstile-window-${n}@example.com`,
                    password: probePassword,
                    name: "Fictional mail",
                  }),
                }),
                "192.0.2.78",
              );
            const at0: number[] = [];
            for (const n of [1, 2, 3]) at0.push((await burst(n)).status);
            assert.deepEqual(at0, [200, 200, 200]);
            const outer = createHmac("sha256", config.AUTH_RATE_SECRET)
              .update("turnstile:192.0.2.78")
              .digest("hex");
            await p.owner.query(
              "update milton_guard.rate_bucket set started_at=started_at-case when key=$1 then interval '10 seconds' else interval '6 seconds' end",
              [outer],
            );
            const at10: number[] = [];
            for (const n of [4, 5, 6, 7]) at10.push((await burst(n)).status);
            assert.deepEqual(at10, [200, 200, 200, 429]);
          }
          // L-1: issue and encrypt the original native proof on a clock 30s ahead
          // of PostgreSQL, without editing the proof, envelope or stored job later.
          await clearJobs();
          const dbNow = (
            await p.owner.query("select clock_timestamp() as t")
          ).rows[0].t.getTime();
          const nativeNow = Date.now;
          let skewed: MailJob;
          try {
            Date.now = () => dbNow + 30000;
            assert.equal(
              (
                await post(
                  noNetwork.handler,
                  "/request-password-reset",
                  "skew-unknown@example.com",
                )
              ).status,
              200,
            );
            skewed = await issue();
          } finally {
            Date.now = nativeNow;
          }
          assert.equal(skewed.state, "pending");
          assert.equal(skewed.proof_expires_at.getTime(), dbNow + 3630000);
          assert.equal(
            (await openMail(config.AUTH_SECRET, skewed)).to[0],
            known,
          );
          assert(
            (
              await p.owner.query(
                "select expires_at<=created_at+interval '15 minutes' and expires_at<=proof_expires_at as bounded from milton_guard.mail_job where id=$1",
                [skewed.id],
              )
            ).rows[0].bounded,
          );
          await assert.rejects(
            authPool.query(
              "select milton_guard.accept_mail($1,$2,$3,$4,$5,'infinity',$6)",
              [
                randomUUID(),
                skewed.kind,
                skewed.origin_user,
                skewed.incarnation,
                skewed.generation,
                skewed.payload,
              ],
            ),
            /invalid mail acceptance/,
          );
          for (const failure of [
            "503",
            "timeout",
            "reject",
            "429",
            "429-anomalous",
          ] as const) {
            await clearJobs();
            const job = await issue();
            const throttled = failure.startsWith("429");
            const untouched = throttled ? await issue() : null;
            let originalBody = "",
              originalKey = "";
            const failed = await worker(async (input, init) => {
              assert.equal(String(input), "https://api.resend.com/emails");
              assert.equal(init?.redirect, "error");
              assert(init?.signal);
              originalBody = String(init.body);
              originalKey = new Headers(init.headers).get("idempotency-key")!;
              assert.equal(originalKey, job.id);
              // Visible committed lease, and no database lock over network I/O.
              await p.owner.query(
                "update milton_guard.mail_job set next_at=next_at where id=$1",
                [job.id],
              );
              if (failure === "timeout")
                await new Promise<never>((_, reject) =>
                  init.signal!.addEventListener(
                    "abort",
                    () => reject(new Error("fictional_timeout")),
                    { once: true },
                  ),
                );
              if (failure === "reject") throw new Error("fictional_rejection");
              return new Response(null, {
                status: throttled ? 429 : Number(failure),
                headers: {
                  "retry-after":
                    failure === "429-anomalous" ? "2147483647" : "3000",
                },
              });
            });
            assert.equal(failed.claimed, 1);
            assert.equal(throttled ? failed.throttled : failed.retry, 1);
            if (untouched) {
              assert(
                (
                  await p.owner.query(
                    "select paused_until>clock_timestamp()+interval '2990 seconds' as paused from milton_guard.mail_delivery",
                  )
                ).rows[0].paused,
                "Retry-After outlives a single payload's15-minute deadline",
              );
              const pause = (
                await p.owner.query(
                  "select extract(epoch from paused_until-clock_timestamp())::float8 as seconds from milton_guard.mail_delivery",
                )
              ).rows[0].seconds;
              assert(
                pause <= (failure === "429-anomalous" ? 86400 : 3000),
                "an anomalous Retry-After must not store more than 24 hours",
              );
              assert.equal(
                (
                  await p.owner.query(
                    "select attempts from milton_guard.mail_job where id=$1",
                    [untouched.id],
                  )
                ).rows[0].attempts,
                0,
              );
              assert.equal(
                (
                  await worker(async () => {
                    throw new Error("throttled_claim_must_not_send");
                  })
                ).claimed,
                0,
              );
              if (failure === "429-anomalous") {
                assert(
                  pause > 86390,
                  "worker caps an anomalous header at 24 hours",
                );
                // The SQL boundary must independently cap an auth-runtime caller.
                await p.owner.query(
                  "update milton_guard.mail_delivery set paused_until='-infinity'",
                );
                const direct = (
                  await authPool.query<MailJob>(
                    "select * from milton_guard.claim_mail(1)",
                  )
                ).rows[0]!;
                assert.equal(direct.id, untouched!.id);
                assert.equal(
                  (
                    await authPool.query(
                      "select milton_guard.finish_mail($1,$2,'throttled',2147483647) done",
                      [direct.id, direct.lease],
                    )
                  ).rows[0].done,
                  true,
                );
                assert(
                  (
                    await p.owner.query(
                      "select paused_until>clock_timestamp()+interval '86390 seconds' and paused_until<=clock_timestamp()+interval '24 hours' as bounded from milton_guard.mail_delivery",
                    )
                  ).rows[0].bounded,
                  "direct completion cannot persist an unbounded shared pause",
                );
              }
              await p.owner.query(
                "update milton_guard.mail_job set state='failed',payload=null where id=$1",
                [untouched.id],
              );
              await p.owner.query(
                "update milton_guard.mail_delivery set paused_until='-infinity'",
              );
            }
            await due(job.id);
            const success = await worker(async (_input, init) => {
              assert.equal(
                new Headers(init?.headers).get("idempotency-key"),
                originalKey,
              );
              assert.equal(String(init?.body), originalBody);
              return new Response(null, { status: 200 });
            });
            assert.equal(success.sent, 1);
            assert.equal(
              (
                await p.owner.query(
                  "select payload from milton_guard.mail_job where id=$1",
                  [job.id],
                )
              ).rows[0].payload,
              null,
            );
            assert.equal(
              (
                await worker(async () => {
                  throw new Error("terminal_job_must_not_send");
                })
              ).claimed,
              0,
            );
          }
          // Crash after provider success but before local finish: lease and exact payload
          // survive; only the vendor's keyed semantics can deduplicate the retry.
          await clearJobs();
          const crash = await issue();
          const finishSignature =
            "milton_guard.finish_mail(uuid,uuid,text,integer)";
          let crashBody = "",
            crashKey = "";
          await p.owner.query(
            `revoke execute on function ${finishSignature} from milton_auth_runtime`,
          );
          try {
            await assert.rejects(
              worker(async (_input, init) => {
                crashBody = String(init?.body);
                crashKey = new Headers(init?.headers).get("idempotency-key")!;
                return new Response(null, { status: 200 });
              }),
            );
          } finally {
            await p.owner.query(
              `grant execute on function ${finishSignature} to milton_auth_runtime`,
            );
          }
          const oldLease = (
            await p.owner.query(
              "select lease from milton_guard.mail_job where id=$1",
              [crash.id],
            )
          ).rows[0].lease;
          assert.equal(
            (await authPool.query("select * from milton_guard.claim_mail(1)"))
              .rowCount,
            0,
          );
          await due(crash.id);
          assert.equal(
            (
              await worker(async (_input, init) => {
                assert.equal(String(init?.body), crashBody);
                assert.equal(
                  new Headers(init?.headers).get("idempotency-key"),
                  crashKey,
                );
                return new Response(null, { status: 200 });
              })
            ).sent,
            1,
          );
          assert.equal(
            (
              await authPool.query(
                "select milton_guard.finish_mail($1,$2,'failed',0) done",
                [crash.id, oldLease],
              )
            ).rows[0].done,
            false,
          );
          // Expiry, unreadable key and authenticated envelope/row binding failures.
          for (const failure of [
            "expiry",
            "key",
            "binding",
            "attempts",
          ] as const) {
            await clearJobs();
            const job = await issue();
            if (failure === "expiry")
              await p.owner.query(
                "update milton_guard.mail_job set expires_at=clock_timestamp()-interval '1 second' where id=$1",
                [job.id],
              );
            if (failure === "attempts")
              await p.owner.query(
                "update milton_guard.mail_job set attempts=5 where id=$1",
                [job.id],
              );
            if (failure === "binding") {
              const different = await issue();
              await p.owner.query(
                "update milton_guard.mail_job set payload=$1 where id=$2",
                [different.payload, job.id],
              );
              await p.owner.query(
                "update milton_guard.mail_job set state='failed',payload=null where id=$1",
                [different.id],
              );
            }
            const result = await deliverMail(
              authPool,
              {
                ...config,
                AUTH_SECRET: failure === "key" ? secret() : config.AUTH_SECRET,
              },
              async () => {
                throw new Error("terminal_must_not_send");
              },
            );
            assert.equal(result.sent, 0);
            assert.equal(
              (
                await p.owner.query(
                  "select payload from milton_guard.mail_job where id=$1",
                  [job.id],
                )
              ).rows[0].payload,
              null,
            );
          }
          // Native password reset immediately retires sibling native proofs; queued
          // messages are fenced lazily, without a user FK/cascade or late re-binding.
          await clearJobs();
          const sibling = await issue(),
            redeemJob = await issue();
          const redeemBody = await openMail(config.AUTH_SECRET, redeemJob);
          const redeemURL = redeemBody.text
            .split("\n")[0]!
            .split(": ")
            .slice(1)
            .join(": ");
          const redemption = await noNetwork.handler(
            new Request(ISSUER + "/reset-password", {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                token: tokenOf(redeemURL),
                newPassword: "Fictional changed mail password",
              }),
            }),
            TEST_PEER,
          );
          assert.equal(redemption.status, 200);
          // deliverMail swallows a failed send as a retry, so count the attempts:
          // a fenced message is never handed to the provider at all.
          let fencedSends = 0;
          await worker(async () => {
            fencedSends++;
            throw new Error("fenced_generation_must_not_send");
          });
          await worker(async () => {
            fencedSends++;
            throw new Error("fenced_generation_must_not_send");
          });
          assert.equal(fencedSends, 0);
          assert.equal(
            (
              await p.owner.query(
                "select state from milton_guard.mail_job where id=$1",
                [sibling.id],
              )
            ).rows[0].state,
            "fenced",
          );
          await clearJobs();
          const recreated = "mail-recreated@example.com";
          await post(noNetwork.handler, "/sign-up/email", recreated);
          const oldJob = await last(),
            operation = randomUUID();
          await appPool.query(
            "select milton_guard.begin_operation($1,$2,$3,null,'delete')",
            [operation, oldJob.origin_user, oldJob.incarnation],
          );
          let complete = false;
          for (let n = 0; n < 16; n++)
            if (
              (
                await appPool.query(
                  "select milton_guard.cleanup_operation($1,16) result",
                  [operation],
                )
              ).rows[0].result === "complete"
            ) {
              complete = true;
              break;
            }
          assert(complete);
          assert.equal(
            (await post(noNetwork.handler, "/sign-up/email", recreated)).status,
            200,
          );
          const replacement = await last();
          assert.notEqual(replacement.origin_user, oldJob.origin_user);
          assert.equal(
            (
              await worker(async (_input, init) => {
                assert.equal(
                  new Headers(init?.headers).get("idempotency-key"),
                  replacement.id,
                  "only the replacement native message may send",
                );
                return new Response(null, { status: 200 });
              })
            ).sent,
            1,
          );
          assert.equal(
            (
              await p.owner.query(
                "select state from milton_guard.mail_job where id=$1",
                [oldJob.id],
              )
            ).rows[0].state,
            "fenced",
          );
          // Actual native unverified social registration calls verification inside its
          // own swallow boundary; the outer callback still durably accepts it.
          await clearJobs();
          const google = (
            await noNetwork.provider.$context
          ).socialProviders.find((p) => p.id === "google")!;
          google.validateAuthorizationCode = async () => ({
            accessToken: "fictional-social-access",
          });
          google.getUserInfo = async () => ({
            user: {
              email: "mail-social-unverified@example.com",
              emailVerified: false,
              name: "Fictional social",
            },
            data: {
              sub: "fictional-unverified-mail-subject",
              email: "mail-social-unverified@example.com",
              email_verified: false,
            },
          });
          const start = await noNetwork.handler(
            new Request(ISSUER + "/sign-in/social", {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                provider: "google",
                callbackURL: AUTH_ORIGIN + "/security",
              }),
            }),
            TEST_PEER,
          );
          const state = new URL(
            ((await start.json()) as { url: string }).url,
          ).searchParams.get("state")!;
          const callback = await noNetwork.handler(
            new Request(
              ISSUER +
                "/callback/google?code=fictional&state=" +
                encodeURIComponent(state),
              {
                headers: {
                  cookie: start.headers
                    .getSetCookie()
                    .map((v) => v.split(";")[0])
                    .join("; "),
                },
              },
            ),
            TEST_PEER,
          );
          assert.equal(callback.status, 302);
          const socialJob = await last();
          assert.equal(socialJob.state, "pending");
          assert.equal(socialJob.kind, "verify");
          const socialBody = await openMail(config.AUTH_SECRET, socialJob);
          assert.equal(socialBody.to[0], "mail-social-unverified@example.com");
          const serialized = JSON.stringify(
            (await p.owner.query("select * from milton_guard.mail_job")).rows,
          );
          for (const raw of [
            known,
            unverified,
            recreated,
            knownURL,
            "mail-social-unverified@example.com",
            "/verify-email?token=",
            "/reset-password/",
          ])
            assert(!serialized.includes(raw));
          for (const runtime of [authPool, appPool, mcpPool])
            for (const query of [
              "select * from milton_guard.mail_job",
              "delete from milton_guard.mail_job",
              "update milton_guard.mail_delivery set paused_until=now()",
              "select milton_guard.cleanup_expired(1)",
            ])
              await assert.rejects(runtime.query(query));
          for (const runtime of [appPool, mcpPool])
            for (const query of [
              "select * from milton_guard.claim_mail(1)",
              "select milton_guard.finish_mail(gen_random_uuid(),gen_random_uuid(),'sent',0)",
              "select milton_guard.accept_mail(gen_random_uuid(),null,null,null,null,null,null)",
            ])
              await assert.rejects(runtime.query(query));
          // Lock/skip behavior is real PostgreSQL, including competing claims.
          await clearJobs();
          const locked = await issue(),
            skipped = await issue();
          const lock = await p.owner.connect();
          try {
            await lock.query("begin");
            await lock.query(
              "select id from milton_guard.mail_job where id=$1 for update",
              [locked.id],
            );
            const picked = (
              await authPool.query<MailJob>(
                "select * from milton_guard.claim_mail(1)",
              )
            ).rows[0]!;
            assert.equal(picked.id, skipped.id);
            await authPool.query(
              "select milton_guard.finish_mail($1,$2,'failed',0)",
              [picked.id, picked.lease],
            );
          } finally {
            await lock.query("rollback");
            lock.release();
          }
          // Expiry/fence and cleanup must LIMIT before mutations, even a large overdue
          // backlog or ciphertext that cannot match its copied job UUID.
          await p.owner.query(
            "insert into milton_guard.mail_job(id,kind,state,origin_user,incarnation,generation,proof_expires_at,payload,expires_at,next_at) select gen_random_uuid(),kind,'pending',origin_user,incarnation,generation,proof_expires_at,payload,clock_timestamp()-interval '1 second',clock_timestamp()-interval '10 minutes' from milton_guard.mail_job cross join generate_series(1,20) where id=$1",
            [locked.id],
          );
          const pendingBefore = (
            await p.owner.query(
              "select count(*)::int n from milton_guard.mail_job where state='pending'",
            )
          ).rows[0].n;
          assert.equal(
            (await authPool.query("select * from milton_guard.claim_mail(3)"))
              .rowCount,
            0,
          );
          assert.equal(
            (
              await p.owner.query(
                "select count(*)::int n from milton_guard.mail_job where state='pending'",
              )
            ).rows[0].n,
            pendingBefore - 3,
          );
          await p.owner.query("select milton_guard.cleanup_expired(3)");
          assert.equal(
            (
              await p.owner.query(
                "select count(*)::int n from milton_guard.mail_job where state='pending'",
              )
            ).rows[0].n,
            pendingBefore - 6,
          );
          for (const limit of [0, 17, null])
            await assert.rejects(
              authPool.query("select * from milton_guard.claim_mail($1)", [
                limit,
              ]),
            );
          await clearJobs();
          // Retention cleanup is bounded even with overdue/terminal receipt backlog.
          for (let n = 0; n < 20; n++)
            await authPool.query(
              "select milton_guard.accept_mail($1,null,null,null,null,null,null)",
              [randomUUID()],
            );
          await p.owner.query(
            "update milton_guard.mail_job set created_at=clock_timestamp()-interval '25 hours',expires_at=clock_timestamp()-interval '25 hours' where state<>'pending'",
          );
          const before = (
            await p.owner.query(
              "select count(*)::int n from milton_guard.mail_job",
            )
          ).rows[0].n;
          await p.owner.query("select milton_guard.cleanup_expired(3)");
          assert.equal(
            (
              await p.owner.query(
                "select count(*)::int n from milton_guard.mail_job",
              )
            ).rows[0].n,
            before - 3,
          );
          assert.equal(providerCalls, 0);
        }
      },
    },
    {
      name: "mailed-link-server-chosen-destination",
      description:
        "the server chooses where a mailed link leads: sign-up, resend and social registration mail one destination, and a followed link, live or dead, lands only there",
      run: async (ctx) => {
        await ctx.ensureService();
        const { p, authPool, config, boundaries, tokenOf } = ctx;
        // The server chooses where a mailed link leads: whatever a request carried,
        // a verification link returns to account security, the destination the
        // app's own forms send, and a followed link, valid or not, goes only there.
        {
          const security = AUTH_ORIGIN + "/security";
          const hostile =
            "/api/auth/oauth2/authorize?client_id=fictional-client&response_type=code";
          const linkFor = (token: string) =>
            ISSUER +
            "/verify-email?token=" +
            token +
            "&callbackURL=" +
            encodeURIComponent(security);
          const guarded = createProvider(config, {
            pool: authPool,
            boundaries,
          });
          const ask = async (path: string, body: Record<string, unknown>) => {
            await p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            return guarded.handler(
              new Request(ISSUER + path, {
                method: "POST",
                headers: {
                  origin: AUTH_ORIGIN,
                  "content-type": "application/json",
                },
                body: JSON.stringify(body),
              }),
              TEST_PEER,
            );
          };
          const seen = new Set<string>();
          const mailed = async (address: string) => {
            const job = (
              await p.owner.query<MailJob>(
                'select j.* from milton_guard.mail_job j join milton_auth."user" u on u.id=j.origin_user where u.email=$1 order by j.created_at desc,j.id desc limit 1',
                [address],
              )
            ).rows[0]!;
            // Each request queued its own message.
            assert(!seen.has(job.id), address);
            seen.add(job.id);
            const url = (await openMail(config.AUTH_SECRET, job)).text
              .split("\n")[0]!
              .split(": ")
              .slice(1)
              .join(": ");
            // The whole link, apart from its token, is the server's.
            assert.equal(url, linkFor(tokenOf(url)), address);
            return url;
          };
          const landing = async (url: string) => {
            const response = await guarded.handler(new Request(url), TEST_PEER);
            assert.equal(response.status, 302, url);
            return response.headers.get("location");
          };
          const person = {
            password: "Fictional callback password",
            name: "Fictional callback",
          };
          // The sign-up form's own request: the honest link.
          const honest = "callback-honest@example.com";
          assert.equal(
            (
              await ask("/sign-up/email", {
                ...person,
                email: honest,
                callbackURL: security,
              })
            ).status,
            200,
          );
          await mailed(honest);
          // A sign-up, a resend or a social registration carrying another
          // destination (a same-origin path, free text, or none) mails the same link.
          const other = "callback-other@example.com";
          assert.equal(
            (
              await ask("/sign-up/email", {
                ...person,
                email: other,
                callbackURL: hostile,
              })
            ).status,
            200,
          );
          const otherLink = await mailed(other);
          let resent = "";
          for (const [email, callbackURL] of [
            [honest, hostile],
            [honest, "/ACCOUNT-LOCKED-call-555-0100-now"],
            [other, undefined],
          ] as const) {
            assert.equal(
              (await ask("/send-verification-email", { email, callbackURL }))
                .status,
              200,
            );
            const url = await mailed(email);
            if (email === honest) resent = url;
          }
          const social = "callback-social@example.com";
          const google = (await guarded.provider.$context).socialProviders.find(
            (v) => v.id === "google",
          )!;
          google.validateAuthorizationCode = async () => ({
            accessToken: "fictional-callback-access",
          });
          google.getUserInfo = async () => ({
            user: {
              email: social,
              emailVerified: false,
              name: "Fictional social",
            },
            data: {
              sub: "fictional-callback-subject",
              email: social,
              email_verified: false,
            },
          });
          const start = await ask("/sign-in/social", {
            provider: "google",
            callbackURL: hostile,
          });
          const state = new URL(
            ((await start.json()) as { url: string }).url,
          ).searchParams.get("state")!;
          const callback = await guarded.handler(
            new Request(
              ISSUER +
                "/callback/google?code=fictional&state=" +
                encodeURIComponent(state),
              {
                headers: {
                  cookie: start.headers
                    .getSetCookie()
                    .map((v) => v.split(";")[0])
                    .join("; "),
                },
              },
            ),
            TEST_PEER,
          );
          assert.equal(callback.status, 302);
          const socialLink = await mailed(social);
          // Each followed link verifies and lands on account security.
          for (const [url, email] of [
            [resent, honest],
            [otherLink, other],
            [socialLink, social],
          ] as const) {
            assert.equal(await landing(url), security);
            assert.equal(
              (
                await p.owner.query(
                  'select "emailVerified" v from milton_auth."user" where email=$1',
                  [email],
                )
              ).rows[0].v,
              true,
            );
          }
          // A social sign-in or link start's other destinations are the server's
          // too: native sends whoever follows its callback with a foreign state to
          // the start's error destination, so a start cannot name one.
          const signedIn = await ask("/sign-in/email", {
            email: other,
            password: person.password,
          });
          assert.equal(signedIn.status, 200);
          const session = signedIn.headers
            .getSetCookie()
            .map((v) => v.split(";")[0])
            .join("; ");
          for (const [path, cookie] of [
            ["/sign-in/social", ""],
            ["/link-social", session],
          ] as const) {
            await p.owner.query(
              'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
            );
            const started = await guarded.handler(
              new Request(ISSUER + path, {
                method: "POST",
                headers: {
                  origin: AUTH_ORIGIN,
                  "content-type": "application/json",
                  ...(cookie ? { cookie } : {}),
                },
                body: JSON.stringify({
                  provider: "google",
                  callbackURL: hostile,
                  errorCallbackURL: hostile,
                  newUserCallbackURL: hostile,
                }),
              }),
              TEST_PEER,
            );
            assert.equal(started.status, 200, path);
            const planted = new URL(
              ((await started.json()) as { url: string }).url,
            ).searchParams.get("state")!;
            // The stored start holds only the server's destination.
            const stored = (
              await p.owner.query<{ value: string }>(
                "select value from milton_auth.verification",
              )
            ).rows
              .map((r) => {
                try {
                  return JSON.parse(r.value) as Record<string, unknown>;
                } catch {
                  return {};
                }
              })
              .filter((v) => v.oauthState === planted);
            assert.equal(stored.length, 1, path);
            assert.equal(stored[0]!.callbackURL, security, path);
            assert.equal(stored[0]!.newUserURL, undefined, path);
            assert.equal(stored[0]!.errorURL, undefined, path);
            assert.equal(
              await landing(
                ISSUER +
                  "/callback/google?state=" +
                  encodeURIComponent(planted),
              ),
              ISSUER + "/error?error=state_mismatch",
              path,
            );
          }
          // A link with a dead token goes nowhere it names either.
          assert.equal(
            await landing(
              ISSUER +
                "/verify-email?token=fictional-dead&callbackURL=" +
                encodeURIComponent(hostile),
            ),
            security + "?error=INVALID_TOKEN",
          );
          assert.equal(
            await landing(
              ISSUER +
                "/reset-password/fictional-dead?callbackURL=" +
                encodeURIComponent(hostile),
            ),
            AUTH_ORIGIN + "/reset-password?error=INVALID_TOKEN",
          );
        }
      },
    },
  ];
