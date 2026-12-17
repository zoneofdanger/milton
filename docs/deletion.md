---
name: deletion
description: What the person controls and how long Milton keeps it: forgetting, Delete all memos, disconnecting an AI, account deletion and the deletion inventory
type: behaviour
covers:
  - server/src/auth-lifecycle.ts
  - server/scripts/finish.ts
  - docs/deletion-inventory.txt
  - server/src/store/save.ts
  - server/src/store/tps.ts
  - server/src/mcp-tools.ts
  - server/src/auth-account.tsx
  - server/src/billing.ts
  - server/src/stripe.ts
  - server/src/store/billing.ts
  - server/src/store/schema.ts
  - apps/auth/src/**
  - apps/auth/migrations/008-deletion-links.up.sql
  - apps/auth/scripts/prune-usage.ts
  - server/test/deletion-inventory.test.ts
  - apps/auth/migrations/003-mechanism.up.sql
---

# Deletion

## Retention

- Memos are kept until forgotten, deleted with "Delete all memos", or removed with the
  account. There is no timer. When the person's AI replaces a final with their newer
  version, the earlier final and its tweaks are deleted at once and the new one takes
  its place ([below](#forgetting-and-delete-all)); the privacy page says so (Peter,
  2026-11-17).
- The retired writing tables and columns were dropped in `0018`
  ([memos](memos.md#legacy-data)); historical save receipts remain until account
  deletion.
- Usage rows are pruned on the schedule in [billing](billing.md#usage).
- Voice audio follows each recording's retention (`keep`, `30d` or `delete_after_stt`).
  Audio of a recording that failed goes 7 days after the failure, the window to Retry
  (under `30d`, not before 30 days past finalize either); audio paused over quota goes after 60 days, and the
  recording then ends failed ([voice](voice.md#the-worker)). A long call's window
  transcripts, kept in storage so a retry does not pay again, go when its transcript is
  stored, with the recording or account, or after one day at most. Once a deletion is
  complete no voice object of it exists or can appear: every write into voice storage (a
  stage's window or kept transcript, a finalize's copy into `audio/`) starts only after
  checking its recording and account are still live and ends within a bound of that
  check, and the deletion confirms the storage gone only from a sweep begun after any
  such write could land. For an account, the pre-erase marks it deleting and, when
  anything could have been in flight, waits until `ACCOUNT_SETTLE_SECONDS` have passed
  since that marking (the longest such write plus a margin) before it sweeps or deletes
  anything, and the post-erase sweeps once more after the erase; for a
  recording, the reaper's clear begins `RECORDING_SETTLE_SECONDS` after it was deleted
  (both in `server/src/voice/store.ts`; [voice](voice.md#deletion)).

## Forgetting and Delete all

- Forgetting a memo (on the TPS page, or `forget_memos` from the AI) deletes it, its
  stored changes (its tweaks) and its request, so its example, the changes a report
  quoted under it and its scoreboard numbers go too. Its
  kind stays until Delete all memos or account deletion, but once no memo has it, no
  report lists its label ([reports](reports.md#text)). A report read before then, or
  already running, is not recalled ([reports](reports.md#reads)).
- `forget_memos` takes 1 to 100 ids; when none is the account's, it is refused with
  `invalid_memo`. The result lists the ids forgotten.
- A replaced final is deleted at once, as a forget deletes it, with its stored changes
  and request; nothing of it is kept. The new final takes its id
  ([saves](saves.md#replacing-a-final)). Any of the account's AIs can replace any memo,
  with or without a stored first draft, so no outdated copy is kept. A report
  read before then is not recalled.
- Removing a memo's request on the TPS page clears it; the memo stays.
- "Delete all memos" removes every memo (with its changes and request) and every kind.

## Disconnecting an AI

- Disconnect ends every approval the account holds for that AI client, on every machine
  (an AI can hold up to 10, [accounts](accounts.md#the-auth-service)), and the Connected
  AIs page offers one Disconnect per client.
- Starting a disconnect is one transaction: it locks the account, records a lifecycle
  UUID with the original account, subject, incarnation, client and requester
  association, commits native original-binding refusal, and moves the row to `refused`.
  A start that fails leaves nothing behind and answers 503; the AI stays listed and the
  person can simply disconnect it again. Retries never select current or recreated
  targets.
- Bounded cleanup follows the refusal; a failed or unfinished step answers 503 with a
  retry page re-posting the same operation, as deletion does, and the
  [finish job](#finishing-what-stalled) continues it if nobody retries. Reconnecting
  creates a new binding and never revives an old token.

## Account deletion

- Destructive deletion requires authoritative native freshness, exact typed
  confirmation and retention of the current guarded verified-identity fingerprints.
  `GET /account/delete` checks native freshness up front (after checking for an
  incomplete retry, failing closed with 503 on outage): when the sign-in is stale it
  keeps the deletion disclosures and replaces the confirmation form with a "Sign in
  again" link (`/login?fresh=1&next=/account/delete`), while `POST /account/delete`
  still enforces freshness authoritatively.
- Starting a deletion is one transaction: it locks the account, saves the current
  verified-identity fingerprints, records the operation, commits native refusal and
  moves the row to `refused`, so a start that fails leaves nothing behind (no row, no
  refusal, a working session) and the person can start again. When the identity already
  has a deletion recorded, it refuses before native refusal. The account lock comes
  before native refusal's user lock, and no path takes the two in the other order.
- Then come Stripe cancellation, writing erasure (which records no identity of its own)
  and finally bounded native cleanup, each committed on its own and safe to repeat. An
  unknown inventory or cascade shape leaves a retryable incomplete operation, and an
  incomplete operation is never presented as deleted.
- Writing and original-incarnation app credentials are never erased before Stripe
  cancellation succeeds. Without billing configured, deleting an account with a stored
  Stripe customer stops at the Stripe step and stays retryable.
- Account erasure removes memos (with their requests and changes), kinds, save
  receipts, the Keep memos switch and usage rows, through cascades from `users`, and
  every voice row (recordings, transcripts, speakers, people, summaries, search chunks,
  jobs, usage, reservations, stored provider keys and the voice settings), each table
  through `user_id` composite foreign keys ([voice](voice.md)). The voice storage purge
  that pairs with it is tracked in `milton_app.voice_purge` (owner file 019), beside the
  lifecycle operation, whose five progress states are unchanged.
- The voice storage purge runs when the database shows voice could hold the account's
  storage (a `voice_accounts` row, which every voice write follows, or a purge already
  begun); an account that never used voice is deleted without it, within the person's
  request. For one that needs it, the person's request ends Stripe and stops there,
  answering 202; only `milton-finish` calls the worker
  ([below](#finishing-what-stalled)). Voice stops at that confirmation: from then no
  stage takes a lease and every voice request is refused, before the job runs. A
  required purge that is not configured on the job (`VOICE_WORKER_URL`,
  `VOICE_PURGE_SECRET`) fails the deletion closed, erasing
  nothing. The job first asks the worker to pre-erase (mark the account's voice
  `deleting`, end every upload session, wait until no write in flight before the marking
  can still land, `ACCOUNT_SETTLE_SECONDS` after it and at once when nothing was in
  flight, then delete its stored audio and voice rows), and the erase, after locking
  the account row, refuses to run until that is on record; after the erase, a
  post-erase sweep must report nothing left before native cleanup. Each call names the
  deletion, which the worker checks before acting. A call works until it is done or its
  budget is spent and then answers not finished; the job calls again in the same run
  while its deadline allows a whole call, else in its next run
  ([voice](voice.md#deletion)). Not finished leaves the deletion incomplete but not
  failed, and logs no error. A purge that fails (no answer, a 5xx, an answer it cannot
  read) leaves the operation incomplete and retryable, logged as unexpected. Each step
  is called until it finishes, and is then recorded done once per operation and never
  called again for it.
- So a voice account's deletion completes in the first `milton-finish` run that takes
  it, 10 to 25 minutes after the person confirmed, unless that run cannot finish it
  (storage larger than its calls delete, more than 16 operations waiting, a failure);
  each later run, 15 minutes on, continues it.
- No sign-in recreates a deleted account: once the deletion is past `pending`,
  admission makes no account for that identity, even for a sign-in native read before
  the refusal ([accounts](accounts.md#admission)).
- A save's receipt outlives forgetting, so it holds only the changes' state and count,
  never a change's text or a request ([saves](saves.md#receipts)).
- Native refusal and the progress billing reads commit in the start's one transaction. Once they do,
  nothing links a Stripe customer to the account (the link reads the deletion while
  holding the billing row). A customer Stripe made for a refused link is deleted at
  Stripe straight away, best effort (a failure is only logged), unless the row already
  holds it under the same idempotency key, when it is the deletion's to end.
- Stripe cancellation reads the customer holding that same row, so it waits for an
  enrolment in flight, and the erase ends any customer still linked, holding the row,
  before erasing, so an account is never erased with a live customer.
- Checkout reads the deletion again once its session is open, a finished deletion and an
  erased account included, and expires it (best effort) with a 409. A deletion that
  begins after that read still deletes the customer; whether Stripe then refuses to
  complete the open session is not verified at Stripe.
- Native cleanup deletes the account's sign-in grant bindings in the same step as the
  native user, after its codes, tokens, consents, sessions and sign-in methods (at most
  256 rows, the per-user cap `bind_flow` enforces), so no partial run leaves a user or
  credential without its binding. Every code, token, session or consent that named a
  missing binding is refused (each gate looks the binding up strictly), and the deletion
  record keeps `bind_flow` from making a new one.

## Finishing what stalled

A deletion or disconnect is found again only through the session that started it, whose
cookie lasts at most an hour, and once a deletion is past `pending` its identity cannot sign
in. So the Cloud Run job `milton-finish` (`server/scripts/finish.ts`, every 15 minutes,
[cloud](deploy/cloud.md#finish-job-milton-finish)) finishes what a person left
(spec: [deletion finishes](research/deletion-finishes-spec-2026-12-09.md)):

- Each run reads this issuer's operations, deletions and disconnects alike, at `refused`,
  `stripe-ended` or `writing-erased` that began more than 10 minutes ago (clear of a
  request still at work), at most 16, and advances each with the same step code a
  person's retry runs, starting none after `BUDGET_MS` and no voice purge call that
  could end after `RUN_DEADLINE_MS`, inside its task timeout (`TASK_TIMEOUT_MS`, all in
  `server/scripts/finish.ts`). It is the voice purge's only caller: a deletion that
  needs the purge goes past Stripe's step only here, so the person's request leaves it
  at `stripe-ended`, which this selects. It selects by progress, never by
  account, and every step stays pinned to the row's own identity and incarnation.
- Runs take turns. The operations are ordered oldest first, and each quarter-hour's run
  starts 16 further along, wrapping round. So when more than 16 wait, each gets a run
  however many ahead of it keep failing; with 16 or fewer, every run tries them all.
  `oldest_minutes` is the age of the oldest one waiting, whichever the run took.
- A person's retry and the job cannot both act on one step: the Stripe and erase steps
  lock the operation's row and recheck its progress, and native cleanup serialises in
  `milton_guard.cleanup_operation`, so Stripe's customer is deleted once.
- An operation counts as finished only when it then reads `complete`; one call cleans a
  bounded number of native rows, and the next run continues the rest. One left
  incomplete without a failure (native rows left, or a voice purge not finished) counts
  in neither `finished` nor `failed` and logs nothing. If it stays so, as a purge that
  never finishes would, `lifecycle_stalled` pages once it began 24 hours ago, the same
  signal as any other stalled deletion.
- It runs as the admission service's identity with its payload (the app's database login
  and Stripe's key), which already hold every grant the steps use.
- It logs one line per run, with no identity in it:
  `{"message":"lifecycle_finish","found":n,"finished":n,"failed":n,"oldest_minutes":m}`
  (`failed` counts steps that threw, each also logged by class and code), and after the
  run, when any operation that began more than 24 hours ago is still incomplete,
  `{"severity":"ERROR","message":"lifecycle_stalled","count":n}`, which pages
  ([alerts](deploy/alerts.md)). It exits 0 when single operations fail (a Stripe outage
  fails them for a while) and 1 when it cannot start or cannot read the operations.
- The retry pages, after a step failed (503), say the person can leave: "Retry to
  finish, or close this page: Milton keeps retrying on its own until it is done." A
  deletion that failed nothing but is left to this job (its voice purge, or native rows
  left after the request's calls) answers 202 with no Retry button: "Account deletion
  has started. Access has been stopped. Milton finishes it on its own within about half
  an hour; you need do nothing more." A row still at `pending`, written before
  starting became one transaction (2026-12-09), keeps the old wording, since the job does
  not continue it; the code that advances one stays.

## AI registrations

- Consenting to an anonymous AI registration writes a durable link from the account to
  it (`milton_guard.client_link`, native 008); disconnects, token and consent purges and
  binding expiry leave it, and the native user cannot be deleted while it exists.
- Deletion takes each link under the registration's lock: a registration no other
  account is linked to is deleted with its dependents, and one that is keeps working for
  them with its name and contacts cleared.
- Either way the SHA-256 of its client ID goes into `milton_guard.cleared_client` (no
  foreign key, kept indefinitely), and a trigger empties name and contacts on any later
  insert or update under that client ID, so neither a metadata-document refresh nor a
  rediscovered registration brings them back.
- Neither Milton nor its pages show a client name (consent shows the client ID,
  Connected AIs its host), so a cleared one changes no page.
- Native 008 backfilled links from existing consents, consented bindings and native's
  disconnect records, each matched to the user's recorded identity incarnation; a record
  for another incarnation counts as a deleted original identity's. It applied the same
  rule to registrations a deleted identity's remaining binding or disconnect record
  names, then dropped deleted identities' unreferenced bindings. It first locks every
  runtime table it writes in one statement that never waits (55P03 if any is in use; run
  it again), so no service transaction or cleanup can deadlock with it; it can still
  wait on another owner session (the ledger, owner DDL), which the runbook rules out.
- Kept indefinitely: registrations no account ever authorized, and ones whose only
  authorization before 008 left no consent, binding or disconnect record (revoked by the
  AI or left to expire, then pruned). `public.assistant_disconnects` had no writer since
  native auth and was dropped in `0018`, so it named no native registration.

## What outlives an account

- Disconnects and identity hashes have no foreign key to users, so they outlive the
  account. Trial-eligibility fingerprints are retained after deletion
  ([accounts](accounts.md)).
- `docs/deletion-inventory.txt` classifies every text-bearing column the three migration
  tracks create as deleted by account deletion, hidden (kept, never served), retained
  (tied to no account, so deletion cannot remove it, such as anonymous client
  registrations) or not personal, with a reason. `server/test/deletion-inventory.test.ts`
  applies all three tracks (ordered by the shared 8-phase bootstrap manifest in
  `server/test/fresh-schema.ts`, [database](database.md#migrations)) to an empty PGlite
  and fails on any text, character, JSON, bytea, tsvector, XML or enum column (or array,
  domain or composite holding one), in a table or materialized view, missing from it.
