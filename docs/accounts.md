---
name: accounts
description: Sign-in through the self-hosted auth service, app sessions and OIDC, admission and account creation, open sign-ups, and connection keys
type: behaviour
covers:
  - server/src/auth.tsx
  - server/src/route.ts
  - server/src/auth-session.tsx
  - server/src/auth-login.tsx
  - server/src/auth-oidc.ts
  - server/src/auth-authority.ts
  - server/src/auth-admission.ts
  - server/src/auth-keys.tsx
  - server/src/auth-account.tsx
  - server/src/store/connection-keys.ts
  - server/src/store/index.ts
  - server/migrations/005-app.up.sql
  - server/migrations/013-drop-session-access-token.up.sql
  - apps/auth/src/**
  - apps/auth/scripts/**
  - apps/auth/migrations/**
  - packages/forwarded-client/**
  - apps/auth/package.json
  - packages/theme/assets.ts
---

# Accounts

The services and hosts are in [hosting](hosting.md); disconnecting and deleting an
account are in [deletion](deletion.md); trials started at admission are in
[billing](billing.md). Auth's own operations are in
[apps/auth/README.md](../apps/auth/README.md); its 33-stage PostgreSQL 19 integration
suite (`apps/auth/scripts/integration.ts`, with stage modules under
`apps/auth/scripts/integration/`) runs unbundled under Node 26 `--experimental-strip-types`
and supports `--list`, `--filter <substring>` (exit 1 on 0 matches), and redacted failure
diagnostics ([checks](checks.md)).

## Sign-ups

- No sign-up cap anywhere, hosted or self-hosted (Peter, 2026-10-30).
- Sign-ups are open and the only mode; the allow-list and closed modes are gone (Peter,
  2026-11-03).
- Every successful sign-in creates or finds a Milton account; there is no admission
  setting and no account-count cap. A new account starts with
  no memos, and gets the setup offer ([setup](setup.md)).

## The auth service

Native auth (self-hosted Better Auth at `https://auth.meetmilton.com/api/auth`) hosts
sign-in with verified password/email, Google and GitHub, consent and account security.
The app never handles passwords or native cookies.

- Own form destinations and direct native URL-encoded browser form POST redirects
  (including logout confirmation) share an escaped fresh-document Continue navigation
  under strict same-origin form policy; direct GET, JSON/fetch and machine calls keep
  native redirects, except an authorization error bound for an app's own scheme or one
  native cannot send to the client at all (below).
  Finalized native, static and refusal responses use strict-origin
  referrers (origin only, no paths, queries or proofs, suppressed on HTTPS downgrade), so
  same-origin form POSTs keep Origin while missing, null or foreign Origins stay refused.
  Responses keep their security headers and native cookies.
- Native's `/oauth2/end-session` browser pages (sign-out confirmation, signed out and
  error) render in Milton's page shell with native's status, cookies and confirmation
  form (`data-oidc-logout-confirmation`, POST to `/oauth2/end-session/confirm`,
  `action=confirm`). Only native's text is carried over, decoded once and escaped again;
  JSON, redirects and HTML of any other shape stay as native wrote them, and
  `auth.handler` itself still returns native's own pages.
- Auth's wrapper guards read each POST body by its lowercased media type, and native is
  sent only that type with the body re-serialised from what the guards parsed, so no
  later decode finds a field the guards missed. A POST that is not exactly
  `application/json` or `application/x-www-form-urlencoded` (including an empty one with
  no type, or a combined comma-joined header) gets 415 before any database work.
- A request a client made wrong gets a 4xx before any database work, so a 5xx stays for
  Milton's own failures. A body over 16 KiB, declared or chunked, is 413
  `request_too_large`, and one that is not UTF-8, or that the client breaks off, is 400
  `invalid_body`, on the native routes and the account forms alike (a read that fails
  any other way is Milton's: 503, with one `auth_request` line on the native routes); so
  is a form escape that does not decode as UTF-8, as the same text in JSON is, and a
  `%` that starts no escape (a browser sends a typed `%` as `%25`; Node's parser can
  keep only the low byte of each character beside a bare one). Text holding a NUL, which PostgreSQL text cannot hold, or
  an unpaired surrogate, which the driver would store replaced, is 400 wherever it is:
  any key or value of a body or query at any depth, or a Basic client credential; so is
  an object key naming a built-in member (`toString`, `valueOf`, `__proto__`), with
  which a value read as text throws, and an `oauth_query` that is not text. The code is
  `invalid_client_metadata` on registration, `invalid_request` on the other OAuth routes
  and `invalid_body` elsewhere.
- Mail capture refuses a recipient or a link it cannot send only after native has
  created the account, which then could never be verified. So the request is held to
  mail capture's own checks first (`mail.ts`): an `email` it would refuse, as sent or
  lowercased as native stores it, is 400 `invalid_email`, and a `callbackURL` is 400 as
  above when the verification link native would build around it, with the token for
  that address (or, when the provider names the address later, the longest token any
  address mail capture takes can give), is one mail capture would refuse. A provider's
  address that mail capture refuses still leaves an account with no message.
- A method the Fetch standard forbids (TRACE; Node itself answers TRACK with 400 and
  takes CONNECT as a tunnel) gets 403 `method_not_available`, as any method auth does not
  serve does. Native's post-login page `/admission`, which no Milton flow reaches, is 400.
- A new password (sign-up, reset or change) is 8 to 128 Unicode characters in both its
  original and NFKC forms, spaces kept and never truncated, and is refused if it is one
  repeated character or on the inline or pinned common-password lists. The before-hook
  refuses it before native reads or spends a reset token, so a refused reset can retry
  with the same link. New-password fields carry `minlength="8"`.
- Native Better Auth 1.7.18 scrypt performs NFKC, so equivalent forms share a password.
  The pinned common-password list is a local normalized hash list, checked without
  network transmission; it is not an exhaustive compromise database. Native's code-unit
  maximum of 256 accommodates 128 astral characters; the endpoint hook enforces the
  128-code-point ceiling, and original and normalized expansion bounds are both checked
  before expensive hashing.
- An email sign-up whose form carried a connection request (`oauth_query`), once native
  accepts it, answers 303 to `/login/check-email?<the request>` in place of
  `/verify?notice=done`: the ordinary sign-in page for that request, with a notice to
  verify from the email and come back to this tab to sign in. The request travels
  exactly as native signed it and the notice comes from the path, since the signature
  covers every parameter. The notice is the same for every accepted sign-up, so it says
  nothing about whether the address already had an account. The route checks the
  request as consent does: with none it answers 303 to `/login`; a dead one (expired or
  altered) gets the sign-in page without it, status 400, and the alert "This connection
  request expired. Sign in here, then start the connection again from your AI." A
  sign-up with no request still lands on `/verify?notice=done`. On a sign-in or
  sign-up page holding a request, "Forgot password?" and "Resend verification email"
  open in a new tab (`rel="noopener"`), so this tab keeps it. A request lasts 10 minutes
  (`codeExpiresIn`, also the authorization code's life; RFC 6749 section 4.1.2 advises at
  most 10). Spec: [signup keeps connection](research/signup-keeps-connection-spec-2026-12-09.md).
- Following the mailed verification link shows a page; the button verifies. The link
  (`/api/auth/verify-email?token=…`, its shape unchanged) only renders that page, the same
  for any token, carrying it in a hidden field: the token is not checked, spent or
  logged, so the page can be fetched any number of times, and a link without exactly one
  token gets the try-again page. The button POSTs to `/form/verify-email` (same-origin
  Origin required, as on every form), which asks native's verification with the token
  and `/security` as the destination, and reads native's redirect instead of following
  it. With no `error` (a live token, including a second press of one), the answer is the
  "Email verified" page: "Your email is verified. Connecting an AI? Go back to the tab
  where you created your account and sign in there.", and a plain "Sign in to Milton"
  link to the app's `/login`. With an `error` (`INVALID_TOKEN`, `TOKEN_EXPIRED` or
  `USER_NOT_FOUND`) it is the "Verification link didn’t work" page, status 400, linking
  to `/verify` and the app's sign-in. Only native's success shows "Email verified"; no
  address shows it otherwise. A press refused for rate (429) or with an uncertain outcome
  (503) gets the try-again page, its "Try again" leading to `/verify`. None signs in.
- `POST /form/signin`, `/form/signup` and `/form/social` check a posted connection
  request (`oauth_query`) with `verifyOAuthQueryParams` before anything is sent to
  native. A dead one (expired or altered) answers 400 with the form re-rendered without
  it, so nothing is spent on it: no rate count, no Turnstile token, no password check.
  Sign-in, and Google or GitHub, show the sign-in page with the email kept and "This
  connection request expired. Sign in here, then start the connection again from your
  AI."; sign-up shows its page with the name and email kept, a fresh Turnstile widget and
  "This connection request expired. Create your account here, then start the connection
  again from your AI." Consent (Allow or Deny) posted with a dead request shows the
  restart page its GET shows (400). Signing in on that page leaves a session, so the
  AI's next attempt goes straight to consent. A request live at that check can expire
  before native's own hook reads it; native's 400 `invalid_signature` then gets the same
  page, whatever was spent on the way. No `FORM_MESSAGES` entry covers
  `invalid_signature`: a shared one would tell a signed-in person on consent to sign in.
- The security page's Sign out answers with the sign-in page and "You’re signed out.";
  setting a new password, with "Your password is set. Sign in to continue." Each is the
  form's own answer to native's success, carrying native's cookies, not a redirect: no
  address shows either notice, so a link cannot tell a signed-in person they are signed
  out. Other forms that succeed without a destination of their own redirect with "Your
  request was accepted. Check your email, or sign in again to continue."
- A 4xx refusal of the sign-up, sign-in, reset or change-password form re-renders that
  page (status 400, or 429 when rate-limited) with the message in a `role="alert"`
  paragraph, refilling the typed name, email, sign-in continuation and reset token but
  never a password. A reset refused for a dead token (`INVALID_TOKEN`), any 5xx
  (including "could not confirm the outcome") and every other form keep the separate
  try-again page. A used, expired or mangled reset link, which native redirects to
  `/reset-password?error=INVALID_TOKEN`, and a reset page opened with no token open on
  that same page (status 400, the dead token's message, "Try again" to
  `/forgot-password`) instead of the form; the `error` value is never shown.
- With both `AUTH_TURNSTILE_SITE_KEY` and `AUTH_TURNSTILE_SECRET_KEY` set (one alone
  fails startup), email sign-up needs a Cloudflare Turnstile token. Only `/signup` loads
  the widget, and only its CSP adds `https://challenges.cloudflare.com` to `script-src`
  and `frame-src`. The form forwards the widget's token as `x-captcha-response` (never a
  browser-sent header). The wrapper checks it with siteverify, sending only the secret
  and token, for host `auth.meetmilton.com` and action `signup`: only for a body with a
  well-formed email (else 400 before any database work, so the per-email bucket always
  applies), after the network gate has also taken a 3-in-10-seconds per-network sign-up
  bucket, and outside the native in-flight slots (at most four verifications at once,
  5 s each). With Turnstile on, native's own sign-up rule is off, so that bucket is the
  only sign-up limit; with it off, native's applies.
- A missing Turnstile token is 400; a token Cloudflare calls invalid, expired or reused,
  or one for another host or action, is 403; `internal-error`, any other or no code, a
  non-2xx, a network failure or the timeout is a retryable 503 (fail closed), and a fifth
  concurrent check is 429. A slow or failing Cloudflare stops only email sign-up;
  sign-in, resends, resets and social sign-up keep their capacity. Without the keys,
  sign-up needs no token.
- Auth's CSS, favicon and fonts keep every security header but cache like the app's
  assets (immutable at the versioned URL, otherwise no-cache); every other auth response
  stays no-store.
- Auth rate limits key each network, for every native request including the
  account-security page's own session lookups, by the client address Google's load
  balancer appends (second-to-last `X-Forwarded-For` entry, IPv4-mapped IPv6 as IPv4,
  other IPv6 by /64, never the first entry; else the socket peer). One statement first
  takes the 120-a-minute network gate (for a request proven to be the app, by its client
  secret or its own access token against native's stored hash, the token only while
  native would accept it and its binding is current, a 1,000-a-minute app ceiling
  instead) and, only if it admits, 10 a minute per account email and, except for the
  app, 60 token and 30 revoke requests a minute per client and network and 60 UserInfo
  requests a minute per bearer token and network, so a refused request creates or
  charges no other bucket.
- Better Auth's per-network-and-path limits (3 sign-in, sign-up or change-password
  attempts per 10 seconds, 3 mail requests, 30 authorize and 20 registration requests a
  minute) are each one atomic `take_rate` call; every bucket is an HMAC'd key in
  `milton_guard.rate_bucket`.
- Auth runtime and owner command pools always verify PostgreSQL TLS certificates and
  hostnames, even with the mode omitted; unsafe, libpq or duplicate URL settings refuse.
- Every native generation advance or deletion atomically retires older reset proofs;
  issuance takes the original user snapshot under the same parent lock, never the
  redemption-time generation.
- Native unlink awaits `milton-admit`'s eligibility preservation before taking its
  parent lock; it uses guarded original metadata and stores fingerprints for existing
  writing accounts only, without billing or admission.
- Bootstrap 000 validates an explicit complete retained-login CONNECT and audited TEMP
  inventory before transactional pregrants and PUBLIC revocation; a missing or
  inconsistent inventory refuses without partial privilege loss.
- Native UserInfo answers only while the token's binding is live, the same
  `binding_status` check MCP and the app make on every call. After the rate gate the
  wrapper checks a JWT's EdDSA signature against the service's own keys (read through
  native's JWKS route and kept 10 minutes, as MCP keeps them; an unknown key ID reloads
  them at most once a second, so a new key is accepted within a second, and a second
  rotation within 30 s waits for native's own 30 s refetch), then reads its binding,
  subject, client (`azp`), scopes, incarnation and generation; native checks the rest.
  An opaque token is looked up by its stored hash. A claim that is not text, or holds a
  NUL or an unpaired surrogate, is unreadable. A bad signature, a missing, revoked or
  superseded binding, or an unreadable claim, gets 401 `invalid_token` with no claims
  and native is not called; a database failure, keys that cannot be read, or a key set
  serving one key ID twice gets a 503. So a disconnect or a begun deletion ends an AI
  token's UserInfo at once rather than at its expiry. Native's own 401 (an expired
  token) gets that same body and challenge, so every UserInfo 401 is one answer.
- The issuer's metadata is served at its issuer-relative URLs
  (`/api/auth/.well-known/openid-configuration` and `…/oauth-authorization-server`)
  and at the RFC 8414 §3.1 path-insertion URLs
  `/.well-known/oauth-authorization-server/api/auth` and
  `/.well-known/openid-configuration/api/auth`, the first two an MCP client tries for
  an issuer with a path. All four give the same document, issuer
  `https://auth.meetmilton.com/api/auth`, with the same headers and request rules (a
  foreign or `null` Origin is 403, any method but GET is refused).
- The metadata claims only what the service does: revocation takes `none` as well as
  Basic and post (a public client revokes its own token with its client ID),
  `claims_parameter_supported` is false (the wrapper refuses `claims`), and the prompts
  are `login`, `consent` and `none` (native refuses `select_account`, and sends
  `create` to sign-in, which links to account creation).
- A client metadata document client is a public client: it authenticates at the token
  endpoint with `none` only, held to PKCE S256 and an exact redirect match (Peter,
  2026-12-09). A document offers `none` when its `token_endpoint_auth_method` is `none`
  or absent, or is exactly `private_key_jwt` with `token_endpoint_auth_methods_supported`
  an array of strings holding `"none"`, as ChatGPT's default connection's document is.
  Only that last kind is changed: auth's wrapper hands the plugin its document as
  `none`, without its `jwks` or `jwks_uri`, so no key is stored or fetched. A document
  offering only `private_key_jwt` is refused at authorize with JSON 400
  `invalid_client`, before sign-in or consent and never sent to the client's redirect;
  a secret method stays refused whatever the document lists. A stored document client
  not marked `none`, or holding keys, is resolved as if new the next time it is used;
  when the document it resolves offers `none`, it ends as `none` with no keys, even
  while the plugin's cached copy of its document is fresh, unless another process
  stores a different method for it first, which refuses that authorization. The plugin
  stores a document offering only `private_key_jwt` before auth refuses it, so that row
  keeps `private_key_jwt` and the document's `jwks` or `jwks_uri`, and every authorize
  that resolves it is refused; a document with a secret method is refused before it is
  stored. `client_assertion` stays refused, and the advertised methods are unchanged.
- Public dynamic registration (`/oauth2/register`) treats a client that leaves out
  `application_type`, as MCP clients written before the 2026-07-28 revision do, as
  native when any of its redirects is `http` on `localhost`, `127.0.0.1` or `[::1]` or
  uses a private-use scheme (Better Auth's `infer`); otherwise as web, so an
  `https`-only registration is unchanged. A client's own `application_type` is never
  overridden. Every redirect of a native client must then be loopback `http` (any port
  at authorize time, RFC 8252 §7.3), `https` off loopback, or a private-use scheme
  that is not a web, script or browser-internal one (`javascript:`, `data:`, `file:`,
  `vbscript:`, `blob:`, `about:`, `view-source:`, `ws:`, `wss:`, `ftp:`, `mailto:` are
  refused), written either reverse-domain without a host or with a host and a path.
  Period-free schemes with a host, such as Cursor's
  `cursor://anysphere.cursor-mcp/oauth/callback`, register, although RFC 8252 §8.4
  says to refuse them. Anyone could already register all of these by sending
  `application_type: "native"`.
- Native sends an authorization error (a signed-out `prompt=none`, a bad scope, a missing
  PKCE challenge, any other) to the client's redirect URI. Auth's wrapper lets it go only
  to an https or loopback-http URI, byte for byte as native sends it; one bound for an
  app's own scheme (`cursor:`, `ms-msdt:`, `tel:`, in any letter case, as a Location or
  as the URL the form adapter would open) gets auth's "Please try again" page with status
  400 instead, so a link to auth cannot launch a handler on the person's machine before
  they have seen a Milton screen. A Deny on the consent screen still sends `access_denied`
  to the app, and Allow still sends the code: the person chose on Milton's screen. A
  `prompt=none` never yields a code: each new authorize needs its own consent, and
  repeating an approved one is refused (400 `invalid_grant`).
- An authorize native cannot send to the client at all (no `client_id`, an unknown
  client, a `redirect_uri` the client never registered) goes, as a browser navigation,
  to native's error page, which leads only to a bare sign-in. Auth's pages answer it
  instead with consent's restart page, status 400: "Expired or interrupted request?
  Start the connection again from your AI.", keeping native's cookies and showing
  nothing from the query. A JSON caller still gets native's answer, and a failed Google
  or GitHub sign-in still goes through native's error page to sign-in. A plain visit to
  `/` still goes to `/login`.
- Registration refuses (400 `invalid_redirect_uri`) a redirect URI whose query already
  has an `error` key, which would read as an error even beside a code, or that holds a
  character outside printable ASCII, which no Location header carries as written (native
  would answer 500 or 503). An authorize naming such a URI, from a client registered
  earlier or a document client (which skips registration), gets the "Please try again"
  page, 400, before native runs. A document client whose own redirect URI has an `error`
  key is not refused: after Allow or Deny its person sees that page, not a launch.
- The consent screen shows only a request native signed. Before rendering, `/consent`
  checks its query with native's own `verifyOAuthQueryParams` and the provider's
  secret, as native checks it again on Allow or Deny. The signature covers every
  parameter, in any order, and an expiry 10 minutes after authorize (`codeExpiresIn`). A
  query with no signature, a changed, repeated or added parameter, or a passed expiry
  gets 400 with no form and no client, only "Expired or interrupted request? Start the
  connection again from your AI." The signature is not tied to the browser: anyone
  holding the URL before it expires sees the same page, and Allow or Deny then needs
  their own session.
- The consent screen shows the two facts Milton holds about the AI: the client ID its
  request carries, in the first sentence, and, in one line under it, the address Allow
  sends the code to, read from the signed `redirect_uri` (Peter, 2026-12-09). The
  address is where the code goes, not proof of who runs the AI: one host such as
  `chatgpt.com` serves many clients, and nothing on the screen names who runs the AI.
  The address is what the URL parser returns, never the raw string: the hostname (for
  http and https, lowercase, and punycode for a non-ASCII name, so a look-alike shows as
  `xn--…`; an app's own scheme keeps its host as written), the port when it is not the
  scheme's default, and the full path, which wraps and is never shortened. User info, query and fragment are never shown. Both the client ID and the
  address sit in `<bdi>`. A signed request with no `redirect_uri`, two, one the parser
  cannot read, or any other kind of address (`http://example.com/cb`) gets the same 400
  and restart line, with no form and no client. Native refuses a missing or unregistered
  `redirect_uri` before consent, and registration refuses the other kinds, so this
  refuses nothing that works. Otherwise the line is one of three:
  - https on a public name: "Allow sends you back to
    **chatgpt.com/connector_platform_oauth_redirect**."
  - http or https on this computer: "Allow sends you back to an app on this computer,
    at **localhost:53124/callback**. Any app on this computer can use that address.
    Allow only if you started this yourself." This computer means, after trailing dots
    are removed, `localhost`, any name ending `.localhost`, any `127.0.0.0/8` or
    `0.0.0.0/8` address, `[::1]`, `[::]`, and the IPv4-mapped IPv6 forms of those
    addresses; the parser reads `https://2130706433/cb` as `127.0.0.1`, so it is one.
  - an app's own scheme, as native's `isNativePrivateUseRedirectUri` defines it: "Allow
    opens an app on this device through
    **cursor://anysphere.cursor-mcp/oauth/callback**." The scheme is shown, then
    `//host` when the address has one, then the path (`com.example.app:/oauth/callback`).
- The consent screen offers Read only, and Read and write only when the AI's request
  includes `milton:write`. It preselects Read and write when that is offered, otherwise
  Read only; the person can still choose Read only. Read only reads memos as reports;
  Read and write also saves a memo when the person accepts a final and forgets one when
  they ask. Connection keys keep their own default ([Connection keys](#connection-keys)).
  A Milton Voice sign-in (below) gets its own screen instead, titled "Sign in to Milton
  Voice", with no permission choice: "The app **‹client ID›** is asking for full control
  of Milton Voice: upload recordings, read every call transcript, rename speakers,
  delete recordings, and change your Voice settings, including whether your AIs may read
  transcripts. Only the Milton Voice app on your Mac needs this; your AIs never do. If an
  AI or a website asked you to approve this, choose Deny.", then the same address line
  and the buttons "Allow Milton Voice" and "Deny". Allow posts the request's own scopes.
- Every authorization for MCP gets a refresh token, whether or not the AI asked for one
  (Peter, 2026-12-08, as other popular MCP servers do). The MCP spec leaves refresh
  issuance to the server and keeps `offline_access` out of challenges
  ([mcp](mcp.md#tokens)), so an AI such as T3 Code asks only for
  `milton:read milton:write`, and without a refresh token it drops its sign-in when its
  one-hour access token expires. So auth's wrapper appends ` offline_access` to the
  `scope` of a `GET /oauth2/authorize` with exactly one `resource`, the MCP resource, and
  exactly one `scope` that lacks it, before native parses and signs the query; a
  repeated or missing `scope` or `resource` is native's to answer. Both consent choices,
  the code, every token and every rotation then carry it; a refresh that names its
  `scope` without it (native would store only that scope, so the next refresh would get
  no refresh token) has it appended the same way. Like any offline grant it stays
  connected when the person's browser session ends. The app's own sign-in names no
  resource and gets no refresh token. An authorize with that one MCP `resource` and no
  `scope` at all gets the six MCP scopes by name (`MCP_SCOPES`), not every scope its
  client registered: a client registered since `milton:voice` existed holds that too, and
  every client registered before held exactly these six.
- Milton Voice is its own resource, `https://voice.meetmilton.com` (the voice origin,
  no trailing slash), with the one scope `milton:voice`, so no AI's grant reaches the
  voice API ([voice](voice.md#the-voice-api)). Discovery lists only the six MCP scopes,
  never `milton:voice`, and the MCP resource keeps them as its allowed scopes. A client
  is linked to the voice resource only when its dynamic registration names it in
  `resources`, as the Mac app's does; every registration is linked to MCP, and a client
  metadata document client, or any client registered earlier, to MCP alone, so native
  refuses them the voice resource (`invalid_target`). A request that names the voice
  resource or asks for `milton:voice` must name that resource alone, ask for exactly
  `offline_access milton:voice`, and send its code to one `http://127.0.0.1` address
  (any port, which native ignores when matching a loopback redirect); anything else
  mentioning either is refused (400 `invalid_grant`) before a code, at the same check
  that binds the request, so a code reaches only an app on the person's own computer.
  An AI running on that computer could still register its own client and open the
  browser: only the consent screen stops it, and every voice sign-in needs its own
  Allow. A voice access token lasts one hour; its refresh token rotates and slides like
  any approval's. A refresh can never widen a grant to voice: native refuses a
  `resource` outside the refresh token's (`invalid_target`) or outside the client's
  links, and the claims every new token takes come from `binding_status`, which refuses
  a resource outside the approval's (`invalid_grant`). A voice token has no `openid`, so
  UserInfo refuses it, and MCP and the app check their own resource.
- An approval ends after 30 days without use, with no overall cap (Peter, 2026-12-08):
  each new refresh token for it, the first and every rotation, moves its expiry to 30
  days on (`greatest` of the old expiry and now plus 30 days), in `token_gate` under the
  binding lock it already holds (native 011). Only a token that passes every check moves
  it, so an expired, revoked or superseded approval is never revived. A refresh token
  also lasts 30 days, so an AI in daily use stays connected and one left unused for 30
  days is signed out. The app's sign-in, with no refresh token, keeps a fixed 30 days.
  A disconnect, a security-generation change or a begun deletion still ends an approval
  at once.
- A refresh token is used once, with no reuse interval. A replayed one, or a revoke,
  retires only its own approval's tokens, and each such request logs one line with no
  ID, email or token, `auth_token_family_retired {"cause":"replay"}` (or `"revoke"`), so
  lost refresh responses can be counted before the interval is reconsidered.
- An account keeps up to 10 active approvals of one AI client (Peter, 2026-11-18, after
  GitHub's 10 tokens per user and app): one client ID can stand for every install of an
  AI (Claude Code's metadata document URL is the same on every machine), so approving it
  on one machine no longer revokes its approval on another. An eleventh revokes the
  least recently used (earliest expiry, which each refresh moves on) in the consent's
  own statement (native 009; the approval being made is always kept). Another approval's
  consent leaves a pending one of the same client to expire on its own clock. The cap of
  256 bindings per account, in any state, is unchanged.
- Access is per approval, so per machine: approving Read only on one machine leaves
  another machine's Read and write as it was. To change an AI's access everywhere,
  disconnect it ([deletion](deletion.md#disconnecting-an-ai)) and reconnect.

## Owner script refusals

The owner scripts `provision.ts`, `maintain.ts` and `migrate.ts` (in `apps/auth/scripts/`,
run as in [apps/auth/README.md](../apps/auth/README.md#schema-and-owner-operations)) print
every refusal as one line, `auth_provision`, `auth_maintenance` or `auth_migration` (with
the migration file, if one had started) then the error's class and code, and exit 1. The
line never holds a message, secret, connection string or row. `test-user.ts`, which
[`test-account.ts`](deploy/e2e.md) calls to create the check's native user, throws its
refusals with codes too. Their own codes are in `apps/auth/src/refusal.ts`:

| Code                                    | Script    | Refused because                                                                                                                                                                                                                                                                    |
| --------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APPLY_ARGS_REQUIRED`                   | all three | its explicit arguments (`--apply`, `up --apply`, `--apply <output>`) or `AUTH_OWNER_DATABASE_URL` is missing, or any other argument is given; the mail job's `deliver.ts` refuses any argument but exactly `--apply`, and in a Cloud Run job (`CLOUD_RUN_JOB` set) no argument too |
| `OUTPUT_DIR_UNSAFE`                     | provision | the output directory (below) is missing, a symlink, not a directory, not yours, or open to group or others: `chmod 700` it                                                                                                                                                         |
| `OUTPUT_PATH_NOT_ALLOWED`               | provision | the output is not a file name directly inside the output directory                                                                                                                                                                                                                 |
| `OUTPUT_EXISTS`                         | provision | something already has the output's name, a file or a symlink                                                                                                                                                                                                                       |
| `OUTPUT_RESERVATION_CHANGED`            | provision | the reserved file or its directory changed between creating and checking it                                                                                                                                                                                                        |
| `OUTPUT_RESERVATION_LEFT`               | provision | second line after a refusal once the output file exists: the app was not provisioned and the file is left as it is (empty, or holding an unused secret); inspect it, remove it yourself, then rerun                                                                                |
| `OUTPUT_HOLDS_SECRET`                   | provision | second line after a failure at COMMIT: the secret and the file's name are synced but the commit's outcome is unknown; keep the file, and compare its client ID with `milton_guard.first_party_policy`                                                                              |
| `DATABASE_TLS_REQUIRED`                 | all three | the owner URL, or provision's `AUTH_DATABASE_URL`, has an unsafe TLS or duplicate setting                                                                                                                                                                                          |
| `AUTH_CONFIG_INVALID`                   | provision | the auth configuration is missing or invalid                                                                                                                                                                                                                                       |
| `AUTH_SECRETS_NOT_DISTINCT`             | provision | two of the auth, admission and rate secrets are equal                                                                                                                                                                                                                              |
| `OWNER_ROLE_REQUIRED`                   | all four  | the connection's current role is not `milton_auth_owner`                                                                                                                                                                                                                           |
| `APP_ALREADY_PROVISIONED`               | provision | the first-party app client already exists                                                                                                                                                                                                                                          |
| `APP_CLIENT_NOT_ISSUED`                 | provision | native registration returned no client ID or secret                                                                                                                                                                                                                                |
| `APP_PROVISION_CONCURRENT`              | provision | another provisioning stored the app client first; nothing is promoted                                                                                                                                                                                                              |
| `PRUNE_TIMEOUTS_UNSET`                  | maintain  | the usage prune's statement and lock limits did not hold on its connection                                                                                                                                                                                                         |
| `CLEANUP_TIMEOUT_UNSET`                 | maintain  | the expiry cleanup's statement limit did not hold on its connection                                                                                                                                                                                                                |
| `MIGRATION_MUST_NOT_MANAGE_TRANSACTION` | migrate   | the migration file begins, commits or rolls back its own transaction                                                                                                                                                                                                               |
| `TEST_EMAIL_NOT_INVALID`                | test-user | the email does not end in `.invalid`                                                                                                                                                                                                                                               |
| `TEST_PASSWORD_POLICY`                  | test-user | the password fails native's password policy                                                                                                                                                                                                                                        |
| `TEST_USER_ID_INVALID`                  | test-user | the chosen native user ID is not 32 letters and digits                                                                                                                                                                                                                             |
| `TEST_EMAIL_EXISTS`                     | test-user | native already holds the email; nothing is written                                                                                                                                                                                                                                 |

Any other code is the underlying one: a PostgreSQL SQLSTATE (such as `42501`) or a Node
system code (such as `ECONNREFUSED`); `UNCLASSIFIED` means the error had none.

Provision writes the app's client secret only to a new file directly inside one private
directory: `MILTON_OWNER_OUTPUT_DIR`, or `~/keys` when that is unset. It is an allowlist,
not a list of places to avoid (milton-duo, PR #161): the directory must be a real
directory, not a symlink, owned by the person running it, with no group or other
permission bits (`chmod 700`), and the output's parent must resolve to the same real
path, so a case alias or a symlinked parent of that directory is the directory itself.
No git is consulted.

After the checks that need neither a database nor a file (arguments, directory, path,
TLS, configuration), provision creates the file new (mode 0600, never following or
replacing an existing name), checks it through its descriptor, and only then works in
the database. Inside the promotion's transaction, before its COMMIT, it writes the
secret to that descriptor, `fsync`s and closes the file, then opens the directory and
`fsync`s it, so the file's contents and its name are both synced before the app can
exist. A failure in any of these rolls the promotion back and the app is not
provisioned (Better Auth's registration row, which commits on its own, stays an
unpromoted anonymous client like any public registration); a failure at COMMIT leaves
the secret on disk. That is `fsync`'s guarantee: on macOS it hands the data to the drive
but does not flush the drive's own write cache (`F_FULLFSYNC` would), so a power loss
there can still lose recent writes. Provision never removes or truncates a file
(milton-duo, PR #161): once the file exists, every refusal leaves it and prints a second
line, `OUTPUT_RESERVATION_LEFT` or `OUTPUT_HOLDS_SECRET`.

Provision assumes the output directory and every directory above it are writable only
by the operator. It checks the directory before creating the file but cannot hold it:
someone else able to rename it, or a directory above it, during a run could have the
secret written elsewhere (accepted, milton-duo, PR #161). After a run, confirm the
secret is in the file you named.

## Auth mail

- Native mail callbacks capture one original message; every generic sign-up, reset or
  resend success commits the same encrypted-job or no-op receipt outside native
  swallowing, with no provider I/O during HTTP; failure is an uncertain, retryable 503.
- The server chooses where a mailed link leads, whatever the request carried: a
  verification link (sign-up, resend, or a Google or GitHub registration whose email is
  unverified) opens the verification page, whose button answers with the verified or
  didn't-work page (native is given `/security`, read and not followed), and a reset
  link leads to `/reset-password`, the destinations the app's own forms send. A followed
  link goes only there too, whatever destination it names and whether its token is live
  or dead. A Google or GitHub sign-in
  or link start names no destination either: its callback leads to `/security` or to the
  native error page, whoever follows it.
- A message to a reserved `.invalid` address is never queued: it commits the no-op
  receipt an unknown address gets, so the answer is the same and delivery has nothing to
  send. Nor is one to a domain DNS says takes no mail (a null MX, NXDOMAIN, or no MX and
  no A/AAAA). The domain is looked up before queuing whether or not a message was
  captured, within about 2 s and after giving back the request's native in-flight slot;
  a timeout, SERVFAIL or other resolver error sends anyway. A skip logs
  `auth_mail_skipped` with the kind and a 12-hex SHA-256 digest of the domain, never the
  address.
- Each address (lowercased, keyed by HMAC, not by account, so a sign-up's first message
  counts and a recreated account starts no fresh count) gets at most 3 queued messages
  of a kind an hour in a fixed `take_rate` window, whatever networks ask. Every sign-up,
  resend and reset answer runs the same statements (one bucket take, then the receipt):
  a message about to be queued takes its address's bucket, and an outcome that sends
  nothing takes one shared stand-in bucket, so asking for nothing never spends an
  address's allowance. A capped message commits the no-op receipt and logs
  `auth_mail_skipped` with reason `account_cap` and the kind only.
- Every auth message replies to `AUTH_MAIL_REPLY_TO` (default `support@meetmilton.com`,
  validated as one address) through Resend's `reply_to`, bound into the encrypted
  message like the sender; the plain-text body is unchanged.
- Before sending, `openMail` (`apps/auth/src/mail.ts`) checks every encrypted row binding
  (`version`, `id`, `kind`, `user`, `incarnation`, `generation`, `proofExpiresAt`, bounded
  recipient, and a parseable `AUTH_ORIGIN` link within length limits) and validates
  `body` structurally against the allowlisted Resend fields (`from`, `to`, `reply_to`,
  `subject`, `text`, `tags`): `from` must carry an unquoted safe display name and an
  `@notifications.meetmilton.com` sender checked by the `config.ts` validator shared with
  `AUTH_MAIL_FROM`, `to` must be the single bound recipient, optional `reply_to` must fit
  within 254 characters without CR/LF/NUL, `subject` (1–256 characters, no CR/LF/NUL) and
  `text` (1–16,384 characters, containing the bound link) must fit their bounds, and
  optional `tags` (at most 20 `{ name, value }` ASCII entries) must match Resend's tag
  rules. Any other field (`cc`, `bcc`, `html`, `headers`, `attachments`, `scheduled_at`,
  or unknown keys) refuses with `invalid_mail_binding`, and a valid `body` is returned
  verbatim so retries remain byte-identical for Resend's `Idempotency-Key`.
- An auth revision from before the mail queue (native 006) sends mail inline during
  the request. It is not a safe rollback target or a mixed writer: recover with a
  compatible revision that has the queue, or repair forward.
- Auth-only mail functions lease one original message at a time for bounded delivery,
  stable job-id idempotency, finite retries and a shared Retry-After pause capped at 24
  hours by worker and SQL across passes; native authority never rebinds to a later email
  owner.
- Native capture checks its one-hour lifetime on the native clock; SQL accepts only a
  finite future proof expiry and caps mail delivery at native expiry or 15 minutes.
  Terminal transitions clear payloads, and bounded owner maintenance clears expired or
  fenced payloads and receipts eligible after 24 hours, with physical retention longer
  if maintenance is delayed.

## App sessions

- The app is the one first-party client: confidential, owner-provisioned,
  `client_secret_post`, with exact callback `https://app.meetmilton.com/auth/callback`,
  logout return `https://app.meetmilton.com/auth/logged-out`, no default MCP resource and
  fixed-client RP logout.
- The app uses maintained code/S256 OIDC (`openid-client`, scopes
  `openid profile email`, no resource and no offline access) with shared SQL one-use
  state/nonce/verifier, an exact callback, signature, issuer, audience and subject
  checks and matching UserInfo/opaque-token proof.
- Identity-only app sessions last at most one absolute hour and never outlive their
  native opaque token (one hour); renewal is a new state/nonce/PKCE code flow through
  the auth SSO session, with no refresh or offline scope, never a restamp of old
  authority.
- The native SSO session lasts seven days with database-backed rolling renewal (renewed
  at most daily): wherever native looks the session up more than a day after its last
  renewal (the security page, the account-security forms), it is extended to seven days
  from then and the browser gets the renewed cookie, with the page, redirect or refusal
  it is answered with. An AI's or the app's authorize renews it the same way, through a
  session lookup auth runs just before the authorize, and sends the renewed cookie with
  the authorize's answer. Authorize, consent (Allow or Deny) and continue themselves use
  the session as it is: a renewal inside one would set the cookie, on which native runs
  authorize a second time, and a caller that asked for JSON would get that second run's
  refusal instead of its code. A session found expired but not yet cleaned up is removed by
  that same lookup (only that row, only while it is expired) and its cookie cleared: the
  security page sends the browser to sign-in, with no outage page and nothing logged.
  Sensitive operations, such as creating a connection key or deleting the account,
  require a sign-in within the last five minutes.
- An app session row holds the cookie's SHA-256, the native issuer, subject, sid,
  binding, incarnation, generation and verified email, and its expiry. The native access
  token is used only within the sign-in request (UserInfo and introspection) and never
  stored (owner file `013` drops the old column). MCP cannot read app sessions.
- App cookies are host-only Secure/HttpOnly/SameSite=Lax over HTTPS; every use checks
  the original nonempty sid, immutable binding, incarnation and generation against
  native SQL, in the statement that reads the session and its identity's active
  account. No cached positive authority is accepted.
- Invalid proof refuses; an actual native 5xx, network failure or timeout is 503; an
  uncertain spent callback recovers through a new login, never a replay. Every
  discovery, token, UserInfo or introspection failure and any discovery metadata mismatch
  is logged (class and code only); a person declining sign-in (`access_denied`) is not.
- Each `GET /login` writes a flow in one transaction on the shared pool, whoever asks
  and whether or not they are signed in (a `HEAD` gets 405 first). So a network (its
  IPv4 address or IPv6 /64, by the same load-balancer rule as auth's limits) starts at
  most 30 sign-ins a minute: a burst of 30, refilled at 30 a minute. Auth refuses a
  network's 31st authorize request in a minute and every start leads to at least one, so
  more would buy nothing, and 30 from one office or carrier address is what auth already
  allows. The 31st gets 429 with `Retry-After` and auth's own "Too many attempts. Wait a
  minute and try again." before any database work. The gate is MCP's connection-key gate
  with these numbers, in memory per instance and remembering 10,000 networks (least
  recently used evicted), so across the app's three instances a network can start up to
  90 a minute: it bounds write load, not an exact quota. The callback, sign-out and every
  other route are not gated.
- New logins reclaim at most 16 expired flows or sessions each; admission correlations
  expire after 24 hours with bounded reclaim, while eligibility and key policy and
  original operation associations remain indefinitely for their stated purposes.
- Forms require same origin, an ASCII CSRF token and unique fields; sign-in and
  creating a connection key rotate CSRF.
- Browser logout removes local authority and navigates through fixed-client native RP
  logout with exact return and native confirmation, leaving offline AI grants
  independent. "Switch account" adds the one fixed logout `state` native echoes back, and
  only that exact single value sends the signed-out return on to a fresh sign-in
  (`prompt=login`).
- `/account/security` takes the person to native method, password and session
  management. On `auth.meetmilton.com`, the header brand mark and "Back to Milton"
  return to the app (`/`), and from `/security` return through `/login` (and its
  Connected AIs link through `/login?next=/assistants`) so the app session cookie
  refreshes to match the current native session.
- A signed-out browser hitting `/assistants` (or its subroutes) or `/account/delete`
  gets a sign-in link carrying that allowlisted destination (`/login?next=…`); other
  signed-out routes link to `/login`. A `fresh_sign_in_required` refusal links to
  `/login?fresh=1&next=…` with the same allowlist (defaulting to `/account/delete`).

## Admission

- Auth sends admissions to `AUTH_ADMISSION_URL`, the `milton-admit` service
  ([hosting](hosting.md)). A `run.app` origin gets a metadata-server ID token for that
  origin, cached until five minutes before expiry; a loopback origin (development and
  tests) gets none and is refused in production. A failed token fetch sends nothing and
  fails like a refused admission.
- Authenticated native admission carries the exact issuer, subject and continuation and
  the native-validated verified email and bounded Google/GitHub IDs, including `[]` for
  password-only. Native validation comes first.
- Each authorize or consent accept asks the app once, though native asks twice: a second
  ask with the same admission inputs shares the first's outcome, a refusal included, and
  still runs its own `bind_flow`, so a session or binding that ends between the two is
  refused; nothing carries to another request.
- The auth service waits 5 s, ID token fetch included, for the admission. Billing is on,
  and the app's worst case with Stripe is about 15 s (up to three 5 s Stripe calls at an
  account's first sign-in, TODO #31). Whether to raise the wait is an open question.
- Admission (on the app's database login) checks the dedicated eligibility-key policy,
  then creates or finds one stable internal `m_*` account and its trial and applies
  existing subscription admission ([billing](billing.md)); untrusted or invalid handoffs
  cause no mapping or billing effects.
- Ownership uses the exact issuer and subject, never email, provider nickname or
  eligibility fingerprints; native linking never merges writing or restarts a trial.
- Account creation's unique identity row and billing's row lock converge under retries
  and concurrency; a new account starts empty.
- Email and stable social identities get keyed trial-eligibility fingerprints with a
  dedicated stable key and first claimant, retained after deletion; changed or
  unprovisioned keys refuse admission. They are the only second-trial block: a new
  account sharing one with an earlier account starts canceled, whether trials are on or
  off.
- An admission for an account whose deletion has begun answers 410, and native refuses
  that sign-in, consent or explicit link with 403 `account_deleting`, not a retry;
  native's own identity read already refuses one that starts after the deletion begins.
- A sign-in native read before the deletion's refusal can reach admission after the
  erase has removed the account. Admission makes no account for an issuer and subject
  whose deletion has passed `pending`; it answers 410 too. The lookup waits for an
  erase holding the account, and the refusal commits before the erase and never goes
  back, so the check that follows always sees it. Incarnation is not compared:
  admission is not sent it, and native never reuses a subject (each native user gets a
  new random ID and one incarnation), so the person's later sign-up, a new native user,
  is admitted as a new account.

## Connection keys

How MCP checks a key is in [mcp](mcp.md).

- The Connected AIs page lists every active connection key (name, access, created, last
  used, expiry; never-expiring keys say "Never expires"; keys a security change stopped
  say so), then under "Expired keys" the 20 most recently expired, never a secret or
  hash.
- Creating a key takes a name (1 to 60 characters, one line), Read only (default) or Read
  and write, and 30, 90 (default) or 365 days or Never. It needs the form's CSRF and
  Origin checks and a sign-in within 5 minutes, since a key outlives the browser session.
  `GET /assistants` checks native freshness up front (failing closed with 503 on outage)
  and replaces the create form with a "Sign in again" link
  (`/login?fresh=1&next=/assistants`) when stale while keeping listed keys and Revoke
  links visible; `POST /assistants/keys` still enforces freshness authoritatively.
  A name it refuses (only spaces, or any control or format character, such as the
  zero-width joiner inside many emoji) comes back on the form, as typed, with the access
  and expiry chosen.
- An account can have 20 active (unrevoked, unexpired) keys; creation takes the account
  lock so the cap holds.
- Under that lock, creation asks native SQL that the session's snapshot is still current
  (otherwise "Sign in again") and revokes this identity's active keys bound to any
  earlier snapshot, which can never work again.
- A key is bound at creation to the native issuer and subject and the identity
  incarnation and security generation of the validated fresh session; no runtime can
  change that binding, and it is never moved to a newer generation.
- The created key is shown once, with a Claude Code command, on a no-store page; only
  its hash is stored. Creating a key rotates the CSRF token, so reloading that page,
  which sends the same form again, is refused ("Reload the page before submitting this
  form.") and makes no second key; forms in other open tabs need a reload too. Two
  sends of one form that both arrive before the first response can still make two.
- Revoking asks on a separate page with a plain form, revokes one key, and the key is
  refused from its next request; both look the key up by id and owning account,
  independent of the list.
