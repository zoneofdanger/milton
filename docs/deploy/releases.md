---
name: releases
description: How a Milton release is built, deployed, verified, gated and rolled back on Cloud Run, and how Turnstile is switched on
type: procedure
covers:
  - server/deploy/app.service.json
  - server/deploy/mcp.service.json
  - server/Dockerfile
  - apps/auth/Dockerfile
  - server/scripts/probe-forms.ts
---

# Releases

Production releases are run by the session Peter approves, with his go
([publishing](../agents/publishing.md)). Each command here touches production. What is
serving now, the rollback targets and the floor are in [serving](serving.md); the
services and their settings are in [cloud](cloud.md); schema changes follow
[migrations](migrations.md). After a release, rewrite [serving](serving.md) and add the
release's record to [history](../history.md).

## Before a release

1. Validate the app and MCP with fictional data in an explicitly isolated environment.
   None is standing: the validation hosting was decommissioned and is recreated explicitly
   for validation ([cloud](cloud.md#cloud-resources)). Never copy personal memos into
   staging.
2. Record the current revision IDs, image digests and numeric secret versions before a
   release (they should match [serving](serving.md)). Preserve those resources for
   rollback.
3. Run the usual Bun checks (types, tests, format) on the merged tree.
4. For a release that moves `milton-voice` or `milton-voice-worker`, run
   `bun server/scripts/voice-runtime.ts` (read only) and settle every line it prints
   first: the worker is only correct with the settings in
   `server/deploy/voice-runtime.json` ([hosting](../hosting.md#operation-scripts)).
   Run it again once traffic has moved, as `gcloud run deploy` flags can change them
   and it reports a service whose latest ready revision does not serve all traffic.

Do not delete validation or production resources as part of an ordinary release.

## Server image: app, MCP, admission and the jobs

One image runs `milton-app`, `milton-mcp` and `milton-admit` (`MILTON_SERVICE` picks the
role) and carries `server/dist/e2e.js` for `milton-e2e-daily` and `server/dist/finish.js`
for `milton-finish`. Each image includes the app, MCP and admit roles and the browser
assets.

1. Build `server/Dockerfile` from the repository root for Linux amd64, push the image to
   `us-east4-docker.pkg.dev/milton-510506/milton/runtime` and record its digest. Verify the
   built artifact under Node 26. The container runs as the unprivileged `node` user and
   contains a self-contained runtime bundle. Do not copy local dependencies, environment
   files or private keys into the image. `server/Dockerfile` pins both base images by
   digest; to move one, take the tag's current index digest from
   `docker buildx imagetools inspect <image:tag>` and change its `FROM` line in a reviewed PR.
2. **Admission first:** set the image digest in
   [admit.service.json](../../server/deploy/admit.service.json), which is kept at the serving
   image, and apply it with `gcloud run services replace server/deploy/admit.service.json`
   (`--dry-run` first; `--project=milton-510506 --region=us-east4`).
3. **App and MCP:** deploy the digest to `milton-app` and `milton-mcp` as a tagged revision
   with `gcloud run deploy --no-traffic`, check that revision, then move traffic with
   `gcloud run services update-traffic`. Note the UTC time traffic moved, for the release
   gate. When MCP's tools or answers change, follow [the order below](#when-mcps-tools-change).
4. **The daily check after the services:** move `milton-e2e-daily` to the same image with
   `gcloud run jobs update milton-e2e-daily --image=…@sha256:<digest>` (see
   [e2e](e2e.md#across-a-release)). A check on one image can fail against the other image's
   MCP, and the job pins its own image, so a service release or rollback does not move it.
5. **The finish job after the services:** `gcloud run jobs update milton-finish
--image=…@sha256:<digest>`, checked with `gcloud run jobs describe`, then one manual run
   (`gcloud run jobs execute milton-finish --project=milton-510506 --region=us-east4 --wait`)
   that exits 0 with its `lifecycle_finish` line. It pins its own image too; the release
   gate watches its failed runs. When a release mints a new `milton-admit-env` or
   `milton-admit-key` version, set it on the job in the same step
   ([cloud](cloud.md#finish-job-milton-finish)).

### First release of the finish job

The release that brings `milton-finish` (spec:
[deletion finishes](../research/deletion-finishes-spec-2026-12-09.md)), once, with Peter's
word, in this order:

1. **Read the `pending` rows** (read-only, owner connection), before the new code serves:
   `SELECT kind, count(*) FROM milton_app.lifecycle WHERE progress='pending' GROUP BY kind;`
   The expected answer is none. Any found are named to Peter, never changed: the job does
   not continue them, and a deletion stuck there blocks that identity's next deletion.
2. **The server release, steps 1 to 4 above only** (admission, app and MCP, the daily
   check). Step 5 updates a job that does not exist yet, so skip it this once. Then
   **create the job and its trigger** as [cloud](cloud.md#finish-job-milton-finish) lists
   (the trigger created paused, then resumed), and run the job once by hand: it must
   exit 0 with its `lifecycle_finish` line.
3. **Only then apply the alerts** (`bun server/scripts/monitoring.ts`, then `--apply`,
   [alerts](alerts.md)): the `milton-finish-stalled` metric, the `milton-finish` policy and
   the gate's job filter. A missed-run condition needs one data point first.

Afterwards record the job, its image and its secret versions in [serving](serving.md) and
the release in [history](../history.md).

## When MCP's tools change

A release that changes the tool list, a tool's arguments or a receipt keeps the daily check
out of the switch, and selects the services in this order. It needs no traffic split and no
closed ingress; no route or split may keep sending requests to the side being left.

1. **Stage every image first:** server, auth and the site's build, each pushed and
   recorded, no traffic moved.
2. **The daily check is idle.** `gcloud run jobs executions list --job=milton-e2e-daily`
   shows no active or pending execution; nobody starts one by hand until step 6; and the
   switch through step 6 finishes before the next scheduled run (`7 2,14 * * *` UTC).
   Otherwise defer.
3. **The new app** (with admission, on the same runtime image), then drain the old app:
   wait out its revision's request timeout and confirm in its request log that nothing
   reaches it.
4. **The new MCP**, then drain the old MCP the same way, database work included.
5. Any check the release's runbook asks for between the old writers draining and the first
   run on the new image (for memos and tweaks only, the test account's owner check,
   [e2e](e2e.md#across-a-release)).
6. **The job image**, `gcloud run jobs update milton-e2e-daily --image=…`, checked with
   `gcloud run jobs describe`, then one manual execution passing.
7. **The auth service**, on its own (service and both jobs together, as below).
8. **The site, last**: the release's site change merged to main publishes it ([site](../site.md)).

Then [verify](#verify) and run the release gate.

The transcript tools ([voice](../voice.md)) are such a change, and they read the voice
tables: release them only once production has Drizzle `0019`, owner files `018` and `019`
and native `012` ([migrations](migrations.md)). Without those tables every transcript call
fails as `store_unavailable`. The image also carries `voice-api.js` and `voice-worker.js`,
which `milton-voice` and `milton-voice-worker` run ([cloud](cloud.md#voice-services)):
a server release that changes voice code moves the worker, then the API, to the new
image with their own secret mounts (when the purge's answers change, its caller,
`milton-finish`, moves first, so no old client meets the new worker's answers), and
admission and `milton-finish` keep their purge settings on every release
([serving](serving.md#the-floor)).

### The voice hardening release (`0020`)

One release brings Milton Voice's own sign-in (the voice API takes only a Milton Voice
token, for its own resource, which auth issues only to an app on the person's computer:
[voice](../voice.md#the-voice-api), [accounts](../accounts.md#the-auth-service)) and the
voice retries, retention and deletion changes with their schema (Drizzle `0020`, owner
file `020`, native `013`). It replaces the serving voice revisions
`milton-voice-alerts-e7f5db8` and `milton-voice-worker-alerts-e7f5db8`. Each step with
Peter's go, in this order:

1. **Record and stage.** Record revisions, digests and secret versions
   ([before a release](#before-a-release)); build and push the server and auth images,
   no traffic moved. Run `bun server/scripts/voice-runtime.ts` and settle every line it
   prints against `server/deploy/voice-runtime.json` (the queue `RUNNING`, the reap job
   `ENABLED` and aimed at the worker, the bucket's one-day rules for `staging/` and
   `stt-raw/`, its soft delete at 0 and versioning off, public access prevention
   `enforced` and uniform access on, the reap job sending the worker secret header,
   and every grant on the bucket; each service's latest ready
   revision serving all traffic is checked too, so run it again after the traffic
   moves); a line it cannot settle stops the release. Here it prints four expected
   lines: `job milton-finish: taskTimeoutSeconds is 300, the file says 600` (step 7
   settles it), `milton-voice-worker: maxInstances is 3, the file says 4` (step 8
   settles it) and two for Gemini's read, the conditional grant missing and the
   bucket-wide one extra (step 12 settles them).
2. **Snapshot**, then check `btree_gin` is available, as
   [migrations](migrations.md#the-voice-release) gives: one row, or stop.
3. **Drizzle `0020_voice_retries`** as `neondb_owner`: additive (and it replaces
   `voice_chunks`' search index, which no code names), so traffic stays open. Code
   before this release never reads the new columns; it does not move them either
   (see rollback below).
4. **Owner file `020-voice-retries-roles.sql`** as `neondb_owner`: the voice login's
   grants on the new columns and `voice_reaper`, and it takes back the login's
   `connection_keys` grants.
5. **The native auth migrator**, applying `013-voice-drop-key-status` (the voice login
   loses `connection_key_status`). From step 4 until step 9 the serving voice API
   answers a connection key with 503 instead of a refusal (not observed); no released
   client sends one, and an MCP token still works there until step 9.
6. **The role audit**, `MILTON_SERVICE=voice` then `MILTON_SERVICE=mcp`
   ([migrations](migrations.md#the-runners)): `ok` for both, or stop. It now requires
   020's grants and refuses a voice login that can read `connection_keys`, execute
   `connection_key_status`, set `voice_test_enabled` or read a Stripe customer, and an
   MCP login that can write a voice table or read an operational voice column. App and
   MCP grants are unchanged; owner files 018 to 020 make none of those.
7. **Admission, app and MCP**, then **`milton-e2e-daily` and `milton-finish`**, on the
   same image, as [the server image](#server-image-app-mcp-admission-and-the-jobs)
   steps 2 to 5 give, `milton-finish`'s update also raising its task timeout
   (`--task-timeout=600s`, as `voice-runtime.json`'s `finishJob` says; the new code's
   run deadline assumes it). Note the UTC time: the release gate counts from it. From
   here the app's request stops a voice account's deletion after Stripe (202) and only
   `milton-finish` calls the purge. They move before the worker because the old client
   cannot read the new worker's `{"finished":true}`. The new client counts a phase
   finished only on that answer, so until step 8 every answer of the old worker (its
   `{"remaining":0}` included) reads as not finished: a voice account's deletion waits,
   failing nothing and logging nothing, and finishes in the first `milton-finish` run
   after step 8 (not observed). The app's Connected
   AIs names Milton Voice. MCP's tool list and arguments are unchanged (only
   `search_transcripts`' wording), so the
   [tools-change order](#when-mcps-tools-change) is not needed.
8. **The worker** (`milton-voice-worker`, its own secret mounts), tagged with
   `--no-traffic`, checked, then traffic moved. Its maximum instances go from 3 to 4
   (`--max-instances=4`, as `voice-runtime.json` now says: the queue's 2 dispatches, a
   reap pass and a purge call at once), which settles step 1's `maxInstances` line.
   Watch one reap pass answer 200 in its request log
   (every 5 minutes). Expect a possible false `voice_stage_overdue` until step 9, a
   WARNING line only, as its alert is applied at step 11 (from then it pages, so on a
   later rollback of the voice API, below, it pages):
   the old voice API never sets `next_attempt_at` (0020 gives it `now()` when the row
   is made), so a recording made over an hour before the old API finalizes it, or
   re-summarized there long after its transcript, reads an hour overdue, and a reap pass
   that finds it before its task takes the lease prints the line (each pass, with the
   stage and nothing else) and enqueues it once more, which answers `leased` or
   `stale`. It clears as the stage runs; nothing to do.
9. **The voice API** (`milton-voice`), the same way. This closes the hole: no AI's
   token or connection key reaches the voice API from then on (`/v1/sync` answers 401
   to both). Check its `VOICE_ORIGIN` is `https://voice.meetmilton.com`, the audience
   auth issues; its `MCP_RESOURCE` is no longer read. Until step 10 (the auth image)
   nothing can sign in to it, as the only Mac build asking for MCP's resource was never
   released.
10. **The auth image** (service and both jobs,
    [below](#auth-image-the-service-and-both-jobs)): the voice resource, its
    loopback-only rule and its consent screen. Additive for AIs: discovery still lists
    the same six scopes, and MCP grants are unchanged.
11. **The alerts**: `bun server/scripts/monitoring.ts`, then `--apply`
    ([alerts](alerts.md)): the waiting and overdue metrics and the worker policy's
    conditions and documentation (the plan shows both). Then
    `bun server/scripts/voice-runtime.ts` again, as a deploy's flags can change the
    settings it checks: it prints only the two Gemini lines, unless step 12 was
    already applied.
12. **The Gemini IAM condition** ([below](#narrowing-what-gemini-can-read)), if not
    already applied; then the final `bun server/scripts/voice-runtime.ts`, which
    must print nothing.
13. **Checks**: [verify](#verify), including the voice checks; the Mac app build that
    asks for the voice resource, signing in as the fictional
    `voice-test@milton-test.invalid` and syncing one synthetic recording (a paid
    transcription: Peter's go); then the release gate from step 7's time.
14. **Later, a separate release**: the voice-drops pull request (Drizzle `0021`), which
    drops what this release stopped using. Its `code-stopped-by` line moves the floor
    to this release, so it waits until this release has served all voice traffic
    without a rollback. Then merge it, take a snapshot, run its preflight, run Drizzle
    `0021` alone in a migrate run of its own, and record the new voice floor in
    [serving](serving.md#the-floor) ([migrations](migrations.md#the-voice-cleanup) has
    each step's checks). No image moves for it. With it, once no rollback to the old
    app is wanted: remove `milton-app@`'s `roles/run.invoker` on `milton-voice-worker`
    and the app's `VOICE_WORKER_URL` and `VOICE_PURGE_SECRET` (the app no longer calls
    the purge), and take `milton-app@` out of the worker's `invokers` in
    `server/deploy/voice-runtime.json` in the same change.
    Done on 2026-12-18 ([history](../history.md)).

**What a rollback of each does.** Since Drizzle `0021` (2026-12-18) none of the
worker, voice API, app, admission, `milton-finish` and MCP rollbacks below can be used
([the floor](serving.md#the-floor)); they are kept as the record of what each did
while it could. No schema step is rolled back; the snapshot is for a
restore only, which loses every write since ([migrations](migrations.md#database-recovery)).

Roll back in the reverse of the deploy order: the worker before the callers, so no
old purge client meets the new worker's answers.

- **Worker** to `milton-voice-worker-alerts-e7f5db8`: it runs on the new schema. It
  never moves `status_changed_at`, so a recording whose status it changes keeps its
  earlier clock, and after a roll forward its failed-audio (7-day) or paused (60-day)
  rule can delete that audio sooner than it would have. Audio the new worker claimed
  but had not finished deleting stays in the bucket until the new worker returns (the
  old orphan sweep leaves live recordings alone). The new `milton-finish` never reads
  its purge's answers as finished, so voice deletions wait, not failed, until the
  worker rolls forward or the callers roll back too; past 24 hours `lifecycle_stalled`
  pages. It prints neither WARNING line, so the waiting and overdue conditions cannot
  fire.
- **Voice API** to `milton-voice-alerts-e7f5db8`: the hole reopens for AI tokens (the old
  image accepts MCP's tokens); connection keys answer 503, as from step 5; Milton Voice
  tokens are refused (an audience it does not know), so the Mac app signs out. It never
  sets `next_attempt_at` at finalize or re-summarize, so the false
  `voice_stage_overdue` of step 8 can come back while it serves, a page now that step
  11 applied its alert; it clears as the stage runs.
- **App, admission and `milton-finish`**, after the worker: the old app purges inside
  the person's request again, its client waiting up to 120 seconds for the old worker's
  `{"remaining":n}`, as before this release; Connected AIs no longer names Milton Voice.
  Rolled back while the new worker serves, the old client cannot read its
  `{"finished":true}`, so it stops that deletion as unavailable (an `unexpected_error`
  line each time, failing closed) and it retries until it finishes.
- **MCP**: search reads every matching passage again, as before this release.
- **Auth**, service and both jobs together: Mac voice tokens expire within the hour and
  their refreshes are refused, so the Mac app signs out; the voice resource row it
  seeded stays and is harmless. AI clients registered while the new auth served hold
  `milton:voice` in their stored scope, so under the old auth an authorize of theirs
  that names no scope may be refused (not observed).
- **Alerts** stay applied; **the IAM condition** is undone by adding the unconditional
  binding back.

### Narrowing what Gemini can read

A one-time step, no image involved, for the lead with Peter's go: the Vertex AI
Service Agent's `roles/storage.objectViewer` on bucket `milton-voice-app` is
bucket-wide, and it needs only the FLAC the worker sends
([cloud](cloud.md#voice-services), which gives the condition and why). The bucket uses
uniform access, which conditional bindings need.

1. Write the condition to a file outside the repository, `gemini-reads.yaml`:

   ```yaml
   title: gemini-reads-sent-audio
   description: Only the FLAC the voice worker hands Gemini (audio/ tracks, stt-raw/ windows)
   expression: >-
     resource.type == "storage.googleapis.com/Object" &&
     (resource.name.startsWith("projects/_/buckets/milton-voice-app/objects/audio/") ||
     (resource.name.startsWith("projects/_/buckets/milton-voice-app/objects/stt-raw/") &&
     resource.name.endsWith(".flac")))
   ```

2. Add the conditional binding, then remove the unconditional one, so Gemini never
   loses access in between:

   ```sh
   gcloud storage buckets add-iam-policy-binding gs://milton-voice-app      --member=serviceAccount:service-419545871671@gcp-sa-aiplatform.iam.gserviceaccount.com      --role=roles/storage.objectViewer --condition-from-file=gemini-reads.yaml
   gcloud storage buckets remove-iam-policy-binding gs://milton-voice-app      --member=serviceAccount:service-419545871671@gcp-sa-aiplatform.iam.gserviceaccount.com      --role=roles/storage.objectViewer --condition=None
   ```

3. Check `gcloud storage buckets get-iam-policy gs://milton-voice-app --format=json`
   shows the agent only under the condition. A transcription is the real check (one
   whole track and one window, as the test account's synthetic recording makes); it
   is a paid call, so it needs Peter's go like any other. A refused read fails that
   window as a 4xx from Gemini (`voice_stage_failed`); to undo, add the unconditional
   binding back.

**Never apply `app.service.json` or `mcp.service.json` with `services replace`.** They are
not kept current: they still pin the pre-cutover release (app `milton-app-edit-00223ec` and
MCP `milton-mcp-edit-00223ec`, image index `sha256:2682542b…`, env 3, key 1), so replacing
from them would deploy that old code and those old secrets. Derive a manifest from the live
service if one is ever needed.

Zero-traffic revisions may report `Ready=True` with `Retired`; inspect the specific
revision and its imported image, then verify startup again when assigning traffic.

## Auth image: the service and both jobs

Build the auth image from `apps/auth/Dockerfile` as committed, from the repository root; its
base images are pinned by digest. An auth release moves `milton-auth`, `milton-auth-mail`
and `milton-auth-maint` to the same image in the same step. Keep `AUTH_ADMISSION_URL` (a plain variable on the service and the
mail job, see [cloud](cloud.md#admission-service-milton-admit)); the image refuses to start
in production without it.

- **Check the serving revision and move traffic with `update-traffic`.** A deploy of
  `milton-auth` once created the revision but left traffic on a tagged older revision
  (traffic named a revision, not latest; 2026-11-08, #71). Cloud Run records the image by
  its amd64 manifest digest, not the index digest, so compare by revision, not by digest.
- **Mail job with the service.** Keep `milton-auth` and `milton-auth-mail` on the same
  image, and roll service and job back together. The encrypted envelope format is
  unchanged across Wave 4 so earlier revisions stay rollback-safe, and Wave 4's `openMail`
  validates `body` structurally against the allowlisted Resend fields
  ([accounts](../accounts.md#auth-mail)) instead of re-rendering the worker's current
  `body()` template. Earlier revisions still compare `body` byte-for-byte against their
  own `body()` template (so a message queued under a newer `AUTH_MAIL_REPLY_TO` or copy
  change fails on an older mail job during its 15-minute window): future `body()` copy,
  subject, or field changes remain gated until a Wave-4+ revision becomes the rollback
  floor in [serving](serving.md), and any new Resend field outside the allowlist (such as
  `html`) must ship its validated reader release first.
- **Run maintenance once on the new image.** `milton-auth-maint` runs only every 15
  minutes, so the release gate's 10-minute wait can close before it has run on the new
  image. After moving both jobs, check `gcloud run jobs describe milton-auth-maint` names
  the new image, then run it by hand and wait for it
  (`gcloud run jobs execute milton-auth-maint --project=milton-510506 --region=us-east4 --wait`;
  a run can take about 7½ minutes at worst, [cloud](cloud.md#cloud-resources)). Only a
  succeeded execution whose log line says `"overlapped":false` passes, and the gate below
  waits for it. A run that overlaps a scheduled one is safe but proves nothing: it logs
  `overlapped: true`, skips the expiry cleanup and exits 0
  ([apps/auth/README.md](../../apps/auth/README.md#live-authority-admission-and-lifecycle)),
  so wait for the other execution to finish and run it again.
- Auth's Cloud Run service must resolve public DNS (the default metadata resolver does):
  the mail domain check reads MX records.

## Verify

1. Verify canonical app/MCP TLS and health, MCP discovery and unauthenticated 401, CORS,
   HTTP 308 redirects and direct `run.app` refusal. Keep both canonical DNS A records at
   `35.227.244.36`, DNS-only, TTL 60, and preserve the certificate authorization CNAMEs.
   Never bypass TLS verification.
2. Verify an authenticated MCP read and the affected browser behavior when releasing
   application changes. Avoid synthetic writes to a real user's account; the test account
   ([e2e](e2e.md)) is the one that may be written.
3. After an app release, run `bun scripts/probe-forms.ts https://app.meetmilton.com` from
   `server/`. It posts a signed-out form the way Chrome does (`Origin: null`). `PASS`
   (exit 0) means the form reached the sign-in check; `FAIL` (exit 1) means `csrf_refused`,
   so roll back the app; `UNEXPECTED: form post answered <status>` (exit 1) means the answer
   was neither. Only `PASS` with exit 0 passes.
4. The usual live checks, as each release record lists them: health 200 on app, MCP and
   auth (`/api/auth/ok`), app home 200, MCP 401 unauthenticated, the forms probe, one manual
   `milton-e2e-daily` run passing
   (`gcloud run jobs execute milton-e2e-daily --project=milton-510506 --region=us-east4 --wait`),
   one manual `milton-finish` run exiting 0 on the new image
   ([above](#server-image-app-mcp-admission-and-the-jobs)),
   admit 403 without a token
   (`curl -s -o /dev/null -w '%{http_code}\n' -X POST https://milton-admit-419545871671.us-east4.run.app/internal/auth/admit`),
   and, after an auth release, UserInfo 401 on a junk token, `/login`, `/signup` and
   `/forgot-password` 200, `/reset-password` 200 only with a `token` query (since #213 a
   request with no token gets the try-again page with 400), and one manual
   `milton-auth-maint` execution on the new image succeeded
   ([above](#auth-image-the-service-and-both-jobs)). After a voice release:
   `https://voice.meetmilton.com/health` 200, and `/v1/sync` 401 with no credential and
   with a connection key; once the Mac app asks for the voice resource, a Mac sign-in as
   `voice-test@milton-test.invalid` uploads one synthetic recording and syncs it back.
5. **Release gate.** Note the UTC time traffic moved, wait 10 minutes (the gate's 5-minute
   windows plus metric and log ingestion delay) and, after an auth release, until the manual
   maintenance run has succeeded, then run one query:

   ```sh
   DEPLOYED=2026-11-08T04:26:00Z   # when traffic moved, UTC
   gcloud monitoring alerts list --project=milton-510506 --verbosity=error \
     --filter="state=\"OPEN\" OR open_time>=\"$DEPLOYED\"" \
     --format='table(state,openTime,policy.displayName,resource.labels)'
   ```

   No output with exit 0 passes; a query that fails also prints no rows. Any row (gate or
   page, open or opened since the deploy) means investigate before calling the release
   done; a gate row names its condition's service or
   job. The filter runs on the server (`state`, `open_time`, `policy.display_name`). This
   replaces the manual 5-minute watch. An alert whose policy was deleted can stay `OPEN`
   (seen 2026-11-08 with the delivery test's policy); judge such a row by its policy name.
   The gate's conditions are in [alerts](alerts.md). Also check that no request reached an
   older revision after traffic moved.

Connected AIs may keep showing old tool wording until they reconnect.

## Rollback

Roll back only affected services, preserve ingress/IAM, then repeat the canonical security
checks. For a schema-compatible code release, first verify the selected runtime supports the
current database schema and accounting policy, then send traffic to its recorded healthy
Cloud Run revision with `update-traffic`. **Do not restore or reset the database** to roll
back application code. An existing revision retains its image, runtime configuration and
numeric secret references.

**Where to roll back to.** Take the rollback target and the floor from
[serving](serving.md), never from a revision list: older revisions stay listed long after a
migration has made them unsafe. The floor moves when a migration drops something older code
reads (its `-- code-stopped-by: #NN` line names the change that stopped reading it); the
release that applies it records the new floor in [serving](serving.md). Revisions from before
the 2026-11-07 schema and auth cutover (`*-edit-00223ec` and older) cannot read the current
schema at all. Fix forward.

Inspect revision readiness before selecting the recorded revision:

```sh
gcloud run revisions list --service=milton-app --project=milton-510506 --region=us-east4
```

- Roll `milton-e2e-daily` back after app and MCP (it pins its own image), under the same
  conditions as forward: no active or pending execution, no manual start, the switch done
  before the next scheduled run, then one manual execution.
- Roll `milton-finish` back with app and admission (it pins its own image), then one manual
  run exiting 0. A rollback below its first release deletes nothing: pause its trigger
  instead, since an older image has no `server/dist/finish.js`.
- Roll the auth service and both auth jobs back together (the mail note above).
- If a revision is no longer available, restore its saved service manifest with its pinned
  image and matching secret versions using the release procedure above.
- Do not restore the old Vercel CNAME: the project and its deployments no longer exist.
- The site rolls back to Vercel's previous production deployment (Instant Rollback). After
  one, Vercel stops putting new pushes to main live until a deployment is promoted again,
  so once the fix is on main, promote its deployment (`vercel promote <deployment>`, or
  undo the rollback in the dashboard) to restore automatic publishing.

See [Google's revision rollback guide](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration).

### Rolling back memos and tweaks only

**Retired:** the degraded pre-#121 (`6b7a679`) rollback target is retired ([serving](serving.md)); fix forward below #121. The procedure below is kept for historical links.

The release that retires `get_cover_sheet`, the cover sheet, notes written by AIs, rounds and
the tweak score runs after `0016` (applied 2026-11-12, [serving](serving.md#schema-heads)),
which only loosens checks, so the rollback is the previous revisions with no schema step.
It is a **degraded emergency fallback** (milton-overlord, 2026-11-12): writing is kept, and
memo pages, the export and deletion keep working, under two accepted limits, the scoreboard
on the [TPS page](../tps-page.md#scoreboard) and replay and fresh saves in
[saves](../saves.md). The rollback target is good until the later cleanup (revoking the
unused grants and dropping the retired tables and columns); after it, fix forward.

1. **The old MCP first**, then drain the new MCP's requests and database work, so no new
   memo is saved under the new code from here on.
2. **The query.** The operator runs it read-only. It lists every account that could then hit
   the old scoreboard's 503 (candidates, not proven failures); it is a snapshot, not
   clearance for later writes, which is why it runs only after step 1:

   ```sql
   SELECT user_id, mode, count(*) AS scored,
          count(*) FILTER (WHERE rounds IS NULL) AS without_rounds
   FROM memos
   WHERE first_draft_state = 'kept' AND change IS NOT NULL
   GROUP BY user_id, mode
   HAVING count(*) >= 10 AND count(*) FILTER (WHERE rounds IS NULL) > 0;
   ```

   No rows: go on. Any row: say so to Peter and choose between rolling back with the TPS
   page possibly answering 503 (and showing inaccurate rounds) for those accounts, and
   fixing forward. Record the limits taken with the degraded fallback in the release record.

3. **The old app** (with admission), then drain the new app.
4. **The job image**, under the forward conditions (no active or pending execution, no
   manual start, finished before the next scheduled run), then one manual execution.
5. **The previous auth revision**, then **the previous site deployment** (which stops
   automatic publishing until undone, [above](#rollback)).

After a rollback, AIs still holding the new contract may fail drafted saves even as fresh
saves until their tools refresh, and old reports, the old writing tools and the old export
return.

## Turnstile (separate go from Peter at release)

Off until both `AUTH_TURNSTILE_SITE_KEY` and `AUTH_TURNSTILE_SECRET_KEY` are in auth's
environment; the image starts with neither. To turn it on: create the widget for hostname
`auth.meetmilton.com` in Cloudflare; mint the next `milton-auth-env` version with the secret
key added (the site key is public and may go in the payload or as a plain variable); deploy
`milton-auth` with that pinned version. The mail and maintenance jobs do not use Turnstile,
but the mail job reads the same config, which refuses either key without the other
(`apps/auth/src/config.ts`): every auth service and job that loads it must see both keys or
neither, so a mail job on a payload version holding the secret key needs the site key too. Then
load `/signup` (the widget renders, no CSP error in the console) and complete one real
sign-up; milton-auth's log should have no `auth_turnstile` line (each one is a siteverify
failure, logged with Cloudflare's code names or a fixed label; `http_error`, `network`,
`timeout` or a secret code mean egress or the secret, not visitors). Turning it off is
deploying without the keys.

- **Privacy page, same release:** in the release that turns Turnstile on, and not before,
  publish this text on the privacy page (`apps/site/src/pages/privacy.astro`) exactly as
  Peter approved it (2026-11-09), so it describes visits to `/signup`, including people who
  leave or choose Google/GitHub:

  > When you visit our sign-up page, Cloudflare Turnstile checks that you are a person;
  > Cloudflare receives your IP address and signals from your browser for that check.
  > Before sending a verification or reset email, the sign-in service checks your email
  > domain's DNS records, sending DNS only the domain, not your address.

- **Per-network limit:** with Turnstile on, email sign-up takes 3 in 10 s per client
  network, from the address Google's load balancer appends to `X-Forwarded-For`. Checked
  2026-11-09 (read-only): `auth.meetmilton.com` resolves to the Google load balancer
  (35.227.244.36, `server: Google Frontend`, no `cf-ray`), so it is not proxied by
  Cloudflare and the limit sees each real client. If auth is ever proxied through
  Cloudflare, that address becomes Cloudflare's, and every visitor behind one Cloudflare
  edge would share the limit: derive the client from Cloudflare's header first.
