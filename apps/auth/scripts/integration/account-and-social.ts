import assert from "node:assert/strict";
import { createEmailVerificationToken } from "better-auth/api";
import { AUTH_ORIGIN, ISSUER } from "../../src/config.ts";
import { TEST_PEER, type AuthIntegrationContext } from "./context.ts";
import type { IntegrationStage } from "../../../../scripts/integration-runner.mts";

export const accountAndSocialStages: readonly IntegrationStage<AuthIntegrationContext>[] =
  [
    {
      name: "signup-verify-signin",
      description:
        "an AI's signed request survives the sign-up form, the check-email page, verification and the sign-in form to consent; the mailed link's page changes nothing however often it is fetched, its same-origin POST verifies without login and answers with the verified page (again on a second press) or, for a dead or expired token, the didn't-work page, and verified password signin; a session a day past its last renewal is renewed by an AI's or the app's authorize, and consent uses it as it is; an expired one is signed out without an outage",
      run: async (ctx) => {
        const service = await ctx.ensureService();
        const { p, authPool, mail, call, drain, tokenOf, email, config } = ctx;
        const password = ctx.password;
        // The sign-up begins from an AI: authorize sends a signed-out person
        // to sign-in with a signed request, and the sign-up form posts it.
        const pages = await ctx.ensurePages();
        const started = await ctx.documentAuthorize(
          await ctx.documentClient("signup-keeps-connection"),
        );
        const login = new URL(
          started.r.headers.get("location") ??
            ((await started.r.json()) as { url: string }).url,
          AUTH_ORIGIN,
        );
        assert.equal(login.pathname, "/login");
        const request = login.searchParams.toString();
        const form = (action: string, fields: Record<string, string>) =>
          pages.request(AUTH_ORIGIN + "/form/" + action, {
            method: "POST",
            headers: {
              origin: AUTH_ORIGIN,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams(fields).toString(),
          });
        const carried = async (r: Response) =>
          /name="oauth_query" value="([^"]*)"/
            .exec(await r.text())?.[1]
            ?.replaceAll("&amp;", "&");
        const signedUp = await form("signup", {
          name: "Fictional Person",
          email,
          password,
          oauth_query: request,
        });
        await drain();
        assert.equal(signedUp.status, 303);
        const checkEmail = new URL(
          signedUp.headers.get("location")!,
          AUTH_ORIGIN,
        );
        assert.equal(checkEmail.pathname, "/login/check-email");
        assert.equal(checkEmail.search, login.search);
        const waiting = await pages.request(checkEmail.href);
        assert.equal(waiting.status, 200);
        assert.equal(await carried(waiting), request);
        assert.equal(mail.length, 1);
        assert.equal(ctx.cookie, "");
        assert.equal(
          (await call("/sign-in/email", { email, password })).status,
          403,
        );
        // Following the mailed link shows a page and changes nothing, whoever
        // fetches it and however often (a mail scanner or previewer fetches
        // every link); only the page's own POST verifies, and its answer is a
        // page of its own.
        const isVerified = async () =>
          (
            await authPool.query(
              'select "emailVerified" as v from milton_auth."user" where email=$1',
              [email],
            )
          ).rows[0].v as boolean;
        const follow = async (
          url: string,
          headers: Record<string, string> = {},
        ) => {
          const page = await pages.request(url, { headers });
          assert.equal(page.status, 200, "the link shows a page");
          assert.equal(page.headers.getSetCookie().length, 0);
          const token = /name="token" value="([^"]*)"/.exec(
            await page.text(),
          )?.[1];
          assert(token, "the page carries the token");
          return token;
        };
        const confirm = async (token: string, origin = AUTH_ORIGIN) => {
          const r = await pages.request(AUTH_ORIGIN + "/form/verify-email", {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ token }).toString(),
          });
          assert.equal(
            r.headers.getSetCookie().length,
            0,
            "verifying never signs in",
          );
          const html = await r.text();
          return {
            status: r.status,
            page: /<title>([^<]*) · Milton<\/title>/.exec(html)?.[1],
          };
        };
        for (const headers of [
          {},
          {
            "user-agent": "Mozilla/5.0 (compatible; FictionalLinkScanner/1.0)",
          },
          { cookie: "__Secure-better-auth.session_token=fictional" },
          {
            accept: "text/html,application/xhtml+xml",
            "sec-fetch-mode": "navigate",
          },
        ] as Record<string, string>[])
          for (let n = 0; n < 5; n++) {
            assert.equal(
              await follow(mail[0]!.url, headers),
              tokenOf(mail[0]!.url),
            );
            assert.equal(
              await isVerified(),
              false,
              "following the link verifies nothing",
            );
          }
        const linkToken = await follow(mail[0]!.url);
        // Another site's POST is refused as every form's is.
        assert.equal(
          (await confirm(linkToken, "https://evil.example")).status,
          403,
        );
        assert.equal(await isVerified(), false);
        // A garbage or expired token gets the didn't-work page.
        const failed = {
          status: 400,
          page: "Verification link didn’t work",
        };
        assert.deepEqual(await confirm("fictional-garbage"), failed);
        assert.deepEqual(
          await confirm(
            await createEmailVerificationToken(
              config.AUTH_SECRET,
              email,
              undefined,
              -60,
            ),
          ),
          failed,
        );
        assert.equal(await isVerified(), false);
        // The page's POST verifies, after every fetch above.
        const verified = { status: 200, page: "Email verified" };
        assert.deepEqual(await confirm(linkToken), verified);
        assert.equal(await isVerified(), true);
        // A second press of a live link is a success again.
        assert.deepEqual(await confirm(linkToken), verified);
        // Back in the tab that began it, the same request signs in and
        // reaches consent.
        const signedIn = await form("signin", {
          email,
          password: password.normalize("NFKC"),
          oauth_query: request,
        });
        assert.equal(signedIn.status, 200);
        for (const update of signedIn.headers.getSetCookie()) {
          const pair = update.split(";")[0]!;
          ctx.cookies.set(
            pair.slice(0, pair.indexOf("=")),
            pair.slice(pair.indexOf("=") + 1),
          );
        }
        ctx.cookie = [...ctx.cookies].map(([k, v]) => k + "=" + v).join("; ");
        assert(ctx.cookie.includes("__Secure-"));
        const consent = new URL(
          /<a href="([^"]*)">Continue<\/a>/
            .exec(await signedIn.text())![1]!
            .replaceAll("&amp;", "&"),
        );
        assert.equal(consent.pathname, "/consent");
        const screen = await pages.request(consent.href);
        assert.equal(screen.status, 200);
        assert((await screen.text()).includes('action="/form/consent"'));
        const session = (await (await call("/get-session")).json()) as {
          user: { id: string };
          session: { id: string };
        };
        ctx.session = session;
        assert(session.user.id);
        assert(session.session.id);
        const originalFence = (
          await authPool.query(
            'select "miltonIdentityIncarnation" as i,"miltonSecurityGeneration" as g from milton_auth.session where id=$1',
            [session.session.id],
          )
        ).rows[0];
        await p.owner.query(
          `update milton_auth.session set "updatedAt"=now()-interval '2 days',"expiresAt"=now()+interval '1 hour' where id=$1`,
          [session.session.id],
        );
        assert.equal((await call("/get-session")).status, 200);
        const renewed = (
          await authPool.query(
            `select "miltonIdentityIncarnation" as i,"miltonSecurityGeneration" as g,"expiresAt">now()+interval '6 days' as rolling from milton_auth.session where id=$1`,
            [session.session.id],
          )
        ).rows[0];
        assert.equal(renewed.i, originalFence.i);
        assert.equal(renewed.g, originalFence.g);
        assert.equal(renewed.rolling, true);
        {
          // A session two days past its last renewal is renewed where native
          // looks it up, as /get-session renews it: an AI's authorize reaches
          // consent, not sign-in, and the app's authorize issues its code,
          // each extending the row and sending the renewed cookie, as the
          // security page sends its renewed cookie. Consent uses the session
          // as it is (authorize renewed it moments before) and still issues
          // the code.
          const backdate = () =>
            p.owner.query(
              `update milton_auth.session set "updatedAt"=now()-interval '2 days',"expiresAt"=now()+interval '1 hour' where id=$1`,
              [session.session.id],
            );
          const rolling = async () =>
            (
              await authPool.query(
                `select "expiresAt">now()+interval '6 days' as rolling from milton_auth.session where id=$1`,
                [session.session.id],
              )
            ).rows[0].rolling as boolean;
          const renewedCookie = (r: Response) =>
            r.headers
              .getSetCookie()
              .some((c) => /session_token=[^;]+;.*Max-Age=604800/i.test(c));
          await backdate();
          const { r: asked } = await ctx.documentAuthorize(
            await ctx.documentClient("renews-session"),
          );
          const screen = new URL(
            asked.headers.get("location") ??
              ((await asked.json()) as { url: string }).url,
            AUTH_ORIGIN,
          );
          assert.equal(screen.pathname, "/consent", "authorize renews");
          assert.equal(await rolling(), true, "authorize renews the row");
          assert(renewedCookie(asked), "authorize sends the renewed cookie");
          await backdate();
          const chosen = await call("/oauth2/consent", {
            accept: true,
            scope: screen.searchParams.get("scope")!,
            oauth_query: screen.searchParams.toString(),
          });
          assert.equal(chosen.status, 200, "consent with a stale session");
          assert(
            new URL(
              ((await chosen.json()) as { url: string }).url,
            ).searchParams.get("code"),
          );
          assert.equal(await rolling(), false, "consent leaves renewal");
          // The app's own sign-in skips consent: authorize issues its code.
          await backdate();
          const client = await ctx.ensureFixedClient();
          const appGrant = await ctx.authorize(
            {
              client_id: client.AUTH_APP_CLIENT_ID,
              client_secret: client.AUTH_APP_CLIENT_SECRET,
            },
            "openid profile email",
            undefined,
            false,
          );
          assert(appGrant.id_token, "the app's authorize renews");
          assert.equal(await rolling(), true, "the app's authorize renews");
          // A caller that asks for JSON gets the same one answer: the code,
          // with the renewed cookie, and no second run's refusal.
          await backdate();
          const jsonAsk = new URLSearchParams({
            client_id: client.AUTH_APP_CLIENT_ID,
            redirect_uri: "https://app.meetmilton.com/auth/callback",
            response_type: "code",
            scope: "openid profile email",
            code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            code_challenge_method: "S256",
            state: "fictional-json-state",
          });
          const asJson = await call(
            "/oauth2/authorize?" + jsonAsk.toString(),
            undefined,
            { accept: "application/json" },
          );
          const answer = asJson.headers.get("location")
            ? { url: asJson.headers.get("location")! }
            : ((await asJson.json()) as { url?: string; error?: string });
          assert.equal(
            answer.error,
            undefined,
            "a JSON authorize is not refused",
          );
          assert(asJson.status < 400, "a JSON authorize is not refused");
          assert(
            new URL(answer.url!, AUTH_ORIGIN).searchParams.get("code"),
            "a JSON authorize issues its code",
          );
          assert.equal(await rolling(), true, "a JSON authorize renews");
          assert(renewedCookie(asJson), "a JSON authorize sends the cookie");
          // The browser's authorize answers once too: its body is not a
          // second run's refusal.
          await backdate();
          jsonAsk.set("state", "fictional-html-state");
          const asPage = await call(
            "/oauth2/authorize?" + jsonAsk.toString(),
            undefined,
            { accept: "text/html", "sec-fetch-mode": "navigate" },
          );
          assert.equal(asPage.status, 302);
          assert(
            new URL(asPage.headers.get("location")!).searchParams.get("code"),
          );
          assert(!(await asPage.text()).includes("invalid_grant"));
          // A refused account form keeps the cookie native renewed: the page
          // that replaces native's refusal sends it.
          await backdate();
          const refusedChange = await pages.request(
            AUTH_ORIGIN + "/form/change",
            {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                cookie: ctx.cookie,
                "content-type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({
                currentPassword: "Not the fictional password 000",
                newPassword: "Another fictional password 456",
              }).toString(),
            },
          );
          assert.equal(refusedChange.status, 400);
          assert.equal(await rolling(), true, "a refused form renews the row");
          assert(
            renewedCookie(refusedChange),
            "a refused form sends the renewed cookie",
          );
          await backdate();
          const security = await pages.request(AUTH_ORIGIN + "/security", {
            headers: { cookie: ctx.cookie },
          });
          assert.equal(security.status, 200);
          assert.equal(await rolling(), true, "security renews the row");
          assert(renewedCookie(security), "security sends the renewed cookie");
        }
        {
          // An account holds at most 64 sessions: the 65th sign-in is refused.
          const c = await p.owner.connect();
          try {
            await c.query("begin");
            await c.query("select set_config('credential.locked',$1,true)", [
              session.user.id,
            ]);
            await c.query(
              `insert into milton_auth.session(id,"userId",token,"expiresAt","createdAt","updatedAt","miltonIdentityIncarnation","miltonSecurityGeneration")
         select 'fictional-filler-'||n,u.id,md5(random()::text||n),now()+interval '1 hour',now(),now(),u."miltonIdentityIncarnation",u."miltonSecurityGeneration"
         from generate_series(1,63) n cross join milton_auth."user" u where u.id=$1`,
              [session.user.id],
            );
            await c.query("commit");
          } finally {
            c.release();
          }
          // From its own address, so the sign-in bucket the suite uses is untouched.
          const refused = await service.handler(
            new Request(ISSUER + "/sign-in/email", {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify({ email, password }),
            }),
            "198.51.100.64",
          );
          assert.notEqual(refused.status, 200, "a 65th session");
          const count = async () =>
            (
              await p.owner.query(
                'select count(*)::int as n from milton_auth.session where "userId"=$1',
                [session.user.id],
              )
            ).rows[0].n;
          assert.equal(await count(), 64);
          await p.owner.query(
            "delete from milton_auth.session where id like 'fictional-filler-%'",
          );
          assert.equal(await count(), 1);
        }
        {
          // One address takes at most 10 attempts a minute, however many networks
          // ask: the 11th, from an eleventh network, is refused.
          const guessed: number[] = [];
          for (let n = 1; n <= 11; n++)
            guessed.push(
              (
                await service.handler(
                  new Request(ISSUER + "/sign-in/email", {
                    method: "POST",
                    headers: {
                      origin: AUTH_ORIGIN,
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      email: "fictional-guessed@example.com",
                      password: "A fictional wrong password " + n,
                    }),
                  }),
                  "203.0.113." + n,
                )
              ).status,
            );
          assert(guessed.slice(0, 10).every((s) => s !== 429));
          assert.equal(guessed[10], 429);
        }
        {
          // A signed-in, verified person asking to resend to their own address gets
          // the generic answer, not native's "already verified".
          const resent = await service.handler(
            new Request(ISSUER + "/send-verification-email", {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                "content-type": "application/json",
                cookie: ctx.cookie,
              },
              body: JSON.stringify({ email }),
            }),
            "198.51.100.65",
          );
          assert.equal(resent.status, 200);
        }
        {
          // A browser holding a session that expired but is not yet cleaned
          // up is simply signed out: native removes that row and clears the
          // cookie, the security page sends it to sign-in, and nothing is
          // logged as Milton's failure.
          const signedIn = await service.handler(
            new Request(ISSUER + "/sign-in/email", {
              method: "POST",
              headers: {
                origin: AUTH_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify({ email, password }),
            }),
            "198.51.100.66",
          );
          assert.equal(signedIn.status, 200);
          const expired = signedIn.headers
            .getSetCookie()
            .map((c) => c.split(";")[0]!)
            .join("; ");
          const { id } = (
            await p.owner.query(
              'select id from milton_auth.session where "userId"=$1 and id<>$2',
              [session.user.id, session.session.id],
            )
          ).rows[0];
          assert(id);
          await p.owner.query(
            `update milton_auth.session set "expiresAt"=now()-interval '1 minute' where id=$1`,
            [id],
          );
          const logged: unknown[][] = [];
          const error = console.error;
          console.error = (...line: unknown[]) => void logged.push(line);
          try {
            const page = await pages.request(AUTH_ORIGIN + "/security", {
              headers: { cookie: expired },
            });
            assert.equal(page.status, 303, "an expired session is signed out");
            assert.equal(page.headers.get("location"), "/login");
            assert(
              page.headers
                .getSetCookie()
                .some((c) => /session_token=;.*Max-Age=0/i.test(c)),
              "the expired session's cookie is cleared",
            );
          } finally {
            console.error = error;
          }
          assert.deepEqual(logged, []);
          assert.equal(
            (
              await authPool.query(
                "select count(*)::int as n from milton_auth.session where id=$1",
                [id],
              )
            ).rows[0].n,
            0,
          );
        }
      },
    },
    {
      name: "password-cas-rotates-session",
      description:
        "native password CAS rotates current session even false flag",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const { call } = ctx;
        assert.equal(
          (
            await call("/change-password", {
              currentPassword: ctx.password,
              newPassword: "A different fictional password 123",
              revokeOtherSessions: false,
            })
          ).status,
          200,
        );
        assert.equal((await call("/get-session")).status, 200);
        ctx.password = "A different fictional password 123";
      },
    },
    {
      name: "recovery-one-use-fences-session",
      description:
        "native recovery one-use consumes proof and fences previous session",
      run: async (ctx) => {
        await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const { p, mail, call, tokenOf, email } = ctx;
        // The server chooses the reset link's destination, whatever the request named.
        await call("/request-password-reset", {
          email,
          redirectTo: "/ACCOUNT-LOCKED-call-555-0100-now",
        });
        const reset = mail.findLast((m) => m.kind === "reset");
        assert(reset);
        assert.equal(
          reset.url,
          `${ISSUER}/reset-password/${tokenOf(reset.url)}?callbackURL=${encodeURIComponent(AUTH_ORIGIN + "/reset-password")}`,
        );
        const resetRowsBeforeGet = (
          await p.owner.query(
            "select count(*)::int n from milton_auth.verification where identifier like 'reset-password:%'",
          )
        ).rows[0].n;
        const resetRedirect = await service.handler(
          new Request(reset.url),
          TEST_PEER,
        );
        assert.equal(
          resetRedirect.status,
          302,
          "original native reset URL must redirect",
        );
        const resetLocation = new URL(resetRedirect.headers.get("location")!);
        assert.equal(resetLocation.origin, AUTH_ORIGIN);
        assert.equal(resetLocation.pathname, "/reset-password");
        assert.equal(
          resetLocation.searchParams.get("token"),
          tokenOf(reset.url),
        );
        assert.equal(
          (
            await p.owner.query(
              "select count(*)::int n from milton_auth.verification where identifier like 'reset-password:%'",
            )
          ).rows[0].n,
          resetRowsBeforeGet,
          "native reset GET must not consume proof",
        );
        const unsafeReset = new URL(reset.url);
        unsafeReset.searchParams.set(
          "callbackURL",
          "https://attacker.invalid/steal",
        );
        const unsafeRedirect = await service.handler(
          new Request(unsafeReset),
          TEST_PEER,
        );
        assert.equal(unsafeRedirect.status, 302);
        assert.equal(
          unsafeRedirect.headers.get("location"),
          resetLocation.href,
          "a reset link leads to the reset form whatever callback it names",
        );
        const resetToken = tokenOf(reset.url);
        assert(resetToken);
        // A refused password leaves the token unspent, so the same link can retry.
        const refusedReset = await call("/reset-password", {
          token: resetToken,
          newPassword: "Short 7",
        });
        assert.equal(refusedReset.status, 400);
        assert.equal(
          ((await refusedReset.json()) as { error?: string }).error,
          "password_policy",
        );
        assert.equal(
          (
            await p.owner.query(
              "select count(*)::int n from milton_auth.verification where identifier like 'reset-password:%'",
            )
          ).rows[0].n,
          resetRowsBeforeGet,
          "a refused reset password must not consume proof",
        );
        assert.equal(
          (
            await call("/reset-password", {
              token: resetToken,
              newPassword: "Recovery fictional password 234",
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await call("/reset-password", {
              token: resetToken,
              newPassword: "Recovery fictional password 234",
            })
          ).status,
          400,
        );
        assert.equal(await (await call("/get-session")).json(), null);
        ctx.password = "Recovery fictional password 234";
      },
    },
    {
      name: "social-takeover-link-unlink",
      description:
        "native web social callback rejects implicit takeover; explicit link/unlink fences authority and protects last method",
      run: async (ctx) => {
        const session = await ctx.ensureSignedInPerson();
        const service = await ctx.ensureService();
        const { p, authPool, call, email, admissions } = ctx;
        assert.equal(
          (await call("/sign-in/email", { email, password: ctx.password }))
            .status,
          200,
        );
        // Independent flow group: reset fixture rate windows, never production configuration.
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        const context = await service.provider.$context;
        const google = context.socialProviders.find((v) => v.id === "google");
        assert(google);
        google.validateAuthorizationCode = async () => ({
          accessToken: "fictional-boundary-only",
          scopes: ["openid", "email", "profile"],
        });
        google.getUserInfo = async () => ({
          user: { email, emailVerified: true, name: "Fictional Person" },
          data: {
            sub: "fictional-google-subject",
            email,
            email_verified: true,
          },
        });
        async function social(link: boolean) {
          const start = await call(link ? "/link-social" : "/sign-in/social", {
            provider: "google",
            callbackURL: AUTH_ORIGIN + "/security",
          });
          assert.equal(start.status, 200);
          const data = (await start.json()) as { url: string };
          const state = new URL(data.url).searchParams.get("state");
          assert(state);
          return call(
            "/callback/google?code=fictional-code&state=" +
              encodeURIComponent(state),
          );
        }
        await call("/sign-out", {});
        const takeover = await social(false);
        assert.equal(takeover.status, 302);
        assert(
          (takeover.headers.get("location") ?? "").includes(
            "account_not_linked",
          ),
        );
        assert.equal(
          (
            await authPool.query(
              `select count(*)::int as n from milton_auth.account where "providerId"='google' and "userId"=$1`,
              [session.user.id],
            )
          ).rows[0].n,
          0,
        );
        assert.equal(
          (await call("/sign-in/email", { email, password: ctx.password }))
            .status,
          200,
        );
        assert.equal((await social(true)).status, 302);
        const linked = (
          await authPool.query(
            `select id from milton_auth.account where "providerId"='google' and "userId"=$1`,
            [session.user.id],
          )
        ).rows[0];
        assert(linked);
        assert.equal(
          (await call("/unlink-account", { accountId: linked.id })).status,
          200,
        );
        assert.equal(await (await call("/get-session")).json(), null);
        assert.equal(
          (await call("/sign-in/email", { email, password: ctx.password }))
            .status,
          200,
        );
        // A link whose admission finds the account's deletion begun (the app answers
        // 410) is refused as final, not retryable; native has linked it already.
        ctx.admitStatus = 410;
        const refusedLink = await social(true);
        ctx.admitStatus = 204;
        assert.deepEqual(
          [
            refusedLink.status,
            ((await refusedLink.json()) as { error?: string }).error,
          ],
          [403, "account_deleting"],
          "a link during a deletion is refused as final",
        );
        const relinked = (
          await authPool.query(
            `select id from milton_auth.account where "providerId"='google' and "userId"=$1`,
            [session.user.id],
          )
        ).rows[0];
        assert(relinked);
        // The app keeps the identity's trial history before native removes it; if
        // it cannot, the unlink waits and the link stays.
        ctx.preserveStatus = 503;
        const unpreserved = await call("/unlink-account", {
          accountId: relinked.id,
        });
        ctx.preserveStatus = 204;
        assert.equal(unpreserved.status, 503);
        assert.equal(
          (
            await authPool.query(
              `select count(*)::int as n from milton_auth.account where id=$1`,
              [relinked.id],
            )
          ).rows[0].n,
          1,
        );
        assert.equal(
          (await call("/unlink-account", { accountId: relinked.id })).status,
          200,
        );
        // The extra link and sign-in spend fixture rate windows the later groups use.
        await p.owner.query(
          'delete from milton_auth."rateLimit"; delete from milton_guard.rate_bucket',
        );
        assert.equal(
          (await call("/sign-in/email", { email, password: ctx.password }))
            .status,
          200,
        );
        const credential = (
          await authPool.query(
            `select id from milton_auth.account where "providerId"='credential' and "userId"=$1`,
            [session.user.id],
          )
        ).rows[0];
        assert(credential);
        assert.equal(
          (await call("/unlink-account", { accountId: credential.id })).status,
          400,
        );
        assert(
          admissions.some(
            (v) =>
              Array.isArray(v.verifiedIdentities) &&
              v.verifiedIdentities.some(
                (i: { provider: string; subject: string }) =>
                  i.provider === "google" &&
                  i.subject === "fictional-google-subject",
              ),
          ),
        );
      },
    },
  ];
