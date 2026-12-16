/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
import type { StaticAssets } from "@milton/theme/assets";
import { classifyHost, isLoopbackHost } from "@better-auth/core/utils/host";
import { isNativePrivateUseRedirectUri } from "@better-auth/core/utils/redirect-uri";
import { APP_ORIGIN, VOICE_RESOURCE } from "./config.ts";

// Both faces render on every page; preloading lets them arrive before first
// paint under font-display: optional. Only the Latin JetBrains Mono is
// preloaded; the master loads for other text.
const fonts = [
  "/fonts/geist-latin-variable.woff2",
  "/fonts/jetbrains-mono-latin.woff2",
];

/** The page shell; `assets` supplies the content-versioned asset URLs. */
export function Page({
  title,
  children,
  notice,
  alert,
  refresh,
  assets,
  script,
  homeHref = APP_ORIGIN + "/",
}: {
  title: string;
  children: Child;
  notice?: string;
  /** Why the form below refused its last submission. */
  alert?: string;
  refresh?: string;
  assets: StaticAssets;
  /** One external script, such as Turnstile's on the sign-up page. */
  script?: string;
  /** Where header links return in Milton. */
  homeHref?: string;
}) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="referrer" content="strict-origin" />
        {refresh ? (
          <meta http-equiv="refresh" content={`0;url=${refresh}`} />
        ) : null}
        <title>{title} · Milton</title>
        <link rel="icon" href={assets.url("/favicon.svg")} />
        {fonts.map((font) => (
          <link
            rel="preload"
            href={assets.url(font)}
            as="font"
            type="font/woff2"
            crossorigin="anonymous"
          />
        ))}
        <link rel="stylesheet" href={assets.url("/auth.css")} />
        {script ? <script src={script} async defer></script> : null}
      </head>
      <body>
        <header>
          <a href={homeHref}>
            Milton<span>YOUR WRITING, KEPT.</span>
          </a>
          <a href={homeHref}>Back to Milton</a>
        </header>
        <main>
          <div class="sheet">
            <p class="eyebrow">MILTON / YOUR ACCOUNT</p>
            <h1>{title}</h1>
            {notice ? (
              <p role="status" class="notice">
                {notice}
              </p>
            ) : null}
            {alert ? (
              <p role="alert" class="notice" id="refusal">
                {alert}
              </p>
            ) : null}
            {children}
          </div>
          <footer>
            <a href="https://www.meetmilton.com/privacy">Privacy</a>
            <a href="/security">Account security</a>
          </footer>
        </main>
      </body>
    </html>
  );
}
/** A refusal about what was typed, shown above its form: `field` names the one
 * input it is about; with none it is about every input, as sign-in's wrong
 * email or password is, so it does not say which was wrong. A refusal about no
 * input is not passed: its alert announces it once. */
export type Refused = { field?: string };
/** The ids an input is described by: the refusal when it is about this input,
 * then the input's hint. */
const describedBy = (name: string, refused?: Refused, hint?: string) =>
  [
    refused && (!refused.field || refused.field === name)
      ? "refusal"
      : undefined,
    hint,
  ]
    .filter(Boolean)
    .join(" ") || undefined;
export function Input({
  name,
  label,
  type = "text",
  autocomplete,
  required = true,
  value,
  refused,
  hint,
}: {
  name: string;
  label: string;
  type?: string;
  autocomplete?: string;
  required?: boolean;
  /** What the person typed before a refusal; a password is never refilled. */
  value?: string;
  refused?: Refused;
  /** The id of the hint about this input. */
  hint?: string;
}) {
  return (
    <label>
      {label}
      <input
        name={name}
        type={type}
        autocomplete={autocomplete}
        value={type === "password" ? undefined : value}
        required={required}
        // A new password's floor, so the browser flags a short one before
        // submitting (it counts code units; the server counts characters).
        minlength={autocomplete === "new-password" ? 8 : undefined}
        maxlength={type === "password" ? 256 : 320}
        aria-describedby={describedBy(name, refused, hint)}
        aria-invalid={refused?.field === name ? "true" : undefined}
      />
    </label>
  );
}
export function SignIn({
  signup = false,
  query = "",
  turnstile,
  name,
  email,
  refused,
}: {
  signup?: boolean;
  query?: string;
  /** The Turnstile site key, when the widget guards sign-up. */
  turnstile?: string;
  /** The name and email typed before a refusal. */
  name?: string;
  email?: string;
  refused?: Refused;
}) {
  return (
    <>
      <p>
        {signup
          ? "Create your Milton sign-in. Verify your email before connecting an AI."
          : "Sign in to open your writing or connect an AI."}
      </p>
      <div class="social">
        {["google", "github"].map((provider) => (
          <form method="post" action="/form/social">
            <input type="hidden" name="provider" value={provider} />
            <input type="hidden" name="oauth_query" value={query} />
            <button class="secondary" type="submit">
              Continue with {provider === "google" ? "Google" : "GitHub"}
            </button>
          </form>
        ))}
      </div>
      <p class="divider">Or use your email</p>
      <form method="post" action={signup ? "/form/signup" : "/form/signin"}>
        <input type="hidden" name="oauth_query" value={query} />
        {signup ? (
          <Input
            name="name"
            label="Name"
            autocomplete="name"
            value={name}
            refused={refused}
          />
        ) : null}
        <Input
          name="email"
          label="Email"
          type="email"
          autocomplete="username"
          value={email}
          refused={refused}
        />
        <Input
          name="password"
          label="Password"
          type="password"
          autocomplete={signup ? "new-password" : "current-password"}
          refused={refused}
          hint={signup ? "password-policy" : undefined}
        />
        {signup ? (
          <p class="hint" id="password-policy">
            Use 8–128 Unicode characters. Spaces are welcome. Common passwords
            are refused. Equivalent Unicode forms share a password.
          </p>
        ) : null}
        {signup && turnstile ? (
          <div
            class="cf-turnstile"
            data-sitekey={turnstile}
            data-action="signup"
          ></div>
        ) : null}
        <button type="submit">{signup ? "Create account" : "Sign in"}</button>
      </form>
      <nav>
        <a href={(signup ? "/login" : "/signup") + (query ? "?" + query : "")}>
          {signup ? "Already have an account? Sign in" : "Create an account"}
        </a>
        {/* With a connection request, these open beside this tab, which
            keeps the request. */}
        <a
          href="/forgot-password"
          target={query ? "_blank" : undefined}
          rel={query ? "noopener" : undefined}
        >
          Forgot password?
        </a>
        <a
          href="/verify"
          target={query ? "_blank" : undefined}
          rel={query ? "noopener" : undefined}
        >
          Resend verification email
        </a>
      </nav>
    </>
  );
}
export function EmailForm({ reset = false }: { reset?: boolean }) {
  return (
    <>
      <p>
        {reset
          ? "We’ll email a link to set a password. This also works if you first signed in with Google or GitHub."
          : "Check your email for a verification link. You can request another below."}
      </p>
      <form method="post" action={reset ? "/form/forgot" : "/form/verify"}>
        <Input name="email" label="Email" type="email" autocomplete="email" />
        <button type="submit">
          Send {reset ? "reset" : "verification"} email
        </button>
      </form>
      <p>
        <a href="/login">Back to sign-in</a>
      </p>
    </>
  );
}
export function ResetForm({
  token,
  refused,
}: {
  token: string;
  refused?: Refused;
}) {
  return (
    <>
      <p>
        Set a new password. This ends existing browser sessions and AI
        connections. Reconnect AIs after signing in again.
      </p>
      <form method="post" action="/form/reset">
        <input type="hidden" name="token" value={token} />
        <Input
          name="newPassword"
          label="New password"
          type="password"
          autocomplete="new-password"
          refused={refused}
          hint="password-policy"
        />
        <p class="hint" id="password-policy">
          Use 8–128 Unicode characters. Spaces are preserved; equivalent Unicode
          forms share a password.
        </p>
        <button type="submit">Set password</button>
      </form>
      <p>
        <a href="/forgot-password">Expired link? Request another</a>
      </p>
    </>
  );
}
/** The mailed verification link's page: its button posts the token. */
export function VerifyEmail({ token }: { token: string }) {
  return (
    <form method="post" action="/form/verify-email">
      <input type="hidden" name="token" value={token} />
      <button type="submit">Continue</button>
    </form>
  );
}
/** The answer to the verification button when native verified the address;
 * it signs no one in. */
export function EmailVerified() {
  return (
    <>
      <p>Your email is verified.</p>
      <p>
        Connecting an AI? Go back to the tab where you created your account and
        sign in there.
      </p>
      <p>
        <a href={APP_ORIGIN + "/login"}>Sign in to Milton</a>
      </p>
    </>
  );
}
/** The answer to the verification button when native refused the token. */
export function VerificationFailed() {
  return (
    <>
      <p role="alert" class="notice">
        This link didn’t work. It may have expired. Send a new one, or sign in
        if you already verified.
      </p>
      <p>
        <a href="/verify">Resend verification email</a> ·{" "}
        <a href={APP_ORIGIN + "/login"}>Sign in to Milton</a>
      </p>
    </>
  );
}
/** Where Allow sends the code, as the consent screen shows it. */
export type RedirectAddress = {
  kind: "web" | "computer" | "app";
  shown: string;
};
/**
 * The signed request's one `redirect_uri` as the parser reads it, or null when
 * Milton cannot describe it and the screen shows no form (docs/accounts.md).
 */
export function redirectAddress(
  query: URLSearchParams,
): RedirectAddress | null {
  const [raw, ...more] = query.getAll("redirect_uri");
  if (raw === undefined || more.length > 0 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol === "https:" || url.protocol === "http:") {
    const { kind, literal, canonical } = classifyHost(url.hostname);
    // isLoopbackHost, plus 0.0.0.0/8 and [::] (and their IPv4-mapped forms).
    const computer =
      isLoopbackHost(url.hostname) ||
      kind === "unspecified" ||
      (literal === "ipv4" && canonical.startsWith("0."));
    if (url.protocol === "http:" && !computer) return null;
    const port = url.port ? ":" + url.port : "";
    return {
      kind: computer ? "computer" : "web",
      shown: url.hostname + port + url.pathname,
    };
  }
  if (!isNativePrivateUseRedirectUri(url)) return null;
  const host = url.host ? "//" + url.host : "";
  return { kind: "app", shown: url.protocol + host + url.pathname };
}
/** Whether a signed request is a Milton Voice sign-in, which gets its own
 * screen and page title: native signs only requests that met the voice rule
 * (provider-oauth.ts). */
export const isVoiceRequest = (query: URLSearchParams) =>
  query.getAll("resource").includes(VOICE_RESOURCE);
/** The page title of a consent screen. */
export const consentTitle = (query: URLSearchParams) =>
  isVoiceRequest(query) ? "Sign in to Milton Voice" : "Connect an AI";
export function Consent({
  query,
  address,
}: {
  query: URLSearchParams;
  address: RedirectAddress;
}) {
  if (isVoiceRequest(query))
    return <VoiceConsent query={query} address={address} />;
  const requested = (query.get("scope") ?? "").split(" ");
  const canWrite = requested.includes("milton:write");
  if (!requested.includes("milton:read"))
    return (
      <p>
        This AI’s request is missing reading permission. Start a new connection
        from your AI.
      </p>
    );
  const read = requested.filter((s) => s !== "milton:write").join(" ");
  return (
    <>
      <p>
        The AI{" "}
        <strong class="identifier">
          <bdi>{query.get("client_id") ?? "Unknown client"}</bdi>
        </strong>{" "}
        is asking to connect to your writing. Check that this is the AI you
        intended.
      </p>
      <AddressLine address={address} />
      <form method="post" action="/form/consent">
        <input type="hidden" name="oauth_query" value={query.toString()} />
        <fieldset>
          <legend>Choose permission</legend>
          <label class="choice">
            <input type="radio" name="scope" value={read} checked={!canWrite} />
            Read only
            <span>Read your memos as reports for each draft.</span>
          </label>
          {canWrite ? (
            <label class="choice">
              <input
                type="radio"
                name="scope"
                value={requested.join(" ")}
                checked
              />
              Read and write
              <span>
                Also save memos with create_memo when you accept a final.
              </span>
            </label>
          ) : null}
        </fieldset>
        {requested.some((s) => s === "email" || s === "profile") ? (
          <p>
            This request also includes{" "}
            {requested
              .filter((s) => s === "email" || s === "profile")
              .join(" and ")}{" "}
            identity information.
          </p>
        ) : null}
        <p>
          Writing permission lets an AI save a memo when you accept a final, and
          forget a memo when you ask. You can also forget a memo or disconnect
          an AI in Milton.
        </p>
        <div class="actions">
          <button name="accept" value="true" type="submit">
            Allow connection
          </button>
          <button name="accept" value="false" type="submit" class="secondary">
            Deny
          </button>
        </div>
      </form>
      <p class="hint">{RESTART}</p>
    </>
  );
}
/** A Milton Voice sign-in: full control of the person's recordings, so no
 * permission choice, and a warning that no AI ever needs it. The page title
 * is its first sentence; Allow posts the request's own scopes. */
function VoiceConsent({
  query,
  address,
}: {
  query: URLSearchParams;
  address: RedirectAddress;
}) {
  return (
    <>
      <p>
        The app{" "}
        <strong class="identifier">
          <bdi>{query.get("client_id") ?? "Unknown client"}</bdi>
        </strong>{" "}
        is asking for full control of Milton Voice: upload recordings, read
        every call transcript, rename speakers, delete recordings, and change
        your Voice settings, including whether your AIs may read transcripts.
        Only the Milton Voice app on your Mac needs this; your AIs never do. If
        an AI or a website asked you to approve this, choose Deny.
      </p>
      <AddressLine address={address} />
      <form method="post" action="/form/consent">
        <input type="hidden" name="oauth_query" value={query.toString()} />
        <div class="actions">
          <button name="accept" value="true" type="submit">
            Allow Milton Voice
          </button>
          <button name="accept" value="false" type="submit" class="secondary">
            Deny
          </button>
        </div>
      </form>
    </>
  );
}
function AddressLine({
  address: { kind, shown },
}: {
  address: RedirectAddress;
}) {
  const at = (
    <strong class="identifier">
      <bdi>{shown}</bdi>
    </strong>
  );
  if (kind === "web") return <p>Allow sends you back to {at}.</p>;
  if (kind === "app")
    return <p>Allow opens an app on this device through {at}.</p>;
  return (
    <p>
      Allow sends you back to an app on this computer, at {at}. Any app on this
      computer can use that address. Allow only if you started this yourself.
    </p>
  );
}
const RESTART =
  "Expired or interrupted request? Start the connection again from your AI.";
/**
 * In place of the consent form, for a request native did not sign or whose
 * redirect_uri the screen cannot describe.
 */
export function ConsentRestart() {
  return <p>{RESTART}</p>;
}
/** Native's sign-out confirmation, keeping its form so the POST is unchanged. */
export function SignOutConfirm({ action }: { action: string }) {
  return (
    <>
      <p>Do you want to sign out of Milton?</p>
      <form method="post" data-oidc-logout-confirmation="" action={action}>
        <button type="submit" name="action" value="confirm">
          Sign out
        </button>
      </form>
    </>
  );
}
/** Native's signed-out page; `message` is native's own text. */
export function SignedOut({ message }: { message: string }) {
  return (
    <>
      <p data-oidc-logout-state="logged-out">{message}</p>
      <p>
        <a href="/login">Sign in</a>
      </p>
    </>
  );
}
/** Native's sign-out error; `message` is native's own description. */
export function SignOutError({ message }: { message: string }) {
  return (
    <>
      <p role="alert" class="notice" data-oidc-logout-state="error">
        {message}
      </p>
      <p>
        <a href="/login">Sign in</a>
      </p>
    </>
  );
}
export type SessionSummary = {
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
};
export type MethodSummary = { id: string; providerId: string };
export function Security({
  email,
  fresh,
  methods,
  sessions,
  refused,
}: {
  email: string;
  fresh: boolean;
  methods: MethodSummary[];
  sessions: SessionSummary[];
  /** A refused password change. */
  refused?: Refused;
}) {
  return (
    <>
      <p>
        Signed in as <strong class="identifier">{email}</strong>.
      </p>
      {!fresh ? (
        <p class="notice">
          Sign in again before changing sign-in methods or sessions.{" "}
          <a href="/login">Sign in</a>
        </p>
      ) : null}
      <h2>Sign-in methods</h2>
      <ul class="records">
        {methods.map((method) => (
          <li>
            <span>
              {method.providerId === "credential"
                ? "Email and password"
                : method.providerId === "google"
                  ? "Google"
                  : "GitHub"}
            </span>
            <form method="post" action="/form/unlink">
              <input type="hidden" name="accountId" value={method.id} />
              <button class="secondary" disabled={!fresh || methods.length < 2}>
                Remove
              </button>
            </form>
          </li>
        ))}
      </ul>
      <p>
        Removing a method requires another working method, ends browser sessions
        and disconnects AIs. Your writing stays with this account.
      </p>
      <div class="actions">
        {["google", "github"]
          .filter((provider) => !methods.some((m) => m.providerId === provider))
          .map((provider) => (
            <form method="post" action="/form/link">
              <input type="hidden" name="provider" value={provider} />
              <button class="secondary" disabled={!fresh}>
                Link {provider === "google" ? "Google" : "GitHub"}
              </button>
            </form>
          ))}
      </div>
      {methods.some((m) => m.providerId === "credential") ? (
        <>
          <h2>Change password</h2>
          <form method="post" action="/form/change">
            <Input
              name="currentPassword"
              label="Current password"
              type="password"
              autocomplete="current-password"
              refused={refused}
            />
            <Input
              name="newPassword"
              label="New password"
              type="password"
              autocomplete="new-password"
              refused={refused}
              hint="password-policy"
            />
            <p class="hint" id="password-policy">
              8–128 Unicode characters. Other sessions and all AI connections
              end.
            </p>
            <button disabled={!fresh}>Change password</button>
          </form>
        </>
      ) : (
        <p>
          <a href="/forgot-password">Add your first password by email</a>
        </p>
      )}
      <h2>Browser sessions</h2>
      <ul class="records">
        {sessions.map((session) => (
          <li>
            <div>
              <strong>
                {session.current ? "This session" : "Other session"}
              </strong>
              <p>
                Signed in{" "}
                {new Date(session.createdAt).toISOString().slice(0, 10)}
              </p>
            </div>
            <form method="post" action="/form/revoke">
              <input type="hidden" name="sessionId" value={session.id} />
              <button class="secondary" disabled={!fresh}>
                End session
              </button>
            </form>
          </li>
        ))}
      </ul>
      <form method="post" action="/form/revoke-others">
        <button class="secondary" disabled={!fresh}>
          End other sessions
        </button>
      </form>
      <p>
        Ending browser sessions leaves AIs with offline access connected. Manage
        AI connections and account deletion in{" "}
        <a href={APP_ORIGIN + "/login?next=/assistants"}>Milton</a>.
      </p>
      <form method="post" action="/form/signout">
        <button class="secondary">Sign out</button>
      </form>
    </>
  );
}
