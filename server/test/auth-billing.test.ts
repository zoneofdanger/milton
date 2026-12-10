import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  applyStripeEvent,
  lookupIdentityAccount,
  StoreError,
} from "../src/store";
import { fixtureStore, memoSave } from "./store-fixtures";
import {
  accountFixture,
  appFor,
  appOrigin,
  browser,
  deletionFixture,
  fakeStripe,
  issuer,
  memoPageFixture,
  operationIn,
  stripeCall,
  stripeSubscription,
  tryAgain,
} from "./auth-fixtures";
import { ensureSubscription } from "../src/stripe";
import { trialStatus } from "../src/store/trials";
import { backfillSubscriptions } from "../scripts/backfill-subscriptions";

afterEach(() => {
  setSystemTime();
});

test("billing checkout and portal: 503 without config; signed-in CSRF forms; the status picks the portal or Checkout; a healed sign-up keeps its trial", async () => {
  const off = await accountFixture();
  try {
    await off.send("/");
    const refused = await off.send("/billing/checkout", {});
    expect(refused.status).toBe(503);
    expect(await refused.text()).toBe(
      '{"error":"billing_unavailable","message":"Billing is not available yet."}',
    );
    expect((await off.send("/billing/portal", {})).status).toBe(503);
    // GET on POST-only billing forms answers 405 even when billing is off,
    // matching /billing/webhook.
    for (const path of ["/billing/checkout", "/billing/portal"]) {
      const wrong = await off.send(path);
      expect([path, wrong.status, wrong.headers.get("Allow")]).toEqual([
        path,
        405,
        "POST",
      ]);
    }
  } finally {
    await off.dispose();
  }
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { send, local } = fixture;
  const clock = async () =>
    (
      await local.db.query<{ customer: string | null; status: string | null }>(
        sql`SELECT stripe_customer_id AS customer,subscription_status AS status FROM trial_accounts`,
      )
    )[0];
  const portalUrl = "https://billing.stripe.com/p/session/test_fixture";
  const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_fixture";
  // form-action 'self' blocks an external Location after a form, so the answer
  // is a page that navigates, as sign-in's is.
  const leavesFor = async (response: Response, target: string) => {
    expect(response.status).toBe(200);
    expect(response.headers.get("Location")).toBeNull();
    const html = await response.text();
    expect(html).toContain(`http-equiv="refresh" content="0;url=${target}"`);
    expect(html).not.toContain("sign-in");
  };
  const portalCall = stripeCall("POST /v1/billing_portal/sessions", {
    customer: "cus_fixture",
    return_url: appOrigin + "/",
  });
  const emailCall = stripeCall("POST /v1/customers/cus_fixture", {
    email: "fixture@example.invalid",
  });
  const sessionCall = stripeCall("POST /v1/checkout/sessions", {
    mode: "subscription",
    customer: "cus_fixture",
    payment_method_collection: "always",
    "line_items[0][price]": "price_fixture",
    "line_items[0][quantity]": "1",
    success_url: appOrigin + "/",
    cancel_url: appOrigin + "/",
    expires_at: expect.any(String),
  });
  try {
    await send("/");
    // Without a trial clock there is no subscription to start or manage.
    expect((await send("/billing/checkout", {})).status).toBe(409);
    const nothing = await send("/billing/portal", {});
    expect(nothing.status).toBe(409);
    expect(await nothing.text()).toContain(
      "There is no Milton subscription to manage yet.",
    );
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at) SELECT id,clock_timestamp() FROM users`,
    );
    // A test account gets no Checkout, whatever its row.
    await local.db.query(sql`UPDATE users SET test_account=true`);
    expect((await send("/billing/checkout", {})).status).toBe(409);
    expect(stripe.calls).toEqual([]);
    await local.db.query(sql`UPDATE users SET test_account=false`);
    // Forms only: GET, a foreign origin or a missing CSRF token start nothing.
    expect((await send("/billing/checkout")).status).toBe(405);
    expect(
      (await send("/billing/checkout", {}, { Origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await send("/billing/checkout", { csrf: "x".repeat(43) })).status,
    ).toBe(403);
    expect(stripe.calls).toEqual([]);
    // Waiting on a healed sign-up: paying now would lose the 30 days, so it
    // takes the trial and the portal, and answers 503 if the trial did not start.
    stripe.down = "POST /v1/subscriptions";
    const down = await send("/billing/checkout", {});
    expect(down.status).toBe(503);
    expect(await down.text()).toContain(tryAgain);
    expect(await clock()).toEqual({ customer: "cus_fixture", status: null });
    expect(stripe.calls.map((call) => call.call)).not.toContain(
      "POST /v1/checkout/sessions",
    );
    stripe.down = false;
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/checkout", {}), portalUrl);
    expect(await clock()).toEqual({
      customer: "cus_fixture",
      status: "trialing",
    });
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "POST /v1/subscriptions",
      "POST /v1/customers/cus_fixture",
      "POST /v1/billing_portal/sessions",
    ]);
    // Any subscription Stripe counts as existing, plus a trial, is managed in
    // the portal; anything else subscribes, no trial. Stripe is asked first
    // whatever the stored status, and agrees with it here.
    const listCall = stripeCall(
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    );
    for (const [status, location, calls] of [
      ["trialing", portalUrl, [listCall, emailCall, portalCall]],
      ["active", portalUrl, [listCall, emailCall, portalCall]],
      ["past_due", portalUrl, [listCall, emailCall, portalCall]],
      ["unpaid", portalUrl, [listCall, emailCall, portalCall]],
      ["paused", portalUrl, [listCall, emailCall, portalCall]],
      ["canceled", checkoutUrl, [listCall, emailCall, sessionCall]],
      ["incomplete_expired", checkoutUrl, [listCall, emailCall, sessionCall]],
    ] as const) {
      await local.db.query(
        sql`UPDATE trial_accounts SET subscription_status=${status}`,
      );
      stripe.subscriptions = [stripeSubscription(status)];
      stripe.calls.length = 0;
      const now = Math.floor(Date.now() / 1000);
      await leavesFor(await send("/billing/checkout", {}), location);
      expect([status, stripe.calls]).toEqual([status, [...calls]]);
      expect((await clock())?.status).toBe(status);
      // An abandoned tab stops being payable soon after Stripe's 30-minute
      // minimum, with headroom so Stripe's later creation time never undercuts it.
      for (const { call, expires_at } of stripe.calls)
        if (call === "POST /v1/checkout/sessions")
          expect(Number(expires_at) - now).toBeWithin(1830, 1921);
    }
    // A webhook that has not landed: the stored copy says canceled, Stripe has a
    // live one. No second subscription, and the row catches up.
    for (const status of [
      "active",
      "trialing",
      "past_due",
      "unpaid",
      "paused",
    ]) {
      await local.db.query(
        sql`UPDATE trial_accounts SET subscription_status='canceled'`,
      );
      stripe.subscriptions = [
        stripeSubscription("canceled", 2_000_000_000),
        stripeSubscription(status, 1_900_000_000),
      ];
      stripe.calls.length = 0;
      await leavesFor(await send("/billing/checkout", {}), portalUrl);
      expect([status, stripe.calls]).toEqual([
        status,
        [listCall, emailCall, portalCall],
      ]);
      expect((await clock())?.status).toBe(status);
    }
    // A failed read is not "nothing to find": no session is created.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    stripe.down = "GET /v1/subscriptions";
    stripe.calls.length = 0;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    expect((await send("/billing/checkout", {})).status).toBe(503);
    expect(stripe.calls).toEqual([listCall]);
    stripe.down = "POST /v1/billing_portal/sessions";
    expect((await send("/billing/portal", {})).status).toBe(503);
    // Logged as a sign-in failure is: where, fixed non-PII reason, class and
    // code, never Stripe's message or request values.
    expect(logged.mock.calls.map(([line]) => String(line))).toEqual(
      Array(2).fill(
        '{"event":"unexpected_error","where":"billing","reason":"stripe_http_500","class":"AuthError","code":"billing_unavailable"}',
      ),
    );
    logged.mockRestore();
    stripe.down = false;
    stripe.subscriptions = [];
    // A Checkout URL off Stripe's host is never sent to the browser.
    stripe.sessionUrl = "https://checkout.stripe.com.evil.example/c/pay/cs_x";
    const offHost = spyOn(console, "error").mockImplementation(() => {});
    expect((await send("/billing/checkout", {})).status).toBe(503);
    offHost.mockRestore();
    stripe.sessionUrl = checkoutUrl;
    // A returning deleted identity has no customer yet.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/checkout", {}), checkoutUrl);
    expect(stripe.calls.map((call) => call.call)).toEqual([
      "POST /v1/customers",
      "POST /v1/checkout/sessions",
    ]);
    expect(await clock()).toEqual({
      customer: "cus_fixture",
      status: "canceled",
    });
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/portal", {}), portalUrl);
    expect(stripe.calls).toEqual([emailCall, portalCall]);
    // A failed email copy never stops someone paying, on either route, and its
    // log names no address or key. An unknown email makes no call.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    stripe.down = "POST /v1/customers/cus_fixture";
    const failing = spyOn(console, "error").mockImplementation(() => {});
    await leavesFor(await send("/billing/portal", {}), portalUrl);
    await leavesFor(await send("/billing/checkout", {}), checkoutUrl);
    expect(failing.mock.calls.map(([line]) => String(line))).toEqual(
      Array(2).fill(
        '{"event":"unexpected_error","where":"billing","reason":"stripe_http_500","class":"AuthError","code":"billing_unavailable"}',
      ),
    );
    failing.mockRestore();
    stripe.down = false;
    await local.db.query(sql`UPDATE milton_app.session SET email=NULL`);
    stripe.calls.length = 0;
    await leavesFor(await send("/billing/portal", {}), portalUrl);
    expect(stripe.calls).toEqual([portalCall]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("the account menu offers the way to pay on every signed-in page, and the note shows only near the end or when paused", async () => {
  const { billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { local, send } = fixture;
  const set = (status: string, left = "11 days 12 hours", renewed = "1 day") =>
    local.db.query(sql`UPDATE trial_accounts SET subscription_status=${status},
      trial_end=clock_timestamp()+${left}::interval,
      current_period_start=clock_timestamp()-${renewed}::interval`);
  // The two places billing can appear on a page, cut out of its HTML.
  const read = async (path = "/", form?: Record<string, string>) => {
    const html = await (await send(path, form)).text();
    const panel = html.slice(
      html.indexOf('<div class="menu-panel"'),
      html.indexOf("</header>"),
    );
    const start = html.indexOf('aria-label="Milton subscription"');
    return {
      menu: /<form method="post" action="\/billing\/(\w+)">.*?<button class="menu-item">([^<]+)</
        .exec(panel)
        ?.slice(1),
      csrf: /action="\/billing\/\w+"><input type="hidden" name="csrf"/.test(
        panel,
      ),
      note:
        start < 0 ? null : html.slice(start, html.indexOf("</aside>", start)),
    };
  };
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    // A memo of the account's own, so its page is a signed-in page too.
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "account",
    });
    const saved = await fixtureStore(local.db, userId).saveMemo(memoSave());
    const memoPages = [
      `/tps/memo/${saved.memo!.memo_id}`,
      `/tps/memo/${crypto.randomUUID()}`,
    ];
    // Early access: nothing anywhere, even with billing on.
    expect(await read()).toMatchObject({ menu: undefined, note: null });
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at) SELECT id,created_at FROM users`,
    );
    // Every signed-in page carries the menu item, with its own CSRF field.
    await set("trialing");
    for (const path of [
      "/",
      "/tps-report",
      "/assistants",
      "/account/delete",
      ...memoPages,
    ])
      expect([path, await read(path)]).toEqual([
        path,
        { menu: ["checkout", "Add a card"], csrf: true, note: null },
      ]);
    // The not-found answers to a memo's two forms are signed-in pages too.
    for (const path of ["/tps/forget", "/tps/request/remove"])
      expect([path, await read(path, { memo: crypto.randomUUID() })]).toEqual([
        path,
        { menu: ["checkout", "Add a card"], csrf: true, note: null },
      ]);
    // Seven days or fewer: the note joins the menu, with its button.
    await set("trialing", "6 days 12 hours");
    const ending = await read();
    expect(ending.menu).toEqual(["checkout", "Add a card"]);
    expect(ending.note).toContain("7 days left in your Milton trial");
    expect(ending.note).toContain("Unless you’ve already added a card");
    expect(ending.note).toContain('action="/billing/checkout"');
    expect(ending.note).toContain(">Add a card</button>");
    await set("trialing", "2 hours");
    expect((await read()).note).toContain("1 day left in your Milton trial");
    // Eight days rounds up past the line: nothing above the report.
    await set("trialing", "7 days 1 hour");
    expect((await read()).note).toBeNull();
    for (const status of ["canceled", "unpaid"]) {
      await set(status);
      const paused = await read();
      expect(paused.menu).toEqual(["checkout", "Subscribe"]);
      expect(paused.note).toContain(
        "paused until you subscribe for $5.01/month",
      );
      expect(paused.note).toContain(">Subscribe</button>");
      expect(paused.note).not.toContain("trial has ended");
    }
    // Past grace reads as expired, inside it as paid.
    await set("past_due", "1 day", "4 days");
    expect((await read()).menu).toEqual(["checkout", "Subscribe"]);
    for (const status of ["active", "past_due"]) {
      await set(status);
      for (const path of ["/", ...memoPages])
        expect([path, await read(path)]).toEqual([
          path,
          { menu: ["portal", "Manage billing"], csrf: true, note: null },
        ]);
    }
    // A failed status read costs the item, never the page.
    await local.db.query(
      sql`ALTER TABLE trial_accounts RENAME COLUMN current_period_start TO hidden_clock`,
    );
    for (const path of ["/", "/assistants", "/account/delete", ...memoPages]) {
      const response = await send(path);
      // The second memo page is the not-found one, a 404 either way.
      expect([path, response.status]).toEqual([
        path,
        path === memoPages[1] ? 404 : 200,
      ]);
      expect(await response.text()).not.toContain('action="/billing');
    }
    await local.db.query(
      sql`ALTER TABLE trial_accounts RENAME COLUMN hidden_clock TO current_period_start`,
    );
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("checkout: of two customers made in different minutes, the one not linked is deleted at once and the linked one is kept", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe } = fixture;
  const start = Date.now();
  try {
    // A returning identity: a status but no customer, so checkout makes one.
    await local.db.query(
      sql`UPDATE trial_accounts SET stripe_customer_id=NULL,subscription_status='canceled'`,
    );
    // While Stripe creates this checkout's customer, a second checkout in the
    // next minute, so under another idempotency key, makes its own and links it.
    await send("/");
    setSystemTime(new Date(start));
    stripe.customerIds = ["cus_fixture", "cus_fixtureUnlinked"];
    let earlier: Response | undefined;
    stripe.onCustomer = async () => {
      stripe.onCustomer = async () => {};
      setSystemTime(new Date(start + 60_000));
      earlier = await send("/billing/checkout", {});
    };
    const later = await send("/billing/checkout", {});
    expect(earlier?.status).toBe(200);
    expect(later.status).toBe(200);
    const creates = stripe.calls.filter(
      ({ call }) => call === "POST /v1/customers",
    );
    expect(creates).toHaveLength(2);
    expect(creates[0]!.idempotency).not.toBe(creates[1]!.idempotency);
    // Both sessions open for the linked customer; only the other is deleted.
    expect(
      stripe.calls
        .filter(({ call }) => call === "POST /v1/checkout/sessions")
        .map(({ customer }) => customer),
    ).toEqual(["cus_fixture", "cus_fixture"]);
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => call.startsWith("DELETE")),
    ).toEqual(["DELETE /v1/customers/cus_fixtureUnlinked"]);
    // No Stripe call, the delete included, holds a transaction open.
    expect(stripe.inTransaction).toEqual([]);
    expect((await fixture.remains()).customer).toBe("cus_fixture");
  } finally {
    setSystemTime();
    await fixture.dispose();
  }
}, 30000);

test("billing answers 409 to an account whose deletion has begun, before any Stripe call", async () => {
  const fixture = await deletionFixture();
  const { local, send, stripe, userId } = fixture;
  try {
    await send("/");
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    // A refusal recorded after this request's sign-in check, which is all a
    // request already past that check would see of it.
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,requester_hash,progress) VALUES(${crypto.randomUUID()}::uuid,${issuer},'account','f:1',${userId},'delete',${"a".repeat(64)},'refused')`,
    );
    for (const route of ["/billing/checkout", "/billing/portal"]) {
      const refused = await send(route, {});
      expect([route, refused.status]).toEqual([route, 409]);
      expect(await refused.text()).toContain("This account is being deleted");
    }
    expect(stripe.calls).toEqual([]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("trial reminders stay outside TPS and expired accounts retain web view and download", async () => {
  const fixture = await memoPageFixture();
  try {
    const saved = await fixture.author.saveMemo(
      memoSave({ final: "Be concise." }),
    );
    expect(saved.status).toBe("saved");
    const exported = await fixture.store.exportTps();
    expect(await (await fixture.send("/")).text()).not.toContain(
      "Milton subscription",
    );
    await fixture.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await fixture.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,subscription_status,trial_end) SELECT id,created_at,'trialing',clock_timestamp()+interval '30 days' FROM users`,
    );
    const freshTrial = await (await fixture.send("/")).text();
    expect(freshTrial).not.toContain("trial starts");
    expect(freshTrial).not.toContain("Milton subscription");
    await fixture.db.query(
      sql`UPDATE trial_accounts SET trial_end=clock_timestamp()+interval '6 days'`,
    );
    const warning = await fixture.send("/");
    expect(warning.status).toBe(200);
    const warned = await warning.text();
    expect(warned).toContain("days left in your Milton trial");
    // Without billing configured there is nothing to press.
    expect(warned).not.toContain('action="/billing');
    // Page views do not consume an AI's reminder milestone.
    expect(
      (await fixture.db.query(sql`SELECT notice_stage FROM trial_accounts`))[0]!
        .notice_stage,
    ).toBe(0);
    await fixture.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    const expired = await fixture.send("/tps-report");
    expect(expired.status).toBe(200);
    const html = await expired.text();
    expect(html).toContain("AI reads and saves are paused until");
    expect(html).toContain("Your memos and their tweaks are still here");
    expect(html).not.toContain('action="/billing');
    expect(html).not.toContain("it keeps a memo here");
    expect(html).toContain("decline a vendor&#39;s meeting request");
    const download = await fixture.send("/download");
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(exported);
  } finally {
    await fixture.dispose();
  }
});

test("checkout's live read never lands over a newer write, an empty one included: one conflict reads again, a second answers 503", async () => {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { send, local } = fixture;
  const status = async () =>
    (
      await local.db.query<{ status: string }>(
        sql`SELECT subscription_status AS status FROM trial_accounts`,
      )
    )[0]?.status;
  try {
    await send("/");
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,subscription_status) SELECT id,clock_timestamp(),'cus_fixture','canceled' FROM users`,
    );
    // While each read is out, another writer stores a newer state, advancing
    // the revision as every Stripe-state writer does, and the read answers what
    // Stripe had before it.
    const newer = (status: string) =>
      local.db.query(
        sql`UPDATE trial_accounts SET subscription_status=${status},stripe_revision=stripe_revision+1`,
      );
    let conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      await newer("past_due");
      stripe.subscriptions = [stripeSubscription("active")];
    };
    stripe.subscriptions = [stripeSubscription("trialing")];
    // The first read is stale; the second sees active and goes to the portal.
    const healed = await send("/billing/checkout", {});
    expect(healed.status).toBe(200);
    expect(await healed.text()).toContain("billing.stripe.com");
    expect(await status()).toBe("active");
    expect(
      stripe.calls.filter(({ call }) => String(call).startsWith("GET")),
    ).toHaveLength(2);
    // Two conflicts in a row: 503, nothing sold, and the newer write stands.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    conflicts = 2;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      await newer(conflicts ? "paused" : "past_due");
    };
    stripe.subscriptions = [stripeSubscription("trialing")];
    stripe.calls.length = 0;
    expect((await send("/billing/checkout", {})).status).toBe(503);
    expect(await status()).toBe("past_due");
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    ]);
    // An empty read is checked too: the stored state goes canceled to active
    // while a read that finds nothing managed is out. It must not sell a second
    // subscription: it reads again, finds active and goes to the portal.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled'`,
    );
    conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      await newer("active");
      stripe.subscriptions = [stripeSubscription("active")];
    };
    stripe.subscriptions = [stripeSubscription("canceled")];
    stripe.calls.length = 0;
    const empty = await send("/billing/checkout", {});
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain("billing.stripe.com");
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "POST /v1/customers/cus_fixture",
      "POST /v1/billing_portal/sessions",
    ]);
    expect(await status()).toBe("active");
    // A click racing a webhook: Stripe ended the stored trial, and while the
    // click's read is out a webhook stores the payment that just landed. The
    // stale read never lands; the click reads again and goes to the portal.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing'`,
    );
    const paid = stripeSubscription("active");
    const paidState = {
      id: paid.id,
      status: paid.status,
      trialEnd: paid.trial_end,
      periodStart: paid.items.data[0]!.current_period_start,
      periodEnd: paid.items.data[0]!.current_period_end,
    };
    const webhook = (id: string, read: () => Promise<typeof paidState>) =>
      applyStripeEvent(
        local.env,
        { id, type: "invoice.paid", payloadSha256: "0".repeat(64) },
        "cus_fixture",
        read,
      );
    conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- <= 0) return;
      stripe.subscriptions = [paid];
      await webhook("evt_paid", async () => paidState);
    };
    stripe.subscriptions = [stripeSubscription("canceled")];
    stripe.calls.length = 0;
    const raced = await send("/billing/checkout", {});
    expect(await raced.text()).toContain("billing.stripe.com");
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "POST /v1/customers/cus_fixture",
      "POST /v1/billing_portal/sessions",
    ]);
    expect(await status()).toBe("active");
    // Checked before the two clicks below, whose transactions would count
    // against each other's calls.
    expect(stripe.inTransaction).toEqual([]);
    // Two clicks at once on a trial Stripe has ended: the row ends canceled,
    // and each click opens one Checkout session, as two clicks on a stored
    // canceled status already do. Nothing else is created.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing'`,
    );
    stripe.onList = async () => {};
    stripe.subscriptions = [stripeSubscription("canceled")];
    stripe.calls.length = 0;
    for (const response of await Promise.all([
      send("/billing/checkout", {}),
      send("/billing/checkout", {}),
    ]))
      expect(await response.text()).toContain("checkout.stripe.com");
    expect(await status()).toBe("canceled");
    expect(
      stripe.calls
        .map(({ call }) => String(call))
        .filter((call) => call.startsWith("POST"))
        .toSorted(),
    ).toEqual([
      "POST /v1/checkout/sessions",
      "POST /v1/checkout/sessions",
      "POST /v1/customers/cus_fixture",
      "POST /v1/customers/cus_fixture",
    ]);
    // Three overlapping clicks while Stripe agrees with the row: Stripe answers
    // a list only once every click still running is waiting on one, so each
    // read overlaps the others. A read the row already holds writes nothing,
    // so none conflicts and all three reach the portal.
    const revision = async () =>
      (
        await local.db.query<{ revision: string }>(
          sql`SELECT stripe_revision::text AS revision FROM trial_accounts`,
        )
      )[0]!.revision;
    stripe.subscriptions = [paid];
    expect(await (await send("/billing/checkout", {})).text()).toContain(
      "billing.stripe.com",
    );
    const agreed = await revision();
    // Three clicks at once; each list answers when every click still running
    // is waiting on one.
    const overlapping = async () => {
      let running = 3;
      const waiting: (() => void)[] = [];
      const answer = () => {
        if (waiting.length >= running) for (const go of waiting.splice(0)) go();
      };
      stripe.onList = () =>
        new Promise<void>((go) => {
          waiting.push(go);
          answer();
        });
      const three = await Promise.all(
        [1, 2, 3].map(() =>
          send("/billing/checkout", {}).finally(() => {
            running--;
            answer();
          }),
        ),
      );
      stripe.onList = async () => {};
      return Promise.all(
        three.map(async (response) => ({
          status: response.status,
          text: await response.text(),
        })),
      );
    };
    for (const { status, text } of await overlapping()) {
      expect(status).toBe(200);
      expect(text).toContain("billing.stripe.com");
    }
    expect(await revision()).toBe(agreed);
    // A webhook whose read is out while a click finds Stripe agreeing with the
    // row: the click writes nothing, so the webhook lands on its first read.
    let reads = 0;
    let during: Response | undefined;
    expect(
      await webhook("evt_duringClick", async () => {
        if (reads++ === 0) during = await send("/billing/checkout", {});
        return paidState;
      }),
    ).toEqual({ recorded: true });
    expect(reads).toBe(1);
    expect(await during!.text()).toContain("billing.stripe.com");
    // An agreeing read stands even when the revision moved under it: a webhook
    // rewrites the same state while the click's read is out, and the click
    // reads once.
    conflicts = 1;
    stripe.onList = async () => {
      if (conflicts-- > 0)
        await webhook("evt_sameAgain", async () => paidState);
    };
    stripe.calls.length = 0;
    expect(await (await send("/billing/checkout", {})).text()).toContain(
      "billing.stripe.com",
    );
    expect(
      stripe.calls.filter(({ call }) => String(call).startsWith("GET")),
    ).toHaveLength(1);
    stripe.onList = async () => {};
    // Three clicks at once on a stored canceled row Stripe lists nothing for:
    // canceled is held too, so all three reach Checkout, nothing written.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled',stripe_revision=stripe_revision+1`,
    );
    stripe.subscriptions = [];
    const canceled = await revision();
    for (const { status, text } of await overlapping()) {
      expect(status).toBe(200);
      expect(text).toContain("checkout.stripe.com");
    }
    expect(await revision()).toBe(canceled);
    // A stored subscription the portal manages, and a failure that is not
    // Stripe's: two conflicts, or a database error, are answered as errors,
    // never by the portal.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='active',stripe_revision=stripe_revision+1`,
    );
    stripe.subscriptions = [paid];
    conflicts = 2;
    stripe.onList = async () => {
      if (conflicts-- > 0) await newer("past_due");
    };
    stripe.calls.length = 0;
    expect((await send("/billing/checkout", {})).status).toBe(503);
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    ]);
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='active'`,
    );
    stripe.onList = () =>
      local.pg
        .exec(
          `ALTER TABLE trial_accounts RENAME COLUMN stripe_revision TO hidden_revision`,
        )
        .then(() => {});
    stripe.calls.length = 0;
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const broken = await send("/billing/checkout", {});
    quiet.mockRestore();
    stripe.onList = async () => {};
    await local.pg.exec(
      `ALTER TABLE trial_accounts RENAME COLUMN hidden_revision TO stripe_revision`,
    );
    expect(broken.status).toBe(503);
    expect(stripe.calls.map(({ call }) => call)).toEqual([
      "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100",
    ]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("checkout reads Stripe before trusting a stored subscription, stores what it found and decides from it; a failed read changes nothing", async () => {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { send, local } = fixture;
  const listCall =
    "GET /v1/subscriptions?customer=cus_fixture&status=all&limit=100";
  const emailCall = "POST /v1/customers/cus_fixture";
  const portalUrl = "https://billing.stripe.com/p/session/test_fixture";
  const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_fixture";
  const row = async () =>
    (
      await local.db.query<Record<string, string>>(
        sql`SELECT subscription_status AS status,stripe_subscription_id AS subscription,
          stripe_revision::text AS revision,trial_end::text AS trial_end,
          current_period_start::text AS period_start,
          current_period_end::text AS period_end FROM trial_accounts`,
      )
    )[0]!;
  // One click: its status, where it leaves for, its page and every Stripe call.
  const click = async () => {
    stripe.calls.length = 0;
    const response = await send("/billing/checkout", {});
    const html = await response.text();
    return {
      status: response.status,
      to: html.match(/content="0;url=([^"]+)"/)?.[1],
      html,
      calls: stripe.calls.map(({ call }) => call),
    };
  };
  // A list read that fails as Stripe can: a 5xx, unreachable, or slower than
  // the 5 s timeout. Every other call answers as usual.
  const answer = billing.fetch;
  let failure: string | undefined;
  billing.fetch = async (url: string, init: RequestInit) => {
    const answered = await answer(url, init);
    if (!failure || !url.includes("/v1/subscriptions")) return answered;
    if (failure === "5xx") return Response.json({}, { status: 502 });
    if (failure === "unreachable") throw new TypeError("fetch failed");
    return new Promise<Response>((_, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
    );
  };
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await send("/");
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "account",
    });
    const access = async () => (await trialStatus(local.db, userId)).status;
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    // What the last webhook left before webhooks stopped arriving: a trial
    // that ended 40 days ago and still reads as a trial.
    await local.db
      .query(sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,stripe_subscription_id,subscription_status,trial_end,current_period_start,current_period_end)
      VALUES (${userId},clock_timestamp()-interval '70 days','cus_fixture','sub_fixture','trialing',
        clock_timestamp()-interval '40 days',clock_timestamp()-interval '70 days',clock_timestamp()-interval '40 days')`);
    expect(await access()).toBe("trial");
    // Stripe canceled it when the trial ended with no card: the person reaches
    // Checkout, and the row learns it.
    stripe.subscriptions = [stripeSubscription("canceled")];
    expect(await click()).toMatchObject({
      status: 200,
      to: checkoutUrl,
      calls: [listCall, emailCall, "POST /v1/checkout/sessions"],
    });
    expect((await row()).status).toBe("canceled");
    expect(await access()).toBe("expired");
    // A trial Stripe says was paid: the portal, and the row reads active.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='trialing'`,
    );
    stripe.subscriptions = [stripeSubscription("active")];
    expect(await click()).toMatchObject({
      status: 200,
      to: portalUrl,
      calls: [listCall, emailCall, "POST /v1/billing_portal/sessions"],
    });
    expect((await row()).status).toBe("active");
    expect(await access()).toBe("paid");
    // A past_due past its grace that was in fact paid: access comes back, it
    // goes to the portal to manage the subscription it has, and nothing is
    // created.
    await local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='past_due',current_period_start=clock_timestamp()-interval '10 days'`,
    );
    expect(await access()).toBe("expired");
    expect(await click()).toMatchObject({
      status: 200,
      to: portalUrl,
      calls: [listCall, emailCall, "POST /v1/billing_portal/sessions"],
    });
    expect((await row()).status).toBe("active");
    expect(await access()).toBe("paid");
    // Stored and Stripe agree: one extra read, and nothing written, the
    // revision included.
    const before = await row();
    expect(await click()).toMatchObject({
      status: 200,
      to: portalUrl,
      calls: [listCall, emailCall, "POST /v1/billing_portal/sessions"],
    });
    expect(await row()).toEqual(before);
    // A read that differs from the row in one column alone is written; read
    // again, it agrees and writes nothing. The row holds a read only when every
    // column matches, a trial end missing on both sides included.
    type Sub = Omit<ReturnType<typeof stripeSubscription>, "trial_end"> & {
      trial_end: number | null;
    };
    let current = stripe.subscriptions[0] as Sub;
    const period = (change: Partial<Sub["items"]["data"][number]>) => ({
      ...current,
      items: { data: [{ ...current.items.data[0]!, ...change }] },
    });
    for (const [column, change] of [
      ["subscription", () => ({ ...current, id: "sub_fixtureRenewed" })],
      [
        "trial_end",
        () => ({ ...current, trial_end: current.trial_end! + 86400 }),
      ],
      [
        "period_start",
        () =>
          period({
            current_period_start:
              current.items.data[0]!.current_period_start + 1,
          }),
      ],
      [
        "period_end",
        () =>
          period({
            current_period_end: current.items.data[0]!.current_period_end + 1,
          }),
      ],
      ["trial_end", () => ({ ...current, trial_end: null })],
    ] as const) {
      const stored = await row();
      current = change();
      stripe.subscriptions = [current];
      expect(await click()).toMatchObject({ status: 200, to: portalUrl });
      const written = await row();
      expect([
        column,
        written[column] === stored[column],
        written.revision,
      ]).toEqual([column, false, String(Number(stored.revision) + 1)]);
      expect(await click()).toMatchObject({ status: 200, to: portalUrl });
      expect(await row()).toEqual(written);
    }
    // Stripe lists nothing for a customer whose subscription is stored: as
    // with the webhook, the row reads canceled and the person reaches Checkout.
    const last = await row();
    stripe.subscriptions = [];
    expect(await click()).toMatchObject({
      status: 200,
      to: checkoutUrl,
      calls: [listCall, emailCall, "POST /v1/checkout/sessions"],
    });
    expect(await row()).toMatchObject({
      status: "canceled",
      subscription: last.subscription,
    });
    expect(await access()).toBe("expired");
    // A failed read changes neither the stored state nor access. A stored
    // subscription the portal manages goes there, as before this read, since
    // the portal never sells a second one: a paying person is never locked
    // out by it. Anything else answers today's 503, and nothing is sold.
    const failures = [
      ...["trialing", "active", "past_due", "canceled"].flatMap((status) => [
        [status, "5xx"],
        [status, "unreachable"],
      ]),
      ["past_due", "slow"],
    ];
    for (const [status, how] of failures) {
      await local.db.query(
        sql`UPDATE trial_accounts SET subscription_status=${status},current_period_start=clock_timestamp()-interval '1 day'`,
      );
      const stored = await row();
      const had = await access();
      failure = how;
      const failed = await click();
      failure = undefined;
      expect([status, how, failed.status, failed.to, failed.calls]).toEqual(
        status === "canceled"
          ? [status, how, 503, undefined, [listCall]]
          : [
              status,
              how,
              200,
              portalUrl,
              [listCall, emailCall, "POST /v1/billing_portal/sessions"],
            ],
      );
      if (status === "canceled")
        expect(failed.html).toContain(
          "Billing is unavailable right now. Nothing was charged. Try again.",
        );
      expect(await row()).toEqual(stored);
      expect(await access()).toBe(had);
    }
    // Logged either way, so a read that keeps failing stays visible.
    const reasonFor = (how: string | undefined) =>
      how === "5xx"
        ? "stripe_http_502"
        : how === "unreachable"
          ? "stripe_network"
          : "stripe_timeout";
    expect(quiet.mock.calls.map(([line]) => String(line))).toEqual(
      failures.map(([, how]) =>
        JSON.stringify({
          event: "unexpected_error",
          where: "billing",
          reason: reasonFor(how),
          class: "AuthError",
          code: "billing_unavailable",
        }),
      ),
    );
    // A test account is refused before any Stripe call, whatever it holds.
    await local.db.query(
      sql`UPDATE users SET test_account=true WHERE id=${userId}`,
    );
    expect(await click()).toMatchObject({ status: 409, calls: [] });
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("billing error pages link back to the TPS report except when the account is deleting or unavailable", async () => {
  const { stripe, billing } = fakeStripe();
  const fixture = await accountFixture({ billing });
  const { local, send } = fixture;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const backLink = '<p><a href="/">Back to your TPS report</a></p>';
  try {
    await send("/");
    // 409 trial_not_started and 409 subscription_not_found render the back link.
    const noTrial = await send("/billing/checkout", {});
    expect(noTrial.status).toBe(409);
    expect(await noTrial.text()).toContain(backLink);

    const noSub = await send("/billing/portal", {});
    expect(noSub.status).toBe(409);
    expect(await noSub.text()).toContain(backLink);

    // 503 billing_unavailable on checkout and portal renders the back link.
    await local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,stripe_customer_id,subscription_status)
        SELECT id,clock_timestamp(),'cus_fixture','canceled' FROM users`,
    );
    stripe.down = true;
    quiet.mockClear();
    const checkoutDown = await send("/billing/checkout", {});
    expect(checkoutDown.status).toBe(503);
    expect(await checkoutDown.text()).toContain(backLink);

    const portalDown = await send("/billing/portal", {});
    expect(portalDown.status).toBe(503);
    expect(await portalDown.text()).toContain(backLink);
    // Checkout logs its failed list read; portal logs both copyEmail and its
    // failed billing_portal/sessions call (never "page").
    expect(quiet.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual(
      Array(3).fill({
        event: "unexpected_error",
        where: "billing",
        reason: "stripe_http_500",
        class: "AuthError",
        code: "billing_unavailable",
      }),
    );
    stripe.down = false;

    // 409 account_deleting omits the back link on both routes.
    const { userId } = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject: "account",
    });
    const { hash } = await import("../src/auth-oidc");
    await local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,client_id,kind,progress,requester_hash)
        VALUES(${crypto.randomUUID()}::uuid,${issuer},'account','f:1',${userId},'','delete','refused',${hash(local.token)})`,
    );
    for (const path of ["/billing/checkout", "/billing/portal"]) {
      const deleting = await send(path, {});
      expect([path, deleting.status]).toEqual([path, 409]);
      const html = await deleting.text();
      expect(html).toContain("being deleted");
      expect(html).not.toContain(backLink);
    }

    // 403 account_unavailable also omits the back link.
    await local.db.query(
      sql`UPDATE users SET status='deleting' WHERE id=${userId}`,
    );
    const unavail = await send("/billing/checkout", {});
    expect(unavail.status).toBe(403);
    expect(await unavail.text()).not.toContain(backLink);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
});
