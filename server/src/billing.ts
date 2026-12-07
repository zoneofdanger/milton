import { createHash } from "node:crypto";
import Stripe from "stripe";
import { z } from "zod";
import type { RuntimeConfig } from "./config";
import { applyStripeEvent, billingForAccount, StoreError } from "./store";
import { boundRequest, inOrder } from "./http";
import { AuthError } from "./token";
import { logUnexpected } from "./error-log";
import { navigation } from "./pages";
import type { PageContext } from "./auth-session";
import { route, type BrowserRouter, type RouteMeta } from "./route";
import {
  CHECKOUT_LIFETIME_SECONDS,
  copyEmail,
  createCustomer,
  currentSubscription,
  customerId,
  deletionUnderway,
  ensureSubscription,
  MANAGED,
  redirectTo,
  stripeFailed,
  stripePost,
} from "./stripe";

const noStore = { "Cache-Control": "no-store" };
const unavailable = () =>
  Response.json(
    {
      error: "billing_unavailable",
      message: "Billing is not available yet.",
    },
    { status: 503, headers: noStore },
  );

const BILLING_ROUTE_META: RouteMeta = {
  back: {
    href: "/",
    label: "Back to your TPS report",
    hideOn: ["account_unavailable", "account_deleting"],
  },
};

/** POST /billing/checkout and POST /billing/portal: signed-in forms with the
 * page CSRF check. Checkout sends an existing subscription to the portal, stored
 * or found at Stripe, and anything else to a subscription Checkout for the one
 * price, card required, no trial. An account still waiting on its trial takes it
 * first: paying now would lose the 30 days. */
async function billingAction(
  ctx: PageContext,
  kind: "checkout" | "portal",
): Promise<Response> {
  const { config, readForm, signedIn } = ctx;
  const billing = config.billing;
  if (!billing) return unavailable();
  await readForm();
  const user = await signedIn();
  const store = billingForAccount(config, (await ctx.account(user)).userId);
  let account = await store.account();
  const home = config.appOrigin + "/";
  // navigation, not a redirect: form-action 'self' blocks an external Location
  // after a form, and a person could then neither pay nor add a card.
  // The portal session needs no email, so the copy runs alongside it; both
  // finish before the person leaves, and a failed copy is still only logged.
  const portal = async (customer: string) => {
    const [, session] = await inOrder(
      copyEmail(billing, customer, user.email),
      stripePost(
        billing,
        "billing_portal/sessions",
        { customer, return_url: home },
        redirectTo("https://billing.stripe.com"),
      ),
    );
    return navigation(session.url);
  };
  if (account.test)
    throw new AuthError(
      "test_account",
      "This test account has no subscription.",
      409,
    );
  // Asked before any Stripe call; a deletion that begins after this read is
  // caught where a new customer would be linked (createCustomer) and once a
  // Checkout session is open (below).
  if (account.deleting) throw deletionUnderway();
  if (kind === "portal") {
    if (!account.customer)
      throw new AuthError(
        "subscription_not_found",
        "There is no Milton subscription to manage yet.",
        409,
      );
    return portal(account.customer);
  }
  if (!account.enrolled)
    throw new AuthError(
      "trial_not_started",
      "Subscriptions open when your Milton trial starts.",
      409,
    );
  if (account.status === null) {
    await ensureSubscription(config, store.userId, user.email);
    account = await store.account();
    if (account.status === null) throw stripeFailed("stripe_status_missing");
    // Stripe was just read (or the trial started), by this request or one
    // alongside it, so there is nothing newer to ask it.
    if (account.customer && MANAGED.has(account.status))
      return portal(account.customer);
  }
  // The stored status can lag Stripe by hours while a webhook retries, or for
  // good when webhooks stop arriving, so Stripe decides: a managed subscription
  // there goes to the portal, anything else to Checkout, and what was read is
  // stored through the webhook's compare-and-set, unless the row already holds
  // it (docs/billing.md). A failed read changes nothing. Two
  // sessions opened before either is paid stay possible, but each expires after
  // 31 minutes instead of Stripe's default 24 hours, so an abandoned tab cannot
  // pay a day later.
  if (account.customer) {
    const { customer, status: storedStatus } = account;
    const live = await store
      .syncSubscription(customer, (stored) =>
        currentSubscription(billing, customer, stored),
      )
      .catch((error: unknown) => {
        // A failed read sends a stored subscription the portal manages there,
        // as before this read: the portal never sells a second one, so a
        // paying person is not locked out while Stripe's list fails. Checkout
        // still needs a successful read. Logged, so a read that keeps failing
        // stays visible.
        if (
          !(
            error instanceof AuthError && error.code === "billing_unavailable"
          ) ||
          !MANAGED.has(storedStatus)
        )
          throw error;
        logUnexpected("billing", error);
        return "unread" as const;
      });
    if (
      live === "unread" ||
      (live && live !== "canceled" && MANAGED.has(live.status))
    )
      return portal(customer);
    await copyEmail(billing, customer, user.email);
  }
  const session = await stripePost(
    billing,
    "checkout/sessions",
    {
      mode: "subscription",
      customer:
        account.customer ??
        (await createCustomer(
          billing,
          store.userId,
          store.linkCustomer,
          async () => (await store.account()).customer,
          user.email,
        )),
      payment_method_collection: "always",
      "line_items[0][price]": billing.priceId,
      "line_items[0][quantity]": "1",
      success_url: home,
      cancel_url: home,
      expires_at: String(
        Math.floor(Date.now() / 1000) + CHECKOUT_LIFETIME_SECONDS,
      ),
    },
    redirectTo("https://checkout.stripe.com").extend({
      id: z.string().regex(/^cs_[A-Za-z0-9_]{1,251}$/),
    }),
  );
  // A deletion that began since the first check (during the live read or the
  // email copy, or after a link): the session is expired, best effort, before
  // anyone is sent to it. One that begins after this read still deletes the
  // customer; whether Stripe then refuses to complete the open session is not
  // verified at Stripe.
  if ((await store.account()).deleting) {
    await stripePost(
      billing,
      `checkout/sessions/${session.id}/expire`,
      {},
      z.object({}),
    ).catch((error: unknown) => logUnexpected("billing", error));
    throw deletionUnderway();
  }
  return navigation(session.url);
}

/** Registers POST-only /billing/checkout and /billing/portal browser routes. */
export function registerBillingRoutes(app: BrowserRouter) {
  route(
    app,
    "/billing/checkout",
    { POST: (ctx) => billingAction(ctx, "checkout") },
    BILLING_ROUTE_META,
  );
  route(
    app,
    "/billing/portal",
    { POST: (ctx) => billingAction(ctx, "portal") },
    BILLING_ROUTE_META,
  );
}

/** The webhook body bound, read before the signature check. */
export const WEBHOOK_MAX_BYTES = 262144;
// Checked by Stripe's own SDK: the v1 HMAC-SHA256 of `${t}.${body}` with the
// endpoint secret, compared in constant time, t at most five minutes old.
const SIGNATURE_TOLERANCE_SECONDS = 300;

const stripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]{1,251}$/),
  type: z.string().min(1).max(128),
  data: z.object({ object: z.unknown() }),
});
// Every handled type carries its customer at this one field, and that is all
// Milton reads from an event: Stripe does not guarantee event order, so what an
// event says is never state, only a reason to ask Stripe for the current state.
const HANDLED_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "checkout.session.completed",
]);
const eventObject = z.object({ customer: customerId.nullable() });

/** POST /billing/webhook. Unauthenticated: the Stripe signature is the only
 * credential. It is routed ahead of the browser pages, so no session, cookie or
 * CSRF check runs; it answers JSON only. Bounds: POST, Content-Type
 * application/json, at most WEBHOOK_MAX_BYTES read before the signature check.
 * One rule: a verified event of a handled type names a customer; if Milton holds
 * that customer, Stripe's current state is read and written in the statement that
 * records the event. Anything else is recorded and ignored. A failed read answers
 * 503 unrecorded, so Stripe redelivers. */
export function stripeWebhook(config: RuntimeConfig) {
  const answer = (status: number, body: Record<string, unknown>) =>
    Response.json(body, { status, headers: noStore });
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST")
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers: { ...noStore, Allow: "POST" } },
      );
    const billing = config.billing;
    if (!billing) return unavailable();
    if (
      !(request.headers.get("Content-Type") ?? "")
        .toLowerCase()
        .startsWith("application/json")
    )
      return answer(415, { error: "unsupported_media_type" });
    const bounded = await boundRequest(request, WEBHOOK_MAX_BYTES);
    if (bounded instanceof Response) return bounded;
    const body = new Uint8Array(await bounded.arrayBuffer());
    let verified: unknown;
    try {
      // The async variant: under Bun the SDK resolves to its web build, whose
      // crypto is async only. A signed body that is not JSON is event_invalid.
      verified = await Stripe.webhooks.constructEventAsync(
        body,
        request.headers.get("Stripe-Signature") ?? "",
        billing.webhookSecret,
        SIGNATURE_TOLERANCE_SECONDS,
      );
    } catch (error) {
      // Only a signed body that is not JSON is event_invalid; every other
      // failure, including the SDK's own argument errors on a malformed
      // header, is a bad signature.
      return answer(400, {
        error:
          error instanceof SyntaxError ? "event_invalid" : "signature_invalid",
      });
    }
    let event: z.infer<typeof stripeEvent>;
    let customer: string | null = null;
    try {
      event = stripeEvent.parse(verified);
      // A handled type Milton cannot read is refused unrecorded, so Stripe
      // retries it and shows the failure, rather than access silently not moving.
      if (HANDLED_EVENTS.has(event.type))
        customer = eventObject.parse(event.data.object).customer;
    } catch {
      return answer(400, { error: "event_invalid" });
    }
    try {
      const result = await applyStripeEvent(
        config,
        {
          id: event.id,
          type: event.type,
          payloadSha256: createHash("sha256").update(body).digest("hex"),
        },
        customer,
        (found, stored) => currentSubscription(billing, found, stored),
      );
      return answer(200, {
        received: true,
        ...(result.recorded ? {} : { duplicate: true }),
      });
    } catch (error) {
      if (!(error instanceof StoreError)) logUnexpected("billing", error);
      return answer(503, { error: "server_unavailable" });
    }
  };
}
