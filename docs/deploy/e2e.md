---
name: e2e
description: The fictional test account and the twice-daily end-to-end check against production: provisioning, the run, the job, key renewal
type: procedure
covers:
  - server/scripts/e2e.ts
  - server/scripts/e2e-http.ts
  - server/scripts/test-account.ts
  - server/deploy/monitoring/milton-e2e-daily.policy.json
---

# End-to-end check

`e2e@milton-test.invalid` is a fictional account that holds nothing but what the daily
end-to-end check writes and retires. `.invalid` is a reserved top-level domain no mail
system delivers to; the account is created verified, and auth never queues any mail (reset,
verification or other) for a `.invalid` address, answering such a request exactly as any
other, so nothing for it reaches the mail queue or Resend. Usage and metric counts exclude it
(`users.test_account`, [billing](../billing.md#usage)).

Trials stay on, and the account is permanently exempt from them and from billing, so its
access never depends on a trial or a Stripe customer. With billing configured, a trial row
with no status gets a Stripe customer and a 30-day trial at sign-in (`ensureSubscription`),
which would put a fictional customer in live Stripe and lock the account out when that
trial ended without a card. So provisioning creates the Milton account itself, marked and
without a trial row, before the native user exists, and every billing path checks
`test_account` explicitly ([billing](../billing.md#access)): the gate reads it as early
access, sign-in starts nothing, checkout and the portal answer 409, and no path gives it a
row, status, customer or notice.

The account, the check and the job were set up on 2026-11-08 (#57 and the daily check;
[history](../history.md#2026-11-08-test-accounts-drizzle-0009-owner-file-011-pr-57)). The
steps below are what re-creating any of them takes. Each command touches production: the
session running the release runs them with Peter's go.

## The newcomer account

`newcomer@milton-test.invalid` is a second fictional account, provisioned the same way
(`--email`) on 2026-11-13 with Peter's go, for hand-run tests of a newcomer's path with a
real AI (first setup, saves, fresh reads). It is marked and trial-free like the e2e account,
and its file is `~/keys/milton.newcomer.env`. The daily check never uses it: never point
`e2e.ts` or the job at it, and never run a hand test on `e2e@`, whose safety gate stops the
check on any memo it did not write.

`newcomer2@milton-test.invalid` (`~/keys/milton.newcomer2.env`), made the same way on
2026-12-09 with Peter's go, holds that day's run from ChatGPT on the web over OAuth: four
fictional memos from a bike repair shop. A first-setup test needs an account with no memos,
so provision a fresh one for the next run; this one keeps its memos.

## The demo accounts

`sam@milton-test.invalid` is a third fictional account, provisioned the same way (`--email`)
on 2026-11-13 with Peter's go, used only for #33's demo recording ([demo](../demo.md)), so a
take never meets receipts an earlier take left. Receipts outlive Delete all memos, and an
AI that reuses a request id gets a refused save on camera. It is marked and trial-free like
the others, and its file is `~/keys/milton.sam.env`. Never run a hand test on it.
`sam2@milton-test.invalid` (`~/keys/milton.sam2.env`), made the same way on 2026-11-13, holds
the Day 1 retake and the sessions after it; `sam@` keeps the first take and is a spare.
`sam3@milton-test.invalid` (`~/keys/milton.sam3.env`), made the same way on 2026-11-15,
holds an evening pair of takes that was not published: its screens showed PM times and
both days' commits on one date. `sam4@milton-test.invalid` (`~/keys/milton.sam4.env`), made
on 2026-11-17, holds the published clip's two morning takes, so leave it as it is; record
any new take on a fresh account.

## The reviewer account

`openai-review@milton-test.invalid` is a fictional account, provisioned the same way
(`--email`) on 2026-12-09 with Peter's go, for OpenAI's Plugin Directory review. OpenAI
asks for a ready demo sign-in with sample data: its email and password are entered in the
plugin's reviewer-credentials form on OpenAI's platform, and OpenAI's platform holds an
approval on it for its tool scans. It is marked and trial-free like the others, holds five
fictional memos from a small coffee roaster (three emails, two chat messages) saved
through MCP, and its file is `~/keys/milton.openai-review.env`. OpenAI may sign in to it
at any time for later reviews, so keep it, its password and its memos as they are. Never
run the daily check on it; the only hand runs are OpenAI's own test cases (the plugin's
five positive and three negative cases, for the walkthrough video), which must leave the
five memos in place.

## The Muse reviewer accounts

`muse-review@milton-test.invalid` and `muse-review2@milton-test.invalid` are two fictional
accounts, provisioned the same way (`--email`) on 2026-12-10 with Peter's go, for Muse's
connector platform, which asks for at least two test sign-ins without two-step
verification. Their emails and passwords are entered in the submission's Configuration
step on Muse's platform, and Muse holds a token for each from its sign-in test (both
approved Read and write for Muse's client document,
`https://platform.muse.ai/oauth/client-metadata.json`). Both are marked and trial-free
like the others; their files are `~/keys/milton.muse-review.env` and
`~/keys/milton.muse-review2.env`. The first holds five fictional memos from a small plant
nursery (three emails, two chat messages) saved through MCP with its connection key; the
second holds none, for the first-run path. Muse's reviewers may sign in to either at any
time, so keep the accounts, their passwords and the first one's memos as they are, and
never run the daily check or a hand test on them.

## Provision the account

Owner-only, from a checkout of the released commit after `bun install --frozen-lockfile`,
in a shell that keeps no history (zsh: `HISTFILE=/dev/null zsh`), with the owner URLs read
into the environment, never typed on a command line:

```sh
umask 077 && mkdir -p ~/keys
# AUTH_OWNER_DATABASE_URL: milton_auth_delegate assuming milton_auth_owner, as for
#   native migrations (options=-c%20role%3Dmilton_auth_owner).
# MILTON_OWNER_DATABASE_URL: neondb_owner, as for db:migrate.
bun --no-env-file server/scripts/test-account.ts --apply ~/keys/milton.test-account.env
unset AUTH_OWNER_DATABASE_URL MILTON_OWNER_DATABASE_URL
```

Before any write it refuses an existing file, an email native already holds, an address
outside `.invalid`, a wrong owner role on either connection and a database without 0009.
Then, printing one JSON line per step (`step`, `ok`, `ms`; never a password, key, cookie
or URL): it writes `E2E_EMAIL` and a random `E2E_PASSWORD` to the new mode-0600 file;
chooses the native user id and, in one owner transaction, creates the marked Milton
account without a trial row and its identity bound to that id; only then creates the native
user and its password credential in one owner transaction (native's own scrypt hash), the
step that makes sign-in possible, so no one can ever sign in to an account that is not
already marked and trial-free; checks that binding again; signs in over HTTPS exactly as a
browser does (app `/login`, the auth sign-in page and form, the app's code flow) and checks
the app shows this account; mints a read-and-write key expiring in 365 days through the
app's key form; checks as the owner that exactly this account is marked, active, without a
trial row and holds that key; and appends `E2E_CONNECTION_KEY`. Exit 0 only when every
step passed. A failed step's line adds `error`: the step's own code, test-user's refusal
code (`TEST_*` or `OWNER_ROLE_REQUIRED`,
[accounts](../accounts.md#owner-script-refusals)), or `unexpected` for anything else, never
its message.

If any step fails, never sign in by hand. Fix the cause and run the same command with
`--resume` after `--apply` and the same file still last (the script takes its last argument
as the file, so `--resume` after it is refused with the usage): it reads the file's password, refuses a file that
already holds a key, binds or finds the marked, trial-free account (adopting the one marked
account a failed run left without its native user, refusing an unmarked one), creates the
native user only if it is missing, verifies the binding and only then signs in and mints the
key. The rehearsal fails a run before the Milton account's commit and between the two
commits (nobody can sign in afterwards), and after a native commit that succeeded but whose
acknowledgment was lost (the native user exists, bound to the marked account); `--resume`
finishes each. A plain env file, not dotenvx: dotenvx would keep its private key next to
the file in the same 0600 directory and protect nothing more, and `~/keys` already holds
plain owner files.

While the test account exists, keep auth at a release that never queues mail to `.invalid`
addresses (every release at or above auth's floor in [serving](serving.md) does), and never
run the subscription backfill from an old checkout ([stripe](stripe.md#backfill)).

## Run the check

**Snapshot gate.** Each run writes to production (only to the test account, but writes all
the same). Before the first production run, by hand or by the job, confirm a Neon snapshot
taken since 0009 was applied exists and record its name; if none does, take one first.
Later daily runs need no new snapshot.

From a checkout, with no owner or service credential in the environment:

```sh
bun --no-env-file server/scripts/e2e.ts ~/keys/milton.test-account.env
```

It uses only the file's three values and production's public HTTPS endpoints. Steps, each
one JSON line (`step`, `ok`, `ms`, `severity`; never a password, key, cookie or sample
body), each request bounded at 15 s:

1. `secrets`: the email must end `.invalid` and the key be well formed.
2. `sign_in`: app `/login`, the auth sign-in page and form, the code flow; the app must show
   "Signed in as" this email. Its cookie jar keeps cookies as a browser does: each goes
   only to paths under its `Path`, and a `__Secure-` cookie without `Secure`, or a
   `__Host-` cookie without `Secure`, with a `Path` other than `/` or with a `Domain`
   that is not empty, fails the step with `cookie_rejected`, since a browser would refuse
   it and sign the person out. A cookie past its `Max-Age`, or its `Expires` when it has
   no `Max-Age`, is dropped and never sent.
3. `key_owner`, before any MCP request: Connected AIs must show this email and list
   this key's public id, or the run stops with `key_not_on_account` and the key is never
   sent, so another account's key supplied by mistake is never authenticated or marked
   used. It reports `key_days_left` and, under 30, `warning: key_expires_within_30_days` at
   severity `WARNING` without failing.
4. `mcp_connect`: initialize with the key; `tools/list` must list exactly `create_memo`,
   `get_report`, `get_transcript`, `list_transcripts` and `search_transcripts`, so a check
   on this image stops against an MCP still listing `get_cover_sheet`, or one released
   before the transcript tools.
   `safety_gate`, before any write: `get_report`'s `memos`, the account's total memo count,
   must be a non-negative integer and at most five (a missing or malformed count stops the
   run with `memo_count_unreadable`), and must equal both the number of examples the report
   serves and the number of the check's own leftovers among them (kind `e2e check`, tier
   `own`, summary `Milton e2e check, run …`, each memo id once). A memo no report serves
   (untouched, or a final over 128 KiB) still counts, so it stops the run too. Anything
   else stops it with `account_holds_foreign_data`, having written nothing. The count sees
   memos only; that the account holds no legacy cover sheet or notes comes from the owner
   check at each release (below).
5. `forget_leftovers`: forgets marked memos a crashed run left, reporting the count.
6. `baseline`: the report must now be empty, with `memos` 0.
7. `save_memo`: `create_memo` saves a fictional final-only memo marked with this run; it
   must come back as kind `e2e check`, tier `own`, receipt `Kept memo: e2e check.`
8. `fresh_read`: a new MCP session's `get_report` must serve exactly that memo, its
   situation line and its words.
9. `save_drafted`: `create_memo` saves a fictional edit-mode memo marked with this run, a
   first draft and a final differing in one place, so code's diff runs in production. It
   must come back as kind `e2e check`, tier `own`, changes `{state: "itemized", found: 1}`,
   receipt `Kept memo: e2e check.` Edit mode keeps it the person's words, so a crashed
   run's leftover passes the safety gate like the first, and up to five leftovers all
   appear in one report (draft mode would make it steered, and a report serves at most
   three of those).
10. `drafted_changes`: the signed-in browser session opens that memo's page, which must
    list exactly one change, the spot as code cut it, so the stored row is read back.
11. `forget_memo`, `cleanup`: `forget_memos` removes both, with the change; a new
    session must read an empty report with `memos` 0.

Exit 0 only when every step passed; otherwise the last line names the failing step and a
fixed error code, and the exit is 1.

**Footprint per run**, measured on the rehearsal (`auth-integration.ts` asserts it). No memo
stays: the run saves two and forgets them. Rows that stay as long as the account: 3
`save_requests` receipts (two saves, forget), about 6 small rows a day; one `memo_kinds` row
on the first run only; no served report, cover sheet, note, citation or change. The 3
`served_reports` rows each run before this release added stay, with the earlier receipts.
A crashed run's leftover forget adds one more receipt. Pruned: 7 `usage_calls` rows
(deleted after 90 days; four report reads, three saves); the memo page read is not a tool
call. Short-lived auth rows: one native session
(7 days), one app session (1 hour), one admission correlation (1 day), the app's code-flow
token and binding rows, all removed by expiry, later sign-ins and the maintenance job; at most about eight native sessions are live at once,
under the 64-per-user cap. The key's `last_used_at` is updated. Nothing is mailed and
nothing calls Stripe.

## Across a release

A check on one image can fail against the other image's MCP, and a run already past its
gate when the MCP changes can fail after writing (its marked memo is then the next run's
leftover). So a release that changes what MCP lists or answers, and its rollback, keep the
job out of the switch ([releases](releases.md) gives the order): no active or pending
execution and no manual start while services change, the whole switch finishing before the
next scheduled run, and the job's image moved only after the matching services serve and
older requests have drained, followed by one manual execution. The integration suite
checks a run against an older MCP's listing (with `get_cover_sheet`) or a report without
`memos`, confirming it refuses before writing.

For the release that retires `get_cover_sheet` (memos and tweaks only), the operator also
checks the account as the owner, read-only, before the release:

1. Resolve the account: the native user by email `e2e@milton-test.invalid`, then the
   configured issuer and subject through identities to `public.users.id` (`public.users`
   has no email column). Exactly one active, marked test account with the file's key
   binding; anything else stops the release.
2. It holds no row in `cover_sheets`, `tweaks` or `tweak_citations`. Check again after the
   old app and MCP have drained and before the first run on the new image. Unexpected data
   stops the release; it doesn't authorize cleanup.
3. Record its `served_reports` and `save_requests` counts as the baseline. They are kept,
   legacy values inside them included. After the first new run, `served_reports` is
   unchanged and `save_requests` has grown by that run's receipts (3, plus one per leftover
   forgotten), and no cover sheet, note or citation exists.

## The job: `milton-e2e-daily`

The same pattern as `milton-auth-mail` and `milton-auth-maint` (explicit `gcloud` commands,
a pinned image digest, numeric secret versions, a scheduler job created paused), sharing
nothing with them but the scheduler's invoker. Project `milton-510506`, region `us-east4`.

- **Image.** The runtime image (`server/Dockerfile`) carries `server/dist/e2e.js`, the check
  bundled for Node with the MCP SDK and no database driver. It runs the same image as app
  and MCP, and moves after them at every release and rollback ([releases](releases.md);
  [across a release](#across-a-release)).
- **Exit.** 0 only when every step passed; 1 for a refused gate, a failed step, a crash or a
  run past 240 s; one task, `--max-retries=0` and a 300 s task timeout, so one failure is
  one failed execution. Each stdout line is JSON with `severity`, which Cloud Logging reads
  as the entry's severity: the failing step's line is `ERROR`, an expiring key `WARNING`.
- **Identity.** Its own service account, `milton-e2e@`, with `secretAccessor` on its own
  secret only: no database URL, no other secret, no project role. The check uses only the
  public HTTPS endpoints.
- **Schedule.** Twice a day at 02:07 and 14:07 UTC (`7 2,14 * * *`; daily at 14:07 until
  2026-11-09, Peter's go): off the maintenance job's quarter-hour starts (`*/15`). Twelve
  hours apart, so the 13-hour missed-run alert fits the API's one-day absence limit.
- **Alerts:** at least one failed execution of `milton-e2e-daily` in 24 hours, or no
  execution for 13 hours ([alerts](alerts.md)).
- **Cost.** About a minute of one vCPU per run, inside Cloud Run's free tier; the writes
  above.

To re-create it, first the identity and the secret from the provisioned file, which is never
printed (`--data-file` reads it):

```sh
P=--project=milton-510506
SA=milton-e2e@milton-510506.iam.gserviceaccount.com
gcloud iam service-accounts create milton-e2e $P --display-name='Milton daily e2e check'
# Match the replication of the existing secrets (gcloud secrets describe milton-auth-owner-url).
gcloud secrets create milton-e2e-account $P --replication-policy=automatic
gcloud secrets versions add milton-e2e-account $P --data-file="$HOME/keys/milton.test-account.env"
# Expect version 1.
gcloud secrets versions list milton-e2e-account $P --format='value(name,state)'
gcloud secrets add-iam-policy-binding milton-e2e-account $P \
  --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
```

The job (`gcloud run jobs create` does not execute it; do not add `--execute-now`), on the
image app and MCP serve:

```sh
gcloud run jobs create milton-e2e-daily \
  --project=milton-510506 --region=us-east4 \
  --image=us-east4-docker.pkg.dev/milton-510506/milton/runtime@sha256:<STEP_4_DIGEST> \
  --service-account=milton-e2e@milton-510506.iam.gserviceaccount.com \
  --command=node \
  --args=server/dist/e2e.js,/run/milton-e2e/account.env \
  --set-secrets=/run/milton-e2e/account.env=milton-e2e-account:1 \
  --tasks=1 --parallelism=1 --max-retries=0 --task-timeout=300s \
  --cpu=1 --memory=512Mi \
  --labels=app=milton,component=e2e
gcloud run jobs add-iam-policy-binding milton-e2e-daily \
  --project=milton-510506 --region=us-east4 \
  --member=serviceAccount:milton-auth-cron@milton-510506.iam.gserviceaccount.com \
  --role=roles/run.invoker
gcloud run jobs execute milton-e2e-daily --project=milton-510506 --region=us-east4 --wait
```

The first execution must succeed, its last log line `{"step":"done","ok":true,…}`. Then the
trigger, created with a schedule that cannot fire soon, paused, then given its real schedule
while paused (`gcloud scheduler jobs create http` has no `--paused` flag):

```sh
gcloud scheduler jobs create http milton-e2e-daily \
  --project=milton-510506 --location=us-east4 \
  --schedule='0 0 1 1 *' --time-zone=Etc/UTC \
  --uri=https://run.googleapis.com/v2/projects/milton-510506/locations/us-east4/jobs/milton-e2e-daily:run \
  --http-method=POST \
  --oauth-service-account-email=milton-auth-cron@milton-510506.iam.gserviceaccount.com \
  --max-retry-attempts=0 --attempt-deadline=30s \
  --description='Milton daily end-to-end check on the fictional test account'
gcloud scheduler jobs pause milton-e2e-daily --project=milton-510506 --location=us-east4
gcloud scheduler jobs update http milton-e2e-daily --project=milton-510506 --location=us-east4 --schedule='7 2,14 * * *'
gcloud scheduler jobs describe milton-e2e-daily --project=milton-510506 --location=us-east4 \
  --format='value(state,schedule,httpTarget.uri)'
# required: PAUSED  7 2,14 * * *  …/jobs/milton-e2e-daily:run   (the URL must end in :run)
gcloud scheduler jobs resume milton-e2e-daily --project=milton-510506 --location=us-east4
```

Apply its alert only after a passing run, so its failure condition does not email a stale
failure ([alerts](alerts.md)). To stop the check for a while (for example while code that
cannot pass it serves), pause the trigger with the `pause` command above and `resume` it
afterwards.

## Renew the key

Renew the key before it expires (the check warns from 30 days out): sign in to the app as
the test account with the file's password, create a new 365-day read-and-write key and
replace `E2E_CONNECTION_KEY`. A renewed key is a new secret version:
`gcloud secrets versions add` from the updated file, then
`gcloud run jobs update milton-e2e-daily --set-secrets=/run/milton-e2e/account.env=milton-e2e-account:<n>`
(region and project as above), then one manual run passing
(`gcloud run jobs execute milton-e2e-daily --project=milton-510506 --region=us-east4 --wait`),
and only then revoke the old key and disable the old version. The job reads the old version
until it is updated, so a key revoked earlier fails any scheduled run in between.
