import { TRIAL_DAYS } from "@milton/theme/facts";
import { z } from "zod";
import type { StripeApiConfig } from "./config";
import {
  billingForAccount,
  stripeResync,
  type StoreBindings,
  type StripeSubscriptionState,
} from "./store";
import { AuthError } from "./token";
import { attachErrorReason, logUnexpected } from "./error-log";

export type StripeReason =
  | "stripe_timeout"
  | "stripe_network"
  | "stripe_bad_json"
  | "stripe_bad_shape"
  | "stripe_has_more"
  | "stripe_unconfigured"
  | "stripe_status_missing"
  | `stripe_http_${number}`
  | `stripe_http_${number}_${string}`;

const STRIPE_TAG = /^[a-z0-9_]{1,48}$/;
const validTag = (value: unknown) =>
  typeof value === "string" && STRIPE_TAG.test(value) ? value : undefined;
const isTimeoutOrAbort = (error: unknown) =>
  (error instanceof DOMException || error instanceof Error) &&
  (error.name === "TimeoutError" || error.name === "AbortError");

export const stripeFailed = (reason: StripeReason) =>
  attachErrorReason(
    new AuthError(
      "billing_unavailable",
      "Billing is unavailable right now. Nothing was charged. Try again.",
      503,
    ),
    reason,
  );

// Stripe's API version, pinned so the shapes read here never move with the
// account's default. Periods live on subscription items from 2025-03-31 on.
const STRIPE_VERSION = "2026-10-28.endive";
export const STRIPE_TIMEOUT_MS = 5000;

// One call to the Stripe API with the restricted key. Client responses never
// include Stripe's status, body or request values; logs attach only a fixed,
// non-PII `reason` tag (status + validated Stripe error code/type or transport
// category, never messages, params, ids, emails or URLs).
async function stripeCall(
  billing: StripeApiConfig,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params?: Record<string, string>,
  idempotencyKey?: string,
) {
  try {
    return await (billing.fetch ?? fetch)(`https://api.stripe.com/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${billing.secretKey}`,
        "Stripe-Version": STRIPE_VERSION,
        ...(params
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(params ? { body: new URLSearchParams(params) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
  } catch (error) {
    throw stripeFailed(
      isTimeoutOrAbort(error) ? "stripe_timeout" : "stripe_network",
    );
  }
}

async function stripeAnswer<T>(response: Response, shape: z.ZodType<T>) {
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const err =
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "object" &&
      body.error !== null
        ? (body.error as { code?: unknown; type?: unknown })
        : undefined;
    const tag = validTag(err?.code) ?? validTag(err?.type);
    throw stripeFailed(
      tag
        ? `stripe_http_${response.status}_${tag}`
        : `stripe_http_${response.status}`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw stripeFailed(
      isTimeoutOrAbort(error)
        ? "stripe_timeout"
        : error instanceof SyntaxError
          ? "stripe_bad_json"
          : "stripe_network",
    );
  }
  const parsed = shape.safeParse(body);
  if (!parsed.success) throw stripeFailed("stripe_bad_shape");
  return parsed.data;
}

// Stripe accepts 30 minutes to 24 hours after it creates the session; the
// extra minute keeps network delay and clock skew from undercutting the minimum.
// Each click opens a new session with no idempotency key, so nothing replays a
// stale expiry.
export const CHECKOUT_LIFETIME_SECONDS = 1860;

export const stripePost = async <T>(
  billing: StripeApiConfig,
  path:
    | "customers"
    | `customers/${string}`
    | "subscriptions"
    | "checkout/sessions"
    | `checkout/sessions/${string}/expire`
    | "billing_portal/sessions",
  params: Record<string, string>,
  shape: z.ZodType<T>,
  idempotencyKey?: string,
) =>
  stripeAnswer(
    await stripeCall(billing, "POST", path, params, idempotencyKey),
    shape,
  );

export const customerId = z.string().regex(/^cus_[A-Za-z0-9]{1,251}$/);
const stripeCustomer = z.object({ id: customerId });
const epoch = z.number().int().min(1_000_000_000).max(10_000_000_000);
// Only item-level periods: the pinned API version has no other.
const stripeSubscription = z
  .object({
    id: z.string().regex(/^sub_[A-Za-z0-9]{1,251}$/),
    status: z.string().min(1).max(64),
    created: epoch,
    trial_end: epoch.nullable(),
    items: z.object({
      data: z
        .array(
          z.object({ current_period_start: epoch, current_period_end: epoch }),
        )
        .min(1),
    }),
  })
  .transform((sub) => ({
    id: sub.id,
    status: sub.status,
    created: sub.created,
    trialEnd: sub.trial_end,
    periodStart: sub.items.data[0]!.current_period_start,
    periodEnd: sub.items.data[0]!.current_period_end,
  }));
type StripeSubscription = StripeSubscriptionState & { created: number };

// Every subscription the customer has, canceled included. Any non-2xx is a failed
// read, 404 too: an unknown customer proves nothing, and a key from the wrong mode
// would otherwise mark paying people canceled. So is a partial list (has_more):
// deciding from one page of canceled ones could miss an active one on the next.
// Stripe's maximum page, 100, leaves room no real customer reaches.
async function listSubscriptions(billing: StripeApiConfig, customer: string) {
  const page = await stripeAnswer(
    await stripeCall(
      billing,
      "GET",
      `subscriptions?customer=${customer}&status=all&limit=100`,
    ),
    z.object({
      data: z.array(stripeSubscription),
      has_more: z.boolean().optional(),
    }),
  );
  if (page.has_more) throw stripeFailed("stripe_has_more");
  return page.data;
}

const STATUS_ORDER = [
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "paused",
] as const;
const statusRank = ({ status }: StripeSubscription) => {
  const rank = (STATUS_ORDER as readonly string[]).indexOf(status);
  return rank < 0 ? STATUS_ORDER.length : rank;
};
/** active, then trialing, then past_due, then unpaid, then paused, otherwise the newest. */
export const decidingSubscription = (subscriptions: StripeSubscription[]) =>
  subscriptions.toSorted(
    (a, b) => statusRank(a) - statusRank(b) || b.created - a.created,
  )[0];

// A subscription its person manages in the portal: a second Checkout would
// double-bill them. Stripe counts active, past_due, unpaid and paused as an
// existing subscription (Limit customers to one subscription); a trial is one too.
export const MANAGED: ReadonlySet<string> = new Set(STATUS_ORDER);

export const redirectTo = (origin: string) =>
  z.object({
    url: z
      .string()
      .max(4096)
      .refine((url) => url.startsWith(origin + "/")),
  });

// A key that lasts one UTC minute. Stripe replays a stored error for the same key
// for 24 hours or more, and refuses the same key with other params; under the
// rule that a failure stops the sign-in, a fixed key would lock the person out for
// a day. Double submits within a minute still dedupe, and listing under the row
// lock reconciles a later retry, with one gap: a create that timed out here and is
// still running at Stripe can be missed once the minute has turned.
const idempotencyKey = (kind: "customer" | "subscription", userId: string) =>
  `milton-${kind}-${userId}-${Math.floor(Date.now() / 60000)}`;

export const deletionUnderway = () =>
  new AuthError(
    "account_deleting",
    "This account is being deleted, so it cannot subscribe. Nothing was charged.",
    409,
  );

// Stored before anything else happens with it, so a later failure leaves it
// findable. Two creates in the same minute share an idempotency key, so Stripe
// may have answered with the customer another request already linked; two in
// different minutes make two customers, and the link keeps the one stored first
// and answers it. A refused link means the account's deletion has begun (or its
// row is gone with it), and a customer the row holds (`held`) is the deletion's
// to end. Any customer made here that the row does not hold is linked nowhere
// and may hold the email, so it is deleted at Stripe straight away, best
// effort: a failed delete is only logged, and leaves it at Stripe.
export async function createCustomer(
  billing: StripeApiConfig,
  userId: string,
  link: (customer: string) => Promise<string | undefined>,
  held: () => Promise<string | null>,
  email?: string,
) {
  const created = await stripePost(
    billing,
    "customers",
    {
      "metadata[milton_user_id]": userId,
      ...(email ? { email } : {}),
    },
    stripeCustomer,
    idempotencyKey("customer", userId),
  );
  const discard = () =>
    deleteCustomer(billing, created.id).catch((error: unknown) =>
      logUnexpected("billing", error),
    );
  const customer = await link(created.id);
  if (customer) {
    if (customer !== created.id) await discard();
    return customer;
  }
  if ((await held()) !== created.id) await discard();
  throw deletionUnderway();
}

/** Gives an enrolled account with no subscription its 30-day Stripe trial; a
 * no-op for any other account or without billing. What Stripe already has is
 * stored rather than starting a second trial. A failure throws a 503 that says to
 * try again, and repeating the attempt is the retry; an account whose deletion
 * has begun gets the 409 `account_deleting` instead, before or during the
 * attempt. */
export async function ensureSubscription(
  config: StoreBindings & { billing?: StripeApiConfig },
  userId: string,
  email?: string,
) {
  const billing = config.billing;
  if (!billing) return;
  try {
    const store = billingForAccount(config, userId);
    const account = await store.account();
    // An account being deleted (or gone) is refused, so sign-in and the
    // backfill can say so; a test account never gets a trial, customer or
    // subscription.
    if (account.deleting) throw deletionUnderway();
    if (account.test || !account.enrolled || account.status !== null) return;
    // The row stays locked across customer, list and create. Two attempts across
    // a minute boundary have different keys, so only the lock stops each making a
    // customer, or each listing nothing and starting a trial, which could charge
    // the person twice. That is at most three Stripe calls, 15 s; a waiter gives up
    // at the 10 s lock_timeout with the same 503. A reply lost after Stripe made the
    // customer can still leave an orphan once the minute turns: it is never
    // charged, may hold an email, and is removed by hand in Stripe if ever needed.
    await store.whileWaiting(async ({ customer: stored, link, save }) => {
      // The row was empty when locked and stays locked, so nothing else has
      // linked a customer to it since.
      const customer =
        stored ??
        (await createCustomer(
          billing,
          userId,
          link,
          async () => stored,
          email,
        ));
      await save(
        decidingSubscription(await listSubscriptions(billing, customer)) ??
          (await stripePost(
            billing,
            "subscriptions",
            {
              customer,
              "items[0][price]": billing.priceId,
              trial_period_days: String(TRIAL_DAYS),
              "payment_settings[save_default_payment_method]":
                "on_subscription",
              "trial_settings[end_behavior][missing_payment_method]": "cancel",
            },
            stripeSubscription,
            idempotencyKey("subscription", userId),
          )),
      );
    });
  } catch (error) {
    // A deletion that began mid-enrolment is not a reason to try again.
    if (error instanceof AuthError && error.code === "account_deleting")
      throw error;
    logUnexpected("billing", error);
    throw new AuthError(
      "auth_unavailable",
      "Milton could not start your subscription. Nothing was charged. Try again.",
      503,
    );
  }
}

// A failed DELETE proves nothing either way: a key from the wrong mode gets a 404
// for a live customer who would go on being charged, and a repeat on a deleted
// customer may answer anything. So on any failure, only a read that reports the
// customer deleted counts as done; anything else throws.
async function deleteCustomer(billing: StripeApiConfig, customer: string) {
  const path = `customers/${customer}`;
  const response = await stripeCall(billing, "DELETE", path);
  if (!response.ok)
    await stripeAnswer(
      await stripeCall(billing, "GET", path),
      z.object({ deleted: z.literal(true) }),
    );
}

/** Deletes the account's Stripe customer, which ends any subscription at once,
 * inside account deletion's transaction. It reads the customer holding the row
 * enrolment holds across its Stripe calls, so it waits for one in flight, and
 * the row stays held until the transaction ends; once deletion has begun,
 * nothing links a new customer (linkStripeCustomer). The row then forgets the
 * customer before Milton's own delete, which can still fail. Throws on a failed
 * delete (see deleteCustomer), including a customer on record with billing
 * unconfigured. Issues no refund. */
export async function endStripeCustomer(
  config: StoreBindings & { billing?: StripeApiConfig },
  userId: string,
) {
  const store = billingForAccount(config, userId);
  const customer = await store.lockCustomer();
  if (!customer) return;
  const billing = config.billing;
  if (!billing) throw stripeFailed("stripe_unconfigured");
  await deleteCustomer(billing, customer);
  await store.clearCustomer();
}

// Copies the sign-in email to a stored customer, so Stripe's receipts and reminders
// reach this person. A backfilled customer has none until now, and everyone who can
// add a card or pay comes through here signed in. Never stops them paying. No
// idempotency key: repeating it is harmless, and a key would refuse a changed email.
export async function copyEmail(
  billing: StripeApiConfig,
  customer: string,
  email?: string,
) {
  if (!email) return;
  try {
    await stripePost(
      billing,
      `customers/${customer}`,
      { email },
      stripeCustomer,
    );
  } catch (error) {
    logUnexpected("billing", error);
  }
}

/** The state Stripe holds now for a customer Milton has stored: the one
 * subscription that decides access, or "canceled" when a successful read lists
 * none for a stored one, or nothing when neither side has one yet. */
export async function currentSubscription(
  billing: StripeApiConfig,
  customer: string,
  stored: string | null,
) {
  const subscriptions = await listSubscriptions(billing, customer);
  return (
    decidingSubscription(subscriptions) ?? (stored ? "canceled" : undefined)
  );
}

/** The owner's resync of one stored customer (scripts/backfill-subscriptions.ts
 * --resync): the webhook's read and compare-and-set, with no event. Answers whether
 * a billable row held the customer; a failed read or a second conflict throws. */
export function resyncCustomer(billing: StripeApiConfig, store: StoreBindings) {
  const resync = stripeResync(store);
  return {
    customers: resync.customers,
    reconcile: (customer: string) =>
      resync.reconcile(customer, (found, stored) =>
        currentSubscription(billing, found, stored),
      ),
  };
}
