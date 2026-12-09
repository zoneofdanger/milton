import { AUTH_ORIGIN } from "./config.ts";
import {
  boundedBody,
  formFields,
  hasDuplicateFormKeys,
  json,
  unusableInput,
} from "./http.ts";

function frozenNullRecord<T extends Record<string, string>>(
  entries: T,
): Readonly<T> {
  return Object.freeze(Object.assign(Object.create(null) as T, entries));
}

export const FORM_ACTIONS = frozenNullRecord({
  signin: "/sign-in/email",
  signup: "/sign-up/email",
  social: "/sign-in/social",
  forgot: "/request-password-reset",
  verify: "/send-verification-email",
  "verify-email": "/verify-email",
  reset: "/reset-password",
  change: "/change-password",
  link: "/link-social",
  unlink: "/unlink-account",
  revoke: "/revoke-session",
  "revoke-others": "/revoke-other-sessions",
  signout: "/sign-out",
  consent: "/oauth2/consent",
});

export type FormAction = keyof typeof FORM_ACTIONS;

export const FORM_MESSAGES = frozenNullRecord({
  password_policy:
    "Use 8–128 Unicode characters and avoid common passwords. Spaces are preserved.",
  EMAIL_NOT_VERIFIED:
    "Verify your email before signing in. You can request a new verification email.",
  INVALID_EMAIL_OR_PASSWORD:
    "The email or password could not be verified. Try again or request a password reset.",
  fresh_signin_required: "Sign in again before changing your account security.",
  SESSION_NOT_FRESH: "Sign in again before changing your account security.",
  FAILED_TO_UNLINK_LAST_ACCOUNT: "Keep at least one working sign-in method.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  captcha_required:
    "Milton could not confirm you are a person. Try again; the check runs on the sign-up page.",
  captcha_refused:
    "Milton could not confirm you are a person. Try again; the check runs on the sign-up page.",
  captcha_unavailable:
    "Milton could not run its check that you are a person. Nothing was created. Try again shortly, or continue with Google or GitHub.",
  busy_retry: "Milton is busy. Try again shortly.",
});

// A refusal that cannot stay on its form; a dead reset link opens on it too.
export const FORM_REFUSED_MESSAGE =
  "This request could not be completed. Check your details or request a new link.";

// A connection request past its signature or expiry, on the form it came with.
// Not a FORM_MESSAGES entry: a shared one would tell a signed-in person on
// consent to sign in (the spec in docs/research).
export const EXPIRED_REQUEST_MESSAGES = frozenNullRecord({
  signin:
    "This connection request expired. Sign in here, then start the connection again from your AI.",
  signup:
    "This connection request expired. Create your account here, then start the connection again from your AI.",
});

const FORM_UNCERTAIN_MESSAGE =
  "Milton could not confirm the outcome. Try signing in or request a new link before repeating a security change.";

const CALLBACK_ACTIONS = new Set<FormAction>([
  "social",
  "link",
  "signin",
  "signup",
  "verify",
]);

export type FormRefusal = {
  alert?: string;
  status?: 400 | 429;
  refused?: { field?: string };
};

export type FormRefusalOutcome =
  | {
      kind: "form";
      action: "signin";
      query: URLSearchParams;
      email: string | undefined;
      refusal: FormRefusal;
    }
  | {
      kind: "form";
      action: "signup";
      query: URLSearchParams;
      typed: { name?: string; email?: string };
      refusal: FormRefusal;
    }
  | {
      kind: "form";
      action: "reset";
      token: string;
      refusal: FormRefusal;
    }
  | {
      kind: "form";
      action: "change";
      refusal: FormRefusal;
    }
  | {
      kind: "try_again";
      alert: string;
      retry: string;
      status: 400 | 429 | 503;
    };

export type ParsedFormSubmission = {
  action: FormAction;
  path: string;
  fields: URLSearchParams;
  body: Record<string, unknown>;
};

export function isFormAction(action: string): action is FormAction {
  return Object.hasOwn(FORM_ACTIONS, action);
}

function formMessage(key: string): string | undefined {
  return Object.hasOwn(FORM_MESSAGES, key)
    ? FORM_MESSAGES[key as keyof typeof FORM_MESSAGES]
    : undefined;
}

/** Validate and parse a same-origin `/form/:action` POST body before database
 * or native calls. Check order is pinned: origin, boundedBody, formFields,
 * duplicate keys, unusableInput, action allowlist, then body normalization. */
export async function parseFormSubmission(
  request: Request,
  action: string,
  authOrigin = AUTH_ORIGIN,
): Promise<Response | ParsedFormSubmission> {
  if (request.headers.get("origin") !== authOrigin)
    return json({ error: "same_origin_required" }, 403);
  const raw = await boundedBody(request);
  if (raw instanceof Response) return raw;
  const fields = formFields(raw);
  if (!fields) return json({ error: "invalid_body" }, 400);
  if (hasDuplicateFormKeys(fields))
    return json({ error: "ambiguous_form" }, 400);
  // Some actions read the database here, before native's own guards.
  if (unusableInput([...fields])) return json({ error: "invalid_body" }, 400);
  if (!isFormAction(action)) return json({ error: "unknown_action" }, 404);
  const path = FORM_ACTIONS[action];
  const body: Record<string, unknown> = Object.fromEntries(fields);
  if (body.oauth_query === "") delete body.oauth_query;
  if (action === "consent") body.accept = fields.get("accept") === "true";
  else if (CALLBACK_ACTIONS.has(action))
    body.callbackURL = authOrigin + "/security";
  if (action === "change") body.revokeOtherSessions = true;
  return { action, path, fields, body };
}

/** Build the native `/api/auth/*` Request for a parsed form submission. */
export function buildFormNativeRequest(
  submission: ParsedFormSubmission,
  incomingHeaders: Headers,
  authOrigin = AUTH_ORIGIN,
): Request {
  const { action, path, fields, body } = submission;
  // Native's verification is a GET; the verification page's POST asks it
  // with the token alone and the server's destination, and no browser
  // header. The app reads native's redirect to that destination and answers
  // with its own page.
  if (action === "verify-email") {
    return new Request(
      authOrigin +
        "/api/auth/verify-email?" +
        new URLSearchParams({
          token: fields.get("token") ?? "",
          callbackURL: authOrigin + "/security",
        }).toString(),
    );
  }
  const headers = new Headers(incomingHeaders);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  // The Turnstile widget's form field becomes the header the wrapper's
  // siteverify check reads; a header the browser sent is never forwarded.
  const captchaToken = fields.get("cf-turnstile-response");
  const payload = { ...body };
  delete payload["cf-turnstile-response"];
  headers.delete("x-captcha-response");
  if (action === "signup" && captchaToken)
    headers.set("x-captcha-response", captchaToken);
  return new Request(authOrigin + "/api/auth" + path, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

/** Classify a non-2xx native response into either an inline form re-render
 * descriptor or a try-again page descriptor. */
export function classifyFormRefusal(
  action: FormAction,
  status: number,
  data: Record<string, unknown>,
  fields: URLSearchParams,
): FormRefusalOutcome {
  const key = String(data.error ?? data.code ?? "");
  const alert =
    formMessage(key) ??
    (status === 429 ? FORM_MESSAGES.rate_limited : FORM_REFUSED_MESSAGE);
  // A password form's refusal shows on that same form, with what was typed
  // except the password. Not a 5xx (its outcome is uncertain), nor a dead
  // reset link, which needs a new email.
  if (
    status >= 400 &&
    status < 500 &&
    !(action === "reset" && key === "INVALID_TOKEN")
  ) {
    const refusal: FormRefusal = {
      alert,
      status: status === 429 ? 429 : 400,
      // The inputs it is about, when it is about what was typed: the new
      // password for the policy, and both of sign-in's for a wrong pair.
      // Any other refusal (a rate limit, the person check, a stale sign-in,
      // an unverified email) is about no input; its alert announces it once.
      refused:
        key === "password_policy"
          ? { field: action === "signup" ? "password" : "newPassword" }
          : key === "INVALID_EMAIL_OR_PASSWORD"
            ? {}
            : undefined,
    };
    const query = new URLSearchParams(fields.get("oauth_query") ?? "");
    const email = fields.get("email") ?? undefined;
    if (action === "signin")
      return { kind: "form", action, query, email, refusal };
    if (action === "signup")
      return {
        kind: "form",
        action,
        query,
        typed: {
          name: fields.get("name") ?? undefined,
          email,
        },
        refusal,
      };
    if (action === "reset")
      return {
        kind: "form",
        action,
        token: fields.get("token") ?? "",
        refusal,
      };
    if (action === "change") return { kind: "form", action, refusal };
  }
  const retry =
    action === "signup"
      ? "/signup"
      : action === "signin"
        ? "/login"
        : action === "reset"
          ? "/forgot-password"
          : action === "verify-email"
            ? "/verify"
            : "/security";
  return {
    kind: "try_again",
    alert:
      key === "captcha_unavailable"
        ? alert
        : status === 503
          ? FORM_UNCERTAIN_MESSAGE
          : alert,
    retry,
    status: status === 503 ? 503 : status === 429 ? 429 : 400,
  };
}

/** Destination URL, with its notice, after a successful form submission that
 * did not redirect or return a navigation URL. Sign out and a new password
 * have their own notices; the rest say `done`. */
export function formSuccessDestination(action: FormAction): string {
  if (action === "signout") return "/login?notice=signed-out";
  if (action === "reset") return "/login?notice=password-set";
  const destination =
    action === "signin" || action === "social"
      ? "/login"
      : action === "signup" || action === "verify"
        ? "/verify"
        : action === "forgot"
          ? "/forgot-password"
          : "/security";
  return destination + "?notice=done";
}
