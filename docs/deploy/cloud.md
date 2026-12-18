---
name: cloud
description: Milton's hosting as operated: the services, cloud resources and edge, the admission service, secrets and the database logins
type: reference
covers:
  - server/deploy/auth.service.template.json
  - server/deploy/auth-mail-job.preparation.json
  - server/deploy/http-redirect.yaml
  - server/deploy/https-routing.yaml
---

# Cloud

Milton uses Bun for installs, builds and tests, and Node 26 LTS in production. How to
release onto this is in [releases](releases.md); which revisions serve now is in
[serving](serving.md).

| Surface                                | Runtime and hosting                                                   |
| -------------------------------------- | --------------------------------------------------------------------- |
| `meetmilton.com`, `www.meetmilton.com` | Static Astro, Vercel `milton-site`                                    |
| `app.meetmilton.com`                   | Hono JSX, Vite theme assets, Cloud Run `milton-app`                   |
| `mcp.meetmilton.com`                   | Hono MCP, Cloud Run `milton-mcp`, Google external HTTPS load balancer |
| `auth.meetmilton.com`                  | Self-hosted Better Auth, Cloud Run `milton-auth`, same load balancer  |
| none (`run.app`, invoker-only)         | Auth's admission calls, Cloud Run `milton-admit`, no load balancer    |
| `voice.meetmilton.com`                 | Hono voice API, Cloud Run `milton-voice`, same load balancer          |
| none (`run.app`, invoker-only)         | Voice stages, reaper and purge, Cloud Run `milton-voice-worker`       |

Neon PostgreSQL is the source of truth. Sign-in is the self-hosted auth service at
`https://auth.meetmilton.com/api/auth` (since 2026-11-07). Managed Neon Auth is not used
(its retired `neon_auth` schema was removed when the old PG 18 project was deleted on
2026-12-15).

The app and MCP are live on GCP. Vercel hosts only the static Astro site. The retired
combined Vercel `milton-mcp` project, deployments, aliases, project secrets and firewall
configuration were removed during the authorized hosting decommission on 2026-11-01.
Hosting rollback uses Cloud Run revisions.

## Cloud resources

Project `milton-510506`, Cloud Run/Artifact Registry region `us-east4`.

**Warm instances (Peter, 2026-11-07; `milton-admit` since 2026-11-08):** `milton-auth`,
`milton-app`, `milton-mcp` and `milton-admit` each keep one instance warm through the
service-level minimum (`gcloud run services update <svc> --min=1`;
`run.googleapis.com/minScale: 1` on the service, about $10/month each). It applies across
revisions, so deploys and rollbacks keep it; when replacing a service from a manifest, keep
it. Check:
`gcloud run services describe <svc> --format='value(metadata.annotations."run.googleapis.com/minScale")'`
prints 1.

Service manifests in `server/deploy/` pin an immutable image and secret versions. They
contain configuration and secret references, never values.
[admit.service.json](../../server/deploy/admit.service.json) is kept at the serving image;
`app.service.json` and `mcp.service.json` are not kept current and are never applied (see
[releases](releases.md#server-image-app-mcp-admission-and-the-jobs)).
[auth.service.template.json](../../server/deploy/auth.service.template.json) and
[auth-mail-job.preparation.json](../../server/deploy/auth-mail-job.preparation.json) are
deliberately non-deployable.

The app and MCP services accept ingress only from internal sources and Google's load
balancer. Its platform invoker policy permits external MCP clients; Milton still requires a
valid access token for each tool request, and checks the canonical host. Direct public
`run.app` access is refused. Never trust an arbitrary Authorization header inside the
application.

Each runtime service account can read only its own `milton-<role>-env` and
`milton-<role>-key` secrets. Only the app receives its browser cookie secret. IAM grants can
take time to propagate; a new principal may initially be denied. Do not weaken ingress or
IAM to work around that delay.

Auth runs as Cloud Run `milton-auth` with service account `milton-auth@` and ingress
`internal-and-cloud-load-balancing`. Two Cloud Run jobs run on the auth image:
`milton-auth-mail` (every minute; `deliver.js --apply`, task timeout 180 s, retries 0) and
`milton-auth-maint` (every 15 minutes, service account `milton-auth-maint@`, secret
`milton-auth-owner-url` 2, which also prunes usage rows older than 90 days;
`maintain.js --apply`, retries 0). Maintenance removes expired auth rows for at most 240 s a
run, then prunes; a run can last about 7½ minutes at worst, so its task timeout is 600 s
since 2026-12-05 (it was 60 s); check this before lowering it
([apps/auth/README.md](../../apps/auth/README.md#live-authority-admission-and-lifecycle)).
Cloud Scheduler triggers both as `milton-auth-cron@`. An auth release moves both jobs to the
new image too. Check a trigger's URL ends in `:run`: a shell expansion once
turned it into `un`, and the jobs silently got 404s. For mail throttling, use the
[owner-only throttle procedure](../../apps/auth/README.md#throttle-inspection-and-recovery-prepared-not-enabled).
The daily end-to-end check is its own job, `milton-e2e-daily` ([e2e](e2e.md)), and so is
`milton-finish`, which finishes stalled deletions and disconnects
([below](#finish-job-milton-finish)); both run on the server image.

**Database.** The production Neon project `delicate-bar-06632826` (`milton`, PostgreSQL 19,
`aws-us-east-1`, branch `br-hidden-bird-amepp9uk`, endpoint `ep-quiet-sound-am9hyagh`,
migrated from PG 18 on 2026-12-15) has autosuspend off (`suspend_timeout_seconds: -1`) and
autoscales from 1 to 4 CU (matching the PG 18 setup from 2026-11-08). Neon sets
`max_connections` from the max size: 1802 at 4 CU (450 at 1). The pools fit with room to
spare: app and MCP hold at most 40 connections per instance and auth 8 per instance (3
instances max). On Neon Scale at $0.222 per CU-hour, the 1 CU floor is about $162 a month;
each hour at 4 CU adds up to $0.67, so the ceiling is about $648 a month. The retired PG 18
project (`gentle-flower-39594008`) was deleted on 2026-12-15. Snapshots and restores:
[migrations](migrations.md#database-recovery).

**Budget.** `milton-monthly-500` (project `milton-510506` only; billing account in Cloud
Console): $500 a month of actual spend, emailing only `milton-ops-email` at 50%
and 100%, so at most two emails a month. Default emails to billing admins are off. It alerts
and never stops anything. It covers Google Cloud only; Neon bills separately.

The isolated Neon validation project `cold-recipe-45005130` remains intact and
auto-suspends; it contains no production copies. Recreate isolated hosting explicitly for
future validation.

## Edge

The shared edge retains the name `milton-mcp`: reserved IPv4, URL map, HTTPS proxy and
certificate map. App and MCP have separate serverless NEGs and backends named `milton-app`
and `milton-mcp`. The HTTPS forwarding rule is `milton-mcp-https`. The certificate map has
exact-host entries for app and MCP. Keep each current certificate until its replacement is
ACTIVE and verified. DNS authorization resources are named `milton-app` and `milton-mcp`;
their CNAME records must remain for renewals. Use
[https-routing.yaml](../../server/deploy/https-routing.yaml) for the app, MCP and voice backends.
Auth has a URL-map host rule `auth.meetmilton.com` → backend and serverless NEG
`milton-auth`; certificate `milton-auth` (DNS authorization `milton-auth`) in cert map
`milton-mcp`; and DNS `auth` A and `_acme-challenge.auth` CNAME in Cloudflare. Log exclusion
`milton-auth-credential-urls` on `_Default` keeps auth credential URLs out of logs. Both
backends set `Strict-Transport-Security: max-age=63072000` as a custom response header. Keep
that setting when replacing backends; the source pages retain their own CSP, no-store and
framing restrictions. The HTTPS proxy uses SSL policy `milton-web`, minimum TLS 1.2 with the
`RESTRICTED` profile. Google's unconfigured default also accepts TLS 1.0. Preserve the
policy when replacing the proxy.

For a new edge, create the policy and attach it explicitly (the CLI version value is
`1.2`; the API reports `TLS_1_2`):

```sh
gcloud compute ssl-policies create milton-web --global --profile=RESTRICTED --min-tls-version=1.2 --project=milton-510506
gcloud compute target-https-proxies update milton-mcp --global --ssl-policy=milton-web --project=milton-510506
```

After propagation, verify TLS 1.0/1.1 refusal and trusted TLS 1.2/1.3 connections.
`milton-mcp-http` provides only a method-preserving 308 HTTPS redirect using
[http-redirect.yaml](../../server/deploy/http-redirect.yaml): `app.meetmilton.com` and
`auth.meetmilton.com` each go to their own host over HTTPS, and every other host to
`mcp.meetmilton.com`, keeping the path and query (`voice.meetmilton.com` to its own
host since 2026-12-16 13:30Z). Until 2026-12-09 the file had no auth
rule, so `http://auth.meetmilton.com/reset-password?token=…` went to the MCP host, which
sent it on to the app host, which has no such page; the auth rule has been live since the
file was imported on 2026-12-10 02:27Z
(`gcloud compute url-maps import milton-mcp-http --global --source=…`, Peter's go).
Preserve the certificate DNS authorization CNAMEs for app, MCP, auth and voice. Apex, www and
mail records stay unchanged. Validate URL maps with
`gcloud compute url-maps validate --global --load-balancing-scheme=EXTERNAL_MANAGED --source=<file>`
before importing them; adding a `tests:` list (host, path, `expectedOutputUrl`,
`expectedRedirectResponseCode`) to a scratch copy checks where each host goes. ⚠
`https-routing.yaml` does not hold the `auth.meetmilton.com` host rule: it sends app to
`milton-app`, voice to `milton-voice` and every other host to `milton-mcp`, so importing
it as it is would route the auth host to MCP.
Export the live map first and work from that.

**DMARC (Peter's go, 2026-11-09):** Cloudflare DMARC Management is enabled for
meetmilton.com, at `p=none` with reports in the Cloudflare dashboard (`notifications.`
inherits it). Move to `p=quarantine` only after about two weeks of clean reports and once
nothing else sends as @meetmilton.com.

## Admission service (`milton-admit`)

Auth's two internal calls, `POST /internal/auth/admit` (every authorize and consent accept)
and `POST /internal/auth/preserve-eligibility` (unlink), go to their own Cloud Run service,
`milton-admit`, running the runtime image with `MILTON_SERVICE=admit`. It serves those two
paths and answers 404 to everything else; app and MCP answer 404 on `/internal/*`. Before
this (PR #63, 2026-11-08), the routes were on the app, reachable by anyone through the load
balancer, and the admission bearer was the only check (critique finding 8).

- **Reachability.** Not attached to the load balancer or URL map. Ingress `all`, because
  auth has no VPC egress and reaches `run.app` over Google's network; Cloud Run's invoker
  check is on and only `milton-auth@` holds `roles/run.invoker` on the service (no
  `allUsers`). Google's front end refuses a request without a Google-signed ID token from a
  principal holding `run.routes.invoke` (403, "The request was not authenticated"), before
  the container sees it.
- **Two checks.** Auth gets an ID token for the audience `AUTH_ADMISSION_URL` from the
  metadata server (`…/instance/service-accounts/default/identity?audience=…`,
  `Metadata-Flavor: Google`), caches it until five minutes before its `exp` (Google's
  tokens last about an hour), and sends it as `X-Serverless-Authorization: Bearer <token>`.
  [Google's service-to-service guide](https://docs.cloud.google.com/run/docs/authenticating/service-to-service):
  that header exists for applications that already use `Authorization` for their own
  check; with both present "only the `X-Serverless-Authorization` header is checked", and
  Cloud Run "removes the signature before passing the token to the user container". The
  audience must be the service URL (custom domains are not supported). So
  `Authorization: Bearer <AUTH_ADMISSION_SECRET>` reaches the container unchanged, and the
  container checks it as before. A failed or malformed token fetch sends nothing and fails
  sign-in with `admission_retry_required`, like a refused admission, and logs
  `auth_admission_identity` (class and code only).
- **Configuration.** Auth reads `AUTH_ADMISSION_URL`, a plain environment variable (not a
  secret) on `milton-auth` and on the `milton-auth-mail` job, which reads the same config:
  `https://milton-admit-419545871671.us-east4.run.app` (the deterministic URL; token
  audience and target are the same string; check it with
  `--format='value(metadata.annotations."run.googleapis.com/urls")'`). Auth refuses to
  start in production with anything but an `https://…run.app` origin; a loopback origin (no
  token) is for development and the integration checks only.
- **Identity and secrets (least privilege).** Its own service account `milton-admit@`
  with `secretAccessor` on `milton-admit-env` and `milton-admit-key` only, and its own
  dotenvx keypair. The payload holds exactly what admission reads: `DATABASE_URL` (the
  app's `milton_app_runtime` login, which already holds the admission grants), `AUTH_ISSUER`,
  `AUTH_ADMISSION_SECRET`, `MILTON_TRIAL_FINGERPRINT_KEY`, `STRIPE_SECRET_KEY` and
  `STRIPE_PRICE_ID`; never the app's cookie or OIDC client secrets, nor the Stripe webhook
  secret (`admitRuntimeConfig` does not read it). Reusing `milton-app@` would have meant no
  new secrets but would give a second, differently exposed service everything the app
  holds. A separate database login was not created: it would need a new owner grant file
  and role audit for the same privileges; the audit runs as the app's
  (`MILTON_SERVICE=app server/scripts/check-runtime-role.ts` with the admit payload). The
  trade-off: a change to any of those six values (the database password, the Stripe key)
  is minted into both payloads. The payload has a second user: the `milton-finish` job
  runs as `milton-admit@` with the same `milton-admit-env` and `milton-admit-key` versions
  ([below](#finish-job-milton-finish)), so a new payload version moves the service and the
  job together.
- **Settings** ([admit.service.json](../../server/deploy/admit.service.json)): concurrency 40
  (the database pool's maximum, so each request can hold a connection; auth can have at most
  24 calls in flight, 3 instances × 8); timeout 30 s (auth gives up at 5 s, but an admission
  with Stripe can take about 15 s, and finishing lets auth's retry find it done); max 3
  instances, as app and MCP; minimum 1 (one warm instance, Peter's go with #63); startup CPU
  boost on.
- **Cold start.** The built bundle (`server/dist/cloud-run.js`, 3.3 MB) answered its first
  request 143–151 ms after `node` started (median 145 ms over 10 runs, Node 26.13.0, Apple
  silicon laptop; app 163 ms, MCP 150 ms), so the code adds little to auth's 5 s wait; Cloud
  Run's own instance start and the first Neon TLS connection are not measured. The warm
  instance keeps most admissions off a cold start; `httpRequest.latency` in milton-admit's
  request log shows it.
- **Auth's floor.** Auth images from before #63 call
  `https://app.meetmilton.com/internal/auth/admit`, which answers 404, so every authorize and
  consent accept fails with `admission_retry_required` and unlink with
  `eligibility_preservation_retry_required`. Never roll auth back past that release; the
  floor is in [serving](serving.md).

The one-time steps that created it are recorded in
[history](../history.md#2026-11-08-admission-service-release-order-pr-63).

## Finish job (`milton-finish`)

The Cloud Run job `milton-finish` finishes the account deletions and assistant disconnects
that stopped part-way and that nobody retried ([deletion](../deletion.md#finishing-what-stalled);
spec: [deletion finishes](../research/deletion-finishes-spec-2026-12-09.md)).

- **Image and entry.** The server image, `node server/dist/finish.js`. Every server release
  moves it with the services, and a rollback moves it back ([releases](releases.md)).
- **Identity and secrets.** The admission service's: service account `milton-admit@`, its
  payload `milton-admit-env` and key `milton-admit-key` at the numeric versions
  `milton-admit` serves ([serving](serving.md)), mounted as the service mounts them
  (`MILTON_ENCRYPTED_ENV_FILE=/run/milton/.env`). That payload already holds the app's
  database login, whose grants cover every step, and Stripe's key. No new secret, service
  account, grant or HTTP route; it reads `admitRuntimeConfig`, so it needs the payload's
  admission values too, which it does not use.
- **Settings.** As `milton-e2e-daily`: one task, no retries, a 600-second task timeout
  (`TASK_TIMEOUT_MS`, declared in `server/deploy/voice-runtime.json`: the first
  operation of a run gets both voice purge calls and the erase; the run starts no
  operation after `BUDGET_MS` and no voice purge call that could end after
  `RUN_DEADLINE_MS`, `server/scripts/finish.ts`), 1 CPU and 512 MiB. Cloud Scheduler triggers it
  every 15 minutes, off the maintenance job's quarter-hours (`5,20,35,50 * * * *` UTC), as
  `milton-auth-cron@`.
- **Alerts.** `milton-finish` pages on a day-old incomplete operation, two failed runs in
  45 minutes or none for 45 minutes, and the release gate watches its failed runs
  ([alerts](alerts.md)).
- **Cost.** A few seconds of one vCPU per run, inside Cloud Run's free tier.

To create it (`gcloud run jobs create` does not execute it; do not add `--execute-now`), on
the image the services serve, with the admission versions from [serving](serving.md):

```sh
gcloud run jobs create milton-finish \
  --project=milton-510506 --region=us-east4 \
  --image=us-east4-docker.pkg.dev/milton-510506/milton/runtime@sha256:<SERVER_DIGEST> \
  --service-account=milton-admit@milton-510506.iam.gserviceaccount.com \
  --command=node \
  --args=server/dist/finish.js \
  --set-env-vars=MILTON_ENCRYPTED_ENV_FILE=/run/milton/.env \
  --set-secrets=/run/milton/.env=milton-admit-env:<ENV_VERSION>,DOTENV_PRIVATE_KEY=milton-admit-key:<KEY_VERSION> \
  --tasks=1 --parallelism=1 --max-retries=0 --task-timeout=600s \
  --cpu=1 --memory=512Mi \
  --labels=app=milton,component=finish
gcloud run jobs add-iam-policy-binding milton-finish \
  --project=milton-510506 --region=us-east4 \
  --member=serviceAccount:milton-auth-cron@milton-510506.iam.gserviceaccount.com \
  --role=roles/run.invoker
gcloud run jobs execute milton-finish --project=milton-510506 --region=us-east4 --wait
```

The first execution must succeed, its log line
`{"message":"lifecycle_finish","found":0,…}` (or the count of rows that stalled before the
job existed). Then the trigger, created with a schedule that cannot fire soon, paused, then
given its real schedule while paused (`gcloud scheduler jobs create http` has no `--paused`
flag):

```sh
gcloud scheduler jobs create http milton-finish \
  --project=milton-510506 --location=us-east4 \
  --schedule='0 0 1 1 *' --time-zone=Etc/UTC \
  --uri=https://run.googleapis.com/v2/projects/milton-510506/locations/us-east4/jobs/milton-finish:run \
  --http-method=POST \
  --oauth-service-account-email=milton-auth-cron@milton-510506.iam.gserviceaccount.com \
  --max-retry-attempts=0 --attempt-deadline=30s \
  --description='Milton: finish stalled deletions and disconnects'
gcloud scheduler jobs pause milton-finish --project=milton-510506 --location=us-east4
gcloud scheduler jobs update http milton-finish --project=milton-510506 --location=us-east4 --schedule='5,20,35,50 * * * *'
gcloud scheduler jobs describe milton-finish --project=milton-510506 --location=us-east4 \
  --format='value(state,schedule,httpTarget.uri)'
# required: PAUSED  5,20,35,50 * * * *  …/jobs/milton-finish:run   (the URL must end in :run)
gcloud scheduler jobs resume milton-finish --project=milton-510506 --location=us-east4
```

Apply its alert policy only after that passing run, so the missed-run condition has a data
point ([alerts](alerts.md)). A new `milton-admit-env` or `milton-admit-key` version is set on
the job with `gcloud run jobs update milton-finish --set-secrets=…` (the same flag as above)
in the step that moves the service.

## Voice services

Live since 2026-12-16 ([voice](../voice.md); what serves now is in
[serving](serving.md)). Both services run the server image.

- **`milton-voice`** (`node server/dist/voice-api.js`, as `milton-voice@`) sits behind
  Google's external Application Load Balancer as `voice.meetmilton.com`, with ingress
  internal-and-cloud-load-balancing like app and MCP. `allUsers` may invoke it; the API
  checks the Milton Voice token itself (it takes no connection key, so it keeps no
  per-caller attempt limit). Its `VOICE_ORIGIN` is also the token audience auth issues
  for, `https://voice.meetmilton.com`; an `MCP_RESOURCE` left in its secret is unused. Its
  size, concurrency, timeout and instances are in `server/deploy/voice-runtime.json`.
- **`milton-voice-worker`** (`node server/dist/voice-worker.js`, as
  `milton-voice-worker@`) is private, one request per instance, sized so a 4-hour call's
  track and its transcription windows fit in one instance, with as many instances as
  the queue's dispatches plus one for a reap pass and one for a purge call
  ([voice](../voice.md#the-worker); the numbers are in `voice-runtime.json`). Its ingress is `all`, because Cloud
  Tasks, Cloud Scheduler and the other services call its `run.app` address; only
  `milton-voice-tasks@` (tasks and the reap job), `milton-admit@` (deletion's purge,
  which only `milton-finish` calls) and `milton-app@` hold `roles/run.invoker`. The
  app no longer calls the worker; its binding stays for a rollback of the voice
  hardening release and goes with that release's last step
  ([releases](releases.md#the-voice-hardening-release-0020)).
- **The settings the worker relies on** (each service's instances, timeout,
  concurrency, ingress and invokers; the queue's dispatch cap, retries and state; the
  reap job's schedule, deadline, retries, state, method, target, OIDC audience and that
  it sends the worker secret header; `milton-finish`'s task timeout and retries and its
  trigger's schedule, time zone and state; the bucket's lifecycle rules, soft delete,
  versioning, public access prevention, uniform access and every grant on it of any
  role, Gemini's with its condition, but the default convenience grants a bucket is
  created with)
  are recorded in `server/deploy/voice-runtime.json`, which a
  test holds to the code's constants and `server/scripts/voice-runtime.ts` compares with
  production ([releases](releases.md#before-a-release)). This page does not repeat its
  numbers.
- **Scale to zero (Peter, 2026-12-16):** neither voice service keeps a warm instance, so
  the first request after idle waits for a start.
- **Bucket `milton-voice-app`** (`us-east4`, uniform access, public access prevention
  enforced, no soft delete, no versioning): `audio/` holds finalized tracks until their recording or
  account is deleted, with no lifecycle rule in v0 (Peter, 2026-12-16); objects under
  `staging/` and `stt-raw/` (provider windows and each window's transcript, kept so a
  retry does not pay again) are deleted by the lifecycle rules in `voice-runtime.json`. Both voice service accounts hold
  `roles/storage.objectAdmin` on it, and the Vertex AI Service Agent
  (`service-419545871671@gcp-sa-aiplatform.iam.gserviceaccount.com`)
  `roles/storage.objectViewer`, so Gemini can read a track sent as its `gs://` object.
  Bucket-wide, that grant would also let the agent read `staging/` uploads and
  the window transcripts kept under `stt-raw/` (JSON). The worker hands Gemini only
  FLAC: a whole track as `audio/<account>/<recording>/<track>.flac` (`audioObject` in
  `server/src/voice/gcs.ts`) or a window as
  `stt-raw/<account>/<recording>/<track>-<n>[.<part>]-<hash>.flac` (`sttRawObject`,
  the hash of the track's bytes, provider and window bounds); every
  kept transcript under the same `stt-raw/` prefix ends in `.json`
  (`sttResultObject`). So the binding carries this IAM condition (title
  `gemini-reads-sent-audio`), applied on 2026-12-17 as a release step
  ([releases](releases.md#narrowing-what-gemini-can-read)):

  ```text
  resource.type == "storage.googleapis.com/Object" &&
  (resource.name.startsWith("projects/_/buckets/milton-voice-app/objects/audio/") ||
   (resource.name.startsWith("projects/_/buckets/milton-voice-app/objects/stt-raw/") &&
    resource.name.endsWith(".flac")))
  ```

  A prefix alone cannot leave the kept transcripts out, as windows and transcripts
  share `stt-raw/<account>/<recording>/`; the `.flac` suffix does. No bucket-wide
  grant to the agent remains, and the drift check reports one that returns. No
  transcription has run under the condition yet ([serving](serving.md#open-not-yet-observed)).

  The bucket was created with Google's default object grants to the project's own
  members (`roles/storage.legacyObjectOwner` to `projectOwner:` and `projectEditor:`,
  `roles/storage.legacyObjectReader` to `projectViewer:`), which let a project owner,
  editor or viewer read call audio. They were removed on 2026-12-17 (Peter): nobody
  but the two voice service accounts and Gemini, under its condition, reads an object.
  The two default bucket grants stay (`legacyBucketOwner`, `legacyBucketReader`): they
  list, create and delete objects and read and change the bucket's settings and
  grants, and read no object.

- **Queue `milton-voice`** (Cloud Tasks, `us-east4`; dispatch cap, attempts and backoff
  in `voice-runtime.json`). Both voice service accounts may enqueue
  (`roles/cloudtasks.enqueuer` on the queue) and act as `milton-voice-tasks@`
  (`roles/iam.serviceAccountUser`), whose OIDC token each task carries.
- **Vertex AI:** `milton-voice-worker@` holds `roles/aiplatform.user` on the project.
- **Scheduler `milton-voice-reap`** (schedule and deadline in `voice-runtime.json`) POSTs
  `/internal/voice/reap` to one of the worker's own `run.app` URLs (Cloud Run lists
  two: the hashed form and `<service>-<project number>.<region>.run.app`; the drift
  check accepts either) with an OIDC token whose audience is that same URL, as `milton-voice-tasks@`, and
  the worker secret in `X-Voice-Worker-Secret`. A paused job cannot be run by hand:
  resume it first.
- **Secrets:** `milton-voice-env` / `milton-voice-key` and `milton-voice-worker-env` /
  `milton-voice-worker-key`, each readable only by its own service account. Two shared
  values never equal each other: `VOICE_WORKER_SECRET` (Cloud Tasks and the reap job)
  and `VOICE_PURGE_SECRET` (admission's configuration, which `milton-finish` runs
  with, for deletion's purge); the worker holds both, admission and the job only the
  purge secret with `VOICE_WORKER_URL`. The app's mount of the two is unread since
  the voice hardening release and goes with that release's last step.
  To rotate the worker secret without refusing tasks already queued under it (they
  carry it in their headers) or the reap job: give the worker the new value as
  `VOICE_WORKER_SECRET` and the old one as `VOICE_WORKER_SECRET_PREVIOUS` (optional; 32
  to 512 characters, never the purge secret), so it admits both and enqueues with the
  new one; then the API's `VOICE_WORKER_SECRET` and the reap job's
  `X-Voice-Worker-Secret` header; then, once the queue holds no task enqueued before
  (`gcloud tasks list` shows none older than the API's release), remove
  `VOICE_WORKER_SECRET_PREVIOUS` from the worker. The secret is taken only in that
  header, never as a bearer. The purge secret rotates the same way: the worker gets the
  new value as `VOICE_PURGE_SECRET` and the old one as `VOICE_PURGE_SECRET_PREVIOUS`
  (optional; 32 to 512 characters, never a worker secret), so it admits both; then
  admission and `milton-finish` get the new `VOICE_PURGE_SECRET`; then, once both
  serve it, remove `VOICE_PURGE_SECRET_PREVIOUS` from the worker. A deletion whose
  purge is refused meanwhile stays incomplete and finishes in a later run.
  The voice services use no Cloud KMS key: own-provider keys were removed, and none was
  ever stored.
- **Edge:** serverless NEG and backend `milton-voice` (with the HSTS header), URL-map
  host rule `voice.meetmilton.com` in `milton-mcp` and its redirect in
  `milton-mcp-http`, certificate and DNS authorization `milton-voice`, cert-map entry
  `voice-meetmilton-com`, and Cloudflare records `voice` A (DNS-only) and
  `_acme-challenge.voice` CNAME, which must remain for renewals. The address took about
  3 minutes to answer after the URL-map import.
- **`store_config.voice_enabled`** was set by the owner on 2026-12-16 13:23:33Z, after
  app, admission and `milton-finish` held the purge settings, and is never cleared while
  any account may hold voice storage: revisions before the voice hardening release read
  it and require the purge for every deletion. Since that release the account's
  `voice_accounts` row decides, so an account that used voice still fails closed if a
  revision loses its purge settings, and one that never did is deleted without it
  ([voice](../voice.md#deletion)). Set the
  purge settings before the switch on any new environment, in that order.
- **Alerts:** page policies `milton-voice` and `milton-voice-worker`, uptime check
  `milton-voice-health` and the voice services in the shared metrics and release gate,
  applied on 2026-12-16 ([alerts](alerts.md)). The worker has printed its
  `voice_stage_failed` line since `milton-voice-worker-alerts-e7f5db8`.

## Secrets

Use separate dotenvx keypairs for each service. Store encrypted payloads in private,
versioned release storage and the corresponding private keys in platform secret stores.
Keep `.env*` and `.env.keys` out of git, images, command arguments and logs. Never add an
application endpoint to extract nonexportable secrets.

- Cloud Run mounts `milton-<role>-env:<version>` as a file and receives
  `DOTENV_PRIVATE_KEY` from its own key secret. App, MCP and admission read the file's path
  from `MILTON_ENCRYPTED_ENV_FILE` (`/run/milton/.env` in their manifests); the auth service
  and its mail job read it from `AUTH_ENCRYPTED_ENV_FILE`. Pin numeric secret versions;
  changing `latest` would make rollback ambiguous. The versions each service mounts now are
  in [serving](serving.md); record what the serving revisions mount before each release.
- Auth has its own pair, `milton-auth-env` and `milton-auth-key`; admission has
  `milton-admit-env` and `milton-admit-key`. At the 2026-11-07 cutover the services mounted
  `milton-app-env` 4 / `milton-app-key` 2, `milton-mcp-env` 4 / `milton-mcp-key` 2 and
  `milton-auth-env` 2 / `milton-auth-key` 1.
- dotenvx names a keypair after the file it encrypts (`admit.env` gave
  `DOTENV_*_KEY_ADMITDEVELOPMENT`), and the services read plain `DOTENV_PRIVATE_KEY`, so
  encrypt a payload as `.env` and rename it afterwards. Store a key secret with `printf '%s'`
  so it has no trailing newline. (`milton-admit-env:1` and `milton-admit-key:1` were
  disabled for exactly these two mistakes.)
- `MILTON_TRIAL_FINGERPRINT_KEY` in app secret storage is permanent: back it up with
  recovery material, separately from rotating auth cookie and provider keys. Changing it
  requires a designed dual-key migration first; a fresh key would silently grant new trials.
- The static Vercel `milton-site` project has no runtime secrets. Do not copy app or MCP
  credentials into its build settings. The deleted combined Vercel project's environment is
  no longer a recovery source.
- The runtime fails closed on missing or invalid decryption. Platform variables take
  precedence, so audit duplicate names during rotation. Restart/redeploy after
  configuration changes; configuration is loaded once per process.
- **Owner credential retired (2026-11-08).** `neondb_owner`'s password was reset in Neon and
  the payload versions that held it are disabled. Moving a service back to the owner
  connection means minting a fresh owner payload first.
- `milton-app-env:1`, `milton-mcp-env:1` and `milton-mcp-env:2` held the owner connection
  (now a dead password) and are disabled (2026-11-08), not destroyed. The MCP payloads still
  carry the unread `MILTON_GARDENING_ENABLED`; drop it in a later version.
  `milton-worker-env` versions 1 to 4 and `milton-worker-key:1` are disabled, not destroyed.
- Optional, recommended, and not recorded as done: mint the next `milton-app-env` version
  without `AUTH_ADMISSION_SECRET`, which the app no longer reads since #63, so the app's
  account no longer holds it. Older app revisions keep their pinned version.

Use the installed dotenvx CLI with an explicit `--env-keys-file` when encrypting outside the
working directory. Pass secret values to platform CLIs through stdin or protected files,
never `--value` or shell arguments. Preserve each rollback revision's image and numeric
secret versions together with its configuration.

## Database logins as operated

What each role may read and write is in [database](../database.md#runtime-roles); this is
what exists and how it is used.

- The services connect as separate NOINHERIT logins, `milton_auth_runtime`,
  `milton_app_runtime` (app and admission) and `milton_mcp_runtime`, never granted the
  shared `milton_runtime` group (since the 2026-11-07 cutover). The voice API and worker
  share `milton_voice_runtime`, a member of no role, with a 30 s statement and 10 s lock
  limit; owner file 018 creates it NOLOGIN, and the owner gave it LOGIN and a password
  on 2026-12-16 (`ALTER ROLE … LOGIN PASSWORD`, the value generated in the shell and
  stored only in the two voice payloads).
- The baseline's `milton_runtime` is a NOLOGIN group role. The legacy `milton_app` login, a
  member of `milton_runtime`, is retained, unused.
- The owner delegate `milton_auth_delegate` is kept for maintenance and native migrations
  (assuming `milton_auth_owner`); `milton_app_delegate` is NOLOGIN. The guide roles
  (`milton_guide_worker`, `milton_guide_runtime`) were dropped by owner file 015 on
  2026-11-10.
- The migration runner keeps the `neondb_owner` connection and refuses any other role,
  except `milton_app_owner` under explicit `--app-auth` ([hosting](../hosting.md)).
  `server/drizzle/0000_baseline.sql` is for empty installations and refuses a populated
  older database; the legacy schema cleanup script for a known-0033 database
  (`server/scripts/transition-baseline.sql`, applied 2026-11-04) is in git history.
- The runtime logins carry role-level statement and lock limits (owner file 007: app and
  MCP 20 s statement / 10 s lock, auth 5 s statement), because Neon drops the limits the
  pools pass at connect ([migrations](migrations.md#neon-lessons)).
