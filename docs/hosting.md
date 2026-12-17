---
name: hosting
description: Where Milton runs (Cloud Run services, the Vercel site), startup and configuration, every HTTP request, static assets and the operation scripts
type: reference
covers:
  - server/src/cloud-run.ts
  - server/src/environment.ts
  - server/src/config.ts
  - server/src/index.ts
  - server/src/cloud-app.ts
  - server/src/http.ts
  - server/src/assets.ts
  - server/src/error-log.ts
  - server/src/auth-admission.ts
  - server/Dockerfile
  - server/vite.config.ts
  - .dockerignore
  - apps/auth/Dockerfile
  - apps/auth/Dockerfile.dockerignore
  - apps/auth/src/cloud-run.ts
  - apps/auth/src/roles.ts
  - server/scripts/**
  - server/deploy/*.json
  - server/deploy/*.yaml
  - server/deploy/monitoring/**
  - packages/forwarded-client/**
  - packages/runtime/**
  - packages/theme/assets.ts
  - server/src/billing.ts
  - server/src/stripe.ts
  - server/src/route.ts
  - server/package.json
---

# Hosting

Release, rollback and cloud resources are procedure, in
[releases](deploy/releases.md) and [cloud](deploy/cloud.md). This file covers the deployment configuration beside it: the service
descriptors (`server/deploy/*.json`), the load balancer routing and HTTP redirect
(`server/deploy/*.yaml`) and the alerts (`server/deploy/monitoring/`). Local setup and environment variables
are in [server/README.md](../server/README.md).

## Services

| Surface                                | Runtime and hosting                                              |
| -------------------------------------- | ---------------------------------------------------------------- |
| `meetmilton.com`, `www.meetmilton.com` | Static Astro, Vercel ([site](site.md))                           |
| `app.meetmilton.com`                   | Hono JSX and Vite theme assets, Cloud Run `milton-app`           |
| `mcp.meetmilton.com`                   | Hono MCP, Cloud Run `milton-mcp`, Google external HTTPS balancer |
| `auth.meetmilton.com`                  | Self-hosted Better Auth (`apps/auth`), Cloud Run `milton-auth`   |
| none (`run.app`, invoker-only)         | Auth's admission calls, Cloud Run `milton-admit`, no balancer    |
| `voice.meetmilton.com`                 | Voice API, Cloud Run `milton-voice`, same balancer               |
| none (`run.app`, invoker-only)         | Voice worker, Cloud Run `milton-voice-worker`, no balancer       |

- Bun installs, builds and tests; Node 26 LTS runs deployed server code, with both
  `server/Dockerfile` and `apps/auth/Dockerfile` pinned to the same Node 26.14.0 runtime
  image digest.
- Neon PostgreSQL is the source of truth ([database](database.md)).
- Sign-in has been the self-hosted auth service since 2026-11-07. It has its own host,
  issuer and runtime role; exact verified issuer and subject map to retained internal
  account IDs. App OIDC sessions and MCP native bindings have separate authority
  ([accounts](accounts.md)).
- The retired Vercel app/MCP project and the migration validation services are
  decommissioned; there is no Vercel backend failover. The spend-alert worker and its
  scheduler were removed. App and MCP canonical URLs are unchanged since the move.
- Runtime rollback uses Cloud Run revision traffic, never older memo or TPS data;
  preserve the current revisions, pinned images and numeric secret versions.

## The image and startup

- One Docker image runs as the app, MCP and admission services, and `MILTON_SERVICE`
  picks `app`, `mcp` or `admit`; any other value fails startup. The image builds with
  Bun, then ships only the bundle and public assets to a non-root Node container.
  Its build context is an allowlist: `.dockerignore` (for auth,
  `apps/auth/Dockerfile.dockerignore`) names each file the build reads and leaves out
  hidden files such as `.env*` and `.dev.vars`, keys, tests, dependencies and build
  output at any depth. The auth service has its own image (`apps/auth/Dockerfile`),
  which ships only `cloud-run.js`, the jobs' `deliver.js` and `maintain.js`, and the
  public assets; the `app.js` its build also writes for the integration fixtures stays
  out.
- The app role serves browser pages and an exact list of public assets; the MCP role
  needs no browser cookie secret. The app reads no voice setting: only `milton-finish`
  calls the voice worker's purge ([deletion](deletion.md#account-deletion)), so a
  `VOICE_WORKER_URL` or `VOICE_PURGE_SECRET` mounted on the app is unread.
- `admit` (`milton-admit`) serves only auth's `POST /internal/auth/admit` and
  `/internal/auth/preserve-eligibility`; everything else is 404, and the app and MCP serve
  no `/internal/` path. It is not behind the load balancer: Cloud Run's invoker check
  admits only auth's service account, whose Google ID token auth sends in
  `X-Serverless-Authorization`, and the admission bearer stays the second check. It
  reads only `AUTH_ISSUER`, `DATABASE_URL`, `AUTH_ADMISSION_SECRET`,
  `MILTON_TRIAL_FINGERPRINT_KEY`, the Stripe settings and the voice worker's
  `VOICE_WORKER_URL` and `VOICE_PURGE_SECRET` (for deletions `milton-finish` advances).
- The same image also carries `voice-api.js` and `voice-worker.js`, the voice services'
  entrypoints, run by command rather than `MILTON_SERVICE` ([voice](voice.md)). They
  listen as the others do, with 60 s and 900 s request timeouts, and refuse startup on a
  missing or malformed `DATABASE_URL`, `VOICE_BUCKET`, `VOICE_TASKS_QUEUE`,
  `VOICE_TASKS_INVOKER`, `VOICE_WORKER_URL` (a `run.app` origin, or loopback outside
  production) or `VOICE_WORKER_SECRET` (32 to 512 characters); the API also needs
  `AUTH_ISSUER` and `VOICE_ORIGIN` (also its token audience), and the worker
  `VOICE_VERTEX_PROJECT` and `VOICE_PURGE_SECRET` (32 to 512 characters, not the worker
  secret); the worker's optional `VOICE_WORKER_SECRET_PREVIOUS` and
  `VOICE_PURGE_SECRET_PREVIOUS`, set only during a rotation ([cloud](deploy/cloud.md)),
  are held to the same rules: no purge secret equals a worker secret. Both reach Google APIs
  with the metadata server's token.
- Startup decrypts a dotenvx payload file (`MILTON_ENCRYPTED_ENV_FILE`, or
  `AUTH_ENCRYPTED_ENV_FILE` on auth) through the shared `@milton/runtime` package with a
  separate platform-held `DOTENV_PRIVATE_KEY`; missing or invalid decryption fails
  closed, and existing platform values take precedence. Without a payload file the
  runtime uses its environment directly.
- Startup fails on bad URLs, a missing or short app client or eligibility secret (admit:
  a missing or short admission or eligibility secret or a bad issuer), a bad support
  email, a bad port, an unknown service name, a missing or malformed `DATABASE_URL`, or
  a port already in use. The `DATABASE_URL` check is syntax only, the one each
  connection makes (`@milton/runtime/database-url`): a `postgres:` or `postgresql:` URL
  with a host, the `milton` database and verified TLS (omitted `sslmode`, `require`
  upgraded to full certificate and hostname verification, or `verify-full`; refusing
  `verify-ca`, weaker modes, duplicate query parameters and `ssl*`/`uselibpqcompat*`
  overrides other than `sslmode` and `sslrootcert`). Startup does not connect, so a wrong
  password, a closed port or a host that does not resolve still starts, and answers 503
  to each request that needs the database.
- Auth startup checks its runtime role before listening; connection failures retry with
  backoff for about 15 seconds, while a role refusal fails at once. App and MCP startup
  do no database work.
- A failed start, on any service, prints one line and exits 1 once the line is written
  (auth first closes its database pool, waiting at most 1 s). A line that cannot be
  written (stderr a full pipe nobody reads) does not hold the exit: it comes after 2 s
  (auth: 3 s). SIGTERM during that wait keeps exit 1:
  `{"event":"unexpected_error","where":"startup","reason":…,"class":…,"code":…}`.
  `reason` names the check that refused: `environment`, `port`, `service`,
  `configuration`, `database_url` or `listen` (auth: `environment`, `configuration`,
  `runtime_role`, `server` or `listen`). `code` is the error's own, when it has a safe
  one: `env_file_unreadable` or `env_decrypt_failed` for the payload (auth: in
  capitals), `configuration`, auth's refusal codes, or a PostgreSQL or system code such
  as `28P01`, `ENOENT` or `EADDRINUSE`. Never a value, message, path, role, host or
  port. Once listening (including during drain after `server.close()`), a server error
  on app, MCP or admit prints the same line with `where: "listener"` and no reason, and
  exits 1; on auth it logs `auth_listener` and serving goes on.
- Plain HTTP is allowed only on loopback outside production.
- Every Cloud Run service listens on `0.0.0.0:$PORT` through `@milton/runtime/cloud-run`
  with HTTP/1 hardening: an HTTP/1 `Server` is required (`http1_runtime_required`), with
  `headersTimeout` 10 s, `keepAliveTimeout` 5 s, `maxHeadersCount` 64, and
  `requestTimeout` 30 s on app, MCP and admit (above the 20 s database statement timeout)
  or 15 s on auth. On `SIGTERM` or `SIGINT`, both services stop accepting requests, close
  their database pools after in-flight requests, and force-exit after 8 seconds, ignoring
  duplicate signals and any signal that arrives while a refusal is flushing stderr.

## Every HTTP request

- The load balancer upgrades HTTP to HTTPS with a 308 redirect that keeps the method.
- A request is refused unless its Host matches that service's canonical host; direct
  `run.app` requests to the app and MCP are refused.
- The app rewrites each URL to its configured origin, because TLS ends upstream. Each
  service rebuilds the request before any other work (on the app and MCP, right after
  the Host check): a target with credentials, which Node's `Request` refuses, or one
  that is not a URL gets an empty 400. TRACE, which it cannot carry either, gets what
  the route answers any method it does not serve.
- An error thrown in a service's front, before its routes answer, is logged as an
  unexpected error and gets that service's 503, never an unlogged 500.
- Bodies over 256 KiB get a 413 before parsing, auth or database work; the Stripe
  webhook keeps its own bound, also 256 KiB. A body that breaks off (the client hung
  up, sent malformed framing or ran out of time, which Node reports as `ECONNRESET`)
  is not logged: Node has already answered with its own 400 or closed the connection.
  Any other failed read is logged as an unexpected error.
- `/mcp` goes to the MCP handler on the MCP service ([mcp](mcp.md)) and returns 404 on
  the app.
- `GET /health` returns ok.
- `/.well-known/oauth-protected-resource` publishes the resource, its auth issuer and the
  `milton:read` and `milton:write` scopes.
- `GET` and `HEAD` `/.well-known/openai-apps-challenge` answer on both hosts with only
  OpenAI's domain-verification token as `text/plain`, so OpenAI's plugin directory can
  verify the MCP host; other methods get 405.
- `GET` and `HEAD` `/.well-known/muse-challenge/<token>`, for Muse's one token only, answer
  on both hosts with only the line `muse-challenge=<token>` as `text/plain`, so Muse's
  connector directory can verify the MCP host; other methods get 405.
- `/mcp/` on the MCP host is a plain 404: the endpoint's one URL is `/mcp`, the
  resource tokens are bound to, and an MCP POST is never redirected to the app host.
- Any other path on the MCP host redirects to the app host with a 308.
- Static files are served from a fixed list of six (the stylesheet, two favicons and
  three fonts), never arbitrary paths. A URL whose `?v=` matches the bytes' build hash
  caches for a year as immutable; any other URL revalidates by ETag; CSS and SVG go out
  brotli or gzip per Accept-Encoding.
- On the app and MCP, errors that escape the routes show browsers a "PC LOAD LETTER"
  page, and everything else gets a JSON 503. The admission service answers them with an
  empty 503.
- Browser pages run in a standalone Hono sub-app (`browserApp` in `server/src/auth.tsx`)
  mounted behind `boundRequest` in `createHttpApp`, with each path registered once
  through `server/src/route.ts`. `route()` checks `c.req.raw.method` directly (so `HEAD`
  and any unserved or prototype method name answer 405 with an exact `Allow` header), and
  `finalizeBrowserResponse` clones response headers (safe on Node 26 immutable redirect
  headers), drains `Set-Cookie` once across `onError` and middleware, and sets
  `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- Error logs hold only the location, class name, code and, when attached or on a startup
  refusal, a fixed non-PII `reason`, never messages or tokens.
  Auth's `auth_request`, `auth_listener` and `auth_token_family_retired`
  ([accounts](accounts.md#the-auth-service)) lines print as one line of plain text, the
  name then the fields as JSON: `auth_request {"class":…,"code":…,"where":…}`.
  `auth_request` also names `where`: for an API call the step that failed
  (`rate_limit`, `userinfo`, `native`, `admission`, `mail_capture`, `mail_queue` or
  `response`); for a page or form, its route pattern (`/security`, `/form/:action`).
  Only Milton's own failures log. The three a client causes while sending a form body
  (a connection reset or cut short, a body over the limit, bytes not UTF-8) log
  nothing; any other failure while reading it does. An API call answers any failure
  reading its body with 400 and no line. Nor do a destination refused as unsafe or a
  session lookup auth refused or has already logged.
- The client address for per-network limits comes from `packages/forwarded-client`: the
  second-to-last `X-Forwarded-For` entry Google's load balancer appends, never the first.
  On the app the one such limit is `GET /login`, 30 sign-in starts a minute per network
  per instance, auth's own authorize limit ([accounts](accounts.md#app-sessions)).

## Operation scripts

All under `server/scripts/`.

- `build.ts` empties `server/public/` and builds the CSS with Vite, versions the public
  assets by content hash, clears top-level `.js` and `.js.map` bundles in `server/dist/`,
  and bundles the Cloud Run, end-to-end check (`e2e.js`, the `milton-e2e-daily` job) and
  finish (`finish.js`, the `milton-finish` job) entries with Bun, minified except
  identifiers, with source maps the image leaves out.
- `dev.ts` serves the app on loopback and rebuilds the CSS on change.
- `migrate.ts` applies writing migrations only as `neondb_owner`; explicit `--app-auth`
  applies the app-only migration 005 after native 004 as an approved app migration
  owner, with no runtime startup migration. It takes the owner connection from
  `MILTON_OWNER_DATABASE_URL` for a release (set but empty is refused), and never from
  an inherited `DATABASE_URL`. Only the writing migrations fall back to
  `server/.dev.vars` when it is unset; `--app-auth` reads only the environment variable.
- `check-mcp.ts` holds the SDK client check `mcp-protocol.test.ts` runs ([mcp](mcp.md)).
- `check-auth-integration.ts` bundles `auth-integration.ts` (and its modular stage files
  under `server/scripts/integration/`) with production minification and linked source maps,
  and executes it under Node 26 (`--enable-source-maps`) and PostgreSQL 19, mocking only
  external boundaries. It forwards `--list` (prints the 51 stage names before Postgres
  bootstrap) and `--filter <substring>` (runs matching stages with their prerequisites,
  exiting 1 on 0 matches), and reports failures with stage name, source-mapped stack trace,
  and redacted/truncated `AssertionError` diagnostics.
- `check-runtime-role.ts` audits selected NOINHERIT app, MCP or voice roles, ownership,
  DDL/TEMP, native and app credential and function boundaries, and the role's own
  statement (20 s, or 30 s for voice) and 10 s lock timeouts ([database](database.md)).
- `probe-forms.ts` confirms a signed-out form post passes CSRF.
- `monitoring.ts` plans production alerts from `server/deploy/monitoring/` and, with
  `--apply`, upserts them; dry run by default.
- `voice-runtime.ts` compares `server/deploy/voice-runtime.json` (the voice services'
  instance, timeout, concurrency, ingress and invoker settings, all of a service's
  traffic on its latest ready revision (a release deploys with `--no-traffic`, so a
  forgotten traffic move shows as drift), that revision being its latest created one
  (the settings read are the latest created revision's, so a new revision that failed
  to start shows as drift too; a status without `latestCreatedRevisionName` is named
  as such), a service whose
  invoker check is disabled (`run.googleapis.com/invoker-iam-disabled`) reading as
  open to `allUsers` whatever its policy binds, the instance bounds
  being those binding the serving revision when both the service and its revision
  template set them (the lowest maximum, the highest minimum capped by it, as Cloud
  Run's min-instances page documents), the `milton-voice`
  queue's dispatch cap and retries, the `milton-voice-reap` job, whose target and
  audience may be any URL the worker's `run.googleapis.com/urls` annotation lists and
  which must send a non-empty `X-Voice-Worker-Secret` header (name in any case; only
  its presence is read), `milton-finish`'s task timeout and retries and its trigger's
  schedule, time zone and state, the bucket's lifecycle rules, which may condition only on age
  and prefix, soft delete retention, object versioning (off: a deleted object would
  stay as a noncurrent version), public access prevention and uniform access, and the
  bucket's IAM policy (`gcloud storage buckets get-iam-policy`): every grant, of any
  role (a bucket role can list every object's name), must be one the file's
  `objectAccess` lists, member, role and condition title and expression alike, and
  each listed must be held; only the bucket's default convenience grants are not
  compared (`roles/storage.legacyBucketOwner` to `projectOwner:` and `projectEditor:`,
  `roles/storage.legacyBucketReader` to `projectViewer:`, of the file's project and
  unconditional), as their access comes from the project) with production through `gcloud … --format=json`,
  read only, printing one line per setting that differs (never the job's secret
  header); exit 1 on
  drift, 2 when gcloud cannot be read. `server/test/voice-runtime.test.ts` checks every
  relation the code relies on against that file (a stage try and what surrounds it
  inside the worker's request timeout, the lease above it, one request per instance,
  the queue leaving an instance free, the reap period against its margin and the
  overdue line) and the comparison on fixture answers. It has not been run against
  production.
- `test-account.ts` (owner only) provisions the fictional end-to-end account
  (`e2e@milton-test.invalid`): its Milton account first, created by the owner, marked
  `test_account`, with no trial row and bound to a pre-chosen native id, so sign-in,
  checkout and the backfill never call Stripe for it; then the native user with a
  verified `.invalid` email and a random password, created last and without queuing any
  mail, so nobody can sign in to an unmarked account; a browser sign-in; and a 365-day
  read-and-save key minted through the app's form. It writes the three values to a new
  mode-0600 env file and refuses an existing email or file and any address outside
  `.invalid`, before any write; after a failure, `--resume` with the same file converges
  on the marked account, verifying it before signing in.
- `finish.ts` is the `milton-finish` job: it finishes the deletions and disconnects that
  stopped part-way, with the admission service's settings
  ([deletion](deletion.md#finishing-what-stalled)).
- `e2e.ts` checks a deployment end to end on the test account only: a browser sign-in
  (following redirects, Continue pages and native's JSON redirects, which native sends
  because Node's fetch always says `Sec-Fetch-Mode: cors`, only to the app and auth
  origins, sending each cookie only under its `Path` and refusing a `__Host-` or
  `__Secure-` cookie a browser would reject) that must show the account and list the key's public id before the key is
  sent anywhere; an MCP connection with that key listing exactly the five tools; then a
  gate before any write (the report's memo count at most 5 and equal to the examples it
  serves, every one this check's own: kind `e2e check`, your words); forgetting those
  leftovers; an empty baseline; a marked fictional final-only memo saved (tier `own`,
  receipt `Kept memo: e2e check.`), read fresh by a new session with its summary and
  quoted final as the only example; a marked edit-mode memo with a first draft saved
  (changes itemized with one found, the same receipt) and its one change found on its
  memo page; both forgotten; and a final read of an empty report with no memos
  ([e2e](deploy/e2e.md)). It prints one JSON line
  per step with no secret or memo text; a key under 30 days from expiry warns; it exits 0
  only when every step passes, and 1 for a refusal, a failed step, a crash or a run past
  240 s.
- `backfill-subscriptions.ts` gives existing accounts their trial rows
  ([billing](billing.md)). It is an owner-selected dry run by default, never gives
  returning deleted identities another trial, and skips test accounts entirely (not
  counted, no Stripe call). Its `--resync` mode, for after a release whose old and new
  revisions overlapped, re-reads every stored customer of a non-test account from Stripe
  through the webhook's read and compare-and-set (no event), with the same dry-run
  default, live-key guard, pacing and counts-only output; a failed read or second
  conflict counts as failed and exits nonzero.
