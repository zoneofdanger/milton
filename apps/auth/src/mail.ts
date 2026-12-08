import { createHmac, randomUUID } from "node:crypto";
import {
  makeSignature,
  symmetricEncrypt,
  symmetricDecrypt,
} from "better-auth/crypto";
import { createEmailVerificationToken } from "better-auth/api";
import { decodeJwt } from "jose";
import type pg from "pg";
import {
  AUTH_ORIGIN,
  authError,
  isAllowedMailFromAddress,
  type Config,
} from "./config.ts";
import type { NativeMail, RequestState } from "./adapter-state.ts";
import { reservedRecipient } from "./recipient.ts";
import { addressDomain, domainDigest, type MailDomain } from "./mail-domain.ts";
import { pauseLine, problemLine } from "./mail-log.ts";

export type { NativeMail } from "./adapter-state.ts";

export type MailTag = { name: string; value: string };
export type MailBody = {
  from: string;
  to: string[];
  reply_to?: string;
  subject: string;
  text: string;
  tags?: MailTag[];
};

// Native getCryptoKey (used by makeSignature) imports an HMAC signing key.
// Symmetric utilities instead accept a versioned SecretConfig. No bare-hex fallback.
async function key(secret: string) {
  return {
    currentVersion: 1,
    keys: new Map([[1, await makeSignature("milton auth mail v1", secret)]]),
  };
}

// What a message may carry: a recipient within RFC 5321's path limits, and a
// link short enough for every mail client to keep whole.
const RECIPIENT_MAX = 320;
const LINK_MAX = 8192;
const ALLOWED_MAIL_BODY_KEYS = new Set([
  "from",
  "to",
  "reply_to",
  "subject",
  "text",
  "tags",
]);
const SAFE_MAIL_FROM_PATTERN =
  /^[A-Za-z0-9 ._-]{1,64} <([^<>\s@]+@[^<>\s@]+)>$/;
const RESEND_TAG_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const HEADER_CONTROL_CHARS = /[\r\n\0]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Whether the mail step takes this recipient. Native stores an address
 * lowercased, which can lengthen it (İ becomes i and a combining dot), and
 * the mail step measures what native stored, so both forms must fit. */
export function mailRecipientFits(to: string): boolean {
  return (
    to.length > 0 &&
    to.length <= RECIPIENT_MAX &&
    to.toLowerCase().length <= RECIPIENT_MAX
  );
}

// The address whose token is longest among those the mail step takes. A
// token carries the address as JSON, in UTF-8: at most 3 bytes for one UTF-16
// unit of any character (4 for an astral pair of 2), but 6 for a control
// character or an unpaired surrogate, which JSON writes as \u0001. The mail
// step takes at most RECIPIENT_MAX units of the stored, lowercased address,
// and lowercasing again changes nothing, so no address it takes gives a
// longer token than this one.
const LONGEST_TOKEN_ADDRESS = "\u0001".repeat(RECIPIENT_MAX);

/** Whether the mail step takes this link, measured as the message carries
 * it: parsed as a URL, which percent-encodes what native left bare. */
export function mailLinkFits(link: string): boolean {
  return URL.canParse(link) && new URL(link).href.length <= LINK_MAX;
}

/** Whether the verification link native would mail for this callback fits
 * the mail step, decided before native runs: native creates the account
 * before it mails, and a link refused then leaves an account that can never
 * be verified. The link is built as native builds it (its own token
 * function, an id as long as native's 32, the callback encoded the same way)
 * and measured by the mail step's own check. `email` is the address it would
 * go to, or, when the address is not yet known (a social sign-in, whose
 * provider names it later), the one with the longest token. */
export async function verificationLinkFits(
  callbackURL: string,
  email = LONGEST_TOKEN_ADDRESS,
  signToken = createEmailVerificationToken,
): Promise<boolean> {
  // Worst-case 9x UTF-8 percent-encoding (4,500) + max ~3,000-char JWT + 500-char
  // origin + fixed path/query (42) stays safely below LINK_MAX (8,192), while
  // still delegating lone surrogates (for URIError) and invalid emails below.
  if (
    callbackURL.length <= 500 &&
    callbackURL.isWellFormed() &&
    mailRecipientFits(email) &&
    AUTH_ORIGIN.length <= 500
  )
    return true;
  const token = await signToken("x".repeat(32), email, undefined, 3600, {
    userId: "x".repeat(32),
  });
  return mailLinkFits(
    `${AUTH_ORIGIN}/api/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent(callbackURL || "/")}`,
  );
}

export function stashMail(
  state: RequestState,
  input: {
    user: { id: string; email: string };
    url: string;
    token: string;
    kind: NativeMail["kind"];
  },
) {
  try {
    if (state.mail || state.mailFault)
      throw authError("duplicate_mail_callback");
    const original = state.users.get(input.user.id);
    const url = new URL(input.url);
    const expiry =
      input.kind === "verify"
        ? Number(decodeJwt(input.token).exp) * 1000
        : state.resetMailProof?.identifier === `reset-password:${input.token}`
          ? state.resetMailProof.expiresAt
          : NaN;
    if (
      !original ||
      original.email !== input.user.email ||
      !mailRecipientFits(input.user.email) ||
      url.origin !== AUTH_ORIGIN ||
      !mailLinkFits(input.url) ||
      !Number.isFinite(expiry) ||
      expiry <= Date.now() ||
      expiry > Date.now() + 3601000 ||
      (input.kind === "verify"
        ? url.pathname !== "/api/auth/verify-email" ||
          url.searchParams.get("token") !== input.token
        : url.pathname !== `/api/auth/reset-password/${input.token}`)
    )
      throw authError("invalid_native_mail");
    state.mail = {
      kind: input.kind,
      to: input.user.email,
      url: input.url,
      user: original.id,
      incarnation: original.miltonIdentityIncarnation,
      generation: original.miltonSecurityGeneration,
      proofExpiresAt: new Date(expiry).toISOString(),
    };
  } catch {
    // Native catches callback rejections; the outer handler must observe this flag.
    state.mailFault = true;
  }
}

function body(
  config: Pick<Config, "AUTH_MAIL_FROM"> &
    Partial<Pick<Config, "AUTH_MAIL_REPLY_TO">>,
  mail: NativeMail,
) {
  return {
    from: `Milton <${config.AUTH_MAIL_FROM}>`,
    to: [mail.to],
    // Resend's field. A message queued before Reply-To existed has none.
    ...(config.AUTH_MAIL_REPLY_TO
      ? { reply_to: config.AUTH_MAIL_REPLY_TO }
      : {}),
    subject:
      mail.kind === "verify"
        ? "Verify your Milton email"
        : "Reset your Milton password",
    text: `${mail.kind === "verify" ? "Verify your email" : "Set a new password"}: ${mail.url}\n\nIf you did not request this, ignore this message.`,
  };
}

export type MailChecks = {
  /** mailDomain in production; tests inject an answer. */
  domain: (domain: string) => Promise<MailDomain>;
  /** The request's own `email` and the kind its path sends, used when no
   * message was captured. */
  requested?: string;
  kind?: NativeMail["kind"];
};

export async function acceptMail(
  pool: pg.Pool,
  config: Config,
  state: RequestState,
  checks: MailChecks,
) {
  if (state.mailFault || (state.mailExpected && !state.mail))
    throw authError("native_mail_capture_failed");
  // A reserved recipient's message, or one to a domain DNS says takes no mail
  // (null MX, NXDOMAIN, or no MX, A or AAAA), commits the same no-op receipt
  // an unknown address does, so the public answer is the same and nothing is
  // queued. The domain is looked up whether or not a message was captured, so
  // an unknown address's answer waits for the same lookup; DNS failing sends.
  const address = state.mail?.to ?? checks.requested;
  const domain =
    address && !reservedRecipient(address) ? addressDomain(address) : "";
  const reachable =
    !domain || (await checks.domain(domain)) !== "undeliverable";
  let mail =
    state.mail && !reservedRecipient(state.mail.to) ? state.mail : undefined;
  if (mail && !reachable) {
    console.log(
      JSON.stringify({
        message: "auth_mail_skipped",
        reason: "undeliverable_domain",
        kind: mail.kind,
        domain: domainDigest(domain),
      }),
    );
    mail = undefined;
  }
  // At most 3 messages of a kind an hour per address (lowercased), however
  // many networks ask: a person needs a couple of resends at most. Keyed by
  // the address, not the account, so a sign-up's first message counts the
  // moment it is queued and a deleted, recreated account starts no fresh
  // count. A fixed window from the first take, so a boundary can admit 6 in
  // just over an hour. Every outcome runs the same take, so each answers
  // after the same statements and the round trip reveals no account state:
  // a message about to be queued takes its address's bucket, and an outcome
  // that sends nothing (no account, already verified, a skipped domain) takes
  // one shared stand-in bucket, so asking for nothing never spends a real
  // address's allowance and cannot suppress its first message.
  const kind = state.mail?.kind ?? checks.kind;
  const taken =
    address && kind
      ? await pool.query<{ allowed: boolean }>(
          "select milton_guard.take_rate($1,$2,$3) as allowed",
          [
            createHmac("sha256", config.AUTH_RATE_SECRET)
              .update(
                mail
                  ? "mail:" + JSON.stringify([mail.kind, mail.to.toLowerCase()])
                  : "mail-none",
              )
              .digest("hex"),
            3600,
            3,
          ],
        )
      : undefined;
  if (mail) {
    if (taken?.rows[0]?.allowed !== true) {
      console.log(
        JSON.stringify({
          message: "auth_mail_skipped",
          reason: "account_cap",
          kind: mail.kind,
        }),
      );
      mail = undefined;
    }
  }
  const id = randomUUID();
  const payload = mail
    ? await symmetricEncrypt({
        key: await key(config.AUTH_SECRET),
        data: JSON.stringify({
          version: 1,
          id,
          ...mail,
          body: body(config, mail),
        }),
      })
    : null;
  // Autocommit must resolve before returning a generic public receipt. Native proof
  // writes may have committed separately; failure does not claim to undo them.
  await pool.query("select milton_guard.accept_mail($1,$2,$3,$4,$5,$6,$7)", [
    id,
    mail?.kind ?? null,
    mail?.user ?? null,
    mail?.incarnation ?? null,
    mail?.generation ?? null,
    mail?.proofExpiresAt ?? null,
    payload,
  ]);
}

export type MailJob = {
  state: string;
  id: string;
  lease: string;
  kind: NativeMail["kind"];
  origin_user: string;
  incarnation: string;
  generation: string;
  proof_expires_at: Date;
  expires_at: Date;
  payload: string;
};

function isValidMailTags(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 20) return false;
  for (const tag of value) {
    if (!isPlainObject(tag)) return false;
    const keys = Object.keys(tag);
    if (
      keys.length !== 2 ||
      !Object.hasOwn(tag, "name") ||
      !Object.hasOwn(tag, "value")
    )
      return false;
    if (
      typeof tag.name !== "string" ||
      !RESEND_TAG_PATTERN.test(tag.name) ||
      typeof tag.value !== "string" ||
      !RESEND_TAG_PATTERN.test(tag.value)
    )
      return false;
  }
  return true;
}

function isValidMailBody(
  mailBody: unknown,
  expectedTo: string,
  expectedUrl: string,
): mailBody is MailBody {
  if (!isPlainObject(mailBody)) return false;
  for (const field of Object.keys(mailBody)) {
    if (!ALLOWED_MAIL_BODY_KEYS.has(field)) return false;
  }
  const { from, to, reply_to: replyTo, subject, text, tags } = mailBody;
  if (typeof from !== "string" || from.length < 1 || from.length > 400)
    return false;
  const fromMatch = SAFE_MAIL_FROM_PATTERN.exec(from);
  if (!fromMatch || !isAllowedMailFromAddress(fromMatch[1]!)) return false;
  if (!Array.isArray(to) || to.length !== 1 || to[0] !== expectedTo)
    return false;
  if (
    replyTo !== undefined &&
    (typeof replyTo !== "string" ||
      replyTo.length > 254 ||
      !mailRecipientFits(replyTo) ||
      HEADER_CONTROL_CHARS.test(replyTo))
  )
    return false;
  if (
    typeof subject !== "string" ||
    subject.length < 1 ||
    subject.length > 256 ||
    HEADER_CONTROL_CHARS.test(subject)
  )
    return false;
  if (
    typeof text !== "string" ||
    text.length < 1 ||
    text.length > 16384 ||
    !text.includes(expectedUrl)
  )
    return false;
  if (tags !== undefined && !isValidMailTags(tags)) return false;
  return true;
}

export async function openMail(
  secret: string,
  job: MailJob,
): Promise<MailBody> {
  const raw: unknown = JSON.parse(
    await symmetricDecrypt({ key: await key(secret), data: job.payload }),
  );
  if (!isPlainObject(raw)) throw authError("invalid_mail_payload");
  const envelope = raw;
  if (
    envelope.version !== 1 ||
    envelope.id !== job.id ||
    (envelope.kind !== "verify" && envelope.kind !== "reset") ||
    envelope.kind !== job.kind ||
    envelope.user !== job.origin_user ||
    envelope.incarnation !== job.incarnation ||
    envelope.generation !== job.generation ||
    envelope.proofExpiresAt !== new Date(job.proof_expires_at).toISOString() ||
    typeof envelope.to !== "string" ||
    typeof envelope.url !== "string" ||
    !mailRecipientFits(envelope.to) ||
    !mailLinkFits(envelope.url) ||
    !URL.canParse(envelope.url) ||
    new URL(envelope.url).origin !== AUTH_ORIGIN ||
    !isValidMailBody(envelope.body, envelope.to, envelope.url)
  )
    throw authError("invalid_mail_binding");
  return envelope.body;
}

export async function deliverMail(
  pool: pg.Pool,
  config: Pick<Config, "AUTH_SECRET" | "AUTH_RESEND_API_KEY">,
  networkFetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response> = fetch,
) {
  const deadline = Date.now() + 90000;
  const counts = { claimed: 0, sent: 0, retry: 0, failed: 0, throttled: 0 };
  // One candidate per claim avoids reserving/burning work after a vendor throttle.
  for (
    let attempt = 0;
    attempt < 16 && Date.now() + 23000 < deadline;
    attempt++
  ) {
    const claimed = await pool.query<MailJob>(
      "select * from milton_guard.claim_mail(1)",
    );
    const job = claimed.rows[0];
    // milton_guard.claim_mail(1) clears one expired or fenced row and returns
    // zero rows when it does. Keep the fixed pass budget so an overdue backlog
    // does not stall behind its first row.
    if (!job) continue;
    counts.claimed++;
    let outcome: "sent" | "retry" | "failed" | "throttled" = "failed",
      defer = 0;
    try {
      const message = await openMail(config.AUTH_SECRET, job);
      if (Date.now() + 5000 >= new Date(job.expires_at).getTime())
        throw authError("mail_deadline");
      try {
        const response = await networkFetch("https://api.resend.com/emails", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: {
            authorization: `Bearer ${config.AUTH_RESEND_API_KEY}`,
            "content-type": "application/json",
            "idempotency-key": job.id,
          },
          body: JSON.stringify(message),
        });
        if (response.status === 429) {
          outcome = "throttled";
          const retryAfter = response.headers.get("retry-after");
          const seconds =
            retryAfter && /^\d+$/.test(retryAfter)
              ? Number(retryAfter)
              : retryAfter
                ? (Date.parse(retryAfter) - Date.now()) / 1000
                : 60;
          defer = Number.isFinite(seconds)
            ? Math.max(60, Math.min(86400, Math.ceil(seconds)))
            : 60;
        } else
          outcome = response.ok
            ? "sent"
            : response.status >= 500 || response.status === 409
              ? "retry"
              : "failed";
        // Do not read or log vendor response bodies (which can reflect addresses).
        try {
          await response.body?.cancel();
        } catch {
          /* Header outcome is already known, including a throttle. */
        }
      } catch {
        outcome = "retry";
      }
    } catch {
      outcome = "failed";
    }
    const finished = await pool.query<{ done: boolean }>(
      "select milton_guard.finish_mail($1,$2,$3,$4) as done",
      [job.id, job.lease, outcome, defer],
    );
    if (!finished.rows[0]?.done) throw authError("mail_lease_lost");
    counts[outcome]++;
    if (outcome === "failed" || outcome === "throttled")
      console.log(problemLine(outcome));
    // The pause finish_mail just set: later passes claim nothing until it
    // ends, so this is the only sign of a long one.
    if (outcome === "throttled") console.log(pauseLine(defer));
    if (outcome === "throttled") break;
  }
  return counts;
}
