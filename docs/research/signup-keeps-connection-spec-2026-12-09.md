---
name: signup-keeps-connection-spec-2026-12-09
description: The spec Peter approved on 2026-12-09: an email sign-up begun from an AI keeps its connection, and the verified page says what to do next; frozen
type: research
---

# Spec: an email sign-up begun from an AI keeps the connection

Approved by Peter on 2026-12-09; frozen. Changes to `apps/auth` (one `milton-auth` release)
and one sentence in the site's agent steps. No schema change, no new stored state, no new
dependency.

## Why

On 2026-12-09 a real email sign-up was begun from ChatGPT's connection in production
(PR #270). Every step worked, and the person still ended up outside the connection:

1. ChatGPT opens `/login` with the signed connection request in the page's query. "Create
   an account" carries it to `/signup`, and the sign-up form posts it as `oauth_query`.
2. After the form, the person lands on `/verify?notice=done`. That page has no
   connection: `formSuccessDestination` (`apps/auth/src/app-forms.ts`) knows only the
   action, so the request is dropped there.
3. The mailed link's button verifies and sends the person to `/security`, which sends a
   person with no session on to a bare `/login`. Nothing says the email was verified.
4. They sign in and land on Account security. Nothing says to go back to the AI. In
   ChatGPT the Connect button stayed disabled; "Continue connecting app" on the plugin's
   own page was the way back.

Read in the code and the library, not tried:

- A dead verification link takes the same route (`/security?error=…`, then `/login`), so
  it also shows a bare sign-in page with no message.
- The signed request lasts 10 minutes (`codeExpiresIn: 600` in
  `apps/auth/src/provider.ts`). The library refuses a form that carries a dead one
  (`@better-auth/oauth-provider` 1.7.18, before-hook on `body.oauth_query`:
  `BAD_REQUEST {error: "invalid_signature"}`), and `FORM_MESSAGES` has no entry for it,
  so the person sees "This request could not be completed. Check your details or request
  a new link." On sign-up that refusal comes last: the rate gate, Turnstile and Milton's
  password check run first (`provider.ts`, the wrapper and `hooks.before`). A Turnstile
  token lasts 5 minutes, so a person past 10 minutes is usually refused for the person
  check first, then for the dead request, and each re-rendered form still carries it.
  The Google and GitHub buttons and the consent form carry the request too; a dead one
  there gets the try-again page, whose "Try again" leads to `/security`.
- After Sign out, and after setting a new password, the page says "Your request was
  accepted. Check your email, or sign in again to continue."

Google and GitHub sign-up with an email the provider has verified is not affected: the
form carries the request and there is no email step. One with an unverified email is
mailed the same link, so it gets Part 2's page; keeping its connection is not in scope.

## Prior art

- WorkOS AuthKit: "an email is sent with a verification code. The user inputs the
  verification code to complete the signup process". A typed code keeps the whole
  sign-up in the tab that holds the connection.
- Auth0: after a verification link, a confirmation screen "along with a Back to app
  button" that leads to the application's login address. A link verifies; getting back
  to the app is a separate, explicit step.
- Keycloak tries to resume the OIDC flow from the mailed link. Its issue #41171 reports
  `authentication_expired` when the link is opened later or elsewhere.

Milton stays with a mailed link (the Auth0 shape) and makes both ends say what to do.

## Part 1: the sign-up tab keeps the connection

When the sign-up form carried a connection request and native accepted the sign-up,
Milton answers 303 to `/login/check-email?<the request>` in place of `/verify?notice=done`.
That route renders the ordinary sign-in page for that request, with this notice:

> Check your email for a verification link. After you verify, come back to this tab and
> sign in to finish connecting your AI.

- The request travels exactly as native signed it. The notice comes from the path, never
  from a query parameter: `oauthQuery` takes the whole query string, and the signature
  covers every parameter, so an added `notice` would break it.
- The notice is the same for every accepted sign-up, so it says nothing about whether
  the address already had an account.
- A sign-up with no connection request is unchanged (`/verify?notice=done`).
- Signing in before verifying already works on this page: `EMAIL_NOT_VERIFIED` re-renders
  the form with the request kept.
- `GET /login/check-email` checks the request as consent does
  (`verifyOAuthQueryParams`). With none it answers 303 to `/login`; with a dead one it
  shows Part 4's sign-in page. So the notice appears only beside a live request.
- On a sign-in or sign-up page that holds a request, "Forgot password?" and "Resend
  verification email" open in a new tab (`rel="noopener"`), so this tab keeps the
  connection.
- Reason there is no longer window: `codeExpiresIn` is also the authorization code's
  life, and RFC 6749 section 4.1.2 recommends at most 10 minutes for that.

## Part 2: a verified page

The verification button no longer sends the person on to `/security`. Milton still gives
native `/security` as the callback, and reads native's redirect in place of following it.
When native accepts the token (a redirect with no `error`), the answer to the button's
POST is this page (title "Email verified"):

> Your email is verified.
>
> Connecting an AI? Go back to the tab where you created your account and sign in there.
>
> Sign in to Milton

"Sign in to Milton" is a plain link, not a button, so a person with an AI waiting is not
drawn to it. It goes to the app's sign-in (`APP_ORIGIN/login`), so a person with no AI
waiting lands on their TPS page, not on Account security.

When native refuses the token (its redirect carries `error`: `INVALID_TOKEN`,
`TOKEN_EXPIRED` or `USER_NOT_FOUND`), the page answers 400 and is titled "Verification
link didn't work":

> This link didn't work. It may have expired. Send a new one, or sign in if you already
> verified.

with links to `/verify` and the app's sign-in.

- The verified page is rendered only from native's own success, in the response to the
  button. There is no address that shows "Email verified" without a verification.
- Verification still signs no one in (`autoSignInAfterVerification: false` stays).
- A second press of a live link is a success again: native accepts an unexpired token for
  an address already verified.
- 429 and 503 keep today's try-again page.

## Part 3: one sentence for the AI

`apps/site/src/pages/agents.md.ts`, step 3, gains:

> A new email sign-up is verified from a link in their inbox; they then sign in on the
> page they started from. If the connection request has expired by then, start the
> connection again.

## Part 4: a dead connection request, and two notices

Milton checks the connection request itself, first. `POST /form/signin`, `/form/signup`
and `/form/social` verify a posted `oauth_query` with `verifyOAuthQueryParams` before
anything is sent to native. A dead one (expired or altered) answers 400 with the form
re-rendered without it, so nothing is spent on it: no rate count, no Turnstile token, no
password check.

| Form posted with a dead request | Page shown                                      | Alert                                                                                                      |
| ------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Sign-in, or Google or GitHub    | Sign-in, email kept                             | "This connection request expired. Sign in here, then start the connection again from your AI."             |
| Sign-up                         | Sign-up, name and email kept, a fresh Turnstile | "This connection request expired. Create your account here, then start the connection again from your AI." |
| Consent (Allow or Deny)         | Consent's restart page, as its GET shows today  | "Expired or interrupted request? Start the connection again from your AI." (unchanged text)                |

Signing in on that page leaves a session, so the AI's next attempt goes straight to the
consent screen. No `FORM_MESSAGES` entry is added for `invalid_signature`: the alert
belongs to these forms, and a shared entry would tell a signed-in person on consent to
sign in.

Two notices that today read "Your request was accepted. Check your email, or sign in
again to continue.":

| After                  | Becomes                                      |
| ---------------------- | -------------------------------------------- |
| Sign out               | "You’re signed out."                         |
| Setting a new password | "Your password is set. Sign in to continue." |

## Options not taken

| Option                                                                | Why not                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign the person in when they verify                                   | Milton turned this off on purpose: a mailed link would become a sign-in, for whoever opens the mail.                                                                                      |
| Put the connection request in the mailed link, continue from that tab | Keycloak's shape. The link is often opened on another device or after 10 minutes; a `localhost` redirect then fails, and the signed request sits in an inbox.                             |
| A cookie that carries the request to the mailed link's tab            | New state in the auth service, and a new way to steer a person toward a connection they did not start. Part 1 already keeps the request in the tab that began it.                         |
| A typed code on the sign-up tab (WorkOS)                              | The fuller fix: one tab, nothing to lose. It is a larger build (a second verification path, its mail, rate limits and tests). Worth doing if sign-ups from AIs still drop off after this. |
| The library's `signup.page` and `/oauth2/continue`                    | Both need a session, and an unverified person has none.                                                                                                                                   |

## Tests and evidence

`apps/auth/test/auth-http.test.ts` and `auth-oauth.test.ts`:

1. Sign up with a signed request: 303 to `/login/check-email` with the same parameters;
   the page's hidden `oauth_query` verifies with `verifyOAuthQueryParams`.
2. The whole path on one request: sign up, press the verification button, sign in with
   the same request inside 10 minutes, reach consent. This is the claim Part 1 rests on.
3. Sign up with no request: `/verify?notice=done`, as today.
4. `GET /login/check-email` with no request: 303 to `/login`. With a dead one: Part 4's
   sign-in page, 400, and no check-email notice.
5. Verification button: a live token gives "Email verified" and sets no session cookie;
   a garbage and an expired token give the didn't-work page with 400; a second press of a
   live token gives "Email verified"; `GET /api/auth/verify-email` is unchanged.
6. Sign-in, sign-up and a Google or GitHub button with a request past `exp`: the alert,
   an empty `oauth_query` on the re-rendered form, and native never called (on sign-up,
   no siteverify call). Consent with a dead request: the restart page.
7. Sign out and reset land on their new notices.
8. `server/test/copy-drift.test.ts` and `served-contract.test.ts` pass with the new step 3.

`apps/auth/scripts/integration/account-and-social.ts` asserts today's landings
(`/security`, `/security?error=INVALID_TOKEN`, `/security?error=TOKEN_EXPIRED`); it moves
to the two new pages.

After the release, one sign-up from ChatGPT on a real mailbox, with Peter's go, deleted
afterwards. It starts a live trial, and that address gets no second trial.

## Delivery

- PR 1, `apps/auth`: Parts 1, 2 and 4, one commit each. It updates `docs/accounts.md`
  (the verification bullet, the form-refusal bullet and where a mailed link leads) and
  `apps/auth/README.md` (the page list and the verification sentence). One `milton-auth`
  release.
- PR 2, site: Part 3. Vercel publishes it when it lands on main.
- TODO #8 records the result.

## Review

Read-only review by `gemini-4-carbon-high` on 2026-12-09: PASS WITH FIXES, no blocker.
Its quotes were checked against the files. Folded in: the dead-request check moved ahead
of Turnstile and extended to the Google, GitHub and consent forms; the guard on
`GET /login/check-email`; the integration script, README and 400 status; the plain link;
and five wording corrections. It confirmed that one request can be posted with sign-up
and again with sign-in (the check is a stateless signature and expiry), and that the
notice reveals nothing about an existing address.

## Not in scope

- ChatGPT's disabled Connect button after an interrupted connection (theirs).
- A trial being invisible on day one, and ChatGPT asking before each save (both intended
  or theirs).
- Google and GitHub sign-up, still untested from an AI's connection, and a Google or
  GitHub registration whose email is unverified.
- The 123 `POST /oauth2/token` 400s seen in auth's logs since 2026-11-25, not yet read.
