---
name: deletion-finishes-spec-2026-12-09
description: The spec Peter approved on 2026-12-09: a scheduled job finishes a stalled deletion or disconnect, and starting one is one transaction; frozen
type: research
---

# Spec: an account deletion that stalls finishes without the person

Approved by Peter on 2026-12-09 ("Go all"); frozen. Drafted the same day and revised after
review (verdict at the end). Changes
to `server/` (one server release), one new scheduled Cloud Run job, one log metric and one
alert policy. No migration, no new grant, no new secret, no new service account.

## Why

The pre-launch audit of 2026-12-09 found that a deletion which stops part-way can never
finish. Read in the code, not reproduced:

1. A deletion is one row in `milton_app.lifecycle` that moves through `pending`,
   `refused`, `stripe-ended`, `writing-erased` and `complete`
   (`server/src/auth-lifecycle.ts`, `advanceOperation`). Each step commits on its own and
   is safe to repeat.
2. The only way to find the row again is `requester_hash`, the SHA-256 of the app session
   cookie that started it (`findOperation`). That cookie lasts at most one hour.
3. Once the row is past `pending`, the identity cannot sign in again. The sign-in service
   refuses it in SQL (`session_capacity`, `bind_flow`, `admission_identity`); admission's
   410 covers only a sign-in that raced the start of the deletion.

So if a step fails (Stripe is down, the database blips) and the person does not retry
within the hour, the account is stuck: access is stopped, the writing is still stored, and
a paying person's subscription is still live and billing. Nothing retries it and nothing
tells Peter. The privacy page says deletion ends the subscription and removes the writing.

A second case, found while reading: a row left at `pending` blocks every later deletion.
Starting a deletion inserts the `pending` row in one transaction, and a second transaction
then stops access and moves it to `refused`. If the second one fails and the cookie
expires, the person can still sign in, but a new attempt hits the unique index
`one_account_deletion` (one deletion per identity), inserts nothing, and is refused as
invalid, because the old row belongs to a dead cookie.

Assistant disconnects use the same table. They skip the Stripe and erase steps: a
disconnect past `pending` already has that AI's access stopped and leaves only its token,
consent and verification rows uncleaned. A disconnect stuck at `pending` has stopped
nothing.

## Prior art

- The usual shape for a multi-step change that calls an outside service is a durable
  record of progress plus a background worker that retries until done (the saga or
  outbox pattern). Milton already has the durable record and repeatable steps; it lacks
  the worker.
- Milton already runs scheduled Cloud Run jobs this way: `milton-auth-mail`,
  `milton-auth-maint` and `milton-e2e-daily`, each a pinned image, a Cloud Scheduler
  trigger and page conditions for failed and missing runs ([alerts](../deploy/alerts.md)).
- GDPR Article 12(3) gives one month to act on an erasure request; California's CCPA
  gives 45 days. A retry every 15 minutes and a page after 24 hours sit far inside both.

## Part 1: a job finishes what stalled

- A new entry, bundled into the runtime image beside `e2e.js`, runs as the Cloud Run job
  `milton-finish` every 15 minutes.
- Each run selects this issuer's operations (deletions and disconnects) whose progress is
  `refused`, `stripe-ended` or `writing-erased` and that began more than 10 minutes ago,
  oldest first, at most 16, and calls the existing `advanceOperation` on each. It stops
  starting new ones after 240 seconds.
- The 10 minutes keep it away from a request still in flight. A person's own retry and
  the job cannot both act: the Stripe and erase steps lock the operation's row and
  recheck its progress, and the final cleanup serialises inside
  `milton_guard.cleanup_operation`.
- An operation counts as finished only when its progress reads `complete` afterwards.
  `advanceOperation` cleans at most 64 token rows per call and returns without error when
  more remain; the next run continues.
- It runs as the admission service's identity with the admission service's payload
  (`milton-admit@`, `milton-admit-env`, `milton-admit-key`): that payload already holds
  the app's database login and the Stripe key, and that login already holds every grant
  the steps use. No new secret, service account, grant or HTTP route. In code,
  `advanceOperation` is exported and it and `endStripeCustomer` take the narrower
  settings they actually read (the store and Stripe's API key), so the admission
  settings fit.
- It prints one JSON line per run with no identity in it:
  `{"message":"lifecycle_finish","found":n,"finished":n,"failed":n,"oldest_minutes":m}`.
  A run exits 0 even when some operations fail, since a Stripe outage is expected to fail
  for a while. It exits 1 when it cannot start or cannot read the list.
- After the pass, when any operation older than 24 hours is still not complete, it also
  prints `{"severity":"ERROR","message":"lifecycle_stalled","count":n}`. One that the
  pass just finished does not count.
- Job settings match `milton-e2e-daily`: one task, no retries, a 300-second task timeout,
  invoked by `milton-auth-cron@`. It closes its database pools on exit.

## Part 2: starting a deletion or disconnect is one transaction

Today the row is inserted at `pending`, and a second transaction stops access and moves
it to `refused`. Both are writes to the same database with no outside call between them.
They become one transaction: lock the account, save the trial-eligibility fingerprints,
insert the row, call `milton_guard.begin_operation`, and commit the row at `refused`.

- If anything fails, nothing is left behind, so the person can simply start again.
- If it commits, the row is already one the job finishes.
- No new `pending` row can exist, so there is nothing to adopt and no new grant is
  needed. (The app's login may update only `progress` on this table; an earlier draft's
  plan to re-key the row to a new session would have needed a migration.)
- When the insert finds another deletion already recorded for that identity, it refuses
  before calling `begin_operation`, as it does today.
- The code that advances a `pending` row stays, for any row written before this release.
  The release reads how many `pending` rows production holds; the expected answer is
  zero. Any found are named to Peter rather than changed.

## Part 3: the retry page says it

The page after a failed step now says the person can leave:

> Account deletion is incomplete. Access has been stopped. Retry to finish, or close this
> page: Milton keeps retrying on its own until it is done.

The disconnect retry line gets the same second sentence, on the result page and on
Connected AIs. Both sentences show only for an operation past `pending`; a row from
before this release still at `pending` keeps today's wording, since nothing retries it.
"If retry does not finish, contact support" stays.

## Part 4: Peter is told

- A log metric `milton-finish-stalled` counting `lifecycle_stalled` lines (Milton's page
  policies read log metrics, not log matches).
- A new page policy `milton-finish`, in `server/deploy/monitoring/`:
  - one or more `lifecycle_stalled` lines in an hour (a deletion older than 24 hours);
  - two or more failed executions in 45 minutes;
  - no execution for 45 minutes.
- `milton-finish` joins the two jobs the release gate already watches for a failed
  execution, since every server release now moves this job's image.

Three conditions, free until no sooner than 2027-09-01, then about $1.05 a month.

## Options not taken

- **Finish it when the person next signs in.** No new job, but a person who never returns
  keeps being billed, which is the worst outcome here.
- **A longer-lived cookie for the retry page.** A few lines, but still tied to one
  browser, and still nothing happens if they do not come back.
- **An alert and an owner-run script.** Peter finishes each one by hand. Fewer moving
  parts, but it puts a privacy promise behind a person being awake.
- **A route on `milton-admit` called by auth's maintenance job.** Reuses a schedule, but
  needs an invoker grant for another service account, the admission bearer in another
  payload and a new HTTP surface on the service that guards sign-in.
- **A timer inside a running service.** Cloud Run gives a service no CPU between
  requests, so it would not run reliably.
- **A new session adopts its identity's `pending` row** (this spec's first draft). Needs
  a migration to let the app re-key the row, and leaves a stale start time that would
  trip the job's 10-minute and 24-hour clocks. Part 2 removes the state instead.

## Risks

- **One transaction now holds the app's account lock and the sign-in service's user lock
  together.** Read today, no other path holds them in the opposite order (sign-in reads
  its identity, releases, then calls admission). The builder confirms this and tests a
  sign-in racing a deletion's start. The worst case is a 10-second lock timeout and a
  clean refusal, with nothing written.
- **The job acts on accounts with no person present.** It only continues operations a
  person started with a fresh sign-in and that already stopped their access. It selects
  by progress, never by account, and every step is pinned to the row's own identity and
  incarnation.
- **A page for something Peter cannot fix** (Stripe down for a day). Accepted: a deletion
  a day late is worth knowing about.

## Tests and evidence

- Unit: the selection takes only this issuer's past-`pending` rows older than 10 minutes,
  oldest first, at most 16; `server/test/monitoring.test.ts` lists the new policy and
  tests the metric's filter.
- Integration (the server suite, real Postgres, the app's real database role, Stripe
  mocked at the boundary):
  - a deletion whose Stripe step fails, then the cookie is thrown away: one job run with
    Stripe working ends the customer, erases the account and reaches `complete`;
  - with Stripe still failing the row stays, `failed` counts it and the run exits 0;
  - a 25-hour-old row still incomplete after the pass prints `lifecycle_stalled`; one the
    pass finishes does not;
  - a start that fails inside `begin_operation` leaves no row, and the same person's next
    attempt, from a new session, succeeds;
  - a stalled disconnect finished by the job after the person reconnected the same AI:
    the new connection survives;
  - a person's retry and a job run racing on one deletion: Stripe's customer is deleted
    once and both sides end cleanly.
- The image check passes with the new entry (`.dockerignore`, both `COPY` stages in
  `server/Dockerfile`, `server/scripts/build.ts`).
- After release: the job's first runs succeed with `found: 0`. No real deletion is staged
  in production.

## Delivery

One PR, then one server release with Peter's word. The release:

1. reads the count of `pending` rows in production (read-only);
2. creates the job and its trigger (created paused, then resumed, as `milton-e2e-daily`
   was) and runs the job once by hand, which must exit 0;
3. only then applies the metric and alert policy (`monitoring.ts --apply`), because a
   missed-run condition needs one data point first.

From then on every server release moves this job's image with the services; rolling a
release back moves it back. Docs: deletion, hosting, deploy/cloud (the admission payload
now has a second user), deploy/alerts, deploy/releases, tps-page, and at release
deploy/serving and history.

## Not in scope

- Changing the order of deletion's steps or what it erases.
- Refunds, or telling the person by email that deletion finished.

## Review

Gemini 4 Carbon (high), read-only, 2026-12-09: **PASS WITH FIXES**. Its quotes were
checked against the code and held. All five fixes are folded in above:

1. The first draft's Part 2 (adopting a `pending` row) would have failed in production
   with a permission error, because the app's login may update only `progress`. Its
   suggested replacement, one transaction and no `pending` state, is now Part 2.
2. The disconnect retry line must not promise a retry for a `pending` row.
3. Settings types, the issuer filter, and counting an operation finished only when it
   reads `complete`.
4. The log metric file, `severity` inside the log line, counting stalls after the pass,
   the monitoring test, and running the job once before applying the alert.
5. The image allowlist, job settings, exit codes, docs list and the extra integration
   tests.

**Changed in the build, after approval.** The independent review of the build (Codex
GPT-6 Astra, #278) found that "oldest first, at most 16" lets 16 operations that always
fail keep every later one from ever getting a run. The job as built takes turns instead:
still oldest first and 16 a run, but each run starts 16 further along and wraps round
([deletion](../deletion.md#finishing-what-stalled)). Part 1 above is left as approved.

Two statements in "Why" were also made exact: what refuses sign-in, and what a stalled
disconnect leaves behind.
