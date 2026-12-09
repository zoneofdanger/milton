---
name: consent-and-document-clients-spec-2026-12-09
description: The spec Peter approved on 2026-12-09: the consent screen says where Allow sends the code, and document clients offering none connect; frozen
type: research
---

# Spec: say where Allow sends the person, and let ChatGPT's document client connect

Approved by Peter on 2026-12-09; frozen. Two changes to `apps/auth`, one PR each, one
`milton-auth` release. Supersedes PR #263 (review verdict FAIL), which stays unmerged.

## Why

1. **Consent screen.** It names the AI only by its client ID. For a registered client
   (ChatGPT's plugin, Codex) that is an opaque string, so "Check that this is the AI you
   intended" cannot be done. PR #263 replaced the ID with a host ("The AI at
   chatgpt.com"). Its review failed it: a host taken from `client_id` can differ from
   where the code goes, a registered redirect proves no control of its host, and a shared
   host hides the path that tells two clients apart.
2. **Token endpoint.** ChatGPT's default connection (a client metadata document,
   `https://chatgpt.com/oauth/client.json`) fails after the person clicks Allow. Its
   document says `"token_endpoint_auth_method": "private_key_jwt"` and
   `"token_endpoint_auth_methods_supported": ["none", "private_key_jwt"]`. Milton
   advertises only `none` and the two secret methods
   (`apps/auth/src/provider-guards.ts`, `projectWellKnownMetadata`) and refuses every
   `client_assertion` (`provider-guards.ts`, `unsupported_oauth_profile`). So ChatGPT
   sends `none`, and the library answers 400 `client registered for private_key_jwt
cannot use none` (`@better-auth/oauth-provider` 1.7.18, `validateClientCredentials`).
   Observed in production on 2026-12-09. Registration (DCR) works, and the plugin
   submitted to OpenAI uses it, so this does not block the directory listing.

## Prior art

- MCP authorization, draft, security considerations: the server "**MUST** clearly display
  the redirect URI hostname during authorization" and "**SHOULD** display additional
  warnings for `localhost`-only redirect URIs", because "Client ID Metadata Documents
  cannot prevent `localhost` URL impersonation by themselves."
  (modelcontextprotocol.io/specification/draft/basic/authorization/security-considerations)
- IETF draft-ietf-oauth-client-id-metadata-document-03, section 10.6: "The authorization
  server SHOULD display the hostname of the client_id on the authorization interface".
  Section 4.4: servers "MAY impose restrictions on functional URIs, such as restricting
  the redirect_uris to the same origin as the client_id". Section 5: "When an
  authorization server does not support any of the token endpoint authentication methods
  declared in the Client ID Metadata Document, the authorization server MUST abort the
  authorization request and token requests with invalid_client."
- Milton today shows the full client ID (for a document client that is a URL, so its host
  is already visible) and shows no redirect address. So it misses the MCP MUST.

## Part 1: the consent screen

### What the person sees

The first sentence is unchanged, client ID and all. One line is added under it, built
from the signed request's `redirect_uri`:

| Redirect                       | Line                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| https on a public name         | Allow sends you back to **chatgpt.com/connector_platform_oauth_redirect**.                                                                                                |
| http or https on this computer | Allow sends you back to an app on this computer, at **localhost:53124/callback**. Any app on this computer can use that address. Allow only if you started this yourself. |
| an app's own scheme            | Allow opens an app on this device through **cursor://anysphere.cursor-mcp/oauth/callback**.                                                                               |

Nothing on the screen says who runs the AI. It shows the two facts Milton holds: the
client ID the request carries and the address the code goes to.

### The rule (invariant)

Given the one `redirect_uri` of a request native signed:

- **Shown address** is what the URL parser returns, never the raw string: hostname
  (lowercase, punycode for non-ASCII, so a look-alike name shows as `xn--…`), the port
  when it is not the scheme's default, and the full path. Never shown: user info, query,
  fragment. The path is never shortened; the page wraps it.
- An app's own scheme is shown with its scheme, as `scheme:` + (`//host` when the URL has
  a host) + path: `cursor://anysphere.cursor-mcp/oauth/callback`,
  `com.example.app:/oauth/callback`. The parser does not lowercase or punycode these
  hosts; they are printable ASCII already, since auth refuses any other byte in a
  redirect URI.
- **This computer** means, after trailing dots are removed: `localhost`, any name ending
  `.localhost`, any `127.0.0.0/8` or `0.0.0.0/8` address, `[::1]`, `[::]`, and the
  IPv4-mapped IPv6 forms of those addresses (`[::ffff:7f00:1]`), on http or https. These
  always carry the warning sentence. The library's `isLoopbackHost` covers all but
  `0.0.0.0/8` and `[::]`, which the rule adds.
- The address sits in `<strong class="identifier"><bdi>…</bdi></strong>`. The client ID
  gains the same `<bdi>`.
- **No form without an address Milton can describe.** The form shows only for https, for
  http on this computer, or for an app's own scheme as the library defines it
  (`isNativePrivateUseRedirectUri`). A signed query with no `redirect_uri`, one the
  parser cannot read, or any other kind (plain `http://example.com/cb`) shows the restart
  line and no form. Native already refuses a missing or unregistered `redirect_uri`
  before consent, and registration refuses the other kinds, so this refuses nothing that
  works today.
- A repeated or changed `redirect_uri` or `client_id` already gets 400 and the restart
  line from the signature check (docs/accounts.md). A test now pins that.

Accept cases: `https://chatgpt.com/connector_platform_oauth_redirect`;
`http://127.0.0.1:53124/callback`; `http://localhost/cb`; warned as this computer:
`https://app.localhost/cb`, `https://app.localhost./cb`, `https://0.0.0.0:53124/cb`,
`https://[::]:53124/cb`, `http://[::ffff:127.0.0.1]/cb`, `https://2130706433/cb` (the
parser reads it as `127.0.0.1`); `cursor://anysphere.cursor-mcp/oauth/callback`;
`com.example.app:/oauth/callback`; `https://203.0.113.7/cb` (shown as written);
`https://xn--chatgt-9ya.com/cb` (shown as punycode); a document client whose redirect is
on another host than its client ID (both shown).
Refuse cases (no form): no `redirect_uri`; `redirect_uri=not a url`;
`http://example.com/cb`; repeated `redirect_uri`; repeated `client_id`.

### How each #263 finding is answered

1. Client ID host differs from the redirect host: both are on the screen, each labelled
   for what it is.
2. Odd hosts (`https://./cb`, IP literals, `.localhost`): shown as the parser reads
   them, with the same-computer warning where it applies, and with no "The AI at" claim.
3. Shared hosts: the path is shown. The docs say the address is where the code goes, not
   proof of who runs the AI.
4. Tests: repeated parameters, document client with a cross-host redirect, each table
   row, each refuse case, and a generated-input test (any URL the form shows for: the
   shown text contains the parser's hostname and path and never the user info, query or
   fragment; every same-computer host gets the warning; every other kind gets no form).

Also: `apps/auth/README.md` line 46 and the consent bullets in `docs/accounts.md` are
rewritten to say this. Auth refuses non-ASCII in a redirect URI over HTTP, so the
look-alike name is tested two ways: as `xn--` over HTTP, and as a `\uXXXX` escape in a
unit test of the `Consent` component.

### Options considered

- **A (recommended): keep the client ID, add the redirect address.** Meets the MCP MUST.
  Makes no identity claim, so nothing on the screen can be false.
- B: #263's "The AI at host". Failed review; a host is a claim of identity Milton cannot
  check for registered clients.
- C: show the client's own `client_name` or logo. Self-declared and unchecked; a client
  can call itself ChatGPT. Not built.
- D: require a document client's redirects to be on its client ID's origin
  (`originBoundFields`). Allowed by the IETF draft, but it would refuse desktop clients
  whose document lists same-computer redirects. Not built.
- E: tighten what redirect hosts registration accepts. Separate change; not needed once
  the screen makes no identity claim. Not built.

## Part 2: document clients and the token endpoint

### The rule (invariant)

Milton supports one method for a document client: `none` (a public client with PKCE
S256, which the consent code already requires, and an exact redirect match).

- **T1. A document that offers `none` is stored as a public client.** It offers `none`
  when `token_endpoint_auth_method` is `none` or absent (as today), or when it is exactly
  `"private_key_jwt"` and `token_endpoint_auth_methods_supported` is an array of strings
  containing `"none"`. Only that last case is rewritten: the method becomes `none` and
  the document's `jwks` and `jwks_uri` are dropped, so they are not stored and never
  fetched. Every other document reaches the library unchanged, so a secret method is
  still refused whatever the list says.
- **T2. A document that offers only `private_key_jwt` is refused at authorize** with
  `invalid_client`, before sign-in or consent, as IETF section 5 requires. Today the
  person signs in, clicks Allow, and the AI then fails with a 400 it cannot explain.
- A stored document client still marked `private_key_jwt` (ChatGPT's row from today's
  tests) ends as `none` with no stored `jwks` or `jwksUri` the next time it is resolved.
  Two library behaviours make this need its own code and test: a fresh in-memory cache
  entry returns the stored row without rewriting it, and an update skips fields left
  undefined, so the old key address would stay. The wrapper treats such a row as absent
  or clears those fields itself.
- Unchanged: `client_assertion` is still refused everywhere; the advertised methods;
  registered (DCR) clients; the fetch limits and the URL policy for documents.

Accept: ChatGPT's document as published today (connects with `none`, code exchange and
refresh both 200); a document with no method; a document saying `none`.
Refuse: `private_key_jwt` with no `none` offered (authorize 400, no consent screen); any
secret method (already refused by the library); `token_endpoint_auth_methods_supported`
that is not an array, or lacks `"none"`, beside `private_key_jwt`.

The builder picks the seam (`createClientDocuments` in `provider-oauth.ts` already wraps
both the document fetch and `resolve`); the rule above is the contract. If the seam is
the document fetch, it must keep the library's limits: pass a redirected, non-200
(including 304) or non-JSON response through untouched, read at most the library's 5,120
bytes, and drop `content-length` from a rewritten response.

### What this gives up

A public client proves nothing at the token endpoint. For ChatGPT the code still goes
only to `chatgpt.com` (exact redirect match) and PKCE binds it to the browser that
started. A stolen refresh token could be used without ChatGPT's key. Every other AI
connected to Milton today is in the same position.

### Options considered

- **A (recommended): T1 and T2.** Small, inside Milton's wrapper, no schema change.
  ChatGPT already chooses `none` against Milton.
- B: support `private_key_jwt`. Stronger for refresh tokens. Needs the wrapper to pass
  assertions, a remote key fetch on every token call under the document fetch policy, a
  replay table (an auth schema migration) and new advertised metadata. Worth its own spec
  if a client appears that offers nothing else. Not built.
- C: T2 only. Correct by the draft, but ChatGPT's default connection stays broken.
- D: do nothing; people use "Create as a plugin" with DCR in advanced settings. MCP's
  2026-07-28 revision deprecates DCR.

## Checks and release

- Red/green tests in `apps/auth/test/auth-http.test.ts` and `auth-oauth.test.ts` for
  every accept and refuse case above, plus the generated-input test; `bun` checks and
  `scripts/agent-docs.ts check` as docs/agents/working.md lists; a headless screenshot of
  the three screen variants at phone width.
- Independent review of each PR before it is called ready (credentials and shared server
  code).
- Release needs Peter's separate approval: `milton-auth`, `milton-auth-mail` and
  `milton-auth-maint` together, per docs/deploy/releases.md; rollback
  `milton-auth-logout-f542bed`. No schema change, no new secret.
- After release, with Peter's OK: add Milton to ChatGPT as a custom MCP server with its
  default settings, signed in as the reviewer account, confirm one `get_report` call,
  then delete the test connection. That is the only proof ChatGPT's real client behaves
  as its document says.

## Not verified

- That ChatGPT keeps sending `none` once its stored client is `none` (inferred from
  today's 400, where it did send `none`).
- How ChatGPT words the T2-style refusal to its user; no known client hits T2 today.

## Review

Read-only review by gemini-4-carbon-high, 2026-12-09: PASS WITH FIXES. Its quoted lines
were checked against the files. Folded in: the wider same-computer set (trailing dots,
`0.0.0.0/8`, `[::]`, IPv4-mapped forms); T1 narrowed so a secret method is never
rewritten; the stale stored row and its keys; the fetch-seam limits; the format for an
app's own scheme and no form for any other kind of address; the two-way look-alike test.
It confirmed that a missing or repeated `redirect_uri` never reaches the form today, that
the shown address matches where Allow really sends the browser, that `none` adds no
attack a registered public client lacks, and that T2 answers 400 without a redirect.
