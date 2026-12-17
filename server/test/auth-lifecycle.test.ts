import { expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  lookupIdentityAccount,
  resolveIdentityAccount,
  StoreError,
} from "../src/store";
import {
  accountFixture,
  appFor,
  appOrigin,
  browser,
  clientSettings,
  deletionFixture,
  fakeStripe,
  issuer,
  operationIn,
  pageFixture,
  protocolFixture,
  stripeCall,
  stripeSubscription,
} from "./auth-fixtures";
import { authAdmission, trialFingerprints } from "../src/auth-admission";
import { lifecycle } from "../src/auth-lifecycle";
import { beginLogin } from "../src/auth-oidc";
import { accessSummary, clientLabel } from "../src/auth-assistants";
import { ensureSubscription } from "../src/stripe";
import { trialStatus } from "../src/store/trials";
import { backfillSubscriptions } from "../scripts/backfill-subscriptions";
import {
  finishStalled,
  runFinish,
  stalledOperations,
  TURN_MS,
} from "../scripts/finish";

test("account deletion needs the exact phrase and a fresh sign-in; either refusal starts nothing and changes nothing; with a customer on record and billing unconfigured it erases nothing", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  try {
    const form = await send("/account/delete");
    expect(form.status).toBe(200);
    const operation = operationIn(await form.text());
    const before = await fixture.remains();
    expect(before).toEqual({
      account: 1,
      writing: 1,
      sessions: 1,
      customer: "cus_fixture",
    });
    const wrong = await send("/account/delete", {
      operation,
      confirm: "delete my acount",
    });
    expect(wrong.status).toBe(400);
    const refused = await wrong.text();
    expect(refused).toContain("Nothing was deleted.");
    expect(refused).toContain(
      '<a href="/account/delete">Back to account deletion</a>',
    );
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const stale = await send("/account/delete", {
      operation,
      confirm: "delete my account",
    });
    expect(stale.status).toBe(403);
    const stalePost = await stale.text();
    expect(stalePost).toContain("Sign in again");
    expect(stalePost).toContain(
      'href="/login?fresh=1&amp;next=/account/delete"',
    );
    expect(await fixture.remains()).toEqual(before);
    expect(stripe.calls).toEqual([]);
    // No deletion began: the session still reads, and while stale the page
    // shows its disclosures and asks for a fresh sign-in instead of the form.
    expect((await send("/tps-report")).status).toBe(200);
    const stalePage = await send("/account/delete");
    expect(stalePage.status).toBe(200);
    const staleHtml = await stalePage.text();
    expect(staleHtml).toContain(
      "Deleting your Milton account cannot be undone.",
    );
    expect(staleHtml).toContain("Your memos, their tweaks,");
    expect(staleHtml).toContain(
      "Milton keeps minimal one-way identity fingerprints",
    );
    expect(staleHtml).toContain(
      "Deleting your account needs a sign-in from the last 5 minutes.",
    );
    expect(staleHtml).toContain(
      '<a class="button" href="/login?fresh=1&amp;next=/account/delete">Sign in again</a>',
    );
    expect(staleHtml).not.toContain('action="/account/delete"');
    expect(staleHtml).not.toContain("Type <code>delete my account</code>");
    // Once fresh again, the page offers a new deletion rather than a retry.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true`,
    );
    const again = await send("/account/delete");
    expect(again.status).toBe(200);
    const offered = await again.text();
    expect(offered).toContain("Type <code>delete my account</code>");
    // With a customer on record and billing unconfigured, the deletion stops
    // before erasing anything.
    const unbilled = browser(
      appFor({ ...local.config, billing: undefined }),
      fixture.jar,
    );
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const stopped = await unbilled("/account/delete", {
      operation: operationIn(offered),
      confirm: "delete my account",
    });
    quiet.mockRestore();
    expect(stopped.status).toBe(503);
    expect(await fixture.remains()).toEqual(before);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a Stripe failure keeps the account and its writing; retries of the same operation resume where it stopped, end the customer once and finish; a sign-in admitted after the erase makes no account, and the person's later sign-up gets no second trial", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe, jar } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  // Native's admission of a sign-in by `subject`, with the deleted account's
  // verified email.
  const admit = authAdmission(local.config);
  const signIn = (subject: string) =>
    admit(
      new Request(appOrigin + "/internal/auth/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + local.config.admissionSecret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          issuer,
          subject,
          continuation: "c".repeat(64),
          verifiedEmail: "fixture@example.invalid",
          verifiedIdentities: [],
        }),
      }),
    );
  // Every row account creation writes; the fixture holds no other account.
  const created = async () => ({
    users: (await local.db.query(sql`SELECT 1 FROM users`)).length,
    identities: (await local.db.query(sql`SELECT 1 FROM identities`)).length,
    trials: (await local.db.query(sql`SELECT 1 FROM trial_accounts`)).length,
    fingerprints: (
      await local.db.query(sql`SELECT 1 FROM milton_app.account_fingerprint`)
    ).length,
  });
  const none = { users: 0, identities: 0, trials: 0, fingerprints: 0 };
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    const before = await fixture.remains();
    const confirm = { operation, confirm: "delete my account" };
    stripe.down = true;
    const failed = await send("/account/delete", confirm);
    expect(failed.status).toBe(503);
    const failedPage = await failed.text();
    expect(failedPage).toContain(
      "Account deletion is incomplete. Access has been stopped. Retry to finish, or close this page: Milton keeps retrying on its own until it is done.",
    );
    expect(failedPage).toContain(`name="operation" value="${operation}"`);
    expect(failedPage).not.toContain("Your writing has been erased.");
    expect(await fixture.remains()).toEqual(before);
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
      "GET /v1/customers/cus_fixture",
    ]);
    // Reloading offers the same operation's retry, not a new deletion.
    const reload = await send("/account/delete");
    expect(reload.status).toBe(503);
    expect(operationIn(await reload.text())).toBe(operation);
    // Stripe answers, then erasing the writing fails: the customer has ended,
    // the account and its writing remain.
    stripe.down = false;
    stripe.calls.length = 0;
    await local.pg.exec(
      `CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture erase outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_outage BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fixture_outage()`,
    );
    const unerased = await send("/account/delete", confirm);
    expect(unerased.status).toBe(503);
    expect(await unerased.text()).not.toContain(
      "Your writing has been erased.",
    );
    expect(await fixture.remains()).toEqual({ ...before, customer: null });
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
    // Then native cleanup fails: the writing is erased without asking Stripe
    // again, and the retry page says so.
    await local.pg.exec(`DROP TRIGGER fixture_outage ON users`);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail='cleanup_operation'`,
    );
    stripe.calls.length = 0;
    const partial = await send("/account/delete", confirm);
    expect(partial.status).toBe(503);
    expect(await partial.text()).toContain("Your writing has been erased.");
    expect(await fixture.remains()).toEqual({
      account: 0,
      writing: 0,
      sessions: 0,
      customer: undefined,
    });
    expect(stripe.calls).toEqual([]);
    // A sign-in whose native identity read came before the refusal reaches
    // admission only now, the writing erased and the native user still there:
    // it is refused as final and makes no account for the deleted identity.
    expect((await signIn("account")).status).toBe(410);
    expect(await created()).toEqual(none);
    // The next retry finishes without asking Stripe again, and signs out.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail=NULL`,
    );
    stripe.calls.length = 0;
    const done = await send("/account/delete", confirm);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Account deleted");
    expect(stripe.calls).toEqual([]);
    expect(done.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^milton-session=; .*Max-Age=0/),
    );
    expect(jar.get("milton-session")).toBe("");
    expect((await signIn("account")).status).toBe(410);
    expect(await created()).toEqual(none);
    // Signing up again makes a new native user, so a new subject: it gets a
    // new, empty account whose trial starts canceled, as deletion kept the
    // email's trial-eligibility fingerprint (the account was made without one).
    expect((await signIn("account-again")).status).toBe(204);
    const returning = await local.db.query<{
      user_id: string;
      subscription_status: string | null;
    }>(sql`SELECT user_id,subscription_status FROM trial_accounts`);
    expect(returning).toHaveLength(1);
    expect(returning[0]!.user_id).not.toBe(fixture.userId);
    expect(returning[0]!.subscription_status).toBe("canceled");
    expect(stripe.calls).toEqual([]);
    // Only a deletion past pending refuses: a finished disconnect, or a
    // deletion still pending, leaves a first sign-in admitted.
    for (const [subject, kind, progress] of [
      ["disconnected", "disconnect", "complete"],
      ["pending-delete", "delete", "pending"],
    ]) {
      await local.db.query(
        sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,requester_hash,progress) VALUES(${crypto.randomUUID()}::uuid,${issuer},${subject},'f:1','m_fixture',${kind},${"a".repeat(64)},${progress})`,
      );
      expect([subject, (await signIn(subject!)).status]).toEqual([
        subject,
        204,
      ]);
    }
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a checkout in flight as it begins links no customer and opens no session, nothing enrols the account, and the erase first ends a customer linked late", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe, userId } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    // A returning deleted identity: no customer, so checkout makes one.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    // Erasing fails, so the deletion stops once its Stripe step is done.
    await local.pg.exec(
      `CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture erase outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_outage BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fixture_outage()`,
    );
    // The checkout is past its sign-in check when the deletion begins, while
    // Stripe creates its customer.
    let deletion: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      deletion = await send("/account/delete", confirm);
    };
    const checkout = await send("/billing/checkout", {});
    expect(deletion?.status).toBe(503);
    expect(checkout.status).toBe(409);
    expect(await checkout.text()).toContain("This account is being deleted");
    // The customer Stripe made holds the email, so it is deleted at once.
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "POST /v1/customers",
      "DELETE /v1/customers/cus_fixture",
    ]);
    expect(await fixture.remains()).toMatchObject({
      account: 1,
      customer: null,
    });
    // Nothing enrols the account either: enrolment refuses it, and the
    // subscription backfill counts it as skipped.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status=NULL`,
    );
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    stripe.calls.length = 0;
    await expect(
      ensureSubscription(local.config, userId),
    ).rejects.toMatchObject({ code: "account_deleting", status: 409 });
    expect(
      await backfillSubscriptions(
        local.config,
        { apply: true, allowTestKey: true },
        async () => {},
      ),
    ).toEqual({ total: 1, created: 0, skipped: 1, failed: 0, still_null: 1 });
    expect(stripe.calls).toEqual([]);
    // A customer linked anyway, as an image without that refusal could while a
    // release rolls out, is ended before the erase.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id='cus_fixture'`,
    );
    await local.pg.exec(`DROP TRIGGER fixture_outage ON users`);
    stripe.calls.length = 0;
    const done = await send("/account/delete", confirm);
    expect(done.status).toBe(200);
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
    expect(await fixture.remains()).toEqual({
      account: 0,
      writing: 0,
      sessions: 0,
      customer: undefined,
    });
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a refused link leaves alone the customer an earlier request linked under the same idempotency key", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    // Ending the customer fails, so the deletion stops refused, the customer
    // still linked.
    stripe.down = "DELETE /v1/customers/cus_fixture";
    // While Stripe creates this checkout's customer, another checkout in the
    // same minute gets the same one and links it, then the deletion begins.
    let earlier: Response | undefined;
    let deletion: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      earlier = await send("/billing/checkout", {});
      deletion = await send("/account/delete", confirm);
    };
    const later = await send("/billing/checkout", {});
    expect(earlier?.status).toBe(200);
    expect(deletion?.status).toBe(503);
    expect(later.status).toBe(409);
    // Only the deletion tries to delete the linked customer.
    expect(
      stripe.calls.filter(({ call }) => String(call).startsWith("DELETE")),
    ).toHaveLength(1);
    expect((await fixture.remains()).customer).toBe("cus_fixture");
    stripe.down = false;
    stripe.calls.length = 0;
    expect((await send("/account/delete", confirm)).status).toBe(200);
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a checkout with a stored customer expires the session it opened once the deletion has begun", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    // Erasing fails, so the deletion stops once its Stripe step is done.
    await local.pg.exec(
      `CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture erase outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_outage BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fixture_outage()`,
    );
    // The deletion begins and ends the customer while checkout copies the email.
    let deletion: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      deletion = await send("/account/delete", {
        operation,
        confirm: "delete my account",
      });
    };
    const checkout = await send("/billing/checkout", {});
    expect(deletion?.status).toBe(503);
    expect(checkout.status).toBe(409);
    expect(await checkout.text()).toContain("This account is being deleted");
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => !call.startsWith("GET /v1/subscriptions")),
    ).toEqual([
      "POST /v1/customers/cus_fixture",
      "DELETE /v1/customers/cus_fixture",
      "POST /v1/checkout/sessions",
      "POST /v1/checkout/sessions/cs_test_fixture/expire",
    ]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a checkout expires its session when the deletion finishes, account erased, while Stripe opens it", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  try {
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    let deletion: Response | undefined;
    stripe.onSession = async () => {
      stripe.onSession = async () => {};
      deletion = await send("/account/delete", {
        operation,
        confirm: "delete my account",
      });
    };
    const checkout = await send("/billing/checkout", {});
    expect(deletion?.status).toBe(200);
    expect((await fixture.remains()).account).toBe(0);
    expect(checkout.status).toBe(409);
    expect(await checkout.text()).not.toContain("checkout.stripe.com");
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => !call.startsWith("GET /v1/subscriptions")),
    ).toEqual([
      "POST /v1/customers/cus_fixture",
      "POST /v1/checkout/sessions",
      "DELETE /v1/customers/cus_fixture",
      "POST /v1/checkout/sessions/cs_test_fixture/expire",
    ]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("account deletion: a start that fails leaves nothing behind, and the same person's next attempt succeeds", async () => {
  const fixture = await deletionFixture();
  const { local, send } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    await local.pg.exec(
      `CREATE FUNCTION fixture_refusal_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture refusal outage'; END $$`,
    );
    await local.pg.exec(
      `CREATE TRIGGER fixture_refusal_outage BEFORE UPDATE ON milton_app.lifecycle FOR EACH ROW WHEN (NEW.progress='refused') EXECUTE FUNCTION fixture_refusal_outage()`,
    );
    const failed = await send("/account/delete", confirm);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("Finish account deletion");
    // Starting is one transaction: no operation row, no native refusal, and
    // the session still works.
    const native = await local.db.query(
      sql`SELECT 1 FROM milton_guard.fixture_operation`,
    );
    const rows = await local.db.query(sql`SELECT 1 FROM milton_app.lifecycle`);
    expect([native.length, rows.length]).toEqual([0, 0]);
    expect((await send("/tps-report")).status).toBe(200);
    // The page offers a new deletion, not a retry.
    expect(await (await send("/account/delete")).text()).toContain(
      "Type <code>delete my account</code>",
    );
    await local.pg.exec(
      `DROP TRIGGER fixture_refusal_outage ON milton_app.lifecycle`,
    );
    expect((await send("/account/delete", confirm)).status).toBe(200);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("the finish job selects only this issuer's operations past pending, begun over 10 minutes ago, at most 16, oldest first and starting 16 further along each turn", async () => {
  const fixture = await accountFixture();
  const { db } = fixture.local;
  try {
    const row = async (
      progress: string,
      minutes: number,
      from: string = issuer,
    ) => {
      const id = crypto.randomUUID();
      await db.query(
        sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,requester_hash,progress,created_at) VALUES(${id}::uuid,${from},'account','f:1','m_fixture','disconnect',${"a".repeat(64)},${progress},now()-make_interval(mins=>${minutes}))`,
      );
      return id;
    };
    // Never selected: another issuer's, still pending, complete, or too new.
    await row("refused", 120, "https://other.example/api/auth");
    await row("pending", 120);
    await row("complete", 120);
    await row("refused", 9);
    const stripeEnded = await row("stripe-ended", 61);
    const erased = await row("writing-erased", 60);
    const refused: string[] = [];
    for (let minutes = 49; minutes >= 30; minutes--)
      refused.push(await row("refused", minutes));
    const select = async (turn?: number) =>
      db.query<{ operation_id: string; oldest_minutes: number }>(
        stalledOperations(issuer, turn),
      );
    const waiting = [stripeEnded, erased, ...refused];
    const selected = await select();
    expect(selected.map((r) => r.operation_id)).toEqual(waiting.slice(0, 16));
    expect(selected[0]!.oldest_minutes).toBe(61);
    // 22 wait. The next turn starts at the 17th and wraps to the oldest, so
    // the six the first turn left out are not held back by the 16 ahead.
    const next = await select(1);
    expect(next.map((r) => r.operation_id)).toEqual([
      ...waiting.slice(16),
      ...waiting.slice(0, 10),
    ]);
    // Whichever come first, the line reports the oldest one waiting.
    expect(next[0]!.oldest_minutes).toBe(61);
    expect((await select(2)).map((r) => r.operation_id)).toEqual([
      ...waiting.slice(10),
      ...waiting.slice(0, 4),
    ]);
    // A real turn number (the clock in quarter-hours) stays in range.
    expect(await select(Math.floor(Date.now() / 900_000))).toHaveLength(16);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("the finish job finishes a deletion nobody retried once Stripe answers, counts a failure without failing the run, and reports what is still incomplete after 24 hours", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const progress = async () =>
    (
      await local.db.query<{ progress: string }>(
        sql`SELECT progress FROM milton_app.lifecycle WHERE subject='account'`,
      )
    ).map((r) => r.progress);
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    stripe.down = true;
    expect(
      (
        await send("/account/delete", {
          operation,
          confirm: "delete my account",
        })
      ).status,
    ).toBe(503);
    // The person leaves; the cookie that could find the row is gone.
    fixture.jar.clear();
    // A request may still be at work for 10 minutes: nothing is selected.
    expect(await finishStalled(local.config)).toEqual({
      found: 0,
      finished: 0,
      failed: 0,
      oldest_minutes: 0,
      stalled: 0,
    });
    await local.db.query(
      sql`UPDATE milton_app.lifecycle SET created_at=now()-interval '25 hours'`,
    );
    // An operation that cannot finish (its native record is missing), 25
    // hours old.
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,client_id,requester_hash,progress,created_at) VALUES(${crypto.randomUUID()}::uuid,${issuer},'gone','f:1','m_gone','disconnect','https://assistant.example/client',${"b".repeat(64)},'refused',now()-interval '25 hours')`,
    );
    // Stripe still down: both fail, the run still answers, and both count as
    // stalled.
    expect(await finishStalled(local.config)).toEqual({
      found: 2,
      finished: 0,
      failed: 2,
      oldest_minutes: 1500,
      stalled: 2,
    });
    expect(await progress()).toEqual(["refused"]);
    expect(await fixture.remains()).toMatchObject({ account: 1, writing: 1 });
    // Stripe answers: the deletion finishes, which no longer counts.
    stripe.down = false;
    stripe.calls.length = 0;
    expect(await finishStalled(local.config)).toMatchObject({
      found: 2,
      finished: 1,
      failed: 1,
      stalled: 1,
    });
    expect(await progress()).toEqual(["complete"]);
    expect(await fixture.remains()).toEqual({
      account: 0,
      writing: 0,
      sessions: 0,
      customer: undefined,
    });
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "DELETE /v1/customers/cus_fixture",
    ]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("the finish job reaches a deletion that 16 older, always-failing operations stand ahead of, on its next turn", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    stripe.down = true;
    expect(
      (
        await send("/account/delete", {
          operation,
          confirm: "delete my account",
        })
      ).status,
    ).toBe(503);
    fixture.jar.clear();
    stripe.down = false;
    await local.db.query(
      sql`UPDATE milton_app.lifecycle SET created_at=now()-interval '11 minutes'`,
    );
    // 16 older operations that can never finish: their native record is gone.
    for (let n = 0; n < 16; n++)
      await local.db.query(
        sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,client_id,requester_hash,progress,created_at) VALUES(${crypto.randomUUID()}::uuid,${issuer},${`gone-${n}`},'f:1',${`m_gone_${n}`},'disconnect','https://assistant.example/client',${"b".repeat(64)},'refused',now()-interval '1 hour')`,
      );
    // A turn that is a multiple of 17 starts at the oldest (its 16 times is
    // a multiple of the 17 waiting): the 16 fill the run and the deletion
    // gets no attempt. Turns on the real clock's scale, so each run's
    // deadline (its start plus RUN_DEADLINE_MS) is still ahead.
    const turn = 17 * Math.ceil(Date.now() / TURN_MS / 17);
    expect(
      await finishStalled(local.config, { clock: () => turn * TURN_MS }),
    ).toEqual({
      found: 16,
      finished: 0,
      failed: 16,
      oldest_minutes: 60,
      stalled: 0,
    });
    expect(await fixture.remains()).toMatchObject({ account: 1, writing: 1 });
    // The next turn starts 16 further along, at the deletion, and finishes it.
    expect(
      await finishStalled(local.config, { clock: () => (turn + 1) * TURN_MS }),
    ).toEqual({
      found: 16,
      finished: 1,
      failed: 15,
      oldest_minutes: 60,
      stalled: 0,
    });
    expect(await fixture.remains()).toMatchObject({ account: 0, writing: 0 });
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("the finish job exits 1, printing no summary, when it cannot start", async () => {
  const lines: string[] = [];
  const errors: string[] = [];
  const quiet = spyOn(console, "error").mockImplementation((line) => {
    errors.push(String(line));
  });
  try {
    expect(await runFinish({}, (line) => lines.push(line))).toBe(1);
  } finally {
    quiet.mockRestore();
  }
  expect(lines).toEqual([]);
  expect(errors.map((line) => JSON.parse(line))).toEqual([
    {
      event: "unexpected_error",
      where: "lifecycle_finish",
      reason: "configuration",
      class: "StoreError",
      code: "configuration",
    },
  ]);
});

test("disconnect ends only a listed connection: another one is refused and starts nothing; a failed start leaves nothing; an interrupted one is offered for retry, says Milton keeps retrying, and finishes", async () => {
  const fixture = await accountFixture();
  const { local, send } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const listing = async () => {
    const response = await send("/assistants");
    expect(response.status).toBe(200);
    return response.text();
  };
  try {
    await local.db.query(
      sql`INSERT INTO milton_guard.fixture_connection(reference,subject,client_id,scopes) VALUES('listed-ref','account','https://assistant.example/client','["milton:read","milton:write"]'),('elsewhere-ref','another-person','https://elsewhere.example/client','["milton:read"]')`,
    );
    const page = await listing();
    expect(page).toContain("<strong><bdi>assistant.example</bdi></strong>");
    expect(page).toContain('name="connection" value="listed-ref"');
    expect(page).not.toContain("elsewhere");
    const operation = operationIn(page);
    // A connection this list does not show is refused before any operation.
    const refused = await send("/assistants/disconnect", {
      connection: "elsewhere-ref",
      operation,
    });
    expect(refused.status).toBe(401);
    const unchanged = await listing();
    expect(unchanged).toContain('name="connection" value="listed-ref"');
    expect(unchanged).not.toContain("Disconnect cleanup is incomplete");
    // When native begin_operation fails, nothing is recorded: the answer is an
    // error page, the AI stays listed with no retry, and disconnecting it
    // again starts afresh.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail='begin_operation'`,
    );
    const failed = await send("/assistants/disconnect", {
      connection: "listed-ref",
      operation,
    });
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("Finish disconnecting");
    expect(
      await local.db.query(sql`SELECT 1 FROM milton_app.lifecycle`),
    ).toEqual([]);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail=NULL`,
    );
    const relisted = await listing();
    expect(relisted).toContain('name="connection" value="listed-ref"');
    expect(relisted).not.toContain("Disconnect cleanup is incomplete");
    // When native cleanup fails after the refusal, the retry page for the same
    // operation says Milton keeps retrying, and the request stays listed.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail='cleanup_operation'`,
    );
    const interrupted = await send("/assistants/disconnect", {
      connection: "listed-ref",
      operation: operationIn(relisted),
    });
    expect(interrupted.status).toBe(503);
    const interruptedPage = await interrupted.text();
    const retryLine =
      "Retry to finish disconnecting <bdi>assistant.example</bdi>, or close this page: Milton keeps retrying on its own until it is done.";
    expect(interruptedPage).toContain("Finish disconnecting");
    expect(interruptedPage).toContain(retryLine);
    expect(operationIn(interruptedPage)).toBe(operationIn(relisted));
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fail=NULL`,
    );
    expect(await listing()).toContain(retryLine);
    // A row still pending from before starts were one transaction promises no
    // retry, and the retry still continues it.
    await local.db.query(
      sql`UPDATE milton_app.lifecycle SET progress='pending'`,
    );
    const legacy = await listing();
    expect(legacy).toContain(
      "Retry to finish disconnecting <bdi>assistant.example</bdi>.</p>",
    );
    expect(legacy).not.toContain("keeps retrying");
    // The retry form carries only the operation.
    const retry = await send("/assistants/disconnect", {
      operation: operationIn(interruptedPage),
    });
    expect(retry.status).toBe(303);
    expect(retry.headers.get("Location")).toBe(appOrigin + "/assistants");
    const after = await listing();
    expect(after).toContain("No AIs are connected.");
    expect(after).not.toContain("Disconnect cleanup is incomplete");
    // The other person's connection is untouched.
    expect(
      await local.db.query(
        sql`SELECT reference FROM milton_guard.fixture_connection WHERE active`,
      ),
    ).toEqual([{ reference: "elsewhere-ref" }]);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("Connected AIs shows one row per client with its access per device, Milton Voice by name, and its one Disconnect ends every approval of that client", async () => {
  const fixture = await accountFixture();
  const { local, send } = fixture;
  try {
    await local.db.query(
      sql`INSERT INTO milton_guard.fixture_connection(reference,subject,client_id,scopes) VALUES
        ('a1','account','https://claude.example/client','["milton:read","milton:write"]'),
        ('a2','account','https://claude.example/client','["milton:read"]'),
        ('a3','account','https://claude.example/client','["milton:read","milton:write"]'),
        ('b1','account','https://muse.example/client','["milton:read"]'),
        ('c1','account','https://solo.example/client','["milton:read","milton:write"]'),
        ('v1','account','voice-mac-client','["offline_access","milton:voice"]')`,
    );
    const page = await (await send("/assistants")).text();
    expect(
      page.match(/<strong><bdi>claude\.example<\/bdi><\/strong>/g),
    ).toHaveLength(1);
    expect(page).toContain(
      "<p>Read and write on 2 devices · Read only on 1 device</p>",
    );
    expect(page).toContain("<p>Read only</p>");
    expect(page).toContain("<p>Read and write</p>");
    expect(page).toContain(
      "<p><strong><bdi>Milton Voice</bdi></strong></p><p>Full control of Milton Voice</p>",
    );
    expect(page.match(/name="connection"/g)).toHaveLength(4);
    const row =
      /<li><p><strong><bdi>claude\.example<\/bdi><\/strong>[\s\S]*?<\/li>/.exec(
        page,
      )![0];
    const connection = /name="connection" value="([^"]+)"/.exec(row)![1]!;
    expect(["a1", "a2", "a3"]).toContain(connection);
    const ended = await send("/assistants/disconnect", {
      connection,
      operation: operationIn(row),
    });
    expect(ended.status).toBe(303);
    expect(
      await local.db.query(
        sql`SELECT reference FROM milton_guard.fixture_connection WHERE active ORDER BY reference`,
      ),
    ).toEqual([{ reference: "b1" }, { reference: "c1" }, { reference: "v1" }]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("access per device names each access once, with its device count", () => {
  expect(accessSummary({ write: 1, read: 0 })).toBe("Read and write");
  expect(accessSummary({ write: 0, read: 1 })).toBe("Read only");
  expect(accessSummary({ write: 2, read: 0 })).toBe(
    "Read and write on 2 devices",
  );
  expect(accessSummary({ write: 0, read: 10 })).toBe("Read only on 10 devices");
  expect(accessSummary({ write: 1, read: 1 })).toBe(
    "Read and write on 1 device · Read only on 1 device",
  );
  expect(accessSummary({ write: 1, read: 3 })).toBe(
    "Read and write on 1 device · Read only on 3 devices",
  );
  expect(accessSummary({ voice: 1, write: 0, read: 0 })).toBe(
    "Full control of Milton Voice",
  );
  expect(accessSummary({ voice: 2, write: 0, read: 0 })).toBe(
    "Full control of Milton Voice on 2 devices",
  );
});

test("two Milton Voice clients show the end of their client ids, one shows none", () => {
  const voice = { client_id: "kQ8vZ2pLxR4mN7", voice: 1, write: 0, read: 0 };
  expect(clientLabel(voice)).toBe("Milton Voice");
  expect(clientLabel(voice, 2)).toBe("Milton Voice (…xR4mN7)");
  expect(
    clientLabel({ client_id: "https://muse.example/client", read: 1 }, 2),
  ).toBe("muse.example");
});

test("authenticated admission requires verified provider IDs, converges and preserves trial eligibility without merging ownership", async () => {
  const local = await pageFixture();
  await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
  const admit = authAdmission(local.config);
  const payload = {
    issuer,
    subject: "first",
    continuation: "a".repeat(64),
    verifiedEmail: "first@example.invalid",
    verifiedIdentities: [{ provider: "google", subject: "stable-social" }],
  };
  const post = (body: unknown, secret = local.config.admissionSecret) =>
    admit(
      new Request(appOrigin + "/internal/auth/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  try {
    for (const body of [
      { ...payload, issuer: "https://other.example/api/auth" },
      { ...payload, verifiedIdentities: undefined },
      { ...payload, verifiedIdentities: [{ provider: "google", subject: "" }] },
      { ...payload, unexpected: true },
      // Sent escaped, as JSON.stringify sends them: a lone surrogate or a NUL.
      { ...payload, subject: "first\ud800" },
      { ...payload, subject: "first\0" },
      {
        ...payload,
        verifiedIdentities: [{ provider: "google", subject: "stable\udc00" }],
      },
    ])
      expect((await post(body)).status).toBe(400);
    expect((await post(payload, "incorrect")).status).toBe(401);
    // A body that is not UTF-8 is invalid, never read with replacement characters.
    const [head, tail] = JSON.stringify({ ...payload, subject: "?" }).split(
      "?",
    );
    const text = new TextEncoder();
    const notUtf8 = await admit(
      new Request(appOrigin + "/internal/auth/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + local.config.admissionSecret,
          "Content-Type": "application/json",
        },
        body: new Uint8Array([
          ...text.encode(head),
          0x66,
          0xff,
          ...text.encode(tail),
        ]),
      }),
    );
    expect(notUtf8.status).toBe(400);
    expect((await local.db.query(sql`SELECT 1 FROM users`)).length).toBe(0);
    expect((await post(payload)).status).toBe(204);
    expect((await post(payload)).status).toBe(204);
    const first = (
      await lookupIdentityAccount(local.config, {
        provider: issuer,
        subject: "first",
      })
    ).userId;
    // The first claimant of its fingerprints gets its trial.
    expect(
      await local.db.query(
        sql`SELECT subscription_status FROM trial_accounts WHERE user_id=${first}`,
      ),
    ).toEqual([{ subscription_status: null }]);
    expect(
      (
        await post({
          ...payload,
          subject: "second",
          verifiedEmail: "changed@example.invalid",
        })
      ).status,
    ).toBe(204);
    const second = (
      await lookupIdentityAccount(local.config, {
        provider: issuer,
        subject: "second",
      })
    ).userId;
    expect(second).not.toBe(first);
    expect(
      (
        await local.db.query<{ subscription_status: string }>(
          sql`SELECT subscription_status FROM trial_accounts WHERE user_id=${second}`,
        )
      )[0]?.subscription_status,
    ).toBe("canceled");
    await local.db.query(sql`DELETE FROM users WHERE id=${first}`);
    expect(
      (
        await post({
          ...payload,
          subject: "recreated",
          verifiedEmail: "again@example.invalid",
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await local.db.query<{ subscription_status: string }>(
          sql`SELECT t.subscription_status FROM trial_accounts t JOIN identities i ON i.user_id=t.user_id WHERE i.subject='recreated'`,
        )
      )[0]?.subscription_status,
    ).toBe("canceled");
    const fingerprintRows = await local.db.query(
      sql`SELECT * FROM milton_app.trial_fingerprint`,
    );
    expect(JSON.stringify(fingerprintRows)).not.toContain("stable-social");
    expect(JSON.stringify(fingerprintRows)).not.toContain("example.invalid");
  } finally {
    await local.dispose();
  }
}, 30000);

test("unexpected failures in lifecycle, admission and OIDC log once without leaking or double-logging", async () => {
  const local = await pageFixture("log-person");
  const protocol = await protocolFixture(local.config);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const lines = () =>
    logged.mock.calls.map(([line]) => JSON.parse(String(line)));
  const pgTerminating = () =>
    Object.assign(new Error("terminating"), { code: "57P01" });
  const pgDownDb = {
    ...local.db,
    query: async () => {
      throw pgTerminating();
    },
    transaction: async () => {
      throw pgTerminating();
    },
    withConnection: async () => {
      throw pgTerminating();
    },
  };
  const store57P01 = {
    event: "unexpected_error",
    where: "store",
    class: "Error",
    code: "57P01",
  };
  const sessionUser = {
    id: "log-person",
    subject: "log-person",
    sid: "sid",
    binding: "binding",
    incarnation: "f:1",
    generation: "f:2",
    email: "fixture@example.invalid",
  };
  try {
    // 1. lifecycle: raw PG outage logs ONCE under "store" (never double/triple logged).
    const downCycle = lifecycle({
      config: { ...local.config, storeDatabase: pgDownDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(downCycle.pending("disconnect")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([store57P01]);
    logged.mockClear();
    await expect(downCycle.pending("delete")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([store57P01]);

    // Invalid lifecycle rows log once under "lifecycle" (ZodError / lifecycle_row_invalid).
    const badRowDb = {
      ...local.db,
      async query<Row extends Record<string, unknown>>(): Promise<Row[]> {
        return [
          { operation_id: "not-a-uuid", progress: "bogus" },
        ] as unknown as Row[];
      },
    };
    const badCycle = lifecycle({
      config: { ...local.config, storeDatabase: badRowDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(badCycle.pending("disconnect")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([
      { event: "unexpected_error", where: "lifecycle", class: "ZodError" },
    ]);
    logged.mockClear();
    await expect(badCycle.pending("delete")).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "lifecycle",
        reason: "lifecycle_row_invalid",
        class: "ZodError",
      },
    ]);

    // startOperation: PG outage logs once under "store"; saveEligibility key
    // mismatch logs once under "lifecycle" with reason eligibility_key_mismatch;
    // 403 fresh_sign_in_required stays unlogged.
    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "log-person",
    });
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "log-person",
    });
    const opId = crypto.randomUUID();
    const startFailDb = {
      ...local.db,
      transaction: async <T>(
        _work: Parameters<typeof local.db.transaction<T>>[0],
      ): Promise<T> => {
        throw pgTerminating();
      },
    };
    const startFailCycle = lifecycle({
      config: { ...local.config, storeDatabase: startFailDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(startFailCycle.run("delete", opId)).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([store57P01]);

    // saveEligibility key mismatch inside startOperation logs lifecycle + eligibility_key_mismatch.
    const badKeyCycle = lifecycle({
      config: { ...local.config, trialFingerprintKey: "wrong-key" },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    await expect(badKeyCycle.run("delete", opId)).rejects.toMatchObject({
      code: "auth_unavailable",
    });
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "lifecycle",
        reason: "eligibility_key_mismatch",
        class: "AuthError",
        code: "auth_unavailable",
      },
    ]);

    // 403 AuthError (stale session) inside startOperation is not logged.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false WHERE subject='log-person'`,
    );
    logged.mockClear();
    await expect(badKeyCycle.run("delete", opId)).rejects.toMatchObject({
      code: "fresh_sign_in_required",
    });
    expect(lines()).toEqual([]);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true WHERE subject='log-person'`,
    );

    // Insert a pending operation, then verify advanceOperation failures:
    // (a) raw PG outage logs ONCE under "store" and skips the fallback findOperation query.
    const { hash } = await import("../src/auth-oidc");
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,client_id,kind,requester_hash)
        VALUES(${opId}::uuid,${issuer},${sessionUser.id},${sessionUser.incarnation},${userId},'','delete',${hash(local.token)})`,
    );
    let queries = 0;
    const flapDb = {
      ...local.db,
      query: async <R extends Record<string, unknown>>(
        s: Parameters<typeof local.db.query<R>>[0],
      ) => {
        if (++queries === 1) return local.db.query<R>(s);
        throw pgTerminating();
      },
    };
    const flapCycle = lifecycle({
      config: { ...local.config, storeDatabase: flapDb },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    const res = await flapCycle.run("delete", opId);
    expect(res.failed).toBe(true);
    expect(res.operation.operation_id).toBe(opId);
    expect(queries).toBe(2);
    expect(lines()).toEqual([store57P01]);

    // (b) non-store_unavailable failure (e.g., Stripe failure during delete)
    // logs once under "lifecycle" with attached Stripe reason and falls back cleanly.
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,subscription_status)
        VALUES(${userId},clock_timestamp(),'cus_fixture','active')`,
    );
    const { billing: badStripe } = fakeStripe();
    badStripe.fetch = async () =>
      Response.json(
        { error: { code: "resource_missing", message: "No such customer" } },
        { status: 404 },
      );
    const stripeCycle = lifecycle({
      config: { ...local.config, billing: badStripe },
      token: local.token,
      signedIn: async () => sessionUser,
      fresh: async () => {},
    });
    logged.mockClear();
    const stripeRes = await stripeCycle.run("delete", opId);
    expect(stripeRes.failed).toBe(true);
    expect(stripeRes.operation.progress).toBe("refused");
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "lifecycle",
        reason: "stripe_http_404_resource_missing",
        class: "AuthError",
        code: "billing_unavailable",
      },
    ]);

    // 2. admission: eligibility_key_mismatch logs reason; raw PG 57P01 logs
    // once under "store"; 4xx & ensureSubscription auth_unavailable do not double-log.
    const postAdmit = (cfg: typeof local.config, path: string, body: unknown) =>
      authAdmission(cfg)(
        new Request(appOrigin + path, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + cfg.admissionSecret,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
    const admitPayload = {
      issuer,
      subject: "admit-log",
      continuation: "b".repeat(64),
      verifiedEmail: "admit@example.invalid",
      verifiedIdentities: [],
    };
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, trialFingerprintKey: "wrong-key" },
          "/internal/auth/admit",
          admitPayload,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "admission",
        reason: "eligibility_key_mismatch",
        class: "Error",
      },
    ]);

    // preserve-eligibility: 4xx logs nothing; key mismatch logs admission with
    // reason; raw PG error inside tx logs once under "store".
    const preserveUnknown = {
      issuer,
      subject: "no-such-subject",
      sid: "sid",
      incarnation: "f:1",
      generation: "f:2",
    };
    logged.mockClear();
    expect(
      (
        await postAdmit(
          local.config,
          "/internal/auth/preserve-eligibility",
          preserveUnknown,
        )
      ).status,
    ).toBe(401);
    expect(lines()).toEqual([]);

    await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "preserve-person",
    });
    await local.db.query(
      sql`INSERT INTO milton_guard.fixture_authority(subject) VALUES('preserve-person')`,
    );
    const preserveKnown = {
      issuer,
      subject: "preserve-person",
      sid: "sid",
      incarnation: "f:1",
      generation: "f:2",
    };
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, trialFingerprintKey: "wrong-key" },
          "/internal/auth/preserve-eligibility",
          preserveKnown,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "admission",
        reason: "eligibility_key_mismatch",
        class: "AuthError",
        code: "auth_unavailable",
      },
    ]);

    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, storeDatabase: startFailDb },
          "/internal/auth/preserve-eligibility",
          preserveKnown,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([store57P01]);

    // /internal/auth/admit: raw PG outage logs once under "store"; Stripe failure
    // inside ensureSubscription logs billing only (not admission).
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, storeDatabase: pgDownDb },
          "/internal/auth/admit",
          admitPayload,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([store57P01]);

    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    const { stripe, billing } = fakeStripe();
    stripe.down = true;
    logged.mockClear();
    expect(
      (
        await postAdmit(
          { ...local.config, billing },
          "/internal/auth/admit",
          admitPayload,
        )
      ).status,
    ).toBe(503);
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "billing",
        reason: "stripe_http_500",
        class: "AuthError",
        code: "billing_unavailable",
      },
    ]);

    // 3. OIDC beginLogin: raw PG outage logs once under "store"; non-store_unavailable
    // failure logs once under "oidc".
    logged.mockClear();
    await expect(
      beginLogin({
        ...local.config,
        authFetch: protocol.transport,
        storeDatabase: pgDownDb,
      }),
    ).rejects.toMatchObject({ code: "auth_unavailable" });
    expect(lines()).toEqual([store57P01]);

    const configFailDb = {
      ...local.db,
      transaction: async <T>(): Promise<T> => {
        throw new StoreError("configuration", "fictional config fault", 503);
      },
    };
    logged.mockClear();
    await expect(
      beginLogin({
        ...local.config,
        authFetch: protocol.transport,
        storeDatabase: configFailDb,
      }),
    ).rejects.toMatchObject({ code: "auth_unavailable" });
    expect(lines()).toEqual([
      {
        event: "unexpected_error",
        where: "oidc",
        class: "StoreError",
        code: "configuration",
      },
    ]);
  } finally {
    logged.mockRestore();
    await local.dispose();
  }
});
