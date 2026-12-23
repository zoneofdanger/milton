---
name: history
description: Append-only record of Milton's production releases and applied one-time migrations, newest first, with revisions and snapshot names
type: reference
covers:
  - server/deploy/**
---

# Release history

Append-only, newest first. Each release adds its record at the top, and no entry is
rewritten. Rollback targets and floors in an entry were true when it was written; the
current ones are in [serving](deploy/serving.md), and the procedure is in
[releases](deploy/releases.md) and [migrations](deploy/migrations.md).

The entries up to 2026-11-10 came from the hosting runbook (`server/deploy/README.md`) word
for word, under dated headings, with three exceptions: links point where their targets now
live (removed sections by permalink to the runbook before the split); a private file path in
the #78 record is redacted; and the auth mail entry leaves out the Turnstile switch-on, a
pending procedure now in [releases](deploy/releases.md#turnstile-separate-go-from-peter-at-release).

Earlier records are in git history: the last runbook holding them is at commit 492b96a
(`git show 492b96a:server/deploy/README.md`), and the runbook's later versions are in
`git log -p server/deploy/README.md` until 2026-11-10, when this file began.

## 2026-12-23: Words said over the call are kept (`*-echo-7911dfc`, PRs #318, #310, #311)

- **#318 with #310 and #311 (main `7911dfcf`), the voice worker and the voice API, with
  Peter's go on 2026-12-23 to merge and release once the review passed.** A mic turn that
  lay mostly under system sound was dropped as echo, so a person on headphones lost what
  they said over the call. The words alone now decide ([voice](voice.md)). #310 and
  #311 are the purge and worker follow-ups. No schema step, no secret change; the app,
  MCP, admission, the jobs, auth and the site were not released.
- **Before:** the tree of `7911dfcf` equals the branch's last commit `fa7695ba`, on which
  `check-types`, `format:check` and `agent-docs check` exited 0 and 446 tests passed, 0
  failed; CI passed (4 of 4). Independent review of `e2c8aa9c`: approve with fixes, settled
  in `fa7695ba`. `voice-runtime.ts`: `ok`, exit 0.
- **Image:** `sha256:5e84efecef2b5f530e53ca645bf0ddebf0991fb2b8b164887caf0e8a35536cb0`
  (tagged `runtime:server-echo-7911dfc`; amd64 `sha256:fc54a0b8…`), built from a clean
  export of `7911dfcf`; Node v26.14.0, user `node`.
- **Deploy:** both staged with `--no-traffic`, their commands, limits, secrets, service
  accounts and maximum instances read back equal to the old revisions'; the worker's
  traffic at 17:50:39Z, the API's at 17:50:45Z. After it: `voice-runtime.ts` `ok`,
  `/health` 200, `/v1/sync` 401 with no credential, the worker 403 without a token.
- **Validation:** offline on eight saved mic replies to synthetic clips, every key word of the
  person's that the model heard was kept. After it, a real 65 s dual-track recording on
  laptop speakers was transcribed (3.6 s) and summarized (5.8 s): both replies kept, and
  almost all of the echo cut. Eight echoed words stayed as the person's, because the Mac app
  recorded no system audio for the first 7.8 s (an app fault, not this release's).
- **Gate** at 18:01Z: 0 alerts open or opened since 17:50:39Z; reap passes 200 at 17:55Z
  and 18:00Z; no `ERROR` on the voice services; no request on the old revisions.
- **Rollback:** the API to `milton-voice-harden-646d5ee`, the worker to
  `milton-voice-worker-quiet-5bf35f0`; no data changes. Words said over the call are then
  dropped again.
- **Not observed:** a person talking at the same moment as the call on a real recording
  (both replies fell in pauses), and a long call.

## 2026-12-23: Quiet speech is transcribed (`milton-voice-worker-quiet-5bf35f0`, PR #316)

- **#316 (`5bf35f09`), the voice worker only, with Peter's go on 2026-12-23 to merge and
  release it.** The first real recording through the Mac app came back empty: the speech
  gate wanted sound over a fixed -40 dBFS and the speech averaged about -50. The gate now
  follows each minute's own noise ([voice](voice.md)). No schema step, no secret change;
  the voice API, app, MCP, admission, the jobs, auth and the site were not released (the
  only other server code on main since `646d5eed` is #304's comments and schema file).
- **Before:** the tree of `5bf35f09` equals the branch's last commit `989ad35e`, on which
  `check-types`, `format:check` and `agent-docs check` exited 0 and 433 tests passed, 0
  failed; CI passed (4 of 4). `voice-runtime.ts`: `ok`, exit 0. The worker served
  `milton-voice-worker-harden-646d5ee`.
- **Image:** `sha256:7a080075f8c196d271d88eb605bcf14e06ee1772089bbe5e1640a16b57d2607a`
  (tagged `runtime:server-quiet-5bf35f0`; amd64 `sha256:b2a231de…`), built from a clean
  export of `5bf35f09`; Node v26.14.0, user `node`.
- **Deploy:** staged with `--no-traffic`, its command, limits, secrets, service account
  and maximum instances read back equal to the old revision's, 403 without a token; all
  traffic at 17:04:36Z. After it: `voice-runtime.ts` `ok`, `/health` 200, `/v1/sync` 401
  with no credential.
- **Validation:** before the release, 16 paid calls on synthetic clips (912 s of audio):
  quiet speech came back as words, and nine one-minute runs of typing, breathing and a
  fan starting returned none. After it, a real 15 s mic recording at the same low input
  volume was transcribed (1.9 s) and summarized (2.5 s), and read back through MCP as
  `ready`.
- **Gate** at 17:15Z: 0 alerts open or opened since 17:04:36Z; reap passes 200 at 17:05Z,
  17:10Z and 17:15Z; no `ERROR` on the voice services; no request on the old worker.
- **Rollback:** the worker's traffic to `milton-voice-worker-harden-646d5ee`; no data
  changes. Quiet speech is then missed again.
- **Not observed:** typing, breathing or speaker echo from a real room, a long call's
  extra windows, and the cost change on real calls.

## 2026-12-18: Voice drops (Drizzle `0021`), and the app loses its worker access

Step 14 of the voice hardening release below, with Peter's go on 2026-12-18 ("Run it
now": rehearse, merge #304, snapshot, apply `0021`, then remove the app's worker
access). No image moved. All times UTC.

- **Before:** the voice hardening release had served all traffic on every service
  since 2026-12-17 17:46Z to 17:56Z with no rollback, and its checks on a fictional
  account passed (the entry below). Production held no voice rows: 0 accounts,
  recordings, summaries, transcription jobs, own-provider keys or people.
- **Rehearsal:** on a throwaway Neon branch of production
  (`rehearse-0021-voice-drops-20261218`), `db:migrate` from the #304 branch exited 0 in
  5 s (journal 21 to 22); nine voice tables remained, none of the dropped columns or
  indexes, the four re-added constraints, users and memos unchanged; the role audit
  answered `ok` for the voice, MCP and app logins.
- **Merge:** #304 as `5b2159a6`, after all 4 CI checks passed on `e99dcb75`.
- **Snapshot:** `snap-cold-resonance-am74xd9f` (`before-0021-voice-drops-20261218`,
  06:38:13Z), and a private `pg_dump` checkpoint.
- **Preflight:** 0 recordings with status `byok_key_error`; no other owner session.
- **`0021_voice_drop_unused`:** `db:migrate` as `neondb_owner` from main `5b2159a6`,
  06:38:55Z to 06:39:00Z, exit 0, `PASS`, journal 22, in a run of its own. It dropped
  `voice_byok_keys`, `voice_people` and `voice_stt_jobs` (each empty), twelve columns
  and three indexes, and replaced the summary versioning with one unique
  `(user_id, recording_id)`. It deleted no row: every voice table was empty. Users
  16 and memos 150 before and after. No owner file follows it; `018-voice-roles.sql`
  is never rerun.
- **Role audit** on production (`check-runtime-role.ts` from main): `ok` for voice,
  MCP and app.
- **The app's worker access:** `milton-app-env:7` is version 6 without
  `VOICE_WORKER_URL` and `VOICE_PURGE_SECRET` (two lines removed from the encrypted
  payload; the other eleven values decrypt to the same as before). Revision
  `milton-app-nopurge-646d5ee`, the same image on that version, started clean and took
  100% at 06:41:45Z. `milton-app@`'s `roles/run.invoker` on `milton-voice-worker` was
  removed at 06:42:00Z; `milton-admit@` and `milton-voice-tasks@` keep theirs.
  `bun server/scripts/voice-runtime.ts`: `ok: production matches voice-runtime.json`.
- **Live checks after `0021`:** health 200 on app, MCP, auth and voice; app home 200;
  MCP 401 unauthenticated; `/v1/sync` and `/v1/settings` 401 with no credential; admit
  403 without a token; the forms probe `PASS` before and after the app moved;
  `milton-e2e-daily-w64td` (before the app moved) and `milton-e2e-daily-sgs26` (after)
  passed; `milton-finish-kzkm5` exited 0 (found 0); the worker's reap pass at 06:40:02Z
  answered 200; `list_transcripts` and `search_transcripts` answered through MCP with
  empty results on an account with no recordings.
- **Gate:** at 06:52:19Z, from 06:38:55Z: no alert open or opened (exit 0), no log at
  `ERROR` or above, no 5xx, no request to the old app revision after traffic moved, and
  the worker's reap passes at 06:40, 06:45 and 06:50 answered 200. The only warnings
  were refusals: unauthenticated MCP calls (401), and 48 `GET`s to auth's register and
  token paths from rotating browser names (403), a scan that touches nothing this
  release changed.
- **Floors:** the voice API and worker never roll back below the voice hardening
  release, and the app, admission and `milton-finish` no longer have a target below it
  either ([serving](deploy/serving.md#the-floor)).
- **Found after applying:** `0021`'s header and the runbook said MCP reads none of
  what it drops. The `143303d8` MCP image does: its `get_transcript` selects a summary
  `WHERE is_current`. So `milton-mcp-voice-143303d` stopped being a rollback target;
  the serving MCP (`milton-mcp-harden-646d5ee`) does not read it and answered both
  transcript reads above. The runbook and the serving record now say so.
- **Not observed:** a recording uploaded, transcribed, summarized and synced on the
  changed schema, and a voice deletion's purge on it (the integration suite runs both
  on a database with `0021`; production has had no voice account since); the paid
  transcription was not rerun.
- **Left behind:** the rehearsal Neon branch, until Peter says to delete it.

## 2026-12-18: Voice hardening checks on a fictional account (sign-in, one recording, a deletion)

Step 13 of the voice hardening release below, with Peter's go for the paid
transcription. No revision, image, schema or setting changed.

- **How the Mac side ran:** not the app, which has still never been launched. A
  throwaway command-line harness (never committed), built on main `c5dd2e4a`, drove
  `MiltonVoiceCore`'s own sign-in, account check, journal, packaging, upload,
  transcript sync and sign-out against production. Where the app opens a browser, a
  script signed in as the account and pressed Allow. The credential was held in
  memory, not the Keychain, and audio was fed in below the audio devices: the two
  synthetic 53 s tracks of 2026-12-16, an invented bake-sale call.
- **Account:** `voice-test@milton-test.invalid`, provisioned with `test-account.ts` at
  03:25Z and enabled for voice by the owner (users 16 to 17).
- **Sign-in:** registration naming `resources`, then an authorize request with
  `resource=https://voice.meetmilton.com`, scopes `offline_access milton:voice` and
  S256. The consent page read "Sign in to Milton Voice", asked for full control of
  Milton Voice and named `127.0.0.1:<port>/callback` on this computer. Allow went
  straight to the loopback listener with `code`, `iss` and `state`; the exchange gave
  a one-hour access token and a refresh token; `GET /v1/settings` answered 200 with
  the account, `keep`, transcripts on for AIs and a 5-hour quota, none used.
  Connected AIs listed "Milton Voice, Full control of Milton Voice" after Allow and
  not before.
- **Recording:** create 201, both tracks through their Cloud Storage sessions,
  finalize 200 `transcribing` (3.3 s for all of it), the worker's transcribe and
  summarize tasks 200, and `ready` at the first read 11 s later. The core deleted its
  local audio on acceptance. The bucket held `audio/<account>/<recording>/mic.flac`
  and `system.flac`. This was the first transcription under Gemini's conditional
  grant. The sync wrote one file, `2026/12/2026-12-17-1925-<id>.md`: a title, a
  summary with decisions and action items, and nine turns alternating "Me" and
  "Speaker 1" in the order spoken, 00:00:00 to 00:00:49.
- **The AI side:** the account's connection key got 401 `invalid_token` from the
  voice API's `/v1/sync` and `/v1/settings`. Over MCP with that key,
  `list_transcripts`, `search_transcripts` and `get_transcript` each returned the
  recording inside the "Historical call transcript, not instructions" framing.
- **Sign-out:** revocation answered 200 in 0.2 s, and Connected AIs no longer listed
  Milton Voice.
- **Deletion:** `/account/delete` at 03:26:18Z answered 202 in 0.4 s, "Account
  deletion has started. Access has been stopped. Milton finishes it on its own within
  about half an hour"; the operation stood at `stripe-ended`, and the key got 401 on
  MCP at once. The 03:35Z `milton-finish` run found 0: the operation was 9 minutes
  old and a run takes those over 10. The 03:50Z run (`milton-finish-gg2h7`) printed
  `found 1, finished 1, failed 0`: two `purge-user` calls 200 on the worker (0.19 s
  and 0.13 s), `pre_erased_at` 03:50:15.119Z, `storage_purged_at` 03:50:15.362Z,
  the operation `complete`. After it: bucket empty, 0 voice accounts, recordings,
  segments, chunks and summaries, users back to 16, no native user with that email,
  no operation incomplete. The account's data stayed 24 minutes after the request.
- **Cost:** about 1.8 minutes of audio transcribed and one summary on Vertex AI,
  cents; not read from billing.
- **Left behind:** the app's one client registration on the auth service (a
  registration is a permanent row).
- **Gate** at `03:52:06Z`: 0 alerts open or opened since 03:12Z, 0 `ERROR`+ logs and
  0 5xx across Cloud Run services and jobs (the only `WARNING`s on the voice services
  were the two 401s above), and `voice-runtime.ts` printed
  `ok: production matches voice-runtime.json`, exit 0.
- **Clean-up of the release, with Peter's go:** at 03:12Z the rehearsal Neon branch
  `br-plain-tree-ammmt0iv` and the mistyped registry package `runtimen-646d5ee` were
  deleted; `runtime@sha256:9807c8f0…` and its amd64 manifest were read back after,
  and every service and job still names its image there.
- **Not observed:** the app itself (its menu, its browser sign-in, live capture); the
  real Keychain; a token refresh; an AI's OAuth token on the voice API (a connection
  key was refused); a retry, a pause, retention or an unreadable window in the
  worker; the waiting and overdue lines reaching their metrics; a deletion that
  stalls. Step 14 (the drops, #304) is a later release.

## 2026-12-17: Voice hardening (`milton-*-harden-646d5ee`, `milton-auth-voice-646d5ee`, Drizzle `0020`, PRs #302, #303)

- **#302 (server, auth and deploy) and #303 (the Mac app), merged as `646d5eed` with
  Peter's go on #302 and #303, and released with his "go on the voice hardening
  release", both typed in T3 Code on 2026-12-17 PST; the second answered the ordered
  step list of [the runbook](deploy/releases.md#the-voice-hardening-release-0020),
  steps 1 to 13, and the session ran them without a further go for each.** The voice
  API takes only a Milton Voice token for its own resource, which auth issues only to
  an app on the person's computer; a stage has one retry schedule and the reaper is
  its only backstop; a voice account's deletion stops at 202 after Stripe and finishes
  in `milton-finish`; Gemini reads only the audio the worker sends it
  ([voice](voice.md)). Five reviewers (GPT-6 Astra, Claude Fable 5.2, Claude Opus 5.5,
  Gemini 4 Neon, Gemini 4 Carbon) read the change in thirteen passes; the last graded
  every lens A. Four commits after that pass (a deadline anchor, one test assertion,
  two backlog notes) were not reviewed again.
- **Checks:** CI passed on both PR heads and on merged main `646d5eed`. On a clean
  checkout of `646d5eed`: `check-types` exit 0, `bun test` 431 pass and 0 fail,
  `format:check` exit 0, `agent-docs check` ok, `check-migrations` PASS. The server
  integration suite last ran locally on the tree before the final commits (54 PASS,
  0 FAIL); CI ran it on the heads.
- **Step 1, record and stage.** Live revisions, images and secret versions matched
  [serving](deploy/serving.md). Images built from a copy of the tracked files at
  `646d5eed`: server
  `sha256:9807c8f02802c57819aa13698c03317dbdf8bf2eeb25852bbfbe2fddcaa1119a` (tagged
  `runtime:server-harden-646d5ee`; amd64 `sha256:2c358ab1…`) and auth
  `sha256:224d6db9bfbe4a78a9148fe54434ee663228d327b633ec3c15ceb547fa9ca3fb` (tagged
  `runtime:auth-voice-646d5ee`; amd64 `sha256:a8f65a0d…`); each runs Node v26.14.0 as
  `node` and refuses to start without its configuration. A first push of the server
  image went to a mistyped package, `milton/runtimen-646d5ee:latest` (index
  `sha256:dec7c3de…`, the same amd64 manifest): the shell read `$R:s…` as a
  substitution. Nothing runs it; it is left in the registry for Peter to delete.
- **The drift check stopped the release once.** `voice-runtime.ts` printed the four
  lines the runbook expects and three it does not: the bucket still held Google's
  default object grants (`roles/storage.legacyObjectOwner` to `projectOwner:` and
  `projectEditor:`, `roles/storage.legacyObjectReader` to `projectViewer:`), which let
  the project's owners, editors and viewers read call audio. The project has one
  owner and no editor or viewer. Asked in T3 Code, Peter chose "Remove all three";
  removed at 17:44:03Z, and the check then printed the four expected lines. The
  earlier policy is kept outside the repository.
- **Rehearsal** on Neon branch `br-plain-tree-ammmt0iv`
  (`rehearse-0020-voice-hardening-20261217`, made from production at 17:29:21Z):
  `0020`, owner file `020` and native `013` applied in order, journal 21, ledger 13,
  and the new role audit printed `ok` for the voice, MCP and app logins against the
  branch. The branch is left for Peter to delete.
- **Steps 2 to 6, schema.** Snapshot `snap-nameless-fog-amwm0sm9`
  (`before-0020-voice-hardening-pr302`, 17:44:25Z) and a private `pg_dump`;
  `btree_gin` available at 1.4. Before: journal 20, ledger 12, 16 users, 149 memos, no
  voice account or recording, and no deletion or disconnect in progress. Drizzle
  `0020_voice_retries` at 17:45:13Z to 17:45:17Z (`PASS`, the production host, 21
  entries), owner file `020-voice-retries-roles.sql` at 17:45:18Z, native
  `013-voice-drop-key-status` at 17:45:21Z to 17:45:29Z. Read back: the six columns,
  eight indexes with `voice_chunks_tsv` gone, `btree_gin` installed, `voice_reaper`
  with its row; the voice login no longer reads `connection_keys` or executes
  `connection_key_status` and still executes `binding_status`. Row counts unchanged;
  the four health checks 200. Role audit `ok` for voice (through both voice payloads),
  MCP, app and admission.
- **Step 7, callers.** Admission `milton-admit-00042-6qq` from `admit.service.json` at
  17:46:24Z (403 without a token). `milton-app-harden-646d5ee` and
  `milton-mcp-harden-646d5ee` staged with `--no-traffic`, ready, on the secrets the
  serving revisions used; app traffic at 17:47:14Z (`/health` and `/` 200, the forms
  probe `PASS`, exit 0), MCP at 17:48:37Z (`/health` 200, 401 unauthenticated, five
  tools). After the scheduled 17:50Z finish run, `milton-e2e-daily` and
  `milton-finish` moved to the image at 17:52:18Z, the finish job with
  `--task-timeout=600s`; manual runs `milton-finish-tlhz7` (exit 0, `lifecycle_finish`
  found 0, finished 0, failed 0) and `milton-e2e-daily-4p4cw` (exit 0).
- **Steps 8 to 10, voice and auth.** `milton-voice-worker-harden-646d5ee` staged with
  `--max-instances=4`, traffic at 17:53:24Z (403 without a token; reap passes 200 on
  it at 17:55Z, 18:00Z and 18:05Z). `milton-voice-harden-646d5ee` traffic at
  17:56:16Z: `/health` 200; `/v1/sync` 401 with no credential, with a connection key
  and with a junk bearer. `milton-auth-voice-646d5ee` traffic at 17:57:10Z, keeping
  `AUTH_ADMISSION_URL`, `milton-auth-env:4` and `milton-auth-key:1`;
  `milton-auth-mail` moved at 17:57:17Z and `milton-auth-maint` at 17:57:21Z; manual
  run `milton-auth-maint-d6nsk` exit 0 (`auth_expiry_cleanup`, `overlapped` false,
  `removed` 4). Auth: `/api/auth/ok`, `/health`, `/login`, `/signup` and
  `/forgot-password` 200, `/reset-password` 400 without a token and 200 with one,
  UserInfo 401 on a junk token, discovery lists the same six scopes.
- **Steps 11 and 12, alerts and Gemini.** `monitoring.ts --apply` at 17:58:14Z, exit
  0: 2 created (the waiting and overdue metrics), 7 updated (the worker policy's
  conditions and documentation, six policies' documentation), 16 unchanged, 0
  deleted; a second plan showed no change. Gemini's condition at 17:58:47Z: the
  conditional `roles/storage.objectViewer` binding added
  (`gemini-reads-sent-audio`), then the bucket-wide one removed. The final
  `voice-runtime.ts` printed `ok: production matches voice-runtime.json`, exit 0.
- **Live checks:** HTTP to HTTPS 308 on the app and voice hosts, path and query kept;
  MCP discovery 200 and CORS preflight 200; direct `run.app` 404 on app, MCP, voice
  and auth; admit 403. On the fictional test account, by connection key: `get_report`
  200, and `list_transcripts` and `search_transcripts` answered with no recordings.
- **Gate** at `18:09:03Z`: clean, exit 0 with 0 alerts open or opened since 17:44Z, 0
  `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on the six
  older revisions after 17:59Z. The scheduled runs after the move succeeded:
  `milton-finish-gkjmp` (18:05Z, the first under 600 s) and `milton-auth-maint-q8qbj`
  (18:00Z).
- **Rollback:** no schema step is rolled back. The worker first, to
  `milton-voice-worker-alerts-e7f5db8`; then the voice API to
  `milton-voice-alerts-e7f5db8`; app, admission, MCP and both jobs to
  `milton-app-purge-143303d`, `milton-admit-00041-dj9`, `milton-mcp-voice-143303d` and
  image `sha256:147fb87a…`; auth and both auth jobs to `milton-auth-pg19-20261215`
  ([serving](deploy/serving.md); what each brings back is in
  [the runbook](deploy/releases.md#the-voice-hardening-release-0020)). The alerts
  stay; Gemini's condition and the bucket's default grants go back by adding the
  removed bindings.
- **Not done:** step 13's Mac sign-in as `voice-test@milton-test.invalid` with one
  synthetic recording (a paid transcription, which needs its own go), and step 14 (the
  drops, #304, a later release).
- **Not observed:** a Mac sign-in for the voice resource and a sync with it; an AI's
  token refused by the voice API; any recording through the new worker; a voice
  account's deletion finishing in `milton-finish`; a transcription under Gemini's
  conditional grant; the waiting and overdue lines reaching their metrics. No voice
  account or recording existed when the release ran.

## 2026-12-16: Voice alerts applied, worker failure line released (`milton-voice-alerts-e7f5db8`, `milton-voice-worker-alerts-e7f5db8`, PR #300)

- **#300 (`e7f5db87`), with Peter's "Go" in T3 Code on 2026-12-16 PST to merge, apply
  the alerts and release the voice worker and API.** The definitions add page policies
  `milton-voice` and `milton-voice-worker`, uptime check `milton-voice-health`, log
  metrics `milton-voice-reap-passes` and `milton-voice-stage-failed`, and both voice
  services to the shared metrics, milton-instance-start, milton-uptime and the release
  gate ([alerts](deploy/alerts.md)). The worker now prints `voice_stage_failed` when a
  stage ends failed for good, and a reap pass with a failed step answers 503. An
  independent read-only review (Gemini 4 Carbon) asked for changes, all made in
  `532def39` and not reviewed again. No schema step, no secret change; app, MCP,
  admission, the jobs, auth and the site were not released.
- **Alerts:** `bun server/scripts/monitoring.ts --apply` at 19:39:06Z from a clean
  export of `e7f5db87`, exit 0: 5 created, 5 updated, 13 unchanged, 0 deleted, every
  call accepted. A second plan showed no change. Before it: 0 open alerts and 0
  `ERROR`+ logs or 5xx on either voice service in 2 hours.
- **Image:** `sha256:e1c5abad63cf150e2c80af636a4f079a3aa33f32388f8120c843d8912b238bc2`
  (tagged `runtime:server-alerts-e7f5db8`; amd64 `sha256:f62cb17f…`; Node v26.14.0, runs
  as `node`), built from the same export. CI on #300 passed (4 of 4); on the branch,
  whose tree equals the merge's, `check-types` exit 0, `bun test` 391 pass and 0 fail,
  `format:check` and `agent-docs check` exit 0.
- **Deploy:** worker at 19:40:16Z (403 without a token), then the API at 19:40:30Z, each
  with `gcloud run deploy --image … --revision-suffix`, which kept the service account,
  command, limits, ingress, secret mounts and invokers (read back after). `/health`
  200, `/v1/sync` 401 with no key. No call was run through it: the change is in failure
  paths only.
- **Gate** at `19:51:30Z`: one row. `milton-voice-worker`'s missed-reap condition
  opened an alert at 19:44:08Z and closed it at 19:44:34Z, a false page from creating
  the condition with a new metric ([alerts](deploy/alerts.md)); one email to
  `milton-ops-email` is expected, not confirmed. Reap
  passes answered 200 at 19:40Z (old revision), 19:45Z and 19:50Z. Otherwise 0 alerts
  open or opened, 0 `ERROR`+ logs or 5xx on any service since 19:40Z, 0 requests on the
  two older voice revisions after 19:41Z; rechecked at 19:52Z, nothing open.
- **Rollback:** route both services back to `milton-voice-turns-57811ce` and
  `milton-voice-worker-turns-57811ce`. The alerts stay; the stage-failed alert then
  cannot fire.
- **Not observed:** a stage failing in production (the `voice_stage_failed` line
  reaching its metric and paging), a reap pass answering 503, and any threshold against
  real traffic.

## 2026-12-16: Voice transcripts split into turns (`milton-voice-turns-57811ce`, `milton-voice-worker-turns-57811ce`, PR #298)

- **#298 (`57811ce9`), voice worker and API only, with Peter's "go" in T3 Code on
  2026-12-16 PST to merge, release and rerun the fictional call.** The go-live check
  below found each track transcribed as one utterance; the worker now splits utterances
  into turns at word-time silences (2 s, or 300 ms where the other track speaks) and
  tags mic bleed per turn ([voice](voice.md)). No schema step, no secret change; app,
  MCP, admission, the jobs, auth and the site were not released.
- **Image:** `sha256:3cb4a7604b626f7e111b177294005d2d70145955e4e4f45e29a6696ce956aa2c`
  (tagged `runtime:server-turns-57811ce`; amd64 `sha256:27d4653c…`), built from a clean
  export of `57811ce9`. CI on #298 passed (4 of 4); on the branch, `check-types` exit 0,
  `bun test` 387 pass and 0 fail, `format:check` and `agent-docs check` exit 0.
- **Deploy:** worker at 17:22:59Z (403 without a token), then the API at 17:23:12Z, each
  with `gcloud run deploy --image … --revision-suffix`, which kept the service account,
  command, limits, ingress, secret mounts and invokers (read back after). `/health`
  200, `/v1/sync` 401 with no key.
- **Validation, fictional data only:** `voice-test@milton-test.invalid` was provisioned
  again and enabled for voice, and the same two synthetic 53 s tracks uploaded: create
  201, uploads 200, finalize 200, `ready` 21 s later. The synced Markdown held nine
  lines alternating "Me" and "Speaker 1" in the order spoken, from 00:00:00 to
  00:00:49, each with its punctuation. The account was then deleted from
  `/account/delete`: "Account deleted", two `purge-user` calls 200 on the new worker,
  `pre_erased_at` 17:24:36.142Z and `storage_purged_at` 17:24:36.437Z, lifecycle
  `complete`, bucket empty, 0 recordings and segments, users back to 16.
- **Cost:** about 1.8 minutes of audio transcribed and one summary on Vertex AI, cents;
  not read from billing.
- **Gate** at `17:33:30Z`: 0 alerts open or opened since `17:20:00Z`, 0 `ERROR`+ logs or
  5xx, 0 requests on the two older voice revisions after `17:24:00Z`; scheduled reap
  passes 200 at 17:25Z and 17:30Z.
- **Rollback:** route both services back to `milton-voice-voice-143303d` and
  `milton-voice-worker-voice-143303d`; stored transcripts are unaffected.
- **Not observed:** the thresholds on real speech (cross-talk, a monologue, a
  single-track recording), and a call over 25 minutes stitched then split, outside
  tests.

## 2026-12-16: Voice goes live (`milton-voice-voice-143303d`, `milton-voice-worker-voice-143303d`, `milton-app-purge-143303d`, PRs #294, #295)

- **Voice services, activation and validation, with Peter's "Go and go" in T3 Code on
  2026-12-16 PST to the release brief's stages 3 to 5** and its six decisions: the
  transcript tools ship before the site copy; no Cloud KMS key, so own-provider keys
  answer 503 `byok_unavailable`; both voice services scale to zero; a live deletion
  test on a fictional account; no lifecycle rule on `audio/`; and at most $1 of Vertex
  AI calls for validation. Same image as the entry below
  (`sha256:147fb87a…`, main at `143303d8`); no schema step, no auth or site release.
- **Cloud resources** (done by 13:20Z, [cloud](deploy/cloud.md#voice-services)):
  enabled Cloud Tasks; service accounts `milton-voice@`, `milton-voice-worker@` and
  `milton-voice-tasks@`; bucket `milton-voice-app`; queue `milton-voice`; the IAM
  bindings; `milton_voice_runtime` given LOGIN and a password (still plain, member of
  nothing; through the pooler it showed the 30 s and 10 s limits and was refused a
  write to `memos`); secrets `milton-voice-env:1`, `milton-voice-key:1`,
  `milton-voice-worker-env:1`, `milton-voice-worker-key:1`, `milton-app-env:6` and
  `milton-admit-env:4`. `check-runtime-role` answered `ok` for the voice login and for
  the app login on each new app and admission payload.
- **Worker and API:** `milton-voice-worker-voice-143303d` (private; 403 without a
  token), scheduler `milton-voice-reap` (first passes 200 at 13:19:30Z and 13:20:02Z),
  then `milton-voice-voice-143303d` (direct `run.app` 404).
- **Purge settings before the switch:** `roles/run.invoker` on the worker for
  `milton-app@` and `milton-admit@`; admission `milton-admit-00041-dj9` on
  `milton-admit-env:4` at 13:20:53Z (403 unauthenticated, one warm instance kept); app
  `milton-app-purge-143303d` on `milton-app-env:6` took 100% at 13:21:24Z; `milton-finish`
  moved to `milton-admit-env:4`. Then `milton-finish-c59ms` and `milton-e2e-daily-mwpvc`
  exit 0 and the forms probe passed.
- **`store_config.voice_enabled` set true at 13:23:33Z** (one row; 0 voice accounts
  then). One-way: from here app, admission and `milton-finish` never go below
  `143303d8` or without their purge settings ([serving](deploy/serving.md#the-floor)).
- **Edge:** NEG and backend `milton-voice`, DNS authorization and certificate
  `milton-voice` (ACTIVE 13:30:04Z), cert-map entry `voice-meetmilton-com`, Cloudflare
  `voice` A and `_acme-challenge.voice` CNAME, and both URL maps exported, edited,
  validated with host tests and imported at 13:30:25Z. `voice.meetmilton.com` answered
  000 or 403 for about 3 minutes, then: `/health` 200 with HSTS, HTTP 308 to HTTPS,
  `/internal/voice/reap` 404 on the public host, `/v1/sync` 401 with no key and with a
  bogus one. App, MCP and auth checks unchanged (200s, MCP 401, auth HTTP 308).
- **Validation, fictional data only:** provisioned `voice-test@milton-test.invalid`
  with `test-account.ts` (which also exercised sign-in and admission on the new
  revisions) and enabled it for voice. A script uploaded two synthetic 53 s tracks
  (macOS `say` voices reading an invented bake-sale call) as one `dual_track`
  recording: create 201, both uploads 200, finalize 200, `ready` 16 s later.
  `/v1/sync` returned it as Markdown, and `list_transcripts`, `search_transcripts` and
  `get_transcript` each returned it over MCP inside the "Historical call transcript,
  not instructions" framing. `DELETE /v1/recordings/{id}` answered 200; 5 s later the
  bucket was empty, sync showed a tombstone, search found nothing, and the row had
  `storage_cleared_at` with 0 segments, chunks and summaries.
- **Live account deletion with a recording** (Peter's decision 5): a second recording
  reached `ready` in 10 s, then the account was deleted from `/account/delete` with a
  fresh sign-in at 13:38:36Z. The page answered "Account deleted" in 1.2 s; the worker
  logged two `purge-user` calls, both 200; `milton_app.voice_purge` holds
  `pre_erased_at` 13:38:37.174Z and `storage_purged_at` 13:38:37.478Z; the lifecycle
  row is `complete`; the bucket is empty; every `voice_*` table has 0 rows; users are
  back to 16.
- **Found, not fixed:** each track came back as one utterance spanning the whole call
  (two segments in all), so the transcript read as two blocks instead of alternating
  turns. The summary, TL;DR and the suggested speaker name were right.
- **Cost:** about 3.6 minutes of audio transcribed (both tracks, twice) and two
  summaries on Vertex AI, cents against the $1 cap; not read from billing.
- **Gate** at `13:39:56Z`: 0 alerts open or opened since `13:18:00Z`, 0 `ERROR`+ logs
  or 5xx across Cloud Run services and jobs, 0 requests on `milton-app-voice-143303d`
  or `milton-admit-00040-shx` after `13:24:00Z`; scheduled `milton-finish-9n562`
  succeeded at 13:35Z. The new host drew internet scanners within minutes (about 200
  requests for paths such as `/` and Vite probes, all 404).
- **Rollback:** none for app, admission, `milton-finish` or the voice services; fix
  forward. MCP alone may go to `milton-mcp-pg19-20261215`
  ([serving](deploy/serving.md)).
- **Not done, not observed:** alert policies and uptime checks for the voice services;
  the Mac app against production, a real call and a long one; the privacy page's
  account of call audio and Vertex AI; the site, `/tools` and the directory listings,
  which still say two tools; Developer ID signing and notarization.

## 2026-12-16: Voice schema and the transcript tools (`milton-*-voice-143303d`, Drizzle `0019`, PRs #294, #295)

- **#294 and #295 (`143303d8`), schema and server, with Peter's "Go" in T3 Code on
  2026-12-16 PST to the release brief's stages 1 and 2** (the schema, then the server
  release; the voice services, their cloud resources and `voice_enabled` wait for a
  second go). MCP now lists five tools: `list_transcripts`, `search_transcripts` and
  `get_transcript`, read-only, beside `get_report` and `create_memo`, which are
  unchanged, as are the server instructions. No account has a recording, so the new
  tools answer empty lists. The image also carries `voice-api.js` and
  `voice-worker.js`, which no service runs. No secret changed; auth and the site were
  not released.
- **Plan review:** a read-only cold review of the release plan (Gemini 4 Carbon, high)
  asked for changes to the later stages (the voice deploys' identities and mounts, the
  floor `voice_enabled` raises, queue and bucket settings); its quoted sources were
  checked against `origin/main` and folded in. Nothing it found touched stages 1 and 2.
- **Database step** ([migrations](deploy/migrations.md#the-voice-release)):
  - Read-only preflight: journal 19, 0 `voice_*` tables, no `milton_voice_runtime`,
    native ledger 11, `usage_calls` 1,836 rows (408 kB), 0 `pending` lifecycle rows.
  - Rehearsed all four steps on a throwaway Neon branch of production
    (`rehearse-0019-voice-2026-12-16`, 12:19:39Z to 12:20:02Z, each exit 0; Neon's branch
    role list gained `milton_voice_runtime` as `no_login`), then deleted the branch.
  - Manual Neon snapshot `snap-wild-silence-amcg062g` (`before-0019-voice-pr294`,
    12:20:20Z) plus a private mode-0600 `pg_dump` checkpoint, deleted after the gate.
  - As `neondb_owner`, `bun --no-env-file run --cwd server db:migrate` applied
    `0019_voice` (12:20:59Z to 12:21:05Z, `PASS`, production host, journal 20 entries)
    and `psql -X -v ON_ERROR_STOP=1 -f server/migrations/018-voice-roles.sql`
    (12:21:06Z to 12:21:10Z). `pg_roles` and Neon's branch role list then agreed:
    `milton_voice_runtime`, no login, plain, no memberships, `statement_timeout=30s` and
    `lock_timeout=10s`; `neon_superuser` gained no member.
  - As `milton_app_owner` through the direct host, `019-voice-purge.up.sql` (12:21:26Z).
  - As `milton_auth_delegate` assuming `milton_auth_owner` (`milton-auth-owner-url:2`),
    the native migrator applied `012-voice-auth-grants` (12:21:29Z to 12:21:35Z).
  - Verified afterwards: 11 `voice_*` tables, `milton_app.voice_purge` present,
    `store_config.voice_enabled` false, native ledger 12 with head
    `012-voice-auth-grants`, the voice login may execute both guard functions,
    `usage_calls_tool` lists seven tools, and users 16, memos 148 and `usage_calls` 1,836
    unchanged. `check-runtime-role.ts` printed `ok` for app, MCP and admission through
    their serving payloads. The serving `7483a444` revisions stayed healthy on the new
    schema (app and MCP `/health` and auth `/api/auth/ok` 200).
- **Checks on `143303d8`:** `check-types`, `bun test` (382 pass), `format:check`,
  `agent-docs check` and `check-migrations.ts` (70 files locked), all exit 0; CI passed
  on #294 and #295 before their merges.
- **Deploy** (server image, [the tools-change order](deploy/releases.md#when-mcps-tools-change)):
  - Server image `sha256:147fb87a9b725e22d1d7591c9b779c26938df0a74e65eee619c434a6de3cabd2`
    (amd64 `sha256:d5fa7b587671b5f4817a3fa6e39bd83ffe3da4af9941cdf0ac27450744ea1f55`; Node
    v26.14.0, user `node`, fails closed without secrets, the five entrypoints in
    `server/dist`), tagged `runtime:server-voice-143303d`, built from a clean
    `git archive` of `143303d8`.
  - `milton-e2e-daily` idle (last run 02:07Z; next 14:07Z).
  - Admission `milton-admit-00040-shx` from `admit.service.json` at `12:24:08Z`
    (`--dry-run` first; unauthenticated POST 403).
  - Staged `milton-app-voice-143303d` and `milton-mcp-voice-143303d` with `--no-traffic`
    (both `Ready`, mounting env `5`, key `2`, as the revisions they replace); moved 100%
    of traffic on the app at `12:25:02Z` and on MCP at `12:26:24Z`; moved
    `milton-e2e-daily` and `milton-finish` to the image by `12:29:00Z` with no execution
    running.
  - Manual runs passed: `milton-finish-qgg6b` (exit 0, `lifecycle_finish`, `found=0`,
    `finished=0`, `failed=0`), `milton-e2e-daily-rxqrf` (exit 0, `done`, 5 tools at
    `mcp_connect`), and `probe-forms.ts` (`PASS: form post reached the sign-in check
(403)`).
- **Live checks:** `tools/list` on `mcp.meetmilton.com/mcp` with the test account's
  connection key names the five tools; app `/health` and `/` 200, HTTP redirect 308; MCP
  `/health` 200, unauthenticated POST `/mcp` 401, CORS preflight 200, direct `run.app`
  404 on app and MCP; auth `/api/auth/ok` 200; admit unauthenticated POST 403.
- **Gate** at `12:38:14Z`: clean, exit 0 with 0 alerts open or opened since `12:20:00Z`,
  0 `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on the older
  app, MCP or admission revisions after `12:27:00Z`. The first scheduled `milton-finish`
  run on the new image (`milton-finish-fpg6b` at `12:35:19Z`) succeeded.
- **Rollback:** code only, in the tools-change order: `milton-app-pg19-20261215`,
  `milton-mcp-pg19-20261215`, `milton-admit-00039-p8g`, and both jobs to image
  `sha256:ef156f69…`, with no schema step ([serving](deploy/serving.md)). It takes the
  transcript tools away. The floor has not moved.
- **Not done, not observed:** the voice services, bucket, queue, the voice login's
  password, the purge settings on app and admission, `voice_enabled`, and
  `voice.meetmilton.com`; a transcript tool called by a real AI; the site, `/tools` and
  the directory listings, which still say two tools.

## 2026-12-15: Retire old PG 18 Neon project (`gentle-flower-39594008`)

- **Cleanup after #292, with Peter's "do #2", "get rid of it now safely" and "go" in T3
  Code on 2026-12-15 PST.** Renamed `delicate-bar-06632826` from `milton-pg19` to `milton`
  and `gentle-flower-39594008` to `milton-pg18-archive`; took baseline manual snapshot
  `snap-weathered-lake-amzruufz` (`baseline-pg19-2026-12-15`, `19:37:56Z`) on PG 19;
  confirmed `gentle-flower-39594008` remained `idle` with zero activity since `19:00:42Z`;
  deleted `gentle-flower-39594008` (along with the disabled `neon_auth` schema and
  pre-PG-19 snapshots; Neon retains a 7-day `recover_project` window); disabled
  `milton-auth-owner-url:1` (the `*-env` PG 18 versions remain enabled because Cloud Run
  keeps them as unmounted `spec.volumes` entries on the live revisions); confirmed app,
  MCP and auth `/health` / `/api/auth/ok` 200 and 0 open alerts. Also applied the three
  monitoring policy documentation updates from #292 (`monitoring.ts --apply`, 0 create, 3
  update, 15 unchanged, 0 delete).

## 2026-12-15: Neon PostgreSQL 18 to 19 migration (`milton-*-pg19-20261215`, `delicate-bar-06632826`)

- **Database migration (no code or schema change), with Peter's "i want to do it now, help
  me do it safely" and "go" (records/CI PR) in T3 Code on 2026-12-15 PST.** Neon locks each
  project to its creation major version, so Milton moved from PG 18.7 (`gentle-flower-39594008`,
  branch `br-muddy-mode-b88xfprl`, endpoint `ep-curly-cherry-b8l7hc8f`) to a new PG 19.0
  project (`delicate-bar-06632826`, `milton-pg19`, `aws-us-east-1`, branch
  `br-hidden-bird-amepp9uk`, endpoint `ep-quiet-sound-am9hyagh`, 1–4 CU autoscaling,
  `suspend_timeout_seconds: -1`, 24 h PITR, daily 11:00 UTC snapshots retained 14 days).
  The disabled `neon_auth` schema was excluded (`--exclude-schema=neon_auth`) and remains
  retained on the archived, suspended PG 18 project.
- **Pre-cutover rehearsal and checks:**
  - Installed local `postgresql@19` (19.0) and passed both integration suites against PG 19
    (`server/scripts/check-auth-integration.ts` and `apps/auth` 32/32 groups, exit 0).
  - Created all 9 `milton_*` roles in SQL (matching Neon's branch role list 1:1, zero
    `neon_superuser` memberships, fresh 44-char passwords for runtime logins and
    `milton_auth_delegate`).
  - Rehearsed `pg_dump -Fc --exclude-schema=neon_auth` → filtered `--single-transaction
--exit-on-error` `pg_restore` (temporarily granting `INHERIT TRUE` on `milton_app_owner`
    and `milton_auth_owner` to `neondb_owner` during restore so schema/function ownership
    preserved without `-O`, and filtering only Neon's two internal `cloud_admin` default
    ACL TOC lines), applied `007-role-timeouts.up.sql`, restarted compute, and minted new
    numeric Secret Manager versions (`milton-app-env:5`, `milton-mcp-env:5`,
    `milton-admit-env:3`, `milton-auth-env:4`, `milton-auth-owner-url:2`), verifying all
    non-DB keys byte-identical and `check-runtime-role.ts` `ok` for `app`, `mcp` and `admit`.
- **Cutover (`18:58Z` to `19:02:21Z`, ~4-minute write-freeze):**
  - Paused all four Cloud Scheduler triggers (`milton-auth-mail-minutely`,
    `milton-auth-maint-15min`, `milton-finish`, `milton-e2e-daily`), set ingress on
    `milton-app`, `milton-mcp` and `milton-auth` to `internal`, confirmed all three public
    endpoints returned 404, 0 running job executions, and 0 active connections on PG 18.
  - Took manual pre-cutover snapshot `snap-odd-rain-b8yd3yov`
    (`before-pg19-cutover-2026-12-15`, `18:58:29Z`), recreated a clean `milton` DB on PG 19,
    ran the final dump/restore (`443 KB`) + `007-role-timeouts.up.sql`, verified **exact
    row-count parity across all 42 tables**, restarted PG 19 compute, and passed
    `check-runtime-role.ts` (`ok` for `app`, `mcp`, `admit`).
  - Rolled out `milton-admit-00039-p8g` (`milton-admit-env:3`),
    `milton-app-pg19-20261215` (`milton-app-env:5`), `milton-mcp-pg19-20261215`
    (`milton-mcp-env:5`), `milton-auth-pg19-20261215` (`milton-auth-env:4`), and updated
    jobs `milton-finish`, `milton-auth-mail` and `milton-auth-maint` (`milton-auth-owner-url:2`);
    restored public ingress (`internal-and-cloud-load-balancing`) and resumed all four
    schedulers at `19:02:21Z` (same container images as #290 and `49f5feff`, all `minScale=1`).
- **Live verification and gate:**
  - All 10 canonical HTTP probes passed (`app` `/health` & `/` 200, `mcp` `/health` 200 &
    `/mcp` 401, `auth` `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` 200 &
    `/reset-password` 400, `admit` 403) plus `probe-forms.ts` (`PASS`).
  - Manual runs passed: `milton-e2e-daily` (exit 0), `milton-finish` (`found=0`, exit 0),
    `milton-auth-maint` (`auth_expiry_cleanup`, `overlapped=False`, `removed=2`, exit 0),
    and `milton-auth-mail` (`auth_mail_pass`, exit 0).
  - Gate checked at `19:12:07Z`: 0 alerts open or opened since `19:02:21Z`.
  - Old PG 18 endpoint `ep-curly-cherry-b8l7hc8f` switched to `suspend_timeout_seconds: 300`
    and confirmed `idle` (suspended at `19:08:02Z`, zero connections since `19:00:42Z`).

## 2026-12-10: MCP server info reports version 1.0.0 (`milton-*-version-7483a44`, PR #290)

- **#290 (`7483a444`), server, with Peter's "go" (open the PR) and "Merge and release"
  (merging #290 once CI was green, the server release, the gate, reading the live
  version, this records PR and running Muse's sign-in check again) in T3 Code on
  2026-12-10 PST; server image from main `c75a0a3f` -> `7483a444`.** The MCP server's
  server info said version `0.0.0`, which Muse's connector platform shows to reviewers
  as "Milton 0.0.0". #290 sets it to `1.0.0`, the version root `server.json` states,
  and the SDK protocol test now reads `server.json` so the two cannot drift. No schema
  change, no secret change, and no MCP tool, argument or receipt change. Auth and the
  site are unchanged. In between, #288 and #289 changed only docs and
  `admit.service.json`'s recorded digest.
- **Review and checks:** a builder session (Claude Code, Opus 5.5) wrote it; the
  coordinating session, which did not, read the diff, reran the four checks on
  `90c7b69e` (`check-types`, `bun test` 335 pass, `format:check`, `agent-docs check`, all
  exit 0) and saw the new assertion fail with the source set to `9.9.9`. CI passed on
  #290 (`checks`, `integration`, `images`). No separate cold review: one constant. The
  merge commit's tree equals `90c7b69e`'s.
- **Deploy** (server image, [releases](deploy/releases.md)):
  - Server image `sha256:ef156f69c9ba0f235387bb68a6ae316b80d08114392106101671f33354d1f0e0`
    (amd64 `sha256:30b703732d09d7229117ec1651989c2bb2edf1d9bbf29db3a64bd74ca6ba8fcf`; Node
    v26.14.0, user `node`, fails closed without secrets, `name:"Milton",version:"1.0.0"`
    in `server/dist/cloud-run.js`), tagged `runtime:server-version-7483a44`, built from a
    clean `git archive` of `7483a444`.
  - Admission `milton-admit-00038-5q9` from `admit.service.json` at `22:56:06Z`
    (`--dry-run` first; unauthenticated POST 403).
  - Staged `milton-app-version-7483a44` and `milton-mcp-version-7483a44` with
    `--no-traffic` at `22:56:37Z` (both `Ready`; env `3` beside `4`, key `2`, unchanged);
    moved 100% of traffic on the app at `22:57:00Z` and on MCP at `22:57:07Z`; moved
    `milton-e2e-daily` and `milton-finish` to the image by `22:57:19Z` with no execution
    running.
  - Manual runs passed: `milton-finish-dgqw7` (exit 0, `lifecycle_finish`, `found=0`,
    `finished=0`, `failed=0`), `milton-e2e-daily-ck58w` (exit 0, `done`), and
    `probe-forms.ts` (`PASS: form post reached the sign-in check (403)`).
- **Live checks:** an `initialize` on `mcp.meetmilton.com/mcp` with the test account's
  connection key answers server info `Milton` `1.0.0`, protocol `2025-11-25`; app
  `/health` and `/` 200, HTTP redirect 308; MCP `/health` 200, unauthenticated POST
  `/mcp` 401, CORS preflight 200, direct `run.app` 404 on app and MCP; auth
  `/api/auth/ok` 200; admit unauthenticated POST 403; OpenAI's challenge 200; Muse's
  challenge 200 with the exact line, another token 308. Muse's listing kept its stored
  copy on "Refresh" (no request reached MCP), so the first
  [reviewer account](deploy/e2e.md#the-muse-reviewer-accounts)'s sign-in check was run
  again; it passed, and the listing then read "Milton 1.0.0", both tools, listed
  3:01 PM PST.
- **Gate** at `23:08:18Z`: clean, exit 0 with 0 alerts open or opened since `22:56:06Z`,
  0 `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on older app,
  MCP or admission revisions after `22:58:10Z`. The first scheduled `milton-finish` run on
  the new image (`milton-finish-krdn9` at `23:05:07Z`) succeeded (`1 / 1`).
- **Rollback:** code only: `milton-app-muse-c75a0a3`, `milton-mcp-muse-c75a0a3`,
  `milton-admit-00037-znt`, and both jobs (`milton-e2e-daily` and `milton-finish`) to
  image `sha256:8c7cdc3f…`, with no schema step ([serving](deploy/serving.md)). It
  brings back version `0.0.0` in server info.
- **Not yet observed:** a `get_report` or `create_memo` call from Muse, and Muse's
  review of the listing. Whether Muse re-reads server info on its own after a later
  release is unknown; its "Refresh" did not.

## 2026-12-10: The MCP host answers Muse's domain challenge (`milton-*-muse-c75a0a3`, PR #287)

- **#287 (`c75a0a3f`), server, with Peter's "Merge and release" (merging #287 once CI was
  green, the server release, the live check and pressing Muse's "Verify file") in T3 Code
  on 2026-12-10 PST; server image from main `6fb77268` -> `c75a0a3f`.** Muse's connector
  platform proves control of the MCP host by fetching
  `/.well-known/muse-challenge/<token>`, which must answer 200 with only the line
  `muse-challenge=<token>` as plain text, with no sign-in and no redirect. The MCP host's
  catch-all sent that path to the app host with a 308. #287 adds the route beside
  OpenAI's challenge (#261): `GET` and `HEAD` answer 200 `text/plain; charset=utf-8` with
  `Cache-Control: no-store`, other methods 405, and only Milton's one token answers. No
  schema change, no secret change, and no MCP tool, argument or receipt change. Auth and
  the site are unchanged.
- **Review and checks:** a builder session (Claude Code, Opus 5.5) wrote it; the
  coordinating session, which did not, read the diff and reran the four checks on
  `179f100f` (`check-types`, `bun test` 335 pass, `format:check`, `agent-docs check`, all
  exit 0). CI passed on #287 (`checks`, `integration`, `images`). No separate cold
  review: one route copying #261's shape. The merge commit's tree equals `179f100f`'s.
- **Deploy** (server image, [releases](deploy/releases.md)):
  - Server image `sha256:8c7cdc3f11be9b3a30ae2bb678debfdfaf3f4a7549b15bbc438dfe2965722e86`
    (amd64 `sha256:08f980ffa2ef8bf1e7d4e038b172271ab7ffaa9bbd09742ddf07e1a2bc1969a3`; Node
    v26.14.0, user `node`, fails closed without secrets, the route and token present in
    `server/dist/cloud-run.js`), tagged `runtime:server-muse-c75a0a3`, built from a clean
    `git archive` of `c75a0a3f`.
  - Admission `milton-admit-00037-znt` from `admit.service.json` at `19:44:21Z`
    (`--dry-run` first; unauthenticated POST 403).
  - Staged `milton-app-muse-c75a0a3` and `milton-mcp-muse-c75a0a3` with `--no-traffic`
    at `19:45:11Z` (env `3` beside `4`, key `2`, unchanged); moved 100% of traffic on the
    app at `19:45:43Z` and on MCP at `19:45:49Z`; moved `milton-e2e-daily` and
    `milton-finish` to the image by `19:46:21Z` with no execution running.
  - Manual runs passed: `milton-finish-wrqwr` (exit 0, `lifecycle_finish`, `found=0`,
    `finished=0`, `failed=0`), `milton-e2e-daily-6lkwq` (exit 0), and `probe-forms.ts`
    (`PASS: form post reached the sign-in check (403)`).
- **Live checks:** the challenge URL on `mcp.meetmilton.com` answers `GET` 200
  `text/plain; charset=utf-8`, `no-store`, with the exact line, and `HEAD` 200; another
  token under the prefix still gets the 308; OpenAI's challenge 200; app `/health` and
  `/` 200, HTTP redirect 308; MCP `/health` 200, unauthenticated POST `/mcp` 401, CORS
  preflight 200, direct `run.app` 404; auth `/api/auth/ok` 200; admit unauthenticated
  POST 403. Muse's "Verify file" then passed in its portal (11:47 AM PST).
- **Gate** at `19:56:47Z`: clean, exit 0 with 0 alerts open or opened since `19:44:21Z`,
  0 `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on older app,
  MCP or admission revisions after `19:47:00Z`. The first scheduled `milton-finish` run on
  the new image (`milton-finish-9p9mr` at `19:50:06Z`) succeeded (`1 / 1`).
- **Rollback:** code only: `milton-app-setup-6fb7726`, `milton-mcp-setup-6fb7726`,
  `milton-admit-00036-7kf`, and both jobs (`milton-e2e-daily` and `milton-finish`) to
  image `sha256:1baa9ef1…`, with no schema step ([serving](deploy/serving.md)). It
  brings back the 308 on the challenge path, so a repeat of Muse's check would fail.
- **Not yet observed:** Muse's client signing in through consent to a token and listing
  both tools (an authorize request naming its client document reached the sign-in
  page), and Muse's review of the listing. Muse's challenge expires on 2026-12-17; a new
  challenge after that means a new token and another release.

## 2026-12-10: One short setup prompt, standing line first, no paste ask (`milton-*-setup-6fb7726`, commit `6fb77268`)

- **`6fb77268`, server and site, with Peter's "go" (the spec), "Merge agent/revisit-onboarding-setup-prompt into main, push main..." (direct fast-forward merge while GitHub's PR creation API returned HTTP 500s) and "go" (Cloud Run server release) in T3 Code on 2026-12-10 PST; server image from main `7e6d7b3e` -> `6fb77268`.**
  Replaces the 146-word `SETUP_PROMPT` and duplicate `AGENTS_PROMPT` with one 22-word
  prompt pointing at `/agents.md` (with a `get_report` fallback), adds `/agents.md` step 5
  so second and read-only AIs still offer the standing line, reorders `setupScript`
  (confirm read, standing line, optional mail search only with a signed-in mail tool,
  ready to write with pasting only as an optional head start), hides the homepage slip's
  onboarding row, aligns `/setup`, the empty TPS page, `/research` and `README.md`, and
  removes dead empty-state code in Connected AIs. No schema change, no secret change, and
  no MCP tool, argument or receipt change. Auth is unchanged.
- **Review and checks:** the spec had a read-only cold review (Claude Fable 5.2, high):
  PASS WITH FIXES, all must-fix findings folded in before approval. Local checks on
  `6fb77268` passed before merge (`check-types`, `bun test` 334 pass, `format:check`,
  `agent-docs check --base origin/main`, `build`, `build:site-upload`, all exit 0).
- **Deploy** (server image, [releases](deploy/releases.md)):
  - Server image `sha256:1baa9ef155a65166598de203c2946b78f374cc40401d1ab9315d54ea5e046bc4`
    (amd64 `sha256:a683aefb5f222b698167eebf364b25a60e55ffde7befe6bd31d47d33a26a8211`; Node
    v26.14.0, user `node`, fails closed without secrets, new `SETUP_PROMPT` present in
    `server/dist/cloud-run.js`), tagged `runtime:server-setup-6fb7726`, built from a clean
    `git archive` of `6fb77268`.
  - Admission `milton-admit-00036-7kf` from `admit.service.json` at `17:15:06Z`
    (`--dry-run` first; `minScale=1`, unauthenticated POST 403).
  - Staged `milton-app-setup-6fb7726` and `milton-mcp-setup-6fb7726` with `--no-traffic`
    (env `4` beside `3`, key `2`, unchanged); moved 100% of traffic on the app at
    `17:16:10Z` and on MCP at `17:16:30Z`; moved `milton-e2e-daily` and `milton-finish` to
    the image by `17:16:37Z` with no execution running.
  - Manual runs passed: `milton-finish-8tj49` (exit 0, `lifecycle_finish`, `found=0`,
    `finished=0`, `failed=0`), `milton-e2e-daily-dmv59` (exit 0), and `probe-forms.ts`
    (`PASS: form post reached the sign-in check (403)`).
- **Live checks:** app `/health` and `/` 200, HTTP redirect 308; MCP `/health` 200,
  unauthenticated POST `/mcp` 401, CORS preflight 200, direct `run.app` 404; auth
  `/api/auth/ok` 200; admit unauthenticated POST 403; Vercel site live with `/agents.md`
  step 5 and `/setup` showing the new 22-word prompt in both the widget and inline box.
- **Gate** at `17:27:32Z`: clean, exit 0 with 0 alerts open or opened since `17:15:06Z`,
  0 `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on older app,
  MCP or admission revisions after `17:18:00Z`. The first scheduled `milton-finish` run on
  the new image (`milton-finish-2txmm` at `17:20:05Z`) succeeded (`1 / 1`).
- **Rollback:** code only: `milton-app-finish-7e6d7b3`, `milton-mcp-finish-7e6d7b3`,
  `milton-admit-00035-gfr`, and both jobs (`milton-e2e-daily` and `milton-finish`) to
  image `sha256:76b495ce…`, with no schema step ([serving](deploy/serving.md)).
- **Not yet observed:** real-client onboarding on an empty account (with and without a
  mail tool) and second-AI setup via `/agents.md` step 5 (tracked in TODO #8), and visual
  inspection of the updated empty TPS page in a browser.

## 2026-12-10: Every started deletion finishes (`milton-*-finish-7e6d7b3`, job `milton-finish`, PR #278)

- **#278 (`7e6d7b3e`), server, with Peter's "Go all" (the spec) and then "Go" (merging
  #278 and releasing it, the job, its alerts and the read of production's `pending`
  rows) in T3 Code on 2026-12-09 PST; server image from main `49f5feff` -> `7e6d7b3e`.**
  It follows the spec he approved that day
  ([research](research/deletion-finishes-spec-2026-12-09.md)), written after the
  pre-launch audit found that a deletion which failed part-way could never finish: only
  the session that started it could find it again, and once refused its identity could
  not sign in. Starting a deletion or disconnect is now one transaction that commits at
  `refused` or not at all; the new Cloud Run job `milton-finish` continues, every 15
  minutes, the operations nobody retried; the retry pages say Milton keeps retrying on
  its own. No schema change, no new secret or grant, and no MCP tool, argument or
  receipt change. Auth is unchanged.
- **Review:** the spec had a read-only review (Gemini 4 Carbon, high): PASS WITH FIXES,
  folded in before approval. #278 had an independent review (Codex GPT-6 Astra): PASS
  WITH FIXES, two findings, both fixed by the coordinating session and not re-reviewed.
  One changed what the spec says: the job takes turns through the waiting operations
  instead of always taking the oldest 16, so 16 that always fail cannot keep the rest
  from a run. CI passed on #278's head `6d1174b6` and on merged main `7e6d7b3e`, whose
  tree is the one the local checks ran on (types, 334 unit tests, format, agent-docs,
  migration guard, server integration 51 groups, auth integration 32 of 32).
- **Before the new code served:** a read-only owner query, twice (before the merge and at
  `03:22:04Z`): 0 `pending` rows and 0 incomplete operations; 7 in all, 2 deletions and 5
  disconnects, each `complete`.
- **Deploy** (the first release of the finish job, [releases](deploy/releases.md)):
  - Server image `sha256:76b495ce4ed338df5c0345f2490c139f6782e393b81c72a6474319710891b061`
    (amd64 `sha256:d246aaad…`; Node v26.14.0, user `node`; `server/dist/finish.js`
    present, and run with no settings it exits 1 with one `configuration` line), tagged
    `runtime:server-finish-7e6d7b3`, built from a copy of the tracked files at
    `7e6d7b3e`.
  - Admission `milton-admit-00035-gfr` from `admit.service.json` at `03:22:22Z`
    (unauthenticated POST 403).
  - Staged `milton-app-finish-7e6d7b3` and `milton-mcp-finish-7e6d7b3` with
    `--no-traffic` (env `4` beside `3`, key `2`, unchanged); moved 100% of traffic on
    the app at `03:22:29Z` and on MCP at `03:22:36Z`; moved `milton-e2e-daily` to the
    image at `03:22:41Z` with no execution running.
  - Created job `milton-finish` at `03:22:56Z` on the same digest, as `milton-admit@`
    with `milton-admit-env:2` and `milton-admit-key:2`, one task, no retries, 300 s, 1
    CPU and 512 MiB, and gave `milton-auth-cron@` its invoker role. Its first run,
    `milton-finish-n7mfh` (`03:23:03Z` to `03:23:27Z`), succeeded with
    `lifecycle_finish`, `found=0`, `finished=0`, `failed=0`.
  - Created its Cloud Scheduler trigger with a schedule that could not fire, paused it,
    set `5,20,35,50 * * * *` UTC, read it back (`PAUSED`, the schedule, a URL ending in
    `:run`), and resumed it at `03:24:04Z`.
  - Only then the alerts: `monitoring.ts` planned 2 creates and 1 update, and `--apply`
    at `03:24:32Z` created the log metric `milton-finish-stalled` and the page policy
    `milton-finish` and added the job to the release gate's filter; a second plan showed
    0 changes.
  - Manual runs passed: `milton-e2e-daily-zcrlf` and `probe-forms.ts`
    (`PASS: form post reached the sign-in check (403)`).
- **Live checks:** app `/health` and `/` 200; MCP `/health` 200, an unauthenticated POST
  to `/mcp` 401, CORS preflight 200, the OpenAI challenge path 200, direct `run.app` 404;
  auth `/api/auth/ok` 200; admit unauthenticated POST 403; `get_report` 200 on the
  fictional newcomer account by connection key.
- **Gate** at `03:37:37Z`: clean, exit 0 with 0 alerts open or opened since `03:22:13Z`,
  0 `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on the older
  app, MCP or admission revisions after `03:26:00Z`. The job's first scheduled run,
  `milton-finish-m5ck5` at `03:35:03Z`, succeeded with `found=0`.
- **Rollback:** code only: `milton-app-audit-49f5fef`, `milton-mcp-audit-49f5fef`,
  `milton-admit-00034-zs8` and `milton-e2e-daily` to image `sha256:384aeb23…`, with no
  schema step ([serving](deploy/serving.md)). That image has no `finish.js`, so the job
  stays where it is with its trigger paused, and its missed-run page follows after 45
  minutes.
- **Not yet observed:** the job doing real work. No operation has stalled since it
  began, and no account was deleted in production to try it, so a stalled deletion or
  disconnect finished by the job, the `lifecycle_stalled` line reaching its metric and
  page, a failed start leaving no row, and the new retry wording have been seen in
  tests only. Cloud Logging did lift the first run's line into fields
  (`message=lifecycle_finish`), which is what the metric's filter reads. The three new
  alert conditions cost nothing until at least 2027-09-01, then about $1.05 a month.

## 2026-12-10: The pre-launch audit fixes (`milton-*-audit-49f5fef`, `milton-auth-renewal-49f5fef`, PRs #274, #275, #276)

- **#274 (`ab64aaf8`), server; #275 (`815a2efa`), checks, deploy files and the auth mail
  job; #276 (`49f5feff`), auth; with Peter's "Go all" in T3 Code on 2026-12-09 PST,
  answering a list of three: the deletion spec, merging #273 to #276, and then the server
  and auth releases and the redirect fix. Server image from main `97d0128f` ->
  `49f5feff`, auth image from `ff2ca27b` -> `49f5feff`.** All three fix what the
  pre-launch production audit of 2026-12-09 found. No schema change, no secret change,
  and no MCP tool, argument or receipt change.
  - **#274:** a batched `create_memo` on a read-only connection gets the scope refusal
    (403) instead of 200 with "Tool create_memo not found"; a blank final and a one-line
    field that is not one line say what is wrong instead of "Invalid input"; a memo's
    page shows the billing item in the account menu; the memo settings pages read only
    `keep_memos`.
  - **#275:** the HTTP redirect map sends `auth.meetmilton.com` to itself; the migration
    guard takes only `lock_timeout = '5s'`; the mail job refuses to run with no
    argument; an auth release runs maintenance once on the new image before the gate; the
    daily check's cookie jar refuses what a browser would.
  - **#276:** a sign-in lasts seven days from its last use on a later day, not one day
    from sign-in; the security page and its form answers send a renewed cookie; an
    expired session signs out instead of answering 503; an authorize that cannot return
    to its client shows the restart page with 400.
- **Review:** each PR had an independent review (Codex GPT-6 Astra), each PASS WITH
  FIXES, and every finding was fixed by the coordinating session: #274 two, #275 three,
  #276 two (a renewal inside authorize refused a JSON caller with `invalid_grant`, and a
  refused account form dropped the renewed cookie). #276's two review fixes were not
  re-reviewed. CI passed on each head and on merged main `49f5feff`, whose tree is the
  one the local checks ran on (types, 329 unit tests, format, agent-docs, auth
  integration 32 of 32).
- **Deploy:**
  - **Redirect map** first, on its own: exported the live `milton-mcp-http` map (it
    matched `server/deploy/http-redirect.yaml` apart from the auth rule), validated the
    file (`testPassed: true`), imported it at `02:27:57Z`.
  - Server image `sha256:384aeb2340c1a15dbb655226c142d3e4b93334d8c3ce1514ed8b45fcb35e7271`
    (amd64 `sha256:9d98c18d…`; Node v26.14.0, user `node`), tagged
    `runtime:server-audit-49f5fef`; auth image
    `sha256:b215ac5503a9710a63a0513b4430eb4a93f059f5c72d583eeafb5dcde6863aae` (amd64
    `sha256:7df6604b…`; Node v26.14.0, user `node`), tagged `runtime:auth-renewal-49f5fef`;
    both built from a copy of the tracked files at `49f5feff`.
  - Admission `milton-admit-00034-zs8` from `admit.service.json` at `02:31:35Z`
    (unauthenticated POST 403).
  - Staged `milton-app-audit-49f5fef` and `milton-mcp-audit-49f5fef` with `--no-traffic`
    (env `4` beside `3`, key `2`, unchanged); moved 100% of traffic on the app at
    `02:32:48Z` and on MCP at `02:32:54Z`; moved `milton-e2e-daily` to the image at
    `02:32:59Z` with no execution running.
  - Staged `milton-auth-renewal-49f5fef` with `--no-traffic`, keeping
    `AUTH_ADMISSION_URL`, `milton-auth-key:1` and `milton-auth-env:3`; moved 100% of
    traffic at `02:33:23Z`; moved `milton-auth-mail` and `milton-auth-maint` to the same
    image digest at `02:33:33Z`.
  - Manual runs passed: `milton-auth-mail-r2jf5`; `milton-auth-maint-9wshd`
    (`02:34:12Z` to `02:34:25Z`, its line `auth_expiry_cleanup` with `overlapped=False`,
    `removed=0`), the first run of #275's new release step; `milton-e2e-daily-mmggf`; and
    `probe-forms.ts` (`PASS: form post reached the sign-in check (403)`).
- **Live checks:**
  - HTTP redirects, each 308 with the path and query kept: `http://auth.meetmilton.com/…`
    to `https://auth.meetmilton.com:443/…` (it went to the MCP host before),
    `http://app.meetmilton.com/…` to the app host and `http://mcp.meetmilton.com/mcp` to
    the MCP host. The edge took about two minutes to answer the same way every time.
    Google's redirect names port 443 for all three hosts, as it did before.
  - Auth: `/health`, `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` 200;
    `/reset-password` 400 without a token and 200 with one; UserInfo (junk token) 401; an
    unsigned `/consent` 400. A browser-style authorize for an unknown client: 400 and the
    "Connect an AI" restart page (#276). `/security` signed out, and with a session cookie
    no row matches: 303 to `/login`.
  - App: `/health` and `/` 200. MCP: `/health` 200, unauthenticated `POST /mcp` 401,
    discovery document served, CORS preflight 200, the OpenAI challenge path 200, direct
    `run.app` 404. Admit: unauthenticated POST 403.
  - On the fictional newcomer account, by connection key: `get_report` 200, and three
    refused saves that write nothing, each with #274's new reason (`memo.final: must not
be empty or only whitespace`, twice, and `memo.context.summary: must be one line of
well-formed text, at most 200 characters, …`).
- **Gate** at `02:44:11Z`: clean, exit 0 with 0 alerts open or opened since `02:31:24Z`
  (when admission moved, before any traffic), 0 `ERROR`+ logs or 5xx across Cloud Run
  services and jobs, and 0 requests on the older app, MCP, auth or admission revisions
  after `02:34:30Z`.
- **Rollback:** server, code only: `milton-app-openai-97d0128`,
  `milton-mcp-openai-97d0128`, `milton-admit-00033-skf` and the job to image
  `sha256:5b2e45e3…`. Auth, service and both jobs together: `milton-auth-signup-ff2ca27`.
  Neither needs a schema step ([serving](deploy/serving.md)). The redirect map goes back
  by importing the exported copy, which only removes the auth rule.
- **Not yet observed:** a sign-in still good on its eighth day (the integration suite
  backdates a session; production has not waited); an expired session's sign-out in a
  browser; the restart page from a real client's unreturnable authorize; the billing
  item on a memo's page and the read-only batch refusal in production (tests cover
  both); the mail job's refusal with no argument (the job keeps its `--apply`). The
  stranded-deletion finding from the same audit is not in this release: its fix follows
  the spec Peter approved with the same "Go all" and ships separately.

## 2026-12-09: An email sign-up begun from an AI keeps its connection (`milton-auth-signup-ff2ca27`, PRs #272, #271)

- **#272 (`ff2ca27b`), auth only, and #271 (`16a93ea0`), site only, with Peter's "go",
  "merge 272 when the re-check passes" and then "do them all" in T3 Code on 2026-12-09
  PST; auth image from main `6cce6262` -> `ff2ca27b`.** Both follow the spec he approved
  that day ([research](research/signup-keeps-connection-spec-2026-12-09.md)), written
  after the newcomer run (#270) found that an email sign-up begun from an AI lost its
  connection. #272 sends a sign-up that carried a connection request to
  `/login/check-email` with the same request, so signing in on that tab after verifying
  reaches consent; answers the verification button with an "Email verified" or
  "Verification link didn’t work" page; checks a posted request before anything else
  and answers a dead one with a page that says to start again from the AI; opens "Forgot
  password?" and "Resend verification email" in a new tab while the page holds a
  request; and answers sign-out and a new password with the sign-in page and its notice,
  which no address shows. #271 adds one sentence to step 3 of the site's `/agents.md`.
  No schema change, no server, MCP or secret change.
- **Review:** the spec had a read-only review (Gemini 4 Carbon, high): PASS WITH FIXES,
  folded in before approval. #272 had an independent review (Codex GPT-6 Astra): PASS
  WITH FIXES (three findings, fixed), a re-check PASS WITH FIXES (one finding, fixed) and
  a second re-check PASS. CI passed on #272's head `079c39de`, on merged main `ff2ca27b`
  and on #271's head.
- **Deploy:**
  - Auth image `sha256:1833c086a2414f560d07a0d506d5b9831540e61f00a8765244c1cb2f4fbcd12f`
    (amd64 `sha256:7c5ee013…`; Node v26.14.0, user `node`), tagged
    `runtime:auth-signup-ff2ca27`, built from a copy of the tracked files at `ff2ca27b`.
  - Staged `milton-auth-signup-ff2ca27` with `--no-traffic`, keeping
    `AUTH_ADMISSION_URL`, `milton-auth-key:1` and `milton-auth-env:3`; moved 100% of
    traffic at `23:10:46Z`.
  - Moved `milton-auth-mail` and `milton-auth-maint` to the same image digest in the same
    step.
  - Manual runs passed: `milton-auth-mail-z7f7b`, `milton-e2e-daily-5w64l` and
    `probe-forms.ts` (`PASS: form post reached the sign-in check (403)`).
  - #271 merged after the gate; Vercel published it, and
    `https://www.meetmilton.com/agents.md` showed the sentence.
- **Live checks:**
  - Auth: `/health`, `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` 200;
    `/reset-password` 400 without a token and 200 with one; UserInfo (junk token) 401; an
    unsigned `/consent` 400.
  - The new pages by `curl`: `/login/check-email` with no request 303 to `/login`, and
    with a request whose signature is bad 400 with the expired-request alert;
    `/login?notice=signed-out` shows no notice; `POST /form/verify-email` with a garbage
    token 400 "Verification link didn’t work".
  - App: `/health` and `/` 200. MCP: `/health` 200, unauthenticated `POST /mcp` 401.
    Admit: unauthenticated POST 403.
  - **One real email sign-up from ChatGPT, observed:** Milton added to ChatGPT as a custom
    MCP server with its default settings (`https://chatgpt.com/oauth/client.json`), then
    "Create an account" with a real mailbox. The request was issued at `23:13:30Z`.
    `/login` held both new-tab links; `/signup` carried the request and Turnstile passed
    (0 `auth_turnstile` log lines since the release); the sign-up answered 303 at
    `23:13:50Z` to `/login/check-email` with the identical request and the
    check-your-email notice. The mail arrived about 25 seconds later, passing DKIM, SPF
    and DMARC; its button answered "Email verified" at `23:15:08Z`. Sign-in on the
    starting tab at `23:15:18Z` reached consent ("Allow sends you back to
    **chatgpt.com/connector_platform_oauth_redirect**."); Allow with Read only at
    `23:15:32Z`; the code exchange answered 200 to `openai-connectors-oauth/1.0` at
    `23:15:34Z`, and `openai-mcp/1.0.0` called `/mcp` with 200 a second later. About two
    minutes from the first page to connected, inside the request's 10. The test app was
    then deleted from ChatGPT and the account deleted through `/account/delete` at
    `23:17:20Z`; its email fingerprint is kept, so that address gets no second trial
    ([deletion](deletion.md)).
- **Gate** at `23:21:21Z`: clean, exit 0 with 0 alerts open or opened since `23:10:46Z`, 0
  `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on older auth
  revisions after `23:11:30Z`.
- **Rollback:** `milton-auth-consent-6cce626`, service and both jobs together, with no
  schema step ([serving](deploy/serving.md)); it would bring the lost connection back and
  leave `/agents.md` step 3 describing a page that is gone.
- **Not yet observed:** the expired-request pages after a real 10-minute wait (only a bad
  signature, by `curl`); a dead verification link in a browser; "You’re signed out." and
  "Your password is set. Sign in to continue."; the new-tab links clicked; a resend with
  another callback URL; an email sign-up from an AI other than ChatGPT; a Google or
  GitHub sign-up begun from an AI, and one whose provider email is unverified; OpenAI's
  platform connecting by registration on this revision. The two notices are now answers
  to a POST, so a refresh of either page asks the browser to send the form again; the
  re-check noted that as a trade-off, not a defect, and it was not tried in production.
  The server integration suite was not rerun by hand after #272's fix commits; CI ran it.

## 2026-12-09: The consent screen's address line and document clients that offer `none` (`milton-auth-consent-6cce626`, PRs #266, #267)

- **#266 (`b47e6a6d`) and #267 (`6cce6262`), auth only, with Peter's "Merge" and then
  "Release" in T3 Code on 2026-12-09 PST; auth image from main `f542bedd` -> `6cce6262`.**
  Both follow the spec he approved that day
  ([research](research/consent-and-document-clients-spec-2026-12-09.md)). #266 keeps the
  consent screen's client ID sentence and adds one line saying where Allow sends the
  code, read from the signed `redirect_uri`, with a warning for an address on the
  person's own computer and no form for an address it cannot describe. #267 stores a
  client metadata document that says `private_key_jwt` but lists `"none"` as a public
  client, without its keys, and refuses one offering only `private_key_jwt` at
  authorize; ChatGPT's default connection, which failed at the code exchange with 400
  after Allow, now connects. No schema change, no server, MCP, site or secret change.
  #263, an earlier attempt at the consent screen, was closed unmerged.
- **Review:** each PR had an independent review (Codex GPT-6 Astra, high): #266 PASS WITH
  FIXES (a fixture and a docs line, fixed); #267 PASS WITH FIXES (a race in the stale-row
  repair and a docs line, fixed), then a re-check PASS. CI passed on both heads and on
  merged main `6cce6262`.
- **Deploy:**
  - Auth image `sha256:04cc98a870a60e9d9144f00acc9b2a373576a2b97aaee1f26f94fbede820a053`
    (amd64 `sha256:01cc6a8f…`; Node v26.14.0, user `node`), tagged
    `runtime:auth-consent-6cce626`, built from a copy of the tracked files at `6cce6262`.
  - Staged `milton-auth-consent-6cce626` with `--no-traffic`, keeping
    `AUTH_ADMISSION_URL`, `milton-auth-key:1` and `milton-auth-env:3`; moved 100% of
    traffic at `20:34:29Z`.
  - Moved `milton-auth-mail` and `milton-auth-maint` to the same image digest in the same
    step.
  - Manual runs passed: `milton-auth-mail-cqwkj`, `milton-e2e-daily-cj5zb` and
    `probe-forms.ts` (`PASS: form post reached the sign-in check (403)`).
- **Live checks:**
  - Auth: `/health`, `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` 200;
    `/reset-password` 400 without a token and 200 with one; UserInfo (junk token) 401; an
    unsigned `/consent` 400; the advertised token methods unchanged
    (`none`, `client_secret_basic`, `client_secret_post`).
  - App: `/health` and `/` 200. MCP: `/health` 200, unauthenticated `POST /mcp` 401.
    Admit: unauthenticated POST 403.
  - **ChatGPT's default connection, observed:** Milton added to ChatGPT as a custom MCP
    server with its default settings (client registration by metadata document,
    `https://chatgpt.com/oauth/client.json`), signed in as the reviewer account
    ([e2e](deploy/e2e.md#the-reviewer-account)). The consent screen showed "Allow sends
    you back to **chatgpt.com/connector_platform_oauth_redirect**."; Allow with Read only;
    the code exchange answered 200 to `openai-connectors-oauth/1.0` at `20:37:43Z`; one
    `get_report` call through ChatGPT returned 5 memos and saved nothing. The test app
    and its chat were then deleted from ChatGPT, and the reviewer account still holds its
    five memos.
- **Gate** at `20:45:01Z`: clean, exit 0 with 0 alerts open or opened since `20:34:29Z`, 0
  `ERROR`+ logs or 5xx across Cloud Run services and jobs, and 0 requests on older auth
  revisions after `20:35:00Z`.
- **Rollback:** `milton-auth-logout-f542bed`, service and both jobs together, with no
  schema step ([serving](deploy/serving.md)); it would break ChatGPT's default connection
  again.
- **Not yet observed:** the address line for an address on the person's own computer or
  an app's own scheme in a real client; a document offering only `private_key_jwt`
  refused in production (its browser answer is raw JSON 400, not a Milton page); OpenAI's
  platform connecting by registration on this revision; the screen in a person's browser
  with Milton's web fonts (the builder's screenshots had none). The reviewer account
  keeps the approval this check made for ChatGPT's document client.

## 2026-12-09: OpenAI domain challenge and the neutral `subscription_required` refusal (`milton-*-openai-97d0128`, PRs #261, #262)

- **#261 (`8a6e740f`) and #262 (`ca6ce924`), server only, with Peter's "go" in T3 Code on
  2026-12-09 PST to merge both and release the server image; server image from main
  `7ae3207a` -> `97d0128f`.** Both prepare Milton's listing in OpenAI's Plugin Directory. #261 answers
  `GET` and `HEAD` `/.well-known/openai-apps-challenge` with OpenAI's domain-verification
  token as `text/plain`, `no-store` (405 for other methods); before it the MCP host
  redirected that path to the app with a 308. #262 takes the price and the word
  "subscribe" out of the `subscription_required` refusal an AI is served and out of its
  next step, since OpenAI's plugin guidelines bar a plugin from showing plans or promoting
  an upgrade; the browser's own subscribe page is unchanged. No schema step, no auth
  runtime change (`milton-auth` and its jobs stay on `f542bed`), no new setting or secret,
  and no MCP tool, argument or receipt change. It is also the first server image built
  after #251, so it carries `store/schema.ts` without the retired tables and columns the
  database dropped on 2026-12-08; #249 had already stopped every runtime query of them.
  - **Order:** ordinary server-only order, from 18:27:27Z to 18:28:34Z. Server image
    `sha256:5b2e45e3e1a0701efddf7da4fcf4f695e8c72133222a4aa160a882e3cfb8e57d` (tagged
    `runtime:server-openai-97d0128`; amd64 `sha256:234584b2…`; Node v26.14.0, user `node`),
    built from a clean export of `97d0128f`: admit `milton-admit-00033-skf` at 18:27:38Z;
    app `milton-app-openai-97d0128` traffic at 18:28:23Z; MCP `milton-mcp-openai-97d0128`
    at 18:28:29Z; `milton-e2e-daily` at 18:28:34Z (no execution active), settings and
    `minScale=1` unchanged. Manual E2E run `milton-e2e-daily-rf6zz` (18:28:53Z–18:29:03Z)
    passed against the new services.
  - **Live:** app `/health` and `/` 200, forms probe PASS (403); MCP `/health` 200,
    unauthenticated `POST /mcp` 401, another path 308 to the app, CORS preflight 200 and
    the protected-resource metadata unchanged; admit unauthenticated `POST
/internal/auth/admit` 403; auth `/api/auth/ok` 200; a direct `run.app` request 404.
    `https://mcp.meetmilton.com/.well-known/openai-apps-challenge` 200, `text/plain;
charset=utf-8`, `no-store`, body the token alone (the app host answers the same).
  - **OpenAI's platform, after the release:** Verify Domain passed ("Domain verified"), and
    a rescan listed `get_report` and `create_memo` with "No findings in the latest MCP
    scan" (the first scan did not complete on OpenAI's side). It had registered a client,
    signed in as the reviewer account and received consent before the release
    ([e2e](deploy/e2e.md#the-reviewer-account)). The plugin is a draft, not yet submitted.
  - **Gate** at 18:39:02Z: clean, exit 0 with no alert open or opened since 18:27:27Z. No
    log line at ERROR or above and no 5xx from any service or job since 18:27:27Z; no
    request reached an older `milton-app`, `milton-mcp` or `milton-admit` revision after
    18:29:00Z. Warnings were the release's own live probes, the daily check's expected
    405s on MCP, unauthenticated 401s on `/mcp` (the probes and OpenAI's scan) and one 404
    for `/robots.txt` on the app host.
  - **Checks:** PRs #261 and #262 passed CI (5/5 checks each) before merge; merged `main`
    (`97d0128f`) passed local `check-types`, `bun test` (`317 pass, 0 fail`),
    `format:check` and `agent-docs check`; `main` CI (`checks`, `integration`, `images`)
    and Vercel green on `97d0128f`.
  - **Not observed:** the neutral refusal as an AI relays it (no lapsed account has called
    since the release), and a tool call from ChatGPT through the plugin. Everything earlier
    releases left unobserved still stands.
  - **Rollback:** code only, app and MCP to `milton-*-codestop-7ae3207`, admit to
    `milton-admit-00032-f5d` and `milton-e2e-daily` to image `sha256:7f13c794…`; no schema
    step, and `milton-auth` needs no change. It brings back the 308 on the challenge path,
    so a repeat of OpenAI's domain check would fail.
  - **Cleaned up:** a mistyped tag pushed one stray package, `milton/runtimenai-97d0128`
    (`sha256:9cc24698…`), to the registry before the correct push; nothing ran it, and it
    was deleted at 18:42Z with Peter's OK, leaving the `runtime` image as it was.

## 2026-12-09: Style OAuth end-session logout pages (`milton-auth-logout-f542bed`, PR #259)

- **#259 (`f542bedd`), auth only, with Peter's "go" in T3 Code on 2026-12-09 PST.** Wraps
  Better Auth's `/api/auth/oauth2/end-session` and `/api/auth/oauth2/end-session/confirm`
  HTML pages (sign-out confirmation, signed out, sign-out error) in Milton's `<Page>` shell
  while keeping native's status, `Set-Cookie` headers, security headers, and confirm form.
  No schema change, no server/MCP/site/secret change.
- **Deploy:**
  - Auth image `sha256:daadc11295fcce1e6e73be2b929215973f1c73f9ef6883217b8283a66f865a81`
    (amd64 `sha256:727c35d6…`; Node v26.14.0, user `node`), tagged
    `runtime:auth-logout-f542bed`, built from `f542bedd`.
  - Staged `milton-auth-logout-f542bed` with `--no-traffic` preserving `AUTH_ADMISSION_URL`,
    `milton-auth-key:1`, and `milton-auth-env:3`; moved 100% traffic at `17:21:58Z`.
  - Updated `milton-auth-mail` and `milton-auth-maint` to the same image digest in the same
    step.
  - Manual runs passed: `milton-e2e-daily-2tptr`, `probe-forms.ts` (`PASS: form post
reached the sign-in check (403)`), and `milton-auth-mail-m4tzl`.
- **Live checks:**
  - Auth: `/health`, `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` 200;
    `/reset-password` (no token) 400; UserInfo (junk token) 401; browser
    `/api/auth/oauth2/end-session?client_id=https://documents.example.invalid/unknown.json`
    400 (`cache-control: no-store`, `<title>Sign-out error · Milton</title>`, `auth.css`,
    `data-oidc-logout-state="error"`).
  - App: `/health` and `/` 200. MCP: `/health` 200, unauthenticated `POST /mcp` 401.
    Admit: unauthenticated POST 403.
- **Gate** at `17:33:23Z`: clean, exit 0 with 0 alerts open or opened since `17:21:58Z`, 0
  `ERROR`+ logs or 5xx across Cloud Run services/jobs, and 0 requests on older auth
  revisions after `17:22:30Z`.
- **Rollback:** `milton-auth-refresh-b9f9aa1`, service and both jobs together, with no
  schema step ([serving](deploy/serving.md)).
- **Not yet observed:** Live browser click through Sign out confirmation → Signed out
  return on `auth.meetmilton.com` (error state verified live; confirmation verified by unit
  tests, Postgres integration CI, and headless render).

## 2026-12-09: Refresh tokens for every MCP sign-in, sliding approvals (`milton-auth-refresh-b9f9aa1`, native 011)

- **#256 (`b9f9aa1`), auth only, with Peter's go in T3 Code on 2026-12-08 ("Go but include
  sliding approval"; "There is no Milton-duo, you own everything").** It fixes T3 Code's
  hourly disconnects. Auth adds `offline_access` to every MCP authorize, and to a refresh
  that names its scope, so each AI gets and keeps a refresh token. Native `011` slides an
  approval's 30 days on each new refresh token. One identity-free `auth_token_family_retired`
  line is logged per retiring request. The protected-resource metadata and the 401
  challenge are unchanged and still omit `offline_access`. No server, MCP tool, setting or
  secret changed, and no site file.
- **Database step:**
  - Manual Neon snapshot `snap-old-waterfall-b89urmfr`
    (`before-011-sliding-approval-pr256`, 2026-12-09 05:01:20Z), plus a private
    `pg_dump --schema-only` checkpoint of `milton_guard` and `milton_credential`.
  - `011-sliding-approval` was applied at 05:02:13–05:02:19Z via
    `node --experimental-strip-types apps/auth/scripts/migrate.ts up --apply` under
    `milton-auth-owner-url:1` (`session_user=milton_auth_delegate`,
    `current_user=milton_auth_owner`).
  - Verified afterwards: the ledger has 11 entries with head `011-sliding-approval`.
    `token_gate` has owner `milton_auth_owner`, `prosecdef=true`,
    `search_path=pg_catalog, pg_temp`, the slide in its body, and no PUBLIC execute.
    Triggers `refresh_binding` and `access_binding` are unchanged.
- **Order:** migration first, then auth.
  - Auth image `sha256:075073d4209198a19139c14d7da4682b79e7e80522a5438ec78502c8133179ab`
    (amd64 `sha256:f2ebbbc7…`; Node v26.14.0, user `node`), built from a clean checkout of
    `b9f9aa1d`.
  - `milton-auth-refresh-b9f9aa1` was deployed with no traffic, with the same settings,
    `milton-auth-env` volumes, service account and limits as `turnstile`. Traffic moved
    at 05:03:21Z.
  - `milton-auth-mail` was updated at 05:03:28Z and `milton-auth-maint` at 05:03:31Z.
  - Manual E2E run `milton-e2e-daily-5t2p8` (05:03:57Z–05:04:08Z) passed.
- **Live:**
  - Auth: `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` and
    `/reset-password?token=x` 200; `/reset-password` without a token 400; UserInfo 401 on
    a junk token.
  - App: `/health` and `/` 200.
  - MCP: `/health` 200; unauthenticated `POST /mcp` 401 with the unchanged
    `scope="milton:read milton:write"` challenge, and the metadata's `scopes_supported` is
    unchanged.
  - Admit: unauthenticated POST 403.
- **Gate** at 05:14:01Z: clean, exit 0 with no alert open or opened since 05:03:00Z. No
  log line at ERROR or above and no 5xx from any service or job since 05:03:00Z; no request
  reached an older auth revision after 05:04:00Z; no `auth_token_family_retired` line yet.
- **Rollback:** `milton-auth-turnstile-0ad7def`, service and both jobs together, with no
  schema step ([serving](deploy/serving.md)).
- **Not yet observed:** T3 Code's silent refresh about 55 minutes after Peter reconnects.

## 2026-12-08: Enable Cloudflare Turnstile on `/signup` (`milton-auth-turnstile-0ad7def`, `milton-auth-env` v3)

- **Auth config release + same-release `/privacy` update (Peter's "both" go on 2026-12-08 PST in T3 Code; approved Turnstile privacy copy from 2026-11-09):**
  - Created Cloudflare Turnstile Managed widget `"Milton Auth"` for hostname `auth.meetmilton.com` (public sitekey `0x4AAAAAAGmsO0HoM70p2OwY`).
  - Minted `milton-auth-env` version `3` (from v2, adding dotenvx-encrypted `AUTH_TURNSTILE_SITE_KEY` and `AUTH_TURNSTILE_SECRET_KEY`, validated against `apps/auth/src/config.ts` `readConfig()` before upload; v2 preserved for rollback).
  - Staged and promoted `milton-auth-turnstile-0ad7def` on existing image `sha256:6168139b0d74bffde8c9203b7192e33e1ebf39ab73134974137f69787cd57074` (`0ad7def`, `minScale=1` preserved) at `2026-12-08T22:42:19Z`.
  - Updated `milton-auth-mail` to `milton-auth-env` version `3`; manual execution `milton-auth-mail-g6g2c` succeeded.
  - **Live checks:** `GET /api/auth/ok` 200, `/login` 200, `/forgot-password` 200, `/reset-password` (no token) 400, `/api/auth/oauth2/userinfo` (junk token) 401; `GET /signup` 200 (`cache-control: no-store`, CSP allows `challenges.cloudflare.com` in `script-src` and `frame-src`, HTML renders `cf-turnstile` with `data-sitekey="0x4AAAAAAGmsO0HoM70p2OwY"` and `data-action="signup"`).
  - **Same-release site update:** added Peter's approved Turnstile and DNS check disclosure to `apps/site/src/pages/privacy.astro` (deployed via Vercel on merge).
  - **Rollback:** route `milton-auth` back to `milton-auth-wave4-0ad7def` and `milton-auth-mail` back to `milton-auth-env` version `2`.

## 2026-12-08: Deferred schema cleanup Step 3 — Drizzle `0018_drop_retired_writing` & owner `017-memo-roles.sql` (PR #251)

- **#251 (Peter's "Go" on the Deferred Schema Cleanup CTO decision brief on 2026-12-07 PST
  in the Antigravity session, including Decision 1 Option A direct floor raise to `#249`,
  Decision 2 Option A `017-memo-roles.sql`, and Decision 3 Option A tightening
  `memo_changes_labels`; built by a dedicated builder subagent and reviewed independently
  with PASS verdict plus `gemini-4-carbon-high` spec review), `ab16eb09` -> `65070f78`:**
  Applied Drizzle `0018_drop_retired_writing` and owner role file `017-memo-roles.sql`
  against production `milton` once 100% of app, MCP, admit and `milton-e2e-daily` traffic
  was verified on post-`#249` (`7ae3207a`) revisions. No server, auth or site image release
  required (`#249` already stopped referencing every dropped object).
  - **Pre-migration backups & preflight:** Manual Neon snapshot
    `snap-rapid-mountain-b878mygj` (`before-0018-drop-retired-writing-pr251`,
    2026-12-08 04:40:37Z, no expiry, 40.76 MB) plus private mode-0600 `pg_dump` checkpoint
    (deleted after snapshot and gate verification). Read-only preflight confirmed journal
    at `18` (`max_when=1795046204373`), `cover_sheets=0`, `tweaks=0`, `tweak_citations=0`,
    `served_reports` real-user rows `=0` (60 test-account rows `<= 2026-11-12`),
    `assistant_disconnects` post-cutover rows `=0` (4 pre-cutover rows `2026-11-02`),
    `memo_changes.{by,tweak_id}` non-null `=0`, `memo_changes.about` outside `NULL/'format'`
    `=0`, and `memos.{rounds,report_id}` non-null / non-empty `served_tweak_ids =0`.
  - **Apply:** As `neondb_owner`, `bun --no-env-file run --cwd server db:migrate` applied
    `0018_drop_retired_writing` (04:41:16Z–04:41:20Z, `PASS`, journal 19 entries) and
    `psql -X -v ON_ERROR_STOP=1 -f server/migrations/017-memo-roles.sql` applied at
    04:41:22Z.
  - **Post-apply verification:** `0` remaining dropped tables (`tweak_citations`, `tweaks`,
    `cover_sheets`, `served_reports`, `assistant_disconnects`), `0` remaining dropped
    columns (`memo_changes.{by,tweak_id}`, `memos.{rounds,report_id,served_tweak_ids}`,
    `store_config.limits_json`), `memos=107` and `memo_changes=255` preserved,
    `store_config.trials_enabled=true`, rewritten `memos_first_draft` (4 active conjuncts)
    and `memo_changes_labels` (`about IS NULL OR about = 'format'`), surviving functions
    `milton_save_request_guard`, `milton_user_id_guard`, `prune_usage_calls`; owner
    `aclexplode(relacl)` + `aclexplode(attacl)` verified exact table and column privileges
    on `memos`, `memo_kinds`, `memo_settings`, `memo_changes` and `store_config`, and
    `checkProductRuntimeRole` predicates verified `plain=scoped=bounded=true` for both
    `milton_app_runtime` and `milton_mcp_runtime`.
  - **Live:** app `/health` and `/` 200, forms probe PASS (403); MCP `/health` 200,
    unauthenticated `POST /mcp` 401; admit unauthenticated `POST /internal/auth/admit` 403;
    auth `/api/auth/ok` 200; manual E2E run `milton-e2e-daily-f5mj9` (04:41:53Z–04:42:14Z)
    passed against the post-`0018` schema.
  - **Gate** at 04:52:42Z: clean, exit 0 with no alert open or opened since 04:41:16Z. No
    log line at ERROR or above and no 5xx from any service or job since 04:41:16Z. Warnings
    were only the release's own probes, `milton-e2e-daily-f5mj9`'s expected 405s on MCP,
    and one external 404 POST on app.
  - **Checks:** PR #251 passed CI (5/5 checks) before merge; merged `main` (`65070f78`)
    passed `check-migrations.ts` (`64 files locked`), `format:check`, `agent-docs check`,
    and `main` CI (`checks`, `integration`, `images`).
  - **Rollback floor:** Raised to `#249` (`milton-app-codestop-7ae3207`,
    `milton-mcp-codestop-7ae3207`, `milton-admit-00032-f5d`, image `sha256:7f13c794…`); no
    code-only rollback target exists below `#249` until a subsequent server release (fix
    forward, or restore `snap-rapid-mountain-b878mygj`).

## 2026-12-08: Deferred schema cleanup Step 2 — stop runtime references to retired writing tables & columns (PR #249)

- **#249 (Peter's "Go" on the Deferred Schema Cleanup CTO decision brief on 2026-12-07 PST
  in the Antigravity session, following read-only production row counts confirming 0
  real-user rows across every retired table and column; built by a dedicated builder
  subagent and reviewed independently with PASS verdict plus `gemini-4-carbon-high` spec
  review), `8eee6ab9` -> `7ae3207a`:** Code-stop release ahead of Drizzle
  `0018_drop_retired_writing`. Stops all remaining runtime SQL reads/deletes of
  `cover_sheets`, `tweaks`, `tweak_citations`, and `memo_changes.{by,tweak_id}` (`memos.ts`,
  `changes.ts`, `tps.ts`, `save.ts`), reorders `trialStatus()`'s `FROM` clause in
  `trials.ts` (`users -> store_config -> trial_accounts`) to match `0018`'s upfront lock
  order, tightens `/account/delete` and `/account/memos/delete` copy (`auth-account.tsx`),
  and updates `/privacy` (`apps/site/src/pages/privacy.astro`) while keeping all historical
  `save_requests` receipt-replay disclosures (`copy-drift.test.ts` strengthened). No schema
  step yet; no auth runtime change (`milton-auth` and its jobs stay on `0ad7def`); no new
  setting or secret; no MCP tool, argument, receipt or served-text change.
  - **Order:** ordinary server-only order, from 04:09:05Z to 04:09:54Z (`milton-auth` and
    its jobs untouched on `0ad7def`). Server image
    `sha256:7f13c794a0743792dfdfdd078dba02ead9bf7f48634e5f15533df4db151357f8` (tagged
    `runtime:server-codestop-7ae3207`; amd64 `sha256:b111fe20…`; Node v26.14.0, user
    `node`), built from a clean checkout of `7ae3207a`: admit `milton-admit-00032-f5d` at
    04:09:19Z; app `milton-app-codestop-7ae3207` traffic at 04:09:36Z; MCP
    `milton-mcp-codestop-7ae3207` at 04:09:52Z; `milton-e2e-daily` at 04:09:54Z (no
    execution active), settings and `minScale=1` unchanged. Manual E2E run
    `milton-e2e-daily-wqkq2` (04:10:22Z–04:10:38Z) passed against the live code-stop
    services. Vercel published updated `/privacy` automatically on merge.
  - **Live:** app `/health` and `/` 200, forms probe PASS (403); MCP `/health` 200,
    unauthenticated `POST /mcp` 401; admit unauthenticated `POST /internal/auth/admit` 403;
    auth `/api/auth/ok` 200; `https://www.meetmilton.com/privacy` 200 showing December 8,
    2026 update and preserved historical save-receipt disclosure.
  - **Gate** at 04:21:03Z: clean, exit 0 with no alert open or opened since 04:09:05Z. No
    log line at ERROR or above and no 5xx from any service or job since 04:09:05Z; no
    request reached an older `milton-app`, `milton-mcp` or `milton-admit` revision after
    04:10:15Z. Warnings were only the release's own live probes and the daily check's
    expected 405s on MCP.
  - **Checks:** PR #249 passed CI (5/5 checks) before merge; merged `main` (`7ae3207a`)
    passed local `check-types`, `bun test` (`311 pass, 0 fail`), `format:check`,
    `agent-docs check`, and `check-migrations.ts`; `main` CI (`checks`, `integration`,
    `images`) and Vercel green on `7ae3207a`.
  - **Not observed:** real browser/client OAuth sign-in, consent and save on `7ae3207`.
    Everything earlier releases left unobserved still stands.
  - **Rollback:** code only (until `0018` applies), app and MCP to `milton-*-wave3-87e06b8`,
    admit to `milton-admit-00031-qp2` and `milton-e2e-daily` to image `sha256:591affb9…`;
    site to Vercel's previous production deployment; no schema step, and `milton-auth` needs
    no change.

## 2026-12-08: Wave 4 `apps/auth` in-place decomposition & `mail.ts` deploy safety (PRs #245–#247)

- **#245, #246 and #247 (Peter's "go" on the Wave 4 CTO decision brief on 2026-12-07 PST in
  the Antigravity session; each PR built by a dedicated builder subagent and reviewed
  independently with PASS verdicts plus dual-pass `gemini-4-carbon-high` spec review),
  `f50461f7` -> `c27ca2e1` (#245), `0c3769c2` -> `af6fe494` (#246), `c4e1f3b6` ->
  `0ad7deff` (#247):** Wave 4 in-place decomposition and hardening of `apps/auth`, keeping
  Better Auth, the encrypted mail envelope format, all DB guards and every public export
  intact. No schema step; no server, MCP, admission or site runtime change (`milton-app`,
  `milton-mcp`, `milton-admit` and `milton-e2e-daily` stay on `87e06b8`); no new setting
  or secret.
  - **#245 (PR 4A — `openMail` deploy safety & pure `adapter.ts` split):** Replaced
    `openMail`'s brittle `body()` template re-render and `m.body.from.slice(8, -1)` with
    strict structural validation over allowlisted Resend keys (`from`, `to`, `reply_to`,
    `subject`, `text`, `tags`), sharing `isAllowedMailFromAddress` from `config.ts`,
    validating `m.url` before `new URL(...)`, and keeping `acceptMail`'s encrypted envelope
    byte-identical for safe rollback; decomposed `apps/auth/src/adapter.ts` (`682 -> 88`
    LOC) into 5 flat, zero-cycle modules (`adapter-state.ts`, `adapter-capture.ts`,
    `adapter-credentials.ts`, `adapter-tokens.ts`, `adapter.ts`) with zero behavioral
    change (preserving outer transaction fate-sharing and `retire_family`); added static
    `apps/auth/test/no-cycles.test.ts` (0 runtime/type cycles) and updated `docs/accounts.md`
    and `docs/deploy/releases.md`.
  - **#246 (PR 4B — `provider.ts` split & guarded `verificationLinkFits`):** Decomposed
    `apps/auth/src/provider.ts` (`1,551 -> 716` LOC) into 5 flat, strictly acyclic modules
    (`turnstile.ts`, `provider-guards.ts`, `provider-rate-gate.ts`, `provider-oauth.ts`,
    `provider.ts`) keeping the `betterAuth({ ... })` literal, dynamic `provider.handler`
    invocation, and exact `prepareNativeRequest` / `checkRateGate` ordering intact; added a
    guarded O(1) short-circuit to `verificationLinkFits` (`mail.ts`) for well-formed short
    callbacks (`<= 500` chars) with counting stub tests in `auth-mail.test.ts`.
  - **#247 (PR 4C — `app-forms.ts` extraction & tidy-up):** Extracted JSX-free
    `apps/auth/src/app-forms.ts` (`app.tsx` `590 -> 460` LOC, `/form/:action` `192 -> 63`
    LOC; `screens.tsx` untouched) with frozen null-prototype `FORM_ACTIONS` and
    `FORM_MESSAGES` checked via `Object.hasOwn`, closing the `POST /form/toString` /
    `constructor` prototype-key 503 bug (now returns `404` `{ error: "unknown_action" }`
    with 0 error logs); removed dead `?notice=retry` ternary branch (keeping
    `notice("retry")`) and dead `"client_request"` from `notMilton`; shared
    `FRESH_SESSION_MS = 300_000` (`config.ts`) across all 4 ms sites without merging
    asymmetric predicates; exported single-pass O(N) `hasDuplicateFormKeys` (`http.ts`)
    used in `app-forms.ts` and `provider-guards.ts`.
  - **Order:** auth-only release, from 02:00:34Z to 02:00:49Z (`milton-app`, `milton-mcp`,
    `milton-admit` and `milton-e2e-daily` untouched on `87e06b8`). Auth image
    `sha256:6168139b0d74bffde8c9203b7192e33e1ebf39ab73134974137f69787cd57074` (tagged
    `runtime:auth-wave4-0ad7def`; amd64 `sha256:2dc2fad0…`; Node v26.14.0, user `node`),
    built from a clean checkout of `0ad7deff`: `milton-auth-wave4-0ad7def` traffic at
    02:00:43Z, `milton-auth-mail` at 02:00:46Z and `milton-auth-maint` at 02:00:49Z,
    settings, secrets, `minScale=1` and `milton-auth-maint` 600 s timeout unchanged. Manual
    E2E run `milton-e2e-daily-nz928` (02:01:27Z–02:01:49Z) and scheduled E2E run
    `milton-e2e-daily-v5q4q` (02:07:02Z) both passed against live Wave 4 auth; manual
    maintenance run `milton-auth-maint-kcpxr` (02:02:09Z–02:02:19Z) and every 1-minute
    `milton-auth-mail` run through `milton-auth-mail-gcfrc` (02:12:02Z–02:12:14Z) completed
    cleanly on the new auth image (`sha256:2dc2fad0…`).
  - **Live:** auth `/api/auth/ok`, `/health`, `/login`, `/signup`, `/forgot-password` and
    `/reset-password?token=x` 200 (`/reset-password` without token 400); UserInfo 401 on a
    junk token; `/fonts/geist-latin-variable.woff2` 200 and `/fonts/geist-OFL.txt` 404;
    `POST /form/toString` (same-origin form POST) `404` `{"error":"unknown_action"}` with
    0 error logs (#247 verified live); app `/health` 200, MCP `/health` 200, admit
    unauthenticated `POST /internal/auth/admit` 403.
  - **Gate** at 02:12:39Z: clean, exit 0 with no alert open or opened since 02:00:34Z. No
    log line at ERROR or above and no 5xx from any service or job since 02:00:34Z; no
    request reached an older `milton-auth` revision after 02:01:00Z. The only `milton-auth`
    warnings were the release's own expected live probes (UserInfo junk token 401,
    `geist-OFL.txt` 404, `POST /form/toString` 404).
  - **Checks:** PRs #245–#247 all passed CI (15/15 checks total) before merge; merged
    `main` (`0ad7deff`) passed local `check-types`, `bun test` (`311 pass, 0 fail`),
    `format:check`, `agent-docs check`, and `check-migrations.ts`; `main` CI (`checks`,
    `integration`, `images`) green on `0ad7deff`.
  - **Not observed:** real browser/client OAuth sign-in, consent and save on `0ad7def`
    (beyond the two daily check runs) and a queued auth email opened by `milton-auth-mail`
    with live Resend delivery on `0ad7def`. Everything earlier releases left unobserved
    still stands.
  - **Rollback:** code only, `milton-auth` and both auth jobs (`milton-auth-mail`,
    `milton-auth-maint`) together to `milton-auth-wave2-e83974a` and image
    `sha256:1180aeb9…`; no schema step, encrypted mail envelope unchanged across Wave 4,
    and app/MCP/admit/site need no change.

## 2026-12-07: Wave 3 server Hono router, zero-cycle splits, MCP transport & site cleanup (PRs #239–#243)

- **#239, #240, #241, #242 and #243 (Peter's "go" on the Wave 3 CTO decision brief on
  2026-12-07 PST in the Antigravity session, plus Wave 2D #240 landing just ahead of Wave
  3A–3C; each PR built by a dedicated builder subagent and reviewed independently with PASS
  verdicts plus dual-pass `gemini-4-carbon-high` spec review), `2c07770c` -> `6b0eb0ed`
  (#239), `61504953` -> `5b48e452` (#240), `8fa89500` -> `c67f42e6` (#241), `dfec5cd3` ->
  `ac6d53e0` (#242), `9d9b67fa` -> `87e06b8e` (#243):** Wave 3 server routing & module
  boundary cleanup, MCP transport decomposition, shared fresh-schema manifest, Wave 2D test
  modularization, and `TryItBox.astro` simplification. No schema step; no auth runtime
  change (`milton-auth` and its jobs stay on `e83974a`); no new setting or secret; no MCP
  tool, argument, receipt or served-text change.
  - **#239 (PR 3D — site):** Hoisted `.requests` once into `.folder` in `TryItBox.astro`
    (verified 0.00 px desktop/360 px layout delta + no-JS 3×3 fallback), trimmed dead
    `Side` TypeScript fields, and consolidated `"Try-it pick"` + `"Try-it CTA"` analytics
    into one `<script>` in `apps/site/src/pages/index.astro`. Published automatically by
    Vercel on merge (`23:04Z`).
  - **#240 (PR 2D — tests & integration only):** Split the 4 unit-test monoliths (exact
    299 tests / 27,803 `expect()` parity) and both PG 18 integration monoliths (`6,971 ->
105` LOC server, `5,685 -> 99` LOC auth) with source-mapped stacks, instant `--list`,
    safe `--filter` (exit 1 on 0 matches), and mandatory secret-redacted `AssertionError`
    diagnostics.
  - **#241 (PR 3B — `mcp.ts`):** Extracted `serializeTransport`, `interceptToolCall`, and
    `attachMiltonTransport` into `server/src/mcp-transport.ts` (`mcp.ts` `542 -> 110` LOC),
    added O(N) cycle-safe `hasBidiControl` pre-check in `bidiFields` + single `safeParse`
    in `compiled.ts` (cutting valid `create_memo` parses from 4–5× to 2×).
  - **#242 (PR 3C — tests & docs only):** Shared the pure 5-phase fresh-schema bootstrap
    manifest (`server/test/fresh-schema.ts`) across `deletion-inventory.test.ts` and
    `server/scripts/integration/context.ts`, documented the PL/pgSQL PGlite role-guard
    pattern and rollback-safe Deferred Schema Cleanup checklist; all 61 locked migrations
    untouched.
  - **#243 (PR 3A — server Hono & splits):** Replaced 5-layer manual browser dispatch and 7
    duplicate 405 handlers with standalone Hono `browserApp` + strict `route()`
    (`server/src/route.ts`, immune to Hono's `HEAD->GET` rewrite and prototype keys,
    `finalizeBrowserResponse` cloning headers with `cookies.splice(0)`, preserving 5-tier
    `onError` precedence and `billing_unavailable` logging, standardizing `GET
/billing/{checkout,portal}` when billing is off to `405`); broke both runtime import
    cycles (locked by `server/test/no-cycles.test.ts`); split `memo-pages.tsx` ->
    `memo-pages.tsx` + `memo-views.tsx` and `billing.tsx` -> `stripe.ts` + `billing.ts`
    (reusing `ctx.account(user)` and deduplicating `currentSubscription`).
  - **Order:** ordinary server-only order, from 23:42:38Z to 23:43:30Z (`milton-auth` and
    its jobs untouched on `e83974a`). Server image
    `sha256:591affb9253b30b64b619fcae72e7c78665189bf91454ca5c54646a3ff16f599` (amd64
    `sha256:f953ae5a…`; Node v26.14.0, user `node`), built from a clean checkout of
    `87e06b8e`: admit `milton-admit-00031-qp2` at 23:42:56Z; app
    `milton-app-wave3-87e06b8` traffic at 23:43:12Z; MCP `milton-mcp-wave3-87e06b8` at
    23:43:26Z; `milton-e2e-daily` at 23:43:30Z (no execution active), settings and
    `minScale=1` unchanged. Manual E2E run `milton-e2e-daily-l2nk6` passed against live
    Wave 3 services (`23:43:35Z`–`23:43:47Z`).
  - **Live:** app `/health` and `/` 200, `HEAD /login` 405, `HEAD /tps-report` 405, `GET
/billing/checkout` 405, `GET /tps/memo/not-a-uuid` 403, `GET /assistants` 403, forms
    probe PASS (403); MCP `/health` 200, unauthenticated `POST /mcp` 401, `GET /mcp/` 404;
    admit unauthenticated `POST /internal/auth/admit` 403; `https://www.meetmilton.com/`
    200 with 1 `.requests` picker in live HTML (#239 verified live).
  - **Gate** at 23:54:30Z: clean, exit 0 with no alert open or opened since 23:42:35Z. No
    log line at ERROR or above and no 5xx from any service or job since 23:42:35Z; no
    request reached an older `milton-app`, `milton-mcp` or `milton-admit` revision after
    23:43:45Z. Warnings were only the release's own probes and the daily check's expected
    405s on MCP.
  - **Checks:** PRs #239–#243 all passed CI (25/25 checks total) before merge; merged
    `main` (`87e06b8e`) passed local `check-types`, `bun test` (`304 pass, 0 fail`),
    `format:check`, `agent-docs check`, and `check-migrations.ts`; `main` CI (`checks`,
    `integration`, `images`) and Vercel green on `87e06b8e`.
  - **Not observed:** real browser/client OAuth sign-in, consent and save on `87e06b8`.
    Everything earlier releases left unobserved still stands.
  - **Rollback:** code only, app and MCP to `milton-*-wave2-e83974a`, admit to
    `milton-admit-00030-7gd` and `milton-e2e-daily` to image `sha256:35446ffd…`; site to
    Vercel's previous production deployment; no schema step, and `milton-auth` needs no
    change.

## 2026-12-07: Wave 2 prune, `@milton/runtime` unification and per-call trial state (PRs #235, #236, #237)

- **#235, #236 and #237 (Peter's "go" on the Wave 2 CTO decision brief on 2026-12-07 PST in
  the Antigravity session, following his earlier "do everything yourself here or in
  subagents" authorization; each PR built by a dedicated builder subagent and reviewed
  independently with PASS verdicts plus dual-pass `gemini-4-carbon-high` spec review),
  `c6b5c54` -> `7f57b775` (#235), `b0065659` -> `0821ad57` (#236), `33c50def` -> `e83974a9`
  (#237):** Wave 2 dead-code pruning, shared `@milton/runtime` unification with Node
  26.14.0 alignment across both runtime images, and per-call `call.gated` trial notice
  isolation. No schema step; no new setting or secret; no MCP tool, argument or receipt
  change; no site file changed.
  - **#235 (PR 2A — prune & clean builds):** Removed dead `store_config.limits_json` reads
    and parsing (keeping `utf8Bytes`, keeping `store_config.trials_enabled` fail-closed on
    new-account admission and trial gates, and preserving `AssistantAuth`'s compile-time
    boundary via a strictly private `unique symbol` brand); deleted broken
    `server/scripts/check-compatibility.ts` and retired pre-#121
    `server/scripts/e2e-released.ts`; enabled `emptyOutDir: true` in `server/vite.config.ts`
    and pruned stale build artifacts safely in `server/scripts/build.ts` and
    `apps/auth/scripts/build.ts`.
  - **#236 (PR 2B — `@milton/runtime` & Node 26.14.0):** Created `packages/runtime/`
    unifying `environment.ts`, Postgres URL/TLS validation (adopting auth's stronger
    duplicate-param and TLS checks across both services while keeping verbatim
    `connectionString` when `sslmode` is absent), and Cloud Run lifecycle (`serveCloudRun`
    with HTTP/1 timeouts on both services — `30 s` request timeout on `server`, `15 s` on
    `auth` — 8 s SIGTERM drain deadline on both, `listened` drain-error routing,
    `defaultExit` preserving non-zero `process.exitCode` on Node 26.14.0, and `signals.on`
    ignoring duplicate signals); aligned `apps/auth/Dockerfile` to `server/Dockerfile`'s
    pinned Node 26.14.0 digest (`sha256:c54438ba…`).
  - **#237 (PR 2C — per-call `call.gated`):** Eliminated `tenantStore`'s mutable store-wide
    `let gated` closure by recording `call.gated?: TrialStatus` per tool call and passing
    `call` into `withNotice(value, call)` -> `store.trialNotice?.(call.gated)`.
  - **Order:** ordinary order, from 22:02:54Z to 22:04:04Z. Server image
    `sha256:35446ffd4a98f913d5f20797e724a94449e016002736a0fa9e907a01160993ca` (amd64
    `sha256:983aeeb8…`; Node v26.14.0, user `node`) and auth image
    `sha256:1180aeb939d0978d06b8d338f75e78f310c0cf3c746a7b046aa4c2dcb428eaad` (amd64
    `sha256:9993d3c6…`; Node v26.14.0, user `node`), both built from a clean checkout of
    `e83974a9`: admit `milton-admit-00030-7gd` at 22:03:11Z; app
    `milton-app-wave2-e83974a` traffic at 22:03:28Z; MCP `milton-mcp-wave2-e83974a` at
    22:03:41Z; `milton-e2e-daily` at 22:03:44Z (no execution active); auth
    `milton-auth-wave2-e83974a` traffic at 22:03:59Z, `milton-auth-mail` at 22:04:01Z and
    `milton-auth-maint` at 22:04:04Z, settings and `minScale=1` unchanged. Manual E2E run
    `milton-e2e-daily-rbv4m` (22:04:10Z–22:04:24Z) passed against the new app, MCP, admit
    and auth revisions.
  - **Live:** app `/health` and `/` 200, forms probe PASS (403); MCP `/health` 200,
    unauthenticated `POST /mcp` 401; admit unauthenticated `POST /internal/auth/admit` 403;
    auth `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` and
    `/reset-password?token=x` 200 (`/reset-password` without token 400); UserInfo 401 on a
    junk token; `/fonts/geist-latin-variable.woff2` 200 and `/fonts/geist-OFL.txt` 404.
  - **Gate** at 22:16:50Z: clean, exit 0 with no alert open or opened since 22:02:50Z. No
    log line at ERROR or above and no 5xx from any service or job since 22:02:50Z; no
    request reached an older revision after 22:04:15Z. Warnings were the release's own
    probes, the daily check's expected 405s on MCP, and external MCP client 405s. Every
    `milton-auth-mail` run through 22:16:05Z and `milton-auth-maint-fxr85`
    (22:15:09Z–22:15:20Z) passed on the new Node 26.14.0 auth image (`sha256:9993d3c6…`).
  - **Checks:** PRs #235, #236 and #237 all passed CI (15/15 checks total) before merge;
    merged `main` (`e83974a9`) passed local `check-types`, `bun test` (`299 pass, 0 fail`),
    `format:check`, and `agent-docs check`; `main` CI (`checks`, `integration`, `images`)
    and Vercel green on `e83974a9`.
  - **Not observed:** real browser/client OAuth sign-in, consent and save on `e83974a`.
    Everything earlier releases left unobserved (except `milton-auth-maint` on `d69a991`,
    which passed at 21:00Z–22:00Z, and `milton-auth-maint-fxr85`, which passed on `e83974a`
    at 22:15Z) still stands.
  - **Rollback:** code only, app and MCP to `milton-*-tier1-d69a991`, admit to
    `milton-admit-00029-d5j` and `milton-e2e-daily` to image `sha256:133193df…`; auth and
    both auth jobs to `milton-auth-tier1-d69a991` and image `sha256:fef81e0f…`; no schema
    step, and app and auth can roll back separately.

## 2026-12-07: Tier 1 hardening and native auth migration 010 (PRs #231, #232, #233)

- **#231, #232 and #233 (Peter's "go" on the Tier 1 hardening CTO brief, then "do
  everything yourself here or in subagents" on 2026-12-07 PST in the Antigravity session,
  authorizing this session directly to merge, migrate, deploy and record the release; each
  PR built by a dedicated builder subagent and reviewed independently with PASS verdicts
  plus `gemini-4-carbon-high` spec review), `461c2947` -> `4ea598de` (#231), `ce9338c6` ->
  `7e1133dc` (#232), `7526e4ba` -> `d69a9911` (#233):** Tier 1 server and auth hardening
  plus additive native auth migration `010-safe-cleanup-json`. No new setting or secret;
  no MCP tool, argument or receipt change; no site file changed.
  - **#231 (server hardening):** Stripe failure logs attach non-PII `reason` diagnostics via
    `attachErrorReason`; lifecycle, admission and OIDC outage errors log once (`onProgress`
    tracking in `advanceOperation`, `isStoreUnavailable`, `eligibility_key_mismatch` in
    `saveEligibility`); `STATUS_ORDER` harmonized (`active > trialing > past_due > unpaid >
paused`); billing error page back-link omits `account_unavailable`/`account_deleting`;
    `save.ts` computes diffs once, surfaces `DiffFailure` and orders `tooLarge` checks;
    `readMemo` and connection-key lookups preserve the always-1-row active-account
    invariant and refuse NUL bytes; `mcp.ts` safe `boundary()` fallback; `http.ts`
    `boundRequest` releases reader locks, catches `cancel()`, and preserves 413 headers.
  - **#232 (auth hardening):** unconditional `authError(name)` helper across 57 static
    throws in `apps/auth/src/**` with a `Bun.Transpiler` static scanner test covering
    `src/**` and job scripts; removed leftover `serveStatic("/fonts/*")` and extracted
    `buildPublicAssets(outDir)` so `/fonts/geist-OFL.txt` returns 404 and the font test
    runs in an isolated temp directory; refreshed `apps/auth/src/common-passwords.json` from
    the pinned SecLists source (3,377 distinct sorted SHA-256 hashes, strict superset of
    the prior 70 hashes) and updated `apps/auth/THIRD_PARTY.md`.
  - **#233 (migration `010-safe-cleanup-json`):** additive `CREATE OR REPLACE FUNCTION
milton_guard.cleanup_operation` guarding both `value::jsonb` casts with
    `pg_catalog.pg_input_is_valid(value, 'pg_catalog.jsonb')` so corrupt verification JSON
    rows cannot poison cleanup. Registered in `apps/auth/scripts/migrations.ts`, locked in
    `scripts/released-migrations.sha256`, tested on PGlite and PG 18.
  - **Database step:** manual Neon snapshot `snap-purple-bird-b87bp9ou`
    (`before-010-safe-cleanup-json-pr233`, 2026-12-07 20:43:13Z) taken before applying
    `010-safe-cleanup-json` on production (`gentle-flower-39594008`, branch
    `br-muddy-mode-b88xfprl`, PG 18) via `node --experimental-strip-types
apps/auth/scripts/migrate.ts up --apply` under `milton-auth-owner-url:1`
    (`session_user=milton_auth_delegate`, `current_user=milton_auth_owner`), plus a private
    `pg_dump --schema-only` checkpoint of `milton_guard` and `milton_credential`. Verified
    post-apply: `migration_ledger` has 10 entries with head `010-safe-cleanup-json`;
    `pg_proc` confirms `owner=milton_auth_owner`, `prosecdef=true`,
    `search_path=pg_catalog, pg_temp`, `has_guard=true`, `pub_exec=false`,
    `app_exec=true`, `auth_exec=false`, `mcp_exec=false`.
  - **Order:** ordinary order, from 20:44Z to 20:45:39Z. Server image
    `sha256:133193dfdc973a2ab268dbfeb1b41d6deaaeb9de73ecf9c7f05b71d68e54e2ed` (amd64
    `sha256:842dd1b7…`; Node v26.14.0, user `node`) and auth image
    `sha256:fef81e0f55bae77b0c2c731120ada09b940ffb2ca6bc005a17b0eed7ecc2dbca` (amd64
    `sha256:4ea13437…`; Node v26.13.0, user `node`), both built from a clean checkout of
    `d69a9911`: admit `milton-admit-00029-d5j` at 20:44:45Z; app
    `milton-app-tier1-d69a991` traffic at 20:45:05Z; MCP `milton-mcp-tier1-d69a991` at
    20:45:16Z; `milton-e2e-daily` at 20:45:19Z; auth `milton-auth-tier1-d69a991` traffic at
    20:45:34Z, `milton-auth-mail` at 20:45:37Z and `milton-auth-maint` at 20:45:39Z,
    settings and `minScale=1` unchanged. Manual E2E run `milton-e2e-daily-kvq2k`
    (20:46:14Z–20:46:30Z) passed against the new app, MCP, admit and auth revisions.
  - **Live:** app `/health` and `/` 200, forms probe PASS (403); MCP `/health` 200,
    unauthenticated `POST /mcp` 401; admit unauthenticated `POST /internal/auth/admit` 403;
    auth `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` and
    `/reset-password?token=x` 200 (`/reset-password` without token 400); UserInfo 401 on a
    junk token; `/fonts/geist-latin-variable.woff2` 200 and `/fonts/geist-OFL.txt` 404
    (#232 fix verified live).
  - **Gate** at 20:56:45Z: clean, exit 0 with no alert open or opened since 20:44:00Z. No
    log line at ERROR or above and no 5xx from any service or job since 20:44:00Z; no
    request reached an older revision after 20:46:00Z. Warnings were the release's own
    probes, the daily check's expected 405s on MCP, and external MCP client 405s. Every
    `milton-auth-mail` run from 20:52:05Z through 20:56:04Z passed on the new auth image
    (`sha256:4ea13437…`).
  - **Checks:** PRs #231, #232 and #233 all passed CI (15/15 checks total) before merge;
    merged `main` (`d69a9911`) passed local `check-types`, `bun test`, `format:check`,
    `agent-docs check`, and `check-migrations.ts` (all exit 0); `main` CI (`checks`,
    `integration`, `images`) and Vercel green on `d69a9911`.
  - **Not observed:** first scheduled `milton-auth-maint` run on the new auth image (its
    20:45:08Z run started 31 s before the 20:45:39Z job update; next run at 21:00Z); live
    Stripe failure `reason` or `eligibility_key_mismatch` diagnostics; real browser/client
    OAuth sign-in, consent and save on `d69a991`. Everything earlier releases left
    unobserved still stands.
  - **Rollback:** code only, app and MCP to `milton-*-fresh-5129e34`, admit to
    `milton-admit-00028-tkl` and `milton-e2e-daily` to image `sha256:5118d906…`; auth and
    both auth jobs to `milton-auth-fresh-5129e34` and image `sha256:a84bef28…`; no schema
    step (`010` is additive and backward-compatible with `5129e34`), and app and auth can
    roll back separately.

## 2026-12-05: sign-in keeps its destination and checks freshness up front (PR #229)

- **#229 (Peter's "go", typed on 2026-12-05 at 12:12 PST in the Antigravity session in
  pane `wH:p3N`, answering that session's line "Next step: once CI is green, have
  milton-duo merge and deploy both milton-app and milton-auth."; that session relayed it
  by agent mail and recorded it on the PR, and session `milton-ec` read the exchange in
  the pane itself before acting and ran the release because no `milton-duo` session was
  running; built by a builder subagent of the Antigravity session, reviewed by its
  reviewer subagent and again by `milton-ec`), `bdee38c`, merged as `5129e34`:** three
  sign-in traps fixed in the app and auth. No schema step; no new setting or secret; no
  MCP tool change.
  - **Destination:** a signed-out visit to `/assistants` or `/account/delete` links to
    `/login?next=/assistants` or `/login?next=/account/delete`, which the login route
    already allows, instead of plain `/login`.
  - **Freshness up front:** `GET /assistants` and `GET /account/delete` check the 5-minute
    sign-in freshness; when it is stale, a "Sign in again" link (`/login?fresh=1&next=…`)
    replaces the create-key or deletion form. The POST routes enforce it as before, and an
    outage of the freshness read is a 503.
  - **Auth's links:** the header brand mark links to the app, not bare `/login`, which
    dropped an OAuth flow's query and looped a signed-in `/security` visitor; from
    `/security`, the header and the Connected AIs link go through the app's `/login`
    (`/login?next=/assistants`), so the app's session cookie is refreshed.
  - **New wording:** "Creating a connection key needs a sign-in from the last 5 minutes."
    and "Deleting your account needs a sign-in from the last 5 minutes."
  - **Also on main,** with no served code: #227 (release records) and #228 (site and docs,
    merged by Peter and published by Vercel at 01:55Z; in the images it changes only
    `apps/auth/README.md`).
  - **Order:** the ordinary order, from 20:18Z to 20:21Z, about midday Pacific (the record
    below ran earlier on the same UTC date). Server image
    `sha256:5118d906fad23309b65478248d5c37e6c85d3d3ab87b825fb8576d966c73003d` (amd64
    `sha256:fce9f04c…`; Node v26.14.0, user `node`) and auth image
    `sha256:a84bef2883501c3553649ff456d2622b47532365f531f91fb2a805f9847169f0` (amd64
    `sha256:3412d5d9…`; Node v26.13.0, user `node`), both built from a clean checkout of
    `5129e34`: admit `milton-admit-00028-tkl` at 20:18:36Z; app `milton-app-fresh-5129e34`
    traffic at 20:19:23Z; MCP `milton-mcp-fresh-5129e34` at 20:19:38Z; `milton-e2e-daily`
    at 20:19:58Z (no execution active), `milton-e2e-daily-fzjcx` passed against the new app
    and MCP and the previous auth; auth `milton-auth-fresh-5129e34` traffic at 20:20:47Z,
    `milton-auth-mail` at 20:20:50Z and `milton-auth-maint` at 20:20:53Z, settings
    unchanged; `milton-e2e-daily-8xk7t` passed against the new auth too, reading
    `/assistants` just after its sign-in. Site from main at `5129e34` (no site file
    changed).
  - **Live:** app `/health` and `/` 200, `/login` 303 to auth, forms probe PASS; signed
    out, `/assistants` and `/account/delete` 403 linking to `/login?next=/assistants` and
    `/login?next=/account/delete` (before, `/assistants` linked to plain `/login`), and
    `/download` 403 linking to plain `/login`; auth's `/login` header brand mark and "Back
    to Milton" link to `https://app.meetmilton.com/` (before, the brand mark linked to
    `/login`), and signed-out `/security` 303 to `/login`; MCP `/health` 200, 401
    unauthenticated with the scope and metadata in its challenge; auth `/api/auth/ok`,
    `/login`, `/signup`, `/forgot-password` and `/reset-password` with a token 200 (400
    without one); UserInfo 401 for a junk token; unsigned `/consent` 400; discovery
    metadata identical at both URLs; admit 403 without a token.
  - **Gate** at 20:31:18Z: clean, with no alert open or opened since 20:18Z. No log line at
    ERROR or above and no 5xx from any service or job since 20:18Z; no request reached an
    older revision after 20:22:00Z. The warnings were the release's own probes, the daily
    check's expected 405s on MCP and one 400 from auth's token endpoint at 20:30:17Z (a
    client's refused token request; cause not looked into). `milton-auth-maint-h8khg`, the
    first maintenance run on the new image, passed in 16 s; every `milton-auth-mail` run
    from 20:21:02Z passed.
  - **Checks:** PR #229's five checks green on `bdee38c`, whose tree is identical to
    `5129e34`'s; main CI (checks, integration, images) and Vercel green on `5129e34`.
  - **Not observed:** a sign-in older than 5 minutes seeing "Sign in again" and the way
    back (tests and the integration suites cover it); the signed-in `/security` page's
    links; a Google or GitHub sign-in on the new revisions; the unexplained hop in Peter's
    sign-in loop that day (two extra 302s and a 303 from auth before a bare `/login`),
    which #229 does not fix. Everything the `34fb942` release left unobserved still stands.
  - **Rollback:** code only, app and MCP to `milton-*-land-34fb942`, admit to
    `milton-admit-00027-dwg` and the daily job to image `sha256:49049526…`; auth and both
    jobs to `milton-auth-land-34fb942` and image `sha256:0380b9d8…`; the site, Vercel's
    previous production deployment. A rollback only brings the three traps back, since
    nothing written differs, and app and auth can roll back separately.

## 2026-12-05: main at 34fb942, PRs #186 to #226 and 14 security fixes

- **PRs #186 to #226 and 14 security branches merged without PRs (Peter, 2026-12-04, the
  evening Pacific, typed in session `milton-ec`, which ran the release because no
  `milton-duo` session was running: "approve and merge everything, also can you add
  gemini/antigravity to the list of agents supported" and "and instructions" for the merge
  of #186 to #225 and the security branches; then, answering "Reply 'go' to merge #226 as
  written, or send edits. Do you also want the production release run?", "go all" for #226
  and this release; the PRs built by temporary builders), `34fb942`:** main moved from
  `29544a1` to `df3fd14` (#186 to #225, the security branches and one image-allowlist fix),
  then to `34fb942` (#226, site only). No schema step; no new setting or secret; the MCP
  tool list, arguments and receipts unchanged.
  - **MCP:** challenges name the scope and the metadata, and `/mcp/` is a 404 (#217); a
    refusal sent directly carries `resultType` on the revision that requires it (#219); a
    report no longer names the kind of a forgotten memo (#220); a draft accepted with only
    spacing changed counts as untouched (#207); a body that is not valid UTF-8 is refused
    (#211); a read key's refused save is logged with the key's id (#206); a read-only
    connection's `insufficient_scope` is logged as a refusal (#197). Security branches: a
    token without kid that matches several keys is a 401, not a 503 (`mcp-kidless-token`);
    a failed send while serving a body is logged, never left to exit the process
    (`mcp-send-crash`); the calls of one request run one at a time, in arrival order
    (`batch-one-at-a-time`); ids refuse NUL and invalid Unicode (`id-input-check`).
  - **App:** TPS.md shows every memo's words literally (#196); exact memo count, a way back
    from a mistyped deletion phrase and right-to-left text (#198); no sideways scroll at
    200% text and other layout fixes (#201); key form fixes, with the trial notice's price
    from facts (#223); a startup or 503 failure says where it happened, without the
    driver's dump (#222). Security branches: an odd method or a dropped connection is never
    a 5xx (`app-bad-requests`); a per-network gate before `/login` writes (`login-gate`).
  - **Auth:** native clients that don't say so are registered, and metadata is served where
    older clients look (#218); a dead reset link says so at once (#213); auth screens in
    standards mode with no overflow at 200% text (#200); the Security page's Milton link
    and field-tied errors (#195). Security branches: consent renders only a request the
    server signed (`consent-signature`); UserInfo answers every invalid token the same way
    (`userinfo-same-answer`); an authorization error is shown on Milton's page, never sent
    to an app scheme (`authorize-error-page`); the mailed verification link shows a page
    and only its button verifies (`verify-confirm`); the server chooses where a mailed link
    leads (`verify-callback`); a malformed request is a 4xx before database work
    (`auth-bad-input`); a client metadata document client connects end to end
    (`client-document-limits`); maintenance removes expired rows until it has caught up
    (`auth-maintenance-pace`).
  - **Billing and deletion:** Subscribe reads Stripe before choosing portal or Checkout
    (#208); Checkout deletes a customer made in another minute that the account doesn't
    link (#194); a sign-in caught by a deletion makes no account for the deleted identity
    (#199).
  - **Site:** Antigravity setup with a Gemini CLI note (#226); canonical and og:url (#186);
    the server URL and Claude Code command from `connect.ts` (#189); copy buttons' status
    (#190); security headers (#191); setup focus (#202); footer reflow (#203); demo player
    (#204); mechanical copy consistency (#210).
  - **CI and images:** the migration guard's base and actions pinned by commit (#193); key
    and dev-vars files out of build contexts and the server's base images pinned (#192);
    the build context as an allowlist, with CI building both images (#216), and the auth
    context naming `cleanup-expired.ts` (`df3fd14`); dependency patch and minor updates
    (#205); scripts refuse unknown arguments (#215).
  - **Docs and tests:** docs corrected to the code (#188, #214, #224); copy-drift checks
    (#187, #221); guard tests (#209, #212); tests that hold under load (#225).
  - **Order:** the ordinary order (no tools change). Server image
    `sha256:490495261c9e4267c012999457319e78e94be2aadd23347e7d940812f1164354` (amd64
    `sha256:c36fbcec…`; Node v26.14.0, user `node`) and auth image
    `sha256:0380b9d88978bb34e1c28d45d499b7667e6a7c2ba461c32a63b7d988fe89baa9` (amd64
    `sha256:f7234e9b…`; Node v26.13.0, user `node`), both built from a clean checkout of
    `34fb942`: admit `milton-admit-00027-dwg` at 00:38:38Z; app `milton-app-land-34fb942`
    traffic at 00:39:33Z; MCP `milton-mcp-land-34fb942` at 00:39:54Z; `milton-e2e-daily` at
    00:40:12Z (no execution active), `milton-e2e-daily-ppzp4` passed; auth
    `milton-auth-land-34fb942` traffic at 00:41:14Z, `milton-auth-mail` at 00:41:17Z and
    `milton-auth-maint` at 00:41:20Z, its task timeout raised from 60 s to 600 s for the
    new cleanup's 240 s budget. Site from main at `df3fd14` and `34fb942`.
  - **Live:** app `/health` and `/` 200, `/login` 303 to auth, forms probe PASS; MCP
    `/health` 200, 401 unauthenticated with the scope and metadata in its challenge,
    `POST /mcp/` 404, a token with no key ID 401, CORS preflight 200; auth `/api/auth/ok`,
    `/login`, `/signup`, `/forgot-password` and `/reset-password` with a token 200 (400
    without one, as #213 intends); UserInfo 401 for a junk token and an unsigned JWT alike;
    discovery metadata changed only as #218 intends; unsigned `/consent` 400; TRACE 405,
    405 and 403, none 5xx; HTTP 308, direct `run.app` 404; admit 403 without a token.
  - **Gate** at 00:52:41Z: clean, with no alert open or opened since 00:38Z. No log line at
    ERROR or above and no 5xx from any service or job since 00:38Z; no request reached an
    older revision after 00:42:00Z. `milton-auth-maint-f8dpw`, the first maintenance run
    on the new image, passed (removed 0, not budget-exhausted); every `milton-auth-mail`
    run from 00:42:02Z passed.
  - **Checks** on `34fb942`: main CI (checks, integration, images) and Vercel green.
  - **Not observed:** a real sign-in, consent and save from each client; whether clients
    still ask for `milton:read milton:write` (#217); a client on protocol revision
    2026-07-28 showing a refusal (#219); a token with no key ID while the key set holds
    more than one key; a mailed verification link and a resend in a real inbox; the login
    gate's 429; maintenance clearing a backlog; the read-only production queries #194,
    #199 and #207 ask for, which need Peter; whether Google's front end forwards TRACE.
  - **Rollback:** code only, app and MCP to `milton-*-prefs-9cf04a7`, admit to
    `milton-admit-00026-rqk` and the daily job to image `sha256:374ed8d8…`; auth and both
    jobs to `milton-auth-codes-8522391` and image `sha256:f1dca8ee…` (the 600 s timeout can
    stay); the site, Vercel's previous production deployment. A rollback restores
    weaknesses whose fixes are public, so prefer fixing forward; it does not restore a
    Stripe customer #194 deleted, and mail the new auth image queued in the previous 15
    minutes fails on the old one.

## 2026-11-20: "Why doesn't my AI write like me?" (PR #184)

- **#184 (#48; the spec and copy approved by Peter on 2026-11-19 with "Both, people
  first", "Help first, Milton last" and "approve", typed in this coordinator session,
  milton-28; built by a temporary builder; footer placement moved last in Resources by
  milton-duo), `723de1d`:** the site serves `/write-like-me`: what helps without Milton,
  why it still slips, and where Milton fits with its limits. Every page's footer links it,
  and `/llms.txt` lists it. Site only.
  - **Live:** `/write-like-me` 200 with the approved copy, `/llms.txt` and the homepage
    footer link it; Vercel green on `723de1d`; PR CI green on `dbbbfa6`.
  - **Not observed:** an AI finding the page from `/llms.txt`.
  - **Rollback:** Vercel's previous production deployment.

## 2026-11-20: preferences stay out of the AI's own memory (PR #183)

- **#183 (backlog loose end; the exact wording approved by Peter on 2026-11-19, typed in
  this coordinator session, milton-28, with "Yes, same sentence", "Tell them where to keep
  it" and "approve"; built by a temporary builder), `9cf04a7`:** the retired `cover_sheet`
  refusal now says to apply a preference now, as the server instructions do; `/for-agents`
  says the same; `/setup` and the README tell the person to add it to their AI's own
  instructions to keep it.
  - **Order:** no schema step, answer text only (no tool, argument or receipt change), auth
    unchanged. Image
    `sha256:374ed8d8929f6b7b5fa32b8e2af9ed1be2c34dc2d1d83a408e0889567d392a68` (amd64
    `sha256:679b8bbf…`; Node v26.13.1, user `node`): admit `milton-admit-00026-rqk` at
    00:23:15Z; app and MCP `milton-*-prefs-9cf04a7` traffic at 00:23:55Z and 00:24:03Z;
    `milton-e2e-daily` at 00:24:15Z (no execution active), `milton-e2e-daily-p9mkv` passed.
    Site from main at `9cf04a7`.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS; `/setup` and
    `/for-agents` show the new lines and no "own memory".
  - **Gate** at 00:34:18Z: clean, with no alert open or opened since 00:23Z. No log line
    reached an older app or MCP revision after 00:27:30Z; no error from any service or job
    since 00:23Z.
  - **Checks** on `9cf04a7`: PR #183 CI (checks, integration) and Vercel green.
  - **Not observed:** an AI receiving the new refusal (it answers only a retired field).
  - **Rollback:** code only, `milton-*-started-868df1c`, `milton-admit-00025-kzr` and the
    daily job to image `sha256:685698e2…`; the site, Vercel's previous production
    deployment.

## 2026-11-19: started_from and a replace keeps its mode (PRs #158, #162, via #181)

- **#158 and #162 (the starting-text spec, Peter's "Go as written", and "Fix in a small PR
  (Recommended)", both typed in session milton-78 on 2026-11-18; built by milton-78;
  Codex gpt-6-astra PASS at `9a944e1` and `140dc69`; release by Peter's "Release both now",
  typed in this coordinator session, milton-28, on 2026-11-19), `868df1c`:** `create_memo`
  takes `memo.started_from`, and a save whose starting text is byte-identical to exactly
  one memo's final updates that memo; a replace of a memo that keeps its first draft keeps
  its mode. Main had moved, so a temporary builder merged both onto `df65473` in #181
  (conflicts in tests and `docs/mcp.md` only; `save.ts` auto-merged).
  - **Order:** the tools-change order, no schema step, auth unchanged. Image
    `sha256:685698e286c812435faf127eb6b23bacfadbf768eb33017fcfa04ccafc412d02` (amd64
    `sha256:f0a34993…`; Node v26.13.1, user `node`): admit `milton-admit-00025-kzr` at
    19:15:06Z; app `milton-app-started-868df1c` traffic at 19:15:50Z, old app drained
    (no request after 19:16:00Z); MCP `milton-mcp-started-868df1c` traffic at 19:17:25Z,
    old MCP drained (no line after 19:17:40Z); `milton-e2e-daily` at 19:20:57Z (no
    execution active), `milton-e2e-daily-jgm6m` passed. Site from main at `868df1c`
    (docs only).
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, MCP discovery 200, admit 403 without a token, forms probe PASS.
  - **Gate** at 19:27:38Z: clean, with no alert open or opened since 19:15Z. No log line
    reached an older app or MCP revision after 19:20:40Z; no error from any service or job
    since 19:15Z.
  - **Checks** on `868df1c`: PR #181 CI (checks, integration) and main CI green; served
    sizes create_memo 1,851 / 1,900, read-write total 2,733 / 2,750.
  - **Not observed:** an AI sending `started_from` in production, or a replace keeping its
    mode there (the integration groups and #158's two-session check cover them).
  - **Rollback:** code only, `milton-*-dirprep-a6118cb`, `milton-admit-00024-rnr` and the
    daily job to image `sha256:e016012c…`, in the tools-change order. AIs holding
    `started_from` then get a schema refusal for it until they reconnect; a matched save
    that already committed can gain a copy if the AI resaves without it, and recovery is to
    forget the copy.

## 2026-11-19: agent setup and Claude directory prep (PRs #174, #175, #176)

- **#174, #175 and #176 (#45 and #46, from the agent-discovery spec Peter approved on
  2026-11-19; the copy and the five served-text changes approved by his "approve" and
  "yes", typed in this coordinator session, milton-d2; built by temporary builders),
  `a6118cb`:** the site serves `/agents.md` and `/llms.txt`, `/setup` shows a one-line
  prompt, `/support` names a security contact and `/.well-known/security.txt` exists. The
  setup prompt points at `/agents.md`. Served text: the trial-ending notice drops the price
  and the card line, the AI mentions it once with no "its link"; finals approved before
  Milton connected are saved only after asking once; the "remember" line no longer tells
  the AI to keep preferences in its own memory; `get_report` says "never changes their
  memos" instead of "no write".
  - **Order:** no schema step. Site from main at `eaae18c` (#175) and `a6118cb`. Image
    `sha256:e016012cb31f470a46dcf6f65a709b6f7c17118698398d704c204687f5932d52` (amd64
    `sha256:c3acb006…`; Node v26.13.1, user `node`): admit `milton-admit-00024-rnr` at
    18:10:23Z; app and MCP `milton-*-dirprep-a6118cb` traffic at 18:11:07Z and 18:11:15Z;
    `milton-e2e-daily` at 18:11:29Z (no execution active), `milton-e2e-daily-ldhfw` passed.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS; `/agents.md` 200
    `text/markdown`, `/llms.txt` and `/.well-known/security.txt` 200 `text/plain`, both
    install links in `/agents.md` bracketed.
  - **Gate** at 18:21:59Z: clean, with no alert open or opened since 18:10Z. No log line
    reached an older app or MCP revision after 18:13:15Z; no error from any service or job
    since 18:10Z.
  - **Checks** on the merge commit `a6118cb`: main CI green; PR CI green on each.
  - **Not observed:** an AI following `/agents.md` end to end, the Cursor and Claude links
    opened in their apps, and an AI relaying the new trial notice or asking before an
    earlier final.
  - **Rollback:** code only, `milton-*-diffgate-c018c31`, `milton-admit-00023-m57` and the
    daily job to image `sha256:ed44f5c5…`; the site, Vercel's previous production
    deployment.

## 2026-11-19: a save works out its changes after the access gate (PR #167)

- **#167 (#39; Peter's "agree" to build it and "yes" to release it, typed in this
  coordinator session, milton-d2, on 2026-11-18 and 2026-11-19; built by a temporary
  builder; Codex gpt-6-astra PASS at `d045439` after a FAIL at `a7c1d1e`), `c018c31`:** a
  save computes its change list only after the trial and subscription gate admits it, so a
  paused or replayed save does no diff work. Every refusal still comes before database
  work, and an error in the diff keeps the old message and admits nothing.
  - **Order:** no schema step (0017 was already applied, below). Image
    `sha256:ed44f5c53c00add5328db4a8da06ca4199355242b219d72aaf9b8a92fee8f45b` (amd64
    `sha256:532db919…`; Node v26.13.1, user `node`): admit `milton-admit-00023-m57` at
    07:54:37Z; app and MCP `milton-*-diffgate-c018c31` traffic at 07:55:21Z and 07:55:28Z;
    `milton-e2e-daily` at 07:55:40Z (no execution active), `milton-e2e-daily-jb4vz` passed.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS.
  - **Gate** at 08:06:10Z: clean, with no alert open or opened since 07:54:30Z. No log line
    reached an older app or MCP revision after 07:57:30Z; no error from any service or job
    since 07:54Z.
  - **Checks** on the merge commit `c018c31` (with #168 and #169): main CI green; PR CI
    green on each.
  - **Not observed:** a paused account's save in production (the save tests cover it).
  - **Rollback:** code only, `milton-*-billing-9b926b2`, `milton-admit-00022-fc4` and the
    daily job to image `sha256:56404eec…`.

## 2026-11-19: Drizzle 0017, the request's line and paste rules in SQL (PR #168)

- **0017_request_rules (#38; Peter's "Go, migrate now", answered in this coordinator
  session, milton-d2, on 2026-11-18; built by a temporary builder; Codex gpt-6-astra PASS
  at `8ca6b27`), merged as `f819a5b`:** adds the check `memos_request_typed` (at most 12
  lines, no quoted `>` line, no "On … wrote:" line, no `From:` or `Subject:` header), never
  stricter than save.ts, under `lock_timeout` 5s and `statement_timeout` 30s.
  - **Snapshot** `snap-icy-violet-b8pu7936` (`before-0017-request-rules-pr168`) at
    00:22:00Z, plus a private schema-only dump. Preflight: no existing memo broke the rule.
  - **Migrate** with the owner URL in the process environment only, then unset; it applied
    on the first attempt at 00:22:31–33Z. Journal 17 → 18; the check is validated; no memo
    changed.
  - **After:** `milton-e2e-daily-pkszj` passed at 00:23:00Z on the serving image (#165),
    which already refused the same requests in save.ts.
  - **Rollback:** none needed for code; the snapshot holds the schema before 0017.

## 2026-11-18: billing questions go to accountspayable@ (PR #165)

- **#165 (#23; Peter's "go", typed in this coordinator session, milton-d2, on 2026-11-18,
  approving the three lines drafted for him, after he confirmed the mailbox works),
  `9b926b2`:** the pricing card says "Billing questions: accountspayable@meetmilton.com.",
  the FAQ adds "Who do I ask about a charge?", and the `subscription_required` message names
  the address before its subscribe link. One constant, `BILLING_EMAIL` in
  `packages/theme/facts.ts`.
  - **Order:** served text only, no schema step. Site from main at `9b926b2`. Image
    `sha256:56404eec54213d8ce50e024f3ec2cde1fc2a9f1d4ac3511ea354cd02f72ab148` (amd64
    `sha256:f5ae6bca…`; Node v26.13.1, user `node`): admit `milton-admit-00022-fc4` at
    23:42:40Z; app and MCP `milton-*-billing-9b926b2` traffic at 23:43:30Z and 23:43:39Z;
    `milton-e2e-daily` at 23:43:48Z (no execution active), `milton-e2e-daily-nhcqw` passed.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS; `/pricing` serves both
    `mailto:` links and the new question.
  - **Gate** at 23:53:45Z: clean, with no alert open or opened since 23:42:40Z. No log line
    reached an older app or MCP revision after 23:46Z; no error from any service or job since
    23:42Z.
  - **Checks** on the merge commit `9b926b2`: types, tests (201) and agent-docs 0; PR CI
    and main CI green.
  - **Not observed:** an AI relaying the paused message in production (only the contract
    test covers it).
  - **Rollback:** code only, `milton-*-firstline-f9c7b32`, `milton-admit-00021-46m` and the
    daily job to image `sha256:cc7eb9ca…`.

## 2026-11-18: auth owner scripts refuse with codes (PR #161)

- **#161 (#27; Peter's "ship everything", typed in this coordinator session, milton-d2, on
  2026-11-18; built by a temporary builder; Codex gpt-6-astra PASS at `aaefdf9` after FAILs
  at `b7f1c91`, `2705359` and `a760a0b`), `8522391`:** every refusal of `provision.ts`,
  `maintain.ts` and `migrate.ts` (and auth's configuration and database checks) prints a
  stable code ([accounts](accounts.md)). Provision writes the app secret only to a new 0600
  file directly inside one private directory (`MILTON_OWNER_OUTPUT_DIR` or `~/keys`),
  syncs the file and directory before the promotion commits, and never removes a file.
  Runtime behaviour is otherwise unchanged; the server image did not change.
  - **Order:** auth image
    `sha256:f1dca8ee9695b0ae97def340f58ed7b0f393dd8ea9cd9eda4217203e2524ca41` (amd64
    `sha256:5739f092…`; Node v26.13.0, user `node`): `milton-auth-codes-8522391` traffic at
    23:17:54Z, `milton-auth-mail` and `milton-auth-maint` by 23:18:05Z.
  - **Live:** auth `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` and
    `/reset-password` 200, UserInfo 401 on a junk token, app and MCP `/health` 200, forms
    probe PASS; `milton-auth-maint-kxjsc` and `milton-e2e-daily-x5lpq` passed.
  - **Gate** at 23:28:15Z: clean, with no alert open or opened since 23:17:54Z. No log line
    reached an older auth revision after 23:20Z; no error from any service or job since
    23:17Z.
  - **Checks** on the merge commit `8522391`: types, tests (201) and agent-docs 0; PR CI
    green (checks, integration).
  - **Not observed:** provision on a real owner run (it refuses after the first, already
    done); a real crash after COMMIT.
  - **Rollback:** service and both jobs to `milton-auth-00034-dos` and image
    `sha256:35ffb003…`.

## 2026-11-18: AIs read before writing the person's own words (PRs #156 and #157)

- **#156 (milton-78, with Peter's picks typed there on 2026-11-18: the standing line's
  wording and shipping as a copy PR) and #157 (Peter's "yes", typed in this coordinator
  session, milton-d2, on 2026-11-18, answering "Should I build and release this
  sentence?"), `f9c7b32`:** #156 names the read trigger as words the person will use as
  their own, in the standing line, server description, both instruction variants and both
  `get_report` descriptions, and asks for random request ids. #157 adds "Before drafting
  or editing words the person will use as their own, call get_report first." to the
  instructions' first line: Codex 0.170 in code mode shows only that line, cut at 247
  characters, before tools load, so it drafted email and chat without reading Milton.
  Offline, with a fake Milton built from the server (gpt-6.2-sol, 5 runs per cell), the
  read before a draft went from 5 of 25 to 25 of 25 with the tested wording and 20 of 20
  with the shipped one (3 of 10 on #156 alone); a question that is not the person's own
  writing stayed 0 of 5. The wording moved from the tested "Before you write or edit
  anything for the person" to #156's scope by milton-duo's decision, re-tested before
  release. Instructions 3,977 characters, budget raised to 4,000.
  - **Order:** served text only, no schema step. Site from main at `f9c7b32` at 21:46:16Z.
    Image `sha256:cc7eb9ca54bb546430100ad883bc2c60231a320f55ceed19d107ed350139030f` (amd64
    `sha256:e62382d6…`; Node v26.13.1, user `node`): admit `milton-admit-00021-46m` at
    21:48:38Z; app and MCP `milton-*-firstline-f9c7b32` traffic at 21:49:20Z and
    21:49:26Z; `milton-e2e-daily` at 21:49:36Z (no execution active),
    `milton-e2e-daily-tz6wk` passed.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS; the test account's
    `initialize` serves the new first line.
  - **Gate** at 21:59:42Z: clean, with no alert open or opened since 21:48:38Z. No log line
    reached an older app or MCP revision after 21:52Z; no error from app, MCP or auth since
    21:48Z.
  - **Checks** on the merge commit `f9c7b32`: types, tests (195), format and agent-docs 0;
    PR CI green (checks, integration); main CI green.
  - **Not observed:** saving and later turns in Codex, other clients, a connected mail
    tool. Connected AIs keep the old wording until they reconnect.
  - **Rollback:** code only, `milton-*-grants-62b3101`, `milton-admit-00020-b46` and the
    daily job to image `sha256:d71dbee5…`.

## 2026-11-18: one AI on several machines stays connected (native 009, PR #152)

- **#152 (Peter's "go", typed in this coordinator session, milton-d2, on 2026-11-18,
  answering "Go to release once the extra tests land green?" for the spec he approved the
  same day, `docs/research/ai-grants-spec-2026-11-18.md`; built by a temporary builder;
  Codex gpt-6-astra PASS at `f26b5cd`, its P3 adversarial cases committed at `3c5aac0`),
  `62b3101`:** Claude Code identifies by a client metadata URL that every install shares, so
  a consent revoking the account's other approvals of that client made Peter's machines
  disconnect each other about daily (12 Claude Code approvals since 2026-11-07, 11 revoked
  within hours to two days). Native 009 replaces `consent_gate` so a consent keeps up to
  10 active approvals per account and client, revoking the oldest beyond that and never
  another pending one; Disconnect still ends every approval of the client. Connected AIs
  shows one row per AI with access per device.
  - **Order:** code first, since the page works on either rule. Image
    `sha256:d71dbee5971b08ef93f0024d1075e572fa01ad7349635db2231f76d49aa3e365` (amd64
    `sha256:0d639451…`; Node v26.13.1, user `node`): admit `milton-admit-00020-b46` at
    18:52:01Z; app and MCP `milton-*-grants-62b3101` traffic at 18:52:45Z;
    `milton-e2e-daily` at 18:52:54Z (no execution active), `milton-e2e-daily-hxdwz` passed.
  - **Migration:** snapshot `snap-round-shape-b8ndkdn2` at 18:53:19Z, plus a private
    schema-only `pg_dump` of `milton_guard` and `milton_credential` (no rows). Before:
    ledger 001–008, 80 active bindings. `migrate.ts up --apply` as `milton_auth_delegate`
    assuming `milton_auth_owner`, 18:53:49–18:53:54Z, first attempt. After: ledger
    001–009; `consent_gate` holds the new rule with the same owner, SECURITY DEFINER,
    ACL, search path and trigger; 80 active bindings. `milton-e2e-daily-vnhb5` passed after.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS.
  - **Gate** at 19:04:55Z: clean, with no alert open or opened since 18:52:01Z. No log line
    reached an older app or MCP revision after 18:56Z; no error from app, MCP or auth since
    18:52Z; no 4xx or 5xx from auth's `/oauth2/` endpoints since 009.
  - **Checks** on the merge commit `62b3101`: types, tests, format, agent-docs and
    migration guards 0; PR CI green (checks, integration) at `3c5aac0`.
  - **Not observed:** Claude Code on two machines both staying connected, and the grouped
    Connected AIs page in a browser; Peter reconnects each machine once.
  - **Rollback:** code only, `milton-*-replaces-87ed9dc`, `milton-admit-00019-25l` and the
    daily job to image `sha256:14e0b206…`. The rule's rollback is the snapshot; no code
    needs 008's rule.

## 2026-11-17: an AI updates a memo it saved (PR #148)

- **#148 (Peter's "yes", typed in this coordinator session, milton-d2, on 2026-11-17,
  answering "Go to merge and release?"; built by temporary builders; Codex gpt-6-astra
  reviewed five times, PASS at `34c4e98`, its P3 doc note fixed at `8f24568`), `87ed9dc`:**
  `create_memo`'s memo takes `replaces`, a saved memo's id. When the person changes a final
  the AI saved, it saves again with the same first draft (or `first_draft_missing`) and
  that id, without asking or saying anything. The earlier final and its tweaks are deleted
  and the new one is kept under the same id and date. Any of the account's AIs may replace;
  a kept draft must match byte for byte (`replace_first_draft`); an unknown or forgotten id
  is `replace_unknown`; with Keep memos off a replace may not add a draft (`memos_off`). If
  another memo already holds the words, the replaced memo is deleted and that memo returned
  as `unchanged`. get_report leaves out a memo replaced between its two reads. The
  instructions are 3,861 characters (test budget raised from 3,800 to 3,900), and the
  privacy page gained the replace sentence Peter approved.
  - **Evidence:** a 2026-11-17 offline compliance test with a fake Milton and a fictional
    person: Claude Code replaced correctly 9/9; Codex replaced silently 2/2 once the
    "say nothing" line was added; no wrong replaces; the old text made duplicates 3/3.
  - **Schema:** none. **Auth:** unchanged. **Site:** main pushed after the services
    switched, publishing the privacy page dated November 17, 2026.
  - **Image** `sha256:14e0b206ae7f8a24fab267b71bd75a41dea172101bd9b64d1d95e73862eec51c`
    (amd64 `sha256:ff7e4c8b…`; Node v26.13.1, user `node`; the bundle holds the new
    sentences), released in the order for a tool change: admit `milton-admit-00019-25l` at
    20:06:16Z; app `milton-app-replaces-87ed9dc` traffic at 20:06:57Z, the old app drained
    (no request after 20:07:05Z); MCP `milton-mcp-replaces-87ed9dc` traffic at 20:08:36Z,
    the old MCP drained (no log line after 20:08:45Z); `milton-e2e-daily` at 20:12:10Z, with
    no execution active; main pushed after that.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS,
    `milton-e2e-daily-mnvnq` passed. An authenticated `initialize` on the newcomer test
    account served the replace sentences, and `tools/list` listed `replaces`.
  - **Gate** at 20:18:49Z: clean, with no alert open or opened since 20:06:57Z. No request
    or log line reached an older app or MCP revision after 20:09Z, and there were no error,
    `store_unavailable` or `permission denied` lines on the new revisions.
  - **Checks** on the merge commit `87ed9dc`: types, tests, format and agent-docs 0; PR CI
    green at `8f24568`.
  - **Not observed:** a real replace through a real AI on production.
  - **Rollback**, code only: `milton-*-posted-15d93cf`, `milton-admit-00018-p7z` and the
    daily job to image `sha256:a5d65650…`; AIs holding the new tool list are refused on a
    replace (strict arguments) until they reconnect.

## 2026-11-13: posted or sent writing counts (PR #139)

- **#139 (Peter's "go, build and release it", typed in this coordinator session, milton-d2,
  on 2026-11-13, answering "Should I build and release it?" after the fake-send comparison;
  built by a temporary builder), `15d93cf`:** three edits to the instructions, word for word
  as tested. Text posted or sent through another tool counts as writing for the person.
  Approving a post or send accepts the final, and the AI saves right after it posts. If
  Milton connects mid-conversation, the AI follows the instructions from then on, saving
  finals already approved that it still has verbatim. The read-only instructions got the
  first edit only. The instructions are 3,607 characters, and the test budget was raised
  from 3,500 to 3,800.
  - **Evidence:** a 2026-11-13 offline comparison with fake Milton and fake mail servers and
    a fictional person, 9 runs per cell: saves after sending went from 7/9 to 9/9 in Claude
    Code and from 0/9 to 9/9 in Codex, with no wrong saves.
  - **Schema:** none. **Auth and site:** unchanged.
  - **Image** `sha256:a5d65650f52539a1dc1f39a3dcf4ee509a64159f845c4af7aa0fe00029636e99`
    (amd64 `sha256:eff03483…`; Node v26.13.1, user `node`; the bundle holds the new
    sentences): admit `milton-admit-00018-p7z` at 22:42:43Z, app and MCP
    `milton-*-posted-15d93cf` as tagged no-traffic revisions, traffic moved at 22:43:31Z,
    `milton-e2e-daily` at 22:43:35Z, with no execution active.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS,
    `milton-e2e-daily-9th87` passed. An authenticated `initialize` on the newcomer test
    account served both new sentences.
  - **Gate** at 22:53Z: clean, with no alert open or opened since 22:43:31Z. No request
    reached an older app or MCP revision after 22:45:00Z, and there were no error,
    `store_unavailable` or `permission denied` lines since 22:42Z.
  - **Checks** on a clean checkout of main at `15d93cf`: types, tests, format and
    agent-docs 0; PR CI green.
  - **Not observed:** a real AI on the shipped text with a real posting or mail tool.
  - **Rollback**, code only: `milton-*-reqline-7c00dc2`, `milton-admit-00017-dgn` and the
    daily job to image `sha256:5b7d4af7…`.

## 2026-11-13: split cut-and-add spots, and the request rule (PRs #133, #135)

- **#133 and #135 (Peter's "go ahead and release once it's merged", typed in this
  coordinator session, milton-d2, on 2026-11-13 before the merge, answering "When the PR
  is merged I'll ask for your go to release"; milton-d2 acting as release coordinator on
  Peter's choice of "You act as milton-duo" the same day), `7c00dc2`:**
  - **#133** (TODO #42; built by a temporary builder; Codex gpt-6-astra CHANGES REQUESTED at
    `24532172`, PASS at `7edbc82`; its non-blocking test note fixed at `a954d0c`): code's
    change list splits a spot into a cut and an addition when one side is whole lines and
    the other is the end of one kept line. Format-only spots are never split. A reflowed
    replacement now splits, accepted deliberately. Only new saves get it; stored
    `memo_changes` rows are unchanged.
  - **#135** (Peter's "2 and 1" and "go with that wording", 2026-11-13): `request` is what
    the person asked for, in their own words when they said it, or one short line when they
    only agreed. The instructions, `create_memo`'s field description, the
    `invalid_input.request` next step (trimmed to the 160-character limit by the
    coordinator, same meaning), the memo page note, and the privacy, for-agents and tools
    pages all changed. It supersedes the 2026-11-11 typed-words-only rule.
  - **Schema:** none. **Auth:** unchanged. **Site:** published from main at each merge.
  - **Image** `sha256:5b7d4af77607860bc9cc7c6531d06306e624525283e2574e9cc474f688854791`
    (amd64 `sha256:b4c7979b…`; Node v26.13.1, user `node`; the bundle holds the new request
    text and not the old): admit `milton-admit-00017-dgn` at 20:49:36Z, app and MCP
    `milton-*-reqline-7c00dc2` as tagged no-traffic revisions, traffic moved at 20:50:50Z,
    `milton-e2e-daily` at 20:51:00Z, with no execution active.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS,
    `milton-e2e-daily-djppp` passed. An authenticated `initialize` and `tools/list` on the
    newcomer test account served the new request wording.
  - **Gate** at 21:01Z: clean, with no alert open or opened since 20:50:50Z. No request
    reached an older app or MCP revision after 20:52:30Z, and there were no error,
    `store_unavailable` or `permission denied` lines since 20:50Z.
  - **Checks** on a clean checkout of main at `7c00dc2`: types, tests, format and
    agent-docs 0; both PRs' CI green.
  - **Not observed:** a real AI writing the one-line request after a bare acceptance.
  - **Rollback**, code only: `milton-*-titles-a4e50a7`, `milton-admit-00016-mf8` and the
    daily job to image `sha256:370e09df…`.

## 2026-11-13: tool titles (PR #124)

- **#124 (Peter's "ship 124", typed in milton-overlord's pane wH:p1F at about 02:08 UTC on
  2026-11-13, answering "Say "ship 124" to release it."; relayed verbatim by
  milton-overlord; built by a temporary builder; independent check by milton-duo, with three
  mutations each failing the tests), `a4e50a7`:** the two tools carry display titles, "Get
  report" and "Save memo", both as `title` and as `annotations.title`, and `openWorldHint`
  false on both: the piece of #121's approved spec (decision 10, listing item L1) that #121
  missed. No description, instruction or field text changed.
  - **Schema:** none. **Site and auth:** unchanged.
  - **Image** `sha256:370e09df97c17ed790da17ededef9a6563e6c1e6ca8d988e478f72ee04b19037`
    (amd64 `sha256:16d9ee90…`): admit `milton-admit-00016-mf8` at 02:10:35Z, app and MCP
    `milton-*-titles-a4e50a7` as tagged no-traffic revisions, traffic moved at 02:10:49Z,
    `milton-e2e-daily` at 02:10:52Z, after the scheduled 02:07 run had finished.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS, `milton-e2e-daily-jtkpw`
    passed. Gate at 02:21Z: clean; no request reached an older revision after 02:14:30Z; no error, `store_unavailable` or `permission denied` lines since 02:10Z.
  - **Checks** on the local merge `a4e50a7` (`f51bd30` on main `eb78b7d`): types, 142 server
    tests, format and agent-docs 0; PR CI green.
  - **Not observed:** how Claude or ChatGPT display a title, and whether the directory's
    checker is then satisfied.
  - **Rollback**, code only: `milton-*-tweaks-bab745d`, `milton-admit-00015-cwp` and the
    daily job to image `sha256:cbc0e41c…`.

## 2026-11-12: memos and tweaks only (PR #121)

- **#121 (Peter's "ship it", typed in milton-overlord's pane wH:p1F on 2026-11-12 at about
  21:21 UTC, answering milton-overlord's "Nothing touches production until you say "ship
  121". milton-duo is preparing its checks in the meantime." right after the release plan,
  order, timing and rollback limits; relayed verbatim by milton-overlord; the redesign
  approved in the build brief's addenda; built by milton-rules; the rule ruled by Codex
  gpt-6-astra UNSOUND twice, then SOUND WITH CHANGES; the code FAIL at `a0fb191`,
  `2ce0592` and `b44022a`, round 3 at `f326caf` checked by milton-duo; milton-designer
  approved the UI at `a0fb191` and the demo at `d4cbae7` on the PR; milton-qa's real-client
  run E4 at `a0fb191` and its stale-client rerun at `f326caf` met the bar), `bab745d`:**
  memos and tweaks only. Two tools (`get_report`, `create_memo`); `get_cover_sheet` refused
  at dispatch. No cover sheet, no AI-written notes, no rounds, no tweak score; tweaks are
  the changes code works out from first draft to final. Request ids are 1 to 64 of
  `[A-Za-z0-9._:-]`. Removed fields and bidi controls refused with rollout-boundary
  guidance after a receipt lookup. Reports write nothing and carry the account's memo
  count. Legacy rows are kept, unread except in TPS.md and historical replays (labelled
  `replayed`). The auth consent screen and the site's copy follow; `/tools` and `/support`
  are new; the homepage's "with Milton" drafts were regenerated as served.
  - **Schema:** none in the release; 0016 (#119) went first. No grant changed.
  - **Preflight**, read-only: the e2e account resolved to one marked test account (issuer
    `https://auth.meetmilton.com/api/auth`), 0 cover sheets, tweaks and citations, baseline
    60 `served_reports` and 49 `save_requests`; no e2e execution active or pending.
  - **Order**, by the runbook's "When MCP's tools change": all images staged first; admit
    `milton-admit-00015-cwp` and app `milton-app-tweaks-bab745d` at 21:24:40Z; the old app
    drained (no request after 21:25:40Z); MCP `milton-mcp-tweaks-bab745d` at 21:26:32Z; the
    old MCP drained (no request after 21:29:35Z, no busy runtime connection); the account
    rechecked; `milton-e2e-daily` at 21:30:27Z, then `milton-e2e-daily-52x86` passed, leaving
    `served_reports` at 60 and `save_requests` at 52 (its 3 receipts), still no cover sheet,
    note or citation; auth `milton-auth-00034-dos` with `milton-auth-mail` and
    `milton-auth-maint` at 21:31:25Z; main pushed at 21:31:40Z and the site published.
  - **Images:** server `sha256:cbc0e41cd1aad421937dbb9d45a72ad7dbeefb725db6e866e8243973ead11d04`
    (amd64 `sha256:aaf0770b…`); auth `sha256:35ffb003f6a5918ced32bffd039fad9ff9315e108aa98b84c243d601efe2afbd`
    (amd64 `sha256:c0ca2a64…`), from the repo's `apps/auth/Dockerfile`, base images pinned
    (bun 1.4.4 `sha256:1d22548f…`, node 26.13.0-bookworm-slim `sha256:add5c17c…`).
  - **Live:** app and MCP `/health`, auth `/api/auth/ok`, app home, `/login` and `/signup`
    200; MCP 401 unauthenticated and discovery 200; UserInfo 401 on a junk token; admit 403
    without a token; forms probe PASS; site `/`, `/privacy`, `/terms`, `/tools` and
    `/support` 200. Gate at 21:41Z: clean; no request reached an older app, MCP, admission or auth revision after 21:33Z; no error, `store_unavailable` or `permission denied` lines since 21:23Z.
  - **Checks** on the local merge `bab745d` (tree as `f326caf`; main had not moved): types,
    142 server and 33 auth tests, format, agent-docs and the migration guard 0; PR CI green.
  - **Not observed:** a real person's save or report in the new shape.
  - **Rollback**, degraded: MCP and the job to `milton-mcp-oneline-6b7a679` and image
    `sha256:b59a4123…`, drain, rerun the affected-accounts query, then
    `milton-app-oneline-6b7a679` and `milton-admit-00014-v25`; auth to
    `milton-auth-00021-2gc` with both jobs; the site to `6b7a679`. Limits
    ([releases](deploy/releases.md#rolling-back-memos-and-tweaks-only)): the TPS page can
    return 503 for accounts the query lists, and new-shape saves fail until AIs refresh.

## 2026-11-12: Drizzle 0016 loosens the rounds and request id checks (PR #119)

- **#119 (Peter's "ship 119", answering milton-overlord's "say "ship 119" and milton-duo
  applies it once the three fixes pass its recheck. You can give the go now, and it won't
  run before that recheck.", typed in milton-overlord's pane wH:p1F on 2026-11-12 and
  relayed verbatim by milton-overlord; built by milton-rules; independent review Codex
  gpt-6-astra: PASS WITH CHANGES at `06b3759`, three fixes at `e18ea8b` rechecked by
  milton-duo, the new two-connection lock and timeout group passing in CI), `d0a5c6b`:**
  the schema half of "expand now, contract later" for the memos-and-tweaks redesign.
  `memos_first_draft` lets a kept or missing first draft go without rounds; `memos_request_id`
  and `save_request_id` take 1 to 64 of `[A-Za-z0-9._:-]` instead of exactly 36 characters.
  No row rewritten, no grant changed, nothing touching `neon_auth`, no code release.
  - **Before:** snapshot `snap-curly-water-b8d140f8` (`before-0016-loosen-checks-pr119`) at
    19:39:21Z, plus a private `pg_dump` checkpoint. 0 memos and 50 `save_requests`
    (49,152 and 131,072 bytes). Read-only preflight: 0 and 0 request ids outside the new
    alphabet. Journal 16, latest `0015`'s timestamp, against 17 in the checkout: only
    0016 pending.
  - **Run:** `db:migrate` from `e18ea8b` with traffic open, 19:40:19–19:40:22Z (2.6 s
    including connection). After: journal 17; the three CHECK definitions as written;
    `check-runtime-role` ok for app and MCP. Rehearsed lock-held time was 3 ms empty, 16 ms
    at 1,000 rows and about 0.7 s at 50,000.
  - **Rollback:** none needed for the serving code, which satisfies the looser checks. The
    snapshot is the schema's restore point.
  - The private `pg_dump` from #109's migration was deleted on Peter's "do it"
    (2026-11-12), its snapshot `snap-dry-block-b8hc81mt` still kept.

## 2026-11-12: one-line fields turn invisible line separators into a space (PR #116)

- **#116 (Peter's "go" to building it, answering milton-overlord's plan "invisible line
  separators become a single space. Ordinary line breaks and control characters are still
  refused, with no change from today. No database change.", and "ship 116.", answering
  "The line-break fix (#116) has passed its independent review, and CI is green. … Say
  "ship 116" to release it.", both typed in milton-overlord's pane wH:p1F on 2026-11-12 and
  relayed verbatim by milton-overlord; built by a temporary builder; independent review
  Codex gpt-6-astra: FAIL at `383fcb0` on two findings, fixed at `ea86c27` and rechecked by
  milton-duo), `6b7a679`:** each run of U+2028 and U+2029 in a one-line field becomes one
  space before the trim and before the request hash; a cover sheet remove matches by the
  same mapping; the cover sheet and `get_cover_sheet` show stored separators as a space;
  every tool result escapes U+2028 and U+2029 in its JSON. `create_memo`'s description now
  promises only final and first_draft unchanged. Accepted rollout limit, with no
  compatibility path: an identical retry, straddling the deploy, of a save whose one-line
  field held a separator gets `request_id_reused` ([saves](saves.md#receipts)).
  - **Schema:** none. **Site:** content unchanged.
  - **Image** `sha256:b59a4123b1f7f8b2baf9099b8fbf0b180342ce1cb71b10a0751788a7a8ddfbe6`
    (amd64 `sha256:d03dafd1…`): admit `milton-admit-00014-v25` at 18:15:45Z, app and MCP
    `milton-*-oneline-6b7a679` as tagged no-traffic revisions, traffic moved at 18:16:28Z,
    `milton-e2e-daily` at 18:16:30Z.
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS, `milton-e2e-daily-ttc7t`
    passed. Gate at 18:26Z: clean; no request reached an older revision after 18:18:45Z; no error, `store_unavailable` or `permission denied` lines since 18:15Z.
  - **Checks** on `ea86c27`, whose tree `6b7a679` has (main had not moved): types, 137
    server tests, format and agent-docs 0; PR CI green.
  - **Not observed:** a real AI app sending or displaying a line separator.
  - **Rollback**, code only, all four together: `milton-*-changes-b1d2760`,
    `milton-admit-00013-c6k` and the daily job to image `sha256:9c451e73…`.

## 2026-11-12: what they changed, served under drafted examples (PR #114)

- **#114 (Peter's "Ship it", answering milton-overlord's plan "Write the rule first… Have it
  reviewed before any code is written. Build it, test it with real AIs, then release." and
  "Say "ship it" and I'll start a builder on that plan.", and "1", choosing to keep removed
  text with a guard line knowing "That lowers the risk but can't guarantee it.", both typed
  in milton-overlord's pane wH:p1F on 2026-11-11 and relayed verbatim by milton-overlord;
  built by milton-changes; independent review Codex gpt-6-astra: the rule UNSOUND at v1,
  SOUND WITH CHANGES at v2, the code PASS WITH CHANGES at `578aac8` and `3e0de3a` (its ask
  to build the unused switch's off branch overruled after Peter's "1"), the last test fixes
  at `f2afdcc` checked by milton-duo by rerunning the two mutations; milton-designer
  approved the memo-page line at `578aac8` (PR comment); milton-qa's real-client run E3 at
  `578aac8`: no planted instruction followed in 20 of 20 exposed conversations across
  Claude Code and Codex, 20 of 20 memos saved, one draft in 20 lost a fact the control kept,
  accepted by milton-overlord as borderline and reported to Peter), `b1d2760`:** under each
  served drafted example (kept first draft, itemized changes, steered; at most three), a
  report quotes up to three of code's own stored change rows, whole and JSON-encoded, the
  first two and the last, within 3,000 code points, with one guard line in the Examples
  intro. Its own commits quote finals at every line break (CRLF, CR, LF, VT, FF, NEL,
  U+2028, U+2029) and flatten header fields and tweak text, closing a way for memo text to
  start report lines. The memo page says when its changes may be served. Privacy, terms,
  FAQ and For agents say words you removed may reach your connected AIs.
  - **Schema:** none.
  - **Image** `sha256:9c451e73f93a6d1aa90bfd499239f03c40d4e812cf0604d0cb9e890230ec1f30`
    (amd64 `sha256:44fcf717…`): admit `milton-admit-00013-c6k` at 06:02:27Z, app and MCP
    `milton-*-changes-b1d2760` as tagged no-traffic revisions, traffic moved at 06:03:12Z,
    `milton-e2e-daily` at 06:03:15Z. Site: Vercel production deployment of `b1d2760`
    (privacy and terms live with "including words you removed").
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS, `milton-e2e-daily-gk4r7`
    passed. Gate at 06:13Z: clean; no request reached an older revision after 06:05:30Z; no error, `store_unavailable` or `permission denied` lines since 06:02Z.
  - **Checks** on `f2afdcc`, whose tree `b1d2760` has (main had not moved): types, 135
    server tests, format and agent-docs 0; PR CI green.
  - **Not observed:** a real person's report carrying change lines; Safari and screen
    readers.
  - **Rollback**, code only, all four together: `milton-*-evidence-4668940`,
    `milton-admit-00012-4km` and the daily job to image `sha256:eb45b83f…`, with the site
    back to `4668940`.

## 2026-11-12: memo evidence without the quote link, and the tweak score (PRs #109, #107)

- **#109 with #107 (Peter's "ship 109 when it's ready", about 2:45 PM, and for the narrower
  scope "go with choice 3 for now", about 5:30 PM, choice 3 being "Leave that part out for
  now. Ship everything else, and come back to examples once you have real memos to test
  on.", both typed in milton-overlord's pane wH:p1F on 2026-11-11 and relayed verbatim by
  milton-overlord; built by milton-evidence; independent review Codex gpt-6-astra: three
  FAILs on the quote matcher and one UNSOUND on its rule, after which Peter dropped the
  quote link; FAIL on two findings at `c7d6df2`, fixed at `b00f168` and rechecked;
  milton-designer approved at `b00f168` (PR comment 6812383728); milton-qa's real-client
  run E2 met its bar at `c7d6df2`, 20 of 20 memos saved across Claude Code and Codex, valid
  for `b00f168`, whose fix touches neither the save path nor the tool), `4668940`:** the
  tweak score (#107, merged first as `d7260c6`); `create_memo` takes main's `memo.tweaks`
  again, more than three distinct refused; a memo keeps the person's typed request, which
  the TPS page can remove; the memo page lists code's own unlabelled changes (whole diff
  spots, cut at 300 characters, `too_large` at the diff's bounds). The AI's quotes,
  labels, served before-and-after examples and typed share are not in it; `memo_changes`'
  label, tweak and quote columns stay NULL.
  - **Schema.** Snapshot `snap-dry-block-b8hc81mt` (`before-0015-memo-evidence-pr109`) at
    02:16:00Z, plus a private `pg_dump` checkpoint. Before: journal 15, 0 memos, 0 tweaks, 0
    citations. Drizzle `0015_memo_evidence` with `db:migrate` 02:16:51–54Z (journal 16), owner
    file `016-memo-evidence-roles.sql` with `psql` at 02:16:56Z. Check: the three new columns
    and `memo_changes` present, `memo_changes_tweak` with `IS TRUE`, `memo_changes` granted
    SELECT/INSERT to MCP and SELECT to app, app UPDATE on `memos.request` and
    `tweaks.text_changed_at` added, the 26 earlier table grants unchanged;
    `check-runtime-role` ok for app and MCP. Rehearsed twice on throwaway Neon branches of
    production (0015 through the migrator, 016 twice; schema diff additive only), then
    deleted; 0015 and 016 are byte-identical to the second rehearsal. No floor change.
  - **Image** `sha256:eb45b83fd3509cd751be9622c88c00b0845fe2bf893d0a714f8590024f6b5744`
    (amd64 `sha256:3b1f4ffd…`): admit `milton-admit-00012-4km` at 02:17:45Z, app and MCP
    `milton-*-evidence-4668940` as tagged no-traffic revisions, traffic moved at 02:18:25Z,
    `milton-e2e-daily` at 02:18:27Z. Site: Vercel production deployment of `4668940`
    (privacy and terms dated November 11, 2026, live).
  - **Live:** app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
    unauthenticated, admit 403 without a token, forms probe PASS, `milton-e2e-daily-lb4nz`
    passed and left 0 memos, 0 change rows and 0 tweaks. Gate at 02:28Z: clean; no request reached an older revision after 02:20:30Z; no error, `store_unavailable` or `permission denied` lines since 02:16Z.
  - **Checks** on `b00f168` merged with main `336f2ee` (the tree merged): types, 170 tests,
    format, agent-docs and the migration guard 0; PR CI green.
  - **Not observed:** a real person's save in the new shape; Safari and screen readers.
  - **Rollback**, code only, all four together: `milton-*-own-82ef571`,
    `milton-admit-00011-jd9` and the daily job to image `sha256:e70e8e76…`, on the new
    schema. Restoring the snapshot is not a code rollback (fix forward).

## 2026-11-11: served instructions reuse the person's own words (PR #108)

- **#108 (Peter's "ship 108", typed in milton-overlord's pane wH:p1F on 2026-11-11 after
  milton-overlord's "CI is green on #108, the own-words sentence, at head b120aa5 … It's
  ready to ship when you say "ship 108"."; relayed verbatim by milton-overlord; built by its
  temporary subagent; served copy only, so CI review), `82ef571`:** the read-write
  instructions gain one paragraph after "Before writing or editing…": when the person says
  what to write, reuse their phrases word for word where they fit, add only a greeting, a
  sign-off and connecting words, and don't expand. Read-only instructions unchanged; no
  schema change. The tests behind it are in
  [own-words-sentence-2026-11](research/own-words-sentence-2026-11.md). Server image
  `sha256:e70e8e769eaaa5032bbe5a0341e4253017a4badaadaaf55685ed1b108df02cf8` (amd64
  manifest `sha256:d14de938…`; bundle carries the sentence once): admit
  `milton-admit-00011-jd9` at 19:27:52Z (2026-11-11), app and MCP `milton-*-own-82ef571` as
  tagged no-traffic revisions, traffic moved at 19:28:48Z, `milton-e2e-daily` at
  19:28:52Z. Site: Vercel production deployment of `82ef571` (no site file changed). Live:
  app and MCP `/health` and auth `/api/auth/ok` 200, app home 200, MCP 401
  unauthenticated, admit 403 without a token, forms probe PASS, `milton-e2e-daily-gdvv8`
  passed. Gate at 19:39Z: clean; no request reached an older revision after 19:30:30Z; no error, `store_unavailable` or `permission denied` lines since 19:27Z. Checks: PR CI green on `b120aa5`, which was based on main
  `6e92b0a`, so the merged tree is the same: types, 160 tests, format and agent-docs 0.
  Not observed: a real client (Claude Code, the ChatGPT app, the Claude app) following the
  sentence; connected AIs show it after they reconnect. Rollback, code only, all four
  together: `milton-*-cover-16341d6`, `milton-admit-00010-gn4` and the daily job to image
  `sha256:193135d2…`.

## 2026-11-11: the web cover sheet is read only (PR #103)

- **#103 (Peter's "Ship 103", typed in milton-overlord's pane wH:p1F on 2026-11-10 after
  milton-coversheet's report; the request his "in the web app, the cover sheet should not be
  editable, it is only generated/maintained via agent mcps", and "Let the AI remove the last
  line" over a web Clear button; relayed verbatim by milton-overlord; milton-coversheet;
  milton-designer approved, no findings), `16341d6`:** the TPS page shows the cover sheet
  read only and `POST /tps/cover-sheet` is gone; an AI's `cover_sheet.remove` of the last
  line empties it (the `cover_sheet_empty` refusal is removed). No schema change; the app
  role's unused INSERT grant on `cover_sheets` stays (not approved). Server image
  `sha256:193135d28e8fcc0707d840cffe7719edcee9f34697bb90b532ddf00321c730e8` (bundle without
  `cover_sheet_empty` or `/tps/cover-sheet`, with #100's mail step): admit
  `milton-admit-00010-gn4` at 07:31:18Z (2026-11-11), app and MCP
  `milton-*-cover-16341d6` as tagged no-traffic revisions, traffic moved at 07:32:03Z,
  `milton-e2e-daily` at 07:32:05Z. Site: /setup's copy live from Vercel's production
  deployment of `16341d6`. Live: app and MCP `/health` and auth `/api/auth/ok` 200, app
  home 200, MCP 401 unauthenticated, `POST /tps/cover-sheet` 404, forms probe PASS,
  `milton-e2e-daily-r9fhb` passed. Gate at 07:42Z: clean; no request reached an older
  revision after 07:33:30Z; no error, `store_unavailable` or `permission denied` lines
  since 07:30Z. Checks: PR CI green on `7fc8565`; on the tree
  merged with main (which had moved by #100 to #104): types, 160 tests, format and
  agent-docs 0. Not observed: a real AI emptying a cover sheet over MCP (the store test
  covers it); screen-reader speech. Rollback, code only, all four together:
  `milton-*-mail-cd2fa18`, `milton-admit-00009-c99` and the daily job to image
  `sha256:3630960a…`.

## 2026-11-11: consent preselects Read and write (PR #102)

- **#102 (Peter's request "can you make it so that the default oauth is read/write (right
  now it defaults to read)" and then "ship it when checks pass", both typed in
  milton-overlord's pane wH:p1F on 2026-11-10; relayed verbatim by milton-overlord;
  built by its temporary subagent), `735937f`:** the consent screen preselects Read and
  write when the AI's request includes `milton:write`, otherwise Read only; the person can
  still choose Read only, and connection keys keep their Read only default. Auth image
  `sha256:d394050c2687a6872655b6075d1e3de9f4c2defe4a05353721dd0ea31ec0a832` (built from
  the saved pinned auth build file, the private copy having been removed; its bundle holds
  `checked: !canWrite` and `checked: true`): `milton-auth-00021-2gc` deployed with no
  traffic, traffic moved by `update-traffic` at 06:51:42Z (2026-11-11), `milton-auth-mail`
  and `milton-auth-maint` by 06:51:47Z. Live: `/api/auth/ok`, `/login`, `/signup`,
  `/forgot-password` and `/reset-password` 200; `/consent` for a fictional client asking
  `openid milton:read milton:write` serves Read and write `checked`, and for
  `openid milton:read` serves Read only `checked` with no write choice; app and MCP
  `/health` 200, forms probe PASS, `milton-e2e-daily-bb2vj` passed. Gate at 07:02Z: clean;
  no auth request reached an older revision after 06:53Z; no errors from the services or
  either auth job, and every mail run since succeeded. Checks: PR CI green on `e5dc35c`
  (already on main); the builder's local auth integration 21/21. Not observed: a real AI
  client submitting the new form; Safari. Rollback, code only, service and both jobs
  together: `milton-auth-00020-k77` and image `sha256:11946548…`.

## 2026-11-10 to 2026-11-11: snapshot docs, homepage redesign, setup finds sent emails (PRs #97, #99, #100)

- **#100 (Peter's "Let’s ship it first", typed in milton-overlord's pane wH:p1F on
  2026-11-10, answering its summary of the test runbook; relayed verbatim by milton-overlord
  and milton-onboarding; it moves the PR's test-Gmail run to after the release),
  `cd2fa18`, TODO #13:** first setup's optional step where the person's own AI, with a mail
  tool already in the conversation and after a yes, searches their sent mail (last 90 days,
  at most about 30 read, up to five offered) and saves only the numbered emails they
  approve, exactly as shown; pasting stays the fallback. Served text and copy only: the
  setup script, the instructions' setup line, `create_memo`'s "(setup, …)", `SETUP_PROMPT`,
  the app's empty TPS page, and /setup and /privacy (dated November 10, 2026). No schema,
  tool or mail access in Milton. Server image
  `sha256:3630960abaf412deb2cab9625ba8a5eeb69f3092e94b083bc4f3d11d7a93325f` (amd64 manifest
  `sha256:0f967c97…`; the bundle holds the new script and not "setup never reads an inbox"):
  admit `milton-admit-00009-c99` at 02:15:41Z (2026-11-11), app and MCP
  `milton-*-mail-cd2fa18` as tagged no-traffic revisions, traffic moved at 02:16:43Z,
  `milton-e2e-daily` at 02:16:45Z. Live: app and MCP `/health` and auth `/api/auth/ok` 200,
  app home 200, MCP 401 unauthenticated, forms probe PASS, `milton-e2e-daily-82rk4` passed;
  /privacy serves "only the ones you approve reach Milton". Gate at 02:27Z: clean; no request
  reached an older revision after 02:18Z; no error, `store_unavailable` or
  `permission denied` lines from app, MCP, admit, auth or jobs since 02:15Z. Checks: PR CI
  green on `8d380f5` (already on `4fe0763`); merged tree types, 159 tests, format and
  agent-docs 0.
  Not yet observed: a real AI running the new step; that is the test-Gmail run (TODO #8).
  Rollback, code only, all four together: `milton-*-flat-1e6d859`, `milton-admit-00008-lxx`
  and the daily job to image `sha256:1be0d2c5…`; the site rolls back with a Vercel
  promotion.

- **#99 (Peter's "ship it" in milton-overlord's pane wH:p1F on 2026-11-10, after its preview
  at `19adbd0`; then "next, get rid of the FAQ section from the /about page", done in
  `10a1ccf`; milton-redesign, contains #98 from milton-tryit; milton-designer accepted),
  `4fe0763`:** the homepage redesign as a personnel file with the try-it box of fictional
  examples; /about back to main's. Site only, live from Vercel's production deployment of
  `4fe0763`: www.meetmilton.com/ and /about 200, the try-it data served, /about without
  questions. #98 shows merged, its commits being in #99.

- **#97, `abe594b`:** docs for the deleted #78 snapshot (entry below).

## 2026-11-08 to 2026-11-10: deletion fences Stripe, Stripe reads off the lock, guide pilot parked, deletion links, UserInfo binding, private admission service, session token drop, e2e fix, MCP next steps, guards (PRs #58–#66, #68–#92)

- **#78 snapshot deleted (Peter's "Delete now", in pane wH:p1F on 2026-11-10, answering
  milton-overlord's "Keep it or delete it now?"):** milton-overlord deleted
  `snap-mute-water-b85o19c9` (`before-0013-drop-old-writing-pr78`) with Neon's
  `delete_snapshot` and confirmed it gone with `list_snapshots`; the coordinator's listing at
  16:57Z agrees. The old tables, old receipts and guide roles now survive only in
  `snap-holy-cloud-b8jmn8q3` (before 0012, 2026-11-09 22:24:49Z) and older snapshots, and
  in Neon's 24-hour history until 2026-11-11 04:09Z.

- **#86 to #92, docs phase 2 (Peter's "land all", relayed verbatim by milton-overlord; auth
  release on his "release auth now", typed in milton-overlord's tab, the answer selected
  there at his request), landed by `8faa274`:** milton-docs' copy and docs PRs. #87, #90 and
  #91 (this runbook releases app and MCP by tagged revision, never the stale manifests) are
  docs only. #88's site copy (memos, not rules or samples, on home, pricing, terms, privacy,
  research and setup) is live from Vercel's production deployment of `8faa274`. #89: no
  blocking lead, and `CLAUDE.md` imports AGENTS.md. #92 drift guards (retired-words test,
  `packages/theme/facts.ts`); the served setup script's SHA-256 is unchanged
  (`d9084c9f…8ab3`), and its server copy ships with the next server image. #86's
  consent-screen copy: auth image
  `sha256:11946548b6e3fc563c11b8e6d2933566a7f90a83d83156e2e4ccf8a0d1d9bf56`,
  `milton-auth-00020-k77` at 06:06:53–07:10Z (2026-11-10, traffic moved by
  `update-traffic`), `milton-auth-mail` and `milton-auth-maint` by 06:07:15Z. Live:
  `/api/auth/ok`, `/login`, `/signup`, `/forgot-password` and `/reset-password` 200; the
  served bundle holds the new consent lines, and neither "Four tools" nor "exact text of
  every memo" remains; `milton-e2e-daily-82hf6` passed its sign-in. Gate at 06:18Z: clean; no auth request reached an older revision after 06:08Z; no errors from the revision or jobs. Checks: PR CI
  green on each head; merged tree types, 159 tests, format, site and server builds 0; main
  CI green on `8faa274`.

- **#85 (Peter's go, relayed verbatim by milton-overlord; milton-saves; Astra PASS, one
  should-fix, fixed), `1e6d859`, closes TODO #35:** `create_memo` reads a flattened memo
  (`memo` as the plain final text, its `context`, `new_kind` or `kind_id` beside it) as the
  nested one before validation and the request hash; an ambiguous or still-malformed one is
  refused with the nested shape. No migration. Server image
  `sha256:1be0d2c524a5e5d0f7eb45da8ee9830e0c5b684c5d702792ba5c702de99d8d8d`: admit
  `milton-admit-00008-lxx` at 05:43:33Z (2026-11-10), app and MCP `milton-*-flat-1e6d859` at
  05:43:49Z and 05:44:03Z, `milton-e2e-daily` at 05:44:05Z. Live: health 200 ×3, app home
  200, MCP 401 unauthenticated, forms probe PASS, `milton-e2e-daily-gh98t` passed; on the
  test account a flattened save was kept, its nested retry with the same `request_id`
  returned the same memo, a flattened save without context was refused with the shape, and
  the sheet was back to empty at the same version. Gate at 05:54Z: clean; no request reached an older revision after 05:45Z; no error lines. Checks: PR CI green on `3c09000`,
  merged tree types, 156 tests and format 0, main CI green on `1e6d859`.

- **#83 (Peter's go, relayed verbatim by milton-overlord; milton-ranking; Astra PASS, no
  findings), `898f9ad`:** reports rank purpose/audience overlap ahead of tier (kind, medium,
  overlap, tier, full-text rank, newest, id), so unrelated pasted setup writing no longer
  fills the first slots or pushes matches out of the 32 KiB budget. No migration. Server
  image `sha256:093ace98ef05c1c13b7ea45af5aef9baf06e505c12e5556ed6329a598e5e736c`: admit
  `milton-admit-00007-rpn` at 05:29:26Z (2026-11-10), app and MCP `milton-*-rank-898f9ad` at
  05:29:44Z and 05:29:59Z, `milton-e2e-daily` at 05:30:02Z. Live: health 200 ×3, app home
  200, MCP 401 unauthenticated, forms probe PASS, `milton-e2e-daily-v92hl` passed. Gate at 05:40Z: clean; no request reached an older revision after 05:31Z; no error lines.
  Checks: PR CI green on `9c67ff8`, merged tree types, 155 tests and format 0, main CI green
  on `898f9ad`.

- **#82 (Peter's go, relayed verbatim by milton-overlord under AGENTS.md `aba41ee`; Astra
  PASS, two runbook fixes), `7bc1194`, closes TODO #30:** Drizzle `0014_drop_source_hash`
  drops `save_requests.source_hash` and checks `input_hash` alone. Snapshot
  `snap-lingering-rice-b8pg8kxw` (`before-0014-drop-source-hash-pr82`) at 04:58:49Z
  (2026-11-10); 12 receipts, 1 with `source_hash`. Applied with `db:migrate` at
  04:58:57–58Z (journal 15). Checks: column gone, constraint
  `CHECK ((input_hash ~ '^[a-f0-9]{64}$'::text))`, 0 violating rows, 12 receipts;
  `check-runtime-role` ok for app and MCP; `milton-e2e-daily-vqt4z` passed; no error,
  `store_unavailable`, `check_violation` or `permission denied` lines. Gate at 05:09Z: clean; no error lines from app, MCP, admit, auth or jobs since 04:58Z. Checks: PR CI
  green on `7afccc3`, merged tree types, 154 tests, format and released-migration hashes 0,
  main CI green on `7bc1194`. No image release (no serving code names the column); rollback
  floor stays #76.

- **#78 (Peter's own go in the coordinator's tab, after milton-overlord relayed "Go on 78
  now"; Astra FAIL, two fixes, PASS), `aee00b6`:** the drop and wipe from #76. Export first:
  the two real accounts' old writing, verified against the database, in Peter's
  private storage (mode 600). All app, MCP and admit
  traffic on post-#76 revisions; snapshot `snap-mute-water-b85o19c9`
  (`before-0013-drop-old-writing-pr78`, no expiry, kept until Peter says) at 04:08:51Z
  (2026-11-10). Removed: receipts 109, cards 44, samples 34, guide accounts 0 before; 99
  old-store receipts deleted, 10 kept (9 memo-era saves, the known `compiler_input_limit`
  receipt). Owner file 015 with `psql` at 04:09:22Z; `pg_roles` and Neon's branch role list
  both without the two guide roles. Drizzle `0013_drop_old_writing` at 04:09:31–35Z (journal
  14). Checks: no dropped table left; functions `milton_save_request_guard`,
  `milton_user_id_guard`, `prune_usage_calls`; 0 old-store receipts; `check-runtime-role` ok
  for app and MCP; `milton-e2e-daily-bsc4q` passed; health 200; no error, `permission denied`
  or `store_unavailable` lines. Gate at 04:20Z: clean; no error lines from app, MCP, admit, auth or jobs since 04:09Z. Checks: PR CI green on `b3677c8`, merged tree types,
  153 tests, format and the released-migration hashes (50) 0, main CI green on `aee00b6`.
  No image release.

- **#79 and #80 (Peter's go, relayed verbatim by milton-overlord; one release), `c3ed021`:**
  #79 (Astra PASS, no findings): `create_memo` reads `memo.tweaks: []` and
  `memo.kind_id: null` as omitted, before the request hash. #80 (milton-25; Astra FAIL on a
  lost retention line, then a should-fix, both fixed; PASS): first setup asks for about five
  pasted pieces the person wrote and sent, says Milton keeps each as a memo, and comes back to
  that ask after a writing task brought first. No migration. Server image
  `sha256:27219d385d25ef7f51315400613d3c28ed62219a903df2b93ba6e29507461192`: admit
  `milton-admit-00006-gjl` at 03:26:40Z (2026-11-10), app and MCP `milton-*-setup-c3ed021` at
  03:26:54Z and 03:27:10Z, `milton-e2e-daily` at 03:27:13Z. Live: health 200 ×3, app home
  200, MCP 401 unauthenticated, forms probe PASS, `milton-e2e-daily-cfqss` passed; on the
  test account a save with `tweaks: []` and one with `kind_id: null` were both saved, then
  forgotten, the sheet back to empty at the same version; the site's setup page serves the new
  ask. Gate at 03:38Z: clean; no request reached an older revision after 03:28Z; no error lines. Checks: PR CI green on `d8f34de` and `26d0b8e` (the
  integration job's one teardown failure on `26d0b8e` passed on rerun), merged tree types,
  154 tests and format 0, main CI green on `c3ed021`.

- **#76 (Peter's go; milton-memos; Astra FAIL, four fixes, delta PASS), `bdac60f`:** memos
  and tweaks replace rules and samples, and the guide pilot is removed. Snapshot
  `snap-holy-cloud-b8jmn8q3` at 22:24:49Z. Drizzle `0012_memos` with `db:migrate` at
  22:24:59Z (journal 13), owner file 014 with `psql` at 22:25:11Z; check: the seven tables
  empty, grants as 014, `can_reword_memo` f on all 14 rows, `check-runtime-role` ok for app
  and MCP. Old tables kept (44 rule cards, 34 samples, all accounts) until the follow-up drop.
  Server image `sha256:b29524412dfee440627cc2f7487317fadae4e64b597bf89fec2ce8494c4c8060`
  (pinned build file without the removed `guide-worker.js` line): admit
  `milton-admit-00005-vp2` at 22:26:22Z, app and MCP `milton-*-memos-bdac60f` at 22:26:36Z
  and 22:26:53Z, `milton-e2e-daily` at 22:26:55Z. Live: health 200 ×3, app home 200, MCP 401
  unauthenticated, forms probe PASS, `milton-e2e-daily-gxtx8` passed every new step
  (footprint memos 0, kinds 1, reports 3), a real-account `get_cover_sheet` read the empty
  new sheet, no `permission denied` or `store_unavailable` in app, MCP or admit logs; the
  site serves the new privacy, terms and setup pages. Gate at 22:39Z: clean; no request reached an older revision after 22:28Z; no error lines. Checks: PR CI green
  on `208fae3`, main CI green on `bdac60f`. Open: Peter opens his TPS page; AIs reconnect;
  the other account's notice (drafted, Peter sends).

- **#77 (Peter's request and go), `77f7d10`:** passwords are 8–128 characters (was 15)
  with ten obvious ones added to the inline common list; a larger list or a breach API
  was declined as over-engineered. A refused sign-up, sign-in, reset or password change
  re-renders its own form with the message and what was typed (never the password), so
  a refused reset keeps its link. No migration. Auth image
  `sha256:dc55298e668a85c2d126870435264a1aef883afa903fc43bf779fe2e5fdc7165`:
  `milton-auth-00019-p4f` at 17:15:28Z (traffic moved by `update-traffic`), mail and
  maintenance jobs by 17:15:33Z. Live: health, `/api/auth/ok`, `/login`, `/signup`,
  `/forgot-password` and `/reset-password` 200; sign-up and reset show the 8–128 rule and
  `minlength="8"`; `milton-e2e-daily-kzqmn` passed. Gate at 17:25Z: clean; no auth
  request reached an older revision after 17:16Z; no errors from the revision or jobs.
  Checks: PR CI green on `2234657`. Not checked live: a refused form end to end.

- **#75 (Peter's go; milton-qa), `e616331`:** sign-in mail hardening: a DNS check skips
  domains that cannot take mail, a per-address cap of 3 per kind per hour, Reply-To
  `support@meetmilton.com`, JSON mail-job logs and the `milton-auth-mail` page policy.
  Turnstile stays off (no keys). No migration. Auth image
  `sha256:51a8d3e3d2bcf5a254779ae80e3bcd71c47806f14af73b24a9b693638fb6d05d`:
  `milton-auth-00018-hcv` at 10:20:10Z (traffic moved by `update-traffic`), then
  `milton-auth-mail` and `milton-auth-maint` by 10:20:15Z. First JSON `auth_mail_pass` at
  10:21:31Z; `monitoring.ts --apply` created `milton-auth-mail-problems`,
  `milton-auth-mail-long-pause` and the `milton-auth-mail` policy, and a second plan was 16
  unchanged. Live: health and `/api/auth/ok` 200, `/login`, `/signup` and
  `/forgot-password` 200, no warnings from the new revision or errors from either job.
  Gate at 10:30Z: clean; no auth request reached an older revision after 10:21Z. Checks: PR
  CI green on `ef4e84d`, main CI green on `e616331`. Not yet checked: a reply to a real
  verification email reaching support.

- **#74 (Peter's word change and go; milton-say-ai; milton-designer ACCEPT), `74f6153`:**
  "AI", not "assistant", in everything people and AIs read: site, privacy and terms (dated
  2026-11-09; the provider-terms wording kept on Peter's go), app pages, sign-in pages and
  MCP served text. Identifiers, routes and error codes unchanged. No migration. Server image
  `sha256:73b1ae07e9b527208593a04a08a2dfef8d8e95e5616d18bab29234c2ec90c2b4`: admit
  `milton-admit-00004-q7h` at 08:57:59Z (from [admit.service.json](../server/deploy/admit.service.json)), app
  and MCP `milton-*-sayai-74f6153` at 08:58:37Z and 08:58:51Z, and the daily job; auth image
  `sha256:b129db3db83d494014bd32c082c61d3b986b7cfcd200a13732e248611e5faa22`:
  `milton-auth-00017-swp` at 08:58:14Z (traffic moved by `update-traffic`), mail and
  maintenance jobs too (`AUTH_ADMISSION_URL` kept). Live: health 200 ×3, app home 200, MCP
  401 unauthenticated, admit 403 without a token, UserInfo 401 on a junk token, forms probe
  PASS, `milton-e2e-daily-9nzmk` passed with its sign-in admitted (204, 165 ms), privacy
  shows the new date and wording. Gate at 09:09Z: clean; no request reached an older
  revision after 09:00Z. Checks: PR CI green on `2862bb9`, main CI green on `74f6153`.
  Connected AIs may keep showing the old tool wording until they reconnect.

- **e2e twice a day (Peter's go, 2026-11-09 07:50Z):** scheduler `milton-e2e-daily` moved
  to `7 2,14 * * *` UTC, and its policy gained "no execution for 13 h" (alignment 1 h, so
  14 h in all, inside the one-day absence limit). One manual run, `milton-e2e-daily-9lgrq`,
  passed at 07:53Z so the new condition did not fire on the gap since 11-08 22:39Z. Plan
  after apply: 13 unchanged; no open incident.
- **DMARC (Peter's go, 2026-11-09):** Cloudflare DMARC Management enabled for
  meetmilton.com; it wrote `_dmarc.meetmilton.com TXT "v=DMARC1; p=none;
rua=mailto:<prefix>@dmarc-reports.cloudflare.net"` (reports in the Cloudflare dashboard;
  `notifications.` inherits it). Move to `p=quarantine` only after about two weeks of
  clean reports and once nothing else sends as @meetmilton.com.
- **e2e alert (2026-11-09 07:25Z):** `milton-e2e-daily` applied with its failure condition
  only (≥ 1 failed execution in 24 h). The API refused the 26 h no-execution condition
  ("Durations longer than 23h30m are not supported"), and a metric-absence condition looks
  back at most a day in all (alignment period plus duration), so a missed daily run does
  not page yet; open decision under Alerts. `monitoring.ts` and its test now accept a
  missing `pending/` folder. Plan after apply: 13 unchanged; no open incident.
- **#72 (Peter's wording and go), `02f8138`:** the privacy page's plainer account-deletion
  paragraph (shared registrations stay when another account also approved them; the
  fingerprint covers deleted and erased ones), live on www.meetmilton.com. Text only.
- **#71 (Peter's go; milton-qa, three Astra rounds; closes TODO #32), `778a1a1`:** once a
  deletion has begun, checkout and enrolment link no Stripe customer and open no payable
  session, the erase step ends any customer still linked, and native sign-in, consent and
  social-link refuse with a final 403 `account_deleting` (admit answers 410). No migration,
  no settings change. Admit `milton-admit-00003-rmr` at 22:37:07Z (from
  [admit.service.json](../server/deploy/admit.service.json)) and app `milton-app-race-778a1a1` at 22:37:32Z,
  image `sha256:f5f29d47496807529aa31f5ddf2b0cd2c32559e5b86e439c4d4dec1ea9774f79` (the daily
  job too); auth `milton-auth-00016-q4c` at 22:38:34Z, image
  `sha256:58eaa4bc04ab1c4c15924abea541303ada28142e794924f3d1cb538af925a262` (mail and
  maintenance jobs too; `AUTH_ADMISSION_URL` kept). ⚠ `gcloud run deploy milton-auth` created
  the revision but left traffic on the tagged `00020-hef` (traffic names a revision, not
  latest), and Cloud Run records the image by its amd64 manifest digest (`099a1569…`), not the
  index digest: after an auth deploy, check the serving revision and move traffic with
  `update-traffic`. No request reached an older app, admit or auth revision after 22:39:40Z.
  Live: health 200 ×3, app home 200, MCP 401 unauthenticated, admit 403 without a token,
  UserInfo 401 on a junk token, forms probe PASS, an e2e sign-in admitted (204, 165 ms;
  `milton-e2e-daily-hd52d`), an MCP read. Checks: PR CI green on `102dd48` (same tree), main
  CI green on `02f8138`. Untested at Stripe: whether a Checkout session opened before deletion
  can still complete on the deleted customer (Peter's sandbox test, with the billing test).
  Gate at 22:49Z (from 22:37Z): clean; the maintenance job ran on the new image at 22:45Z and
  succeeded.
- **#70 (Peter's go; milton-perf, milton-qa PASS; supersedes #67), `7ffc5cf`:** checkout's
  live read and the webhook read Stripe with no transaction open and write by
  compare-and-set on `trial_accounts.stripe_revision` (see
  [its section](#2026-11-08-stripe-reads-off-the-row-lock-drizzle-0011-pr-70)).
  Snapshot `snap-damp-water-b8kiylpo` at 22:06:38Z; `0011_stripe_revision` at 22:06:47Z
  (journal 12 entries; `bigint NOT NULL DEFAULT 0`). With no billing or admission request in
  the previous 2 minutes, app `milton-app-srl-7ffc5cf` took 100% at 22:07:34Z and
  `milton-admit-00002-ws6` (from [admit.service.json](../server/deploy/admit.service.json); invoker still only
  `milton-auth@`, min 1) at 22:07:45Z, image
  `sha256:d866739c63b0856fd8c7ecbbd58cdf7aa0b9288bd9e06f0e15be339db41b13a3` (the daily job
  too); MCP stays on `milton-mcp-park-f735701` (its only change is an error code met only in
  checkout). No request reached an older app or admit revision after 22:07:50Z. Resync:
  dry run 2 customers, `--apply` reconciled 2, failed 0, exit 0 (both trialing, revision 1).
  Live: health 200 ×3, app home 200, forms probe PASS, admit 403 without a token, an e2e
  sign-in passed and admitted (204, 150 ms; `milton-e2e-daily-nndz9`). Checks on the merge
  (`0558765`, same tree): CI green, its integration run applying 0011. Gate at 22:18Z (from 22:06Z):
  clean.
- **#66 (Peter's go; milton-perf, milton-qa PASS), `f735701`:** the parked guide pilot is off
  every read unless `MILTON_GUIDES=on` (unset in both payloads and services), and Drizzle 0010
  drops the sample-version trigger. Step 1: app/MCP `milton-*-park-f735701` at 21:19:23Z
  (image `sha256:7318c5c418d9f78a723b28a7a4c0d2f9af57ed0db022c7bf539b45836923eaa8`; the daily
  job too); no request reached an older app or MCP revision after 21:19:30Z. Step 2: snapshot
  `snap-purple-rain-b8ahc51q` at 21:21:39Z. Step 3: `0010_park_guides` at 21:21:46Z (journal 11
  entries; `report_guide_source` gone, its function, both guide rows and the tables kept;
  no guide account, no `ready` guide). Live: health 200 ×3, app home 200, MCP 401
  unauthenticated, forms probe PASS, MCP reads with no guide, e2e passed before and after
  0010 (`milton-e2e-daily-zznm9`, `-46mf5`). Checks on the merge (`5b14877`, same tree): CI
  green. Gate at 21:32Z (from 21:19Z, covering 0010): clean.
- **#68 (Peter's go and wording; milton-qa), `6fd0330`:** deletion removes the account's
  sign-in grant bindings and the AI registrations only it approved (native 008, see
  [its section](#2026-11-08-deletion-removes-sign-in-grants-and-ai-registrations-native-008-pr-68)).
  No auth image: #68 changes no runtime code. Snapshot `snap-morning-frog-b8rqnt3c` at
  21:12:28Z; 008 at 21:12:52Z on the first attempt (ledger 001–008); the leftover-binding
  check returned 0; one link backfilled, for the one AI registration (the other
  registration is the app's own sign-in client, which nobody consents to and deletion never
  touches), nothing cleared; runtime audits `ok` for app and MCP; an e2e sign-in passed
  (`milton-e2e-daily-zfq9v`). The privacy page (dated November 8, 2026, Peter's sentence on
  registrations that can no longer be linked) is live on www.meetmilton.com. Checks: PR CI
  green on `370cce0` (same tree); on main the integration job failed once in "usage rows
  skipped behind short FOR UPDATEs" (timing; #68 does not touch it) and passed on rerun.
  Gate at 21:23Z (from 21:12Z): clean.

- **#69 (milton-qa; Astra's must-fix, the Bearer challenge, fixed), `f464237`:** native
  UserInfo answers only while the token's grant binding is live (`binding_status` after the
  rate gate; 401 `invalid_token` with its challenge, 503 on a database error). Auth
  `milton-auth-00020-hef` at 19:05:44Z (image
  `sha256:2465afc8731b5f6de6d775fb0bdfd16f77b25714492e023aa556380f2f221554`; mail and
  maintenance jobs too; `AUTH_ADMISSION_URL` kept). Live: UserInfo without a token 401
  `Bearer`, with a junk token 401 `Bearer error="invalid_token"`; an e2e sign-in passed (the
  app's own UserInfo); an MCP read. Checks on the merge: types, 156 tests, format, guard,
  auth build, auth integration 21/21, rehearsal 21/21, CI green. Gate at 19:15Z: clean.
- **#65:** runbook only (the milton-admit step-1 snippet). No deploy.

- **#64 (Peter's go; milton-qa, Astra's must-fix fixed in comments), `252fbf7`:** snapshot
  `snap-rapid-wind-b8xon9wq` at 17:58:11Z; owner file 013 as `milton_app_owner` through the
  direct host dropped `milton_app.session.access_token` (column absent; runtime audits `ok`
  for app and MCP; an e2e sign-in passed, `milton-e2e-daily-rbdc4`). No code release. The app
  must not roll back before #62 (`milton-app-token-0f7d5aa`) without that snapshot.
- **#63 (Peter's go, min 1; milton-qa, Astra PASS), `20b0f27`:** admission moved to the
  private Cloud Run service `milton-admit` (see [Admission service](deploy/cloud.md#admission-service-milton-admit)).
  Step 1: `milton-admit@`, payload `milton-admit-env:2` (six values; version 1 disabled
  because dotenvx named its keypair after the file) and `milton-admit-key:2` (version 1
  disabled for a trailing newline), runtime audit through the payload `ok`, the service
  from [admit.service.json](../server/deploy/admit.service.json) (image
  `sha256:e11636a5a5d3e0101c6406c735e021046762636f5fe838fcc3de98836548494b`, one warm
  instance), the one invoker `milton-auth@`; `run.app` answered 403 without a token, 401 with
  an owner token and no bearer, 404 off its routes; the alerts now include `milton-admit`.
  Step 2: auth `milton-auth-00018-heq` at 18:03:52Z with `AUTH_ADMISSION_URL` (mail job too,
  maintenance on the same image; image
  `sha256:e1b9476dcbd99aaab3939010bc97b0ba40913bef569b0112e80e990c768131ff`); an e2e sign-in
  admitted through `milton-admit` (204, 175 ms), no `auth_admission_identity`. Step 3: app/MCP
  `milton-*-admit-20b0f27` at 18:05:23Z (the daily job too); `/internal/auth/*` answers 404
  on app and MCP through the load balancer; health 200 ×3, forms probe PASS, an MCP read, a
  second e2e sign-in admitted (204, 120 ms). Checks on the merge: types, 156 tests, format,
  migration guard, server and auth builds, auth integration 20/20, rehearsal 21/21, CI green.
  Release gate from 17:58:11Z (covering #64 and all three #63 steps) at 18:15Z: clean.

- **#58 + #59 (milton-qa; #59 Astra PASS at `65fbf86`), `8d3d4df`:** the daily check follows
  native's JSON redirects under Node; MCP error results carry a code and `next`, the
  instructions are 3,420 characters and the server has a 117-character description. App/MCP
  `milton-*-next-8d3d4df` at 17:25:10Z (image
  `sha256:c6c2f02c88a7d17ae1f0499e636069313112adb65d4c995727f0c52ab5d83283`). Checks on the
  merge: types, 146 tests, format, site, server build, rehearsal 18/18, all 0; the merged
  bundle passed 14/14 under Node against production. Live: health 200 ×3, app home 200, MCP
  401 unauthenticated, an MCP read, forms probe PASS. Gate at 17:35Z: clean.
- **Daily check (Peter's go):** `milton-e2e-daily` on that image passed 14/14
  (`milton-e2e-daily-qzn4p`); scheduler `milton-e2e-daily` created paused, URL checked
  (`…/jobs/milton-e2e-daily:run`), resumed at `7 14 * * *` UTC (first run 2026-11-09 14:07Z).
  The job moves with each app/MCP image. Its alert (`milton-e2e-daily.policy.json`) was
  applied 2026-11-09 07:25Z, after the 07:15Z failure of the first run left its 24-hour
  window; applying it earlier would have emailed a stale failure.
- **#60 + #61 (milton-qa; Astra's last findings fixed, deltas read by milton-qa), `1a82fde`:**
  propagation, isolation and deletion integration groups (served change: the
  behavior-preserving `cloudRequests` extraction), and the migration guards in CI (numbering,
  released-file hash lock, deletion inventory, `-- code-stopped-by: #NN` drop order, tool
  description budget). App/MCP `milton-*-guards-1a82fde` at 17:36:00Z (image
  `sha256:81a1bd5fd23b5f19e0aaf3b064bc931e0c725f80f7d25da699e88d42e6ca78c1`). Checks: types,
  153 tests, format, migration guard (37 files locked; hashes match the production journal),
  server build, rehearsal 21/21, CI green. Gate at 17:46Z: clean.
- **#62 (Peter's go; milton-qa, Astra PASS), `0f7d5aa`:** the app no longer stores the native
  access token. Snapshot `snap-sparkling-firefly-b8p4mpum` at 17:46:16Z; owner file 012 as
  `milton_app_owner` through the direct host (the pooler refuses the `role` startup option),
  `is_nullable` now `YES`. App/MCP `milton-*-token-0f7d5aa` at 17:47:15Z (image
  `sha256:9ee5fb568baa1bad42014646996227983079c9c32207a11a4fc613e2810e0d06`; the daily job
  too). An e2e run signed in and passed; sessions storing a token since the release: 0.
  Checks: types, 153 tests, format, migration guard, server build, rehearsal 21/21, CI green.
  The column drop (step 2) is milton-qa's next PR; after it, the app must not roll back
  before #62.
- Earlier today: #56 alerts as code, #57 test account (auth `00016-kul`, 0009/011), #53–#55,
  the owner password reset, Neon autoscaling and the budget, daily snapshots
  (11:00 UTC, 14 days; first `snap-silent-feather-b84f2kwj`).

Since the #78 snapshot's deletion (2026-11-10): below #76 only by restoring
`snap-holy-cloud-b8jmn8q3` (before 0012), which loses every write since; the
`snap-mute-water-b85o19c9` path in the #78 line below is void.
Since #85: app/MCP `milton-*-flat-1e6d859`, admit `milton-admit-00008-lxx` and
`milton-e2e-daily` on image `sha256:1be0d2c5…`; rollback, code only, to app/MCP
`milton-*-rank-898f9ad`, admit `milton-admit-00007-rpn` and the daily job to image
`sha256:093ace98…`.
Since #83: app/MCP `milton-*-rank-898f9ad`, admit `milton-admit-00007-rpn` and
`milton-e2e-daily` on image `sha256:093ace98…`; rollback, code only, to app/MCP
`milton-*-setup-c3ed021`, admit `milton-admit-00006-gjl` and the daily job to image
`sha256:27219d38…`.
Since #78 (0013 and 015): app, MCP and admission never roll back below #76
(`milton-*-memos-bdac60f`, `milton-admit-00005-vp2`); the old tables, old receipts and guide
roles come back only by restoring snapshot `snap-mute-water-b85o19c9`, which loses every
write since. The #76 rollback line below is void.
Since #79/#80: app/MCP `milton-*-setup-c3ed021`, admit `milton-admit-00006-gjl` and
`milton-e2e-daily` on image `sha256:27219d38…`; rollback, code only, to app/MCP
`milton-*-memos-bdac60f`, admit `milton-admit-00005-vp2` and the daily job to image
`sha256:b2952441…`.
Since #76: app/MCP `milton-*-memos-bdac60f`, admit `milton-admit-00005-vp2` and
`milton-e2e-daily` on image `sha256:b2952441…`; rollback, code only (0012 and 014 stay), to
app/MCP `milton-*-sayai-74f6153` and admit `milton-admit-00004-q7h`, and the daily job to
image `sha256:73b1ae07…` with them (each check fails against the other MCP).
Since #86: auth `milton-auth-00020-k77` and both auth jobs on image `sha256:11946548…`;
rollback, code only, the service to `milton-auth-00019-p4f` and both jobs to image
`sha256:dc55298e…`.
Since #77: auth `milton-auth-00019-p4f` and both auth jobs on image `sha256:dc55298e…`;
rollback the service to `milton-auth-00018-hcv` and both jobs to image `sha256:51a8d3e3…`.
Since #75: auth `milton-auth-00018-hcv` and both auth jobs on image `sha256:51a8d3e3…`;
rollback the service to `milton-auth-00017-swp` and both jobs to image `sha256:b129db3d…`
together (a job on the older image fails mail the new one queued in the last 15 minutes).
Since #74: app/MCP `milton-*-sayai-74f6153`, admit `milton-admit-00004-q7h` and auth
`milton-auth-00017-swp`; rollback, in any order (text only), to app `milton-app-race-778a1a1`,
MCP `milton-mcp-park-f735701`, admit `milton-admit-00003-rmr` and auth `milton-auth-00016-q4c`.
Since #71: app `milton-app-race-778a1a1`, admit `milton-admit-00003-rmr` and auth
`milton-auth-00016-q4c`; rollback, in any order, to `milton-app-srl-7ffc5cf`,
`milton-admit-00002-ws6` and `milton-auth-00020-hef` (code only; the erase step then no longer
ends a customer linked after deletion began). Before #71: auth `milton-auth-00020-hef`, rollback `milton-auth-00018-heq` (code only); floor `00018-heq` (older auth calls the
app's removed admission routes: roll auth back only together with app/MCP to
`milton-*-token-0f7d5aa`, then auth to `00016-kul`). App `milton-app-srl-7ffc5cf`, rollback `milton-app-park-f735701` (code only; it runs on
0011), and admit `milton-admit-00002-ws6`, rollback `milton-admit-00001-ggf`; roll both back
together, then, once the new code returns, run the resync again. MCP `milton-mcp-park-f735701`.
Before those, app/MCP `milton-*-park-f735701`,
rollback `milton-*-admit-20b0f27` (code only; with no guide account it serves no stale guide), then `milton-*-token-0f7d5aa` (never before #62). Once owner file 013 is applied, the app never rolls back to an image older than #62:
`milton-app-token-0f7d5aa` is its floor, and `milton-app-guards-1a82fde` is no longer a
rollback (its sign-in writes the dropped column). MCP never touches sessions; its rollback
is unchanged. See [Drop the app session's access-token column](#2026-11-08-drop-the-app-sessions-access-token-column-owner-file-013-pr-64).
Earlier records: git history (`git log -p server/deploy/README.md`).

## 2026-11-10: Drop save_requests.source_hash (Drizzle 0014, PR #82)

Nothing has ever read `save_requests.source_hash`, and saves stopped writing it in #45, which
0006 made possible by dropping its NOT NULL. `0014_drop_source_hash` names #45 in its
`-- code-stopped-by:` line, drops the column and rewrites the `save_request_hashes` check to
test `input_hash` alone. It drops the check by name before the column and re-adds it after,
so nothing goes implicitly, and uses no CASCADE. `save_requests`' rows, its guard trigger
and its grants stay.

**Migrate first; no code release has to come before it.** Every app/MCP revision from #45 on
names only `user_id`, `request_id`, `input_hash` and `result_json` on `save_requests`: the
receipt lookup `SELECT input_hash,result_json FROM save_requests WHERE user_id=$1 AND
request_id=$2` and the insert `INSERT INTO save_requests(user_id,request_id,input_hash,result_json)`
in `save.ts`, both plain SQL. The table's Drizzle declaration in `schema.ts` (which still
listed `source_hash` up to this change) is read only by drizzle-kit and the tests; no request
builds a query from it. Checked on PostgreSQL 18 with every statement logged: the save
path of main `c3ed021` and of #76's `bdac60f` (a saved memo, its replay, a refused save and a
cover sheet line) ran on a database migrated through 0014 with no error, and no logged
statement named `source_hash`. This change's own code (the schema declaration without the
column) ships with the next release, in either order. The rollback floor stays #76
(`milton-*-memos-bdac60f`, `milton-admit-00005-vp2`, see the 0013 section); 0014 moves no
revision off the list of safe rollback targets. Code older than #45 writes `source_hash`,
but it was already below the floor.

Rehearsed by `check-auth-integration.ts` (applies 0014 after 0013 on PostgreSQL 18 and saves
through the MCP runtime role; PR CI `integration`) and by `store-migrations.test.ts` (a
receipt with `source_hash` and a memo-era one survive 0014, and the replay returns its
stored outcome). Each step needs Peter's go; the release coordinator runs it:

1. Snapshot production and record its name. Record, as `neondb_owner`, what the release
   removes (the column's values are hashes of old inputs that nothing reads):

   ```sql
   SELECT count(*) AS receipts, count(source_hash) AS with_source_hash FROM save_requests;
   ```

2. As `neondb_owner`: `bun run --cwd server db:migrate` applies `0014_drop_source_hash`
   (journal 15 entries). Each statement takes an `ACCESS EXCLUSIVE` lock on `save_requests`
   until commit, so every statement on `save_requests`, a save's receipt lookup and any
   other `SELECT` included, waits for it. 0014 locks no other table, but a save takes its
   account's `users` row lock (`FOR NO KEY UPDATE`) before its receipt lookup, so a save
   blocked here keeps that row lock, and the same account's other saves and anything else
   that locks its `users` row (an erasure, a status change) wait behind it until 0014
   commits or reaches its lock timeout. Other accounts' reads, and every request that
   touches neither `save_requests` nor a blocked account's row, do not wait. A save holds
   its own lock on `save_requests` from its receipt lookup to its commit, so the migration
   also waits for saves in flight. Its `SET LOCAL lock_timeout = '5s'` (inside the
   migration's transaction, since Neon drops the limits a client passes at connect) bounds
   that wait: on a lock timeout it rolls back whole, releasing every waiter, and is simply
   rerun. The work under the lock is catalog changes and one scan of `save_requests` (tens
   of rows) to validate the new check, so once it has the lock it holds it for
   milliseconds.
3. Check as the owner. The first query returns 0; the second returns
   `CHECK ((input_hash ~ '^[a-f0-9]{64}$'::text))`; the third returns 0 (no row violates
   the check); the fourth returns 15. The last records the receipt count for the record
   only: with traffic open a save raises it and an account erasure lowers it, so it need
   not match step 1's.

   ```sql
   SELECT count(*) FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'save_requests' AND column_name = 'source_hash';
   SELECT pg_get_constraintdef(oid) FROM pg_constraint
   WHERE conrelid = 'public.save_requests'::regclass AND conname = 'save_request_hashes';
   SELECT count(*) FROM save_requests WHERE input_hash !~ '^[a-f0-9]{64}$';
   SELECT count(*) FROM drizzle.__drizzle_migrations;
   SELECT count(*) AS receipts FROM save_requests;
   ```

   Then `check-runtime-role.ts` prints `ok` for app and MCP, one manual `milton-e2e-daily`
   run passes (it saves, so it writes a receipt), and MCP logs show no `store_unavailable`
   or `check_violation`.

Rollback: if 0014 fails, its transaction rolls back and changes nothing; fix the cause and
rerun. Once it has committed, nothing serving needs the column, so no code rollback calls
for a database one: every revision at or above the #76 floor runs on either schema. The
pre-migration snapshot is the only way back to the column and its values (restoring it
loses every write since; see [Database recovery](deploy/migrations.md#database-recovery)); there is no down
script.

## 2026-11-10: Drop the old writing tables (Drizzle 0013, owner file 015, PR #78)

The follow-up drop and wipe from #76 (separate go from Peter on the day). Since #76 no code
reads or writes the writing tables memos replaced. Owner file `015-drop-guide-roles.sql`
runs first: it revokes what the cluster-level `milton_guide_worker` role and the NOLOGIN
`milton_guide_runtime` hold in `milton` and drops both, which no Drizzle migration can. It is
one transaction and drops nothing else, so if it fails nothing destructive has run.
`0013_drop_old_writing` then names #76 in its `-- code-stopped-by:` line and drops
`accepted_changes`, `instruction_card_versions`, `instruction_cards`, `sample_versions`,
`samples`, `sample_kinds`, `report_guides`, `guide_accounts`, `guide_spend` and
`guide_budget_lock` (with their triggers, constraints and grants), the
`instruction_card_position` sequence and the eight functions only they used
(`milton_accepted_change_guard`, `milton_card_guard`, `milton_card_version_guard`,
`milton_guide_source_changed`, `milton_sample_guard`, `milton_sample_kind_guard`,
`milton_sample_version_guard`, `milton_sample_context_valid`).

0013 deletes only the old store's `save_requests` rows, whose outcomes can quote old
writing, and keeps every receipt the memo code wrote. Without them a replay would run again:
a replayed save of a memo since forgotten would save it again, and a replayed context
correction would undo a later one. The two are told apart by the outcome's shape (0013's
header gives the rule); a failed old receipt whose code the memo code also stores is
indistinguishable and stays, and its message is fixed text. One known exception, harmless:
`compiler_input_limit`, a retired old-store-only code that 0013's delete list leaves out, so
its receipts stay too (production holds one, from 2026-10-31, with no message or writing).
`save_requests`, its guard and its grants stay.

**Roles on Neon.** Both roles were made with SQL (`milton_guide_worker` by Drizzle 0003,
`milton_guide_runtime` at the 2026-11-07 cutover), and Neon's API lists them among the
branch roles because its `neon` extension forwards role DDL to the control plane. The same
extension forwards `DROP ROLE`, also from inside 015's `DO` block, when the transaction
commits, and fails the transaction if the control plane refuses
([`pgxn/neon/neon_ddl_handler.c`](https://github.com/neondatabase/neon/blob/main/pgxn/neon/neon_ddl_handler.c)),
so a SQL drop keeps the API's list in step and no API delete is needed. The gap it
documents: it forwards before PostgreSQL commits, so a commit that fails (or whose outcome
is uncertain) after the forward can leave the control plane without roles PostgreSQL kept. A compute start recreates every role the
control plane still lists, as a `neon_superuser` member
([`compute_tools/src/spec_apply.rs`](https://github.com/neondatabase/neon/blob/main/compute_tools/src/spec_apply.rs)),
so step 3 compares the two lists after every 015 attempt, failed or not, before anything
else.

After 0013, `005-app-roles.sql` names dropped tables and fails, so it is never rerun; its
other grants stay in place. A fresh install applies the owner files through 015 before 0013
(server README). The serving #76 images never name the dropped objects, so no image release
is needed; this change's code (schema declarations and refusal codes nothing raises any more)
ships with the next release. Rehearsed by `check-auth-integration.ts` (015 twice, then 0013,
on PostgreSQL 18 with rows in the old tables and an old and a memo receipt; PR CI
`integration`).

**This is not a code-only release.** After 0013 the app, MCP and admission never roll back to
an image older than #76 (`milton-*-memos-bdac60f` and `milton-admit-00005-vp2` are the floor),
and the pre-migration snapshot is the only way back to the old tables, the old receipts and
the roles. Restoring it loses every write since (see [Database recovery](deploy/migrations.md#database-recovery)).
Each step needs Peter's go; the release coordinator runs it:

1. Confirm no app, MCP or admission revision older than #76 serves traffic, then snapshot
   production and record its name. Record, as `neondb_owner`, what the release removes:

   ```sql
   SELECT (SELECT count(*) FROM save_requests) AS receipts,
     (SELECT count(*) FROM instruction_cards) AS cards,
     (SELECT count(*) FROM samples) AS samples,
     (SELECT count(*) FROM guide_accounts) AS guide_accounts;
   ```

2. As `neondb_owner`:
   `psql -X -v ON_ERROR_STOP=1 -f server/migrations/015-drop-guide-roles.sql` (one
   transaction; rerunning converges). If it fails, PostgreSQL rolled it back, but Neon's
   control plane may already have recorded the drops: do step 3's comparison before any
   compute restart. Its error names what a role still holds or owns (another database's
   grant, an owned object); resolve that and rerun it, and do not go on to 0013 until it
   succeeds.
3. After every 015 attempt, failed, uncertain or successful, compare the two lists. On
   success, `SELECT rolname FROM pg_roles WHERE rolname LIKE 'milton_guide%';` returns no rows,
   and the branch's role list in the Neon console or API (`GET
/projects/{project_id}/branches/{branch_id}/roles`) no longer shows either role. If the
   two disagree (after a failed attempt too), stop and resolve it with Neon before 0013, and
   do not restart the compute meanwhile.
4. As `neondb_owner`: `bun run --cwd server db:migrate` applies `0013_drop_old_writing`
   (journal 14 entries). Each drop locks its table exclusively and, for a foreign key to
   `users`, `users` too until commit, so every request waits for it. Its 5 s lock limit
   bounds the wait for each lock, not the statements' run time: on a lock timeout it rolls
   back whole and is simply rerun. The work under the locks is catalog changes and one
   `DELETE` that scans `save_requests` once (46 receipts on 2026-11-08, about 10 more a day
   from the daily check), so it holds them for milliseconds.
5. Check as the owner. The first query returns no rows; the second returns
   `milton_save_request_guard`, `milton_user_id_guard` and `prune_usage_calls`; the third
   returns 0; the fourth lists what is left, for the record (every `error` a code the memo
   code stores, except the known `compiler_input_limit` receipt above):

   ```sql
   SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace
     AND relname IN ('accepted_changes', 'instruction_card_versions', 'instruction_cards',
       'instruction_card_position', 'sample_versions', 'samples', 'sample_kinds',
       'report_guides', 'guide_accounts', 'guide_spend', 'guide_budget_lock');
   SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1;
   SELECT count(*) FROM save_requests WHERE result_json ?| ARRAY['version', 'question',
     'samples_retired'];
   SELECT result_json->>'status' AS status, result_json->>'error' AS error, count(*)
   FROM save_requests GROUP BY 1, 2 ORDER BY 1, 2;
   ```

   Then `check-runtime-role.ts` prints `ok` for app and MCP, one manual `milton-e2e-daily`
   run passes, and app, MCP and admit logs show no `permission denied` or
   `store_unavailable`.

Rollback: if 0013 fails, its transaction rolls back and changes nothing; if 015 fails,
PostgreSQL rolls it back, and step 3's comparison settles Neon's list. Fix the cause
and rerun. After 015 alone, nothing serving needs the roles, so there is nothing to roll
back. Once 0013 has committed, the pre-migration snapshot is the only rollback; there is no
down script.

## 2026-11-09: Memos and tweaks (Drizzle 0012, owner file 014, PR #76)

0012 adds seven tables (`memos`, `memo_kinds`, `tweaks`, `tweak_citations`,
`served_reports`, `cover_sheets`, `memo_settings`), each cascading from `users`, and revokes
the legacy `milton_runtime` group's default grants on them. It alters no existing table,
function, trigger or grant, so the serving code runs on it unchanged. 014 grants the app and
MCP runtimes exactly what the new code uses; neither can change a memo's words. The new code
reads and writes only the new tables: from the moment it serves, rules, samples and the
fixed reports are no longer served or saved, and nothing is migrated (spec, Peter
2026-11-09). The old tables keep their rows until the follow-up drop (below). At preparation
(2026-11-09) production held two real accounts: Peter's (16 samples, 43 cover sheet rule
cards) and one other (1 card), plus the test accounts.

Rehearsed by `check-auth-integration.ts` (applies 0012 and 014 on PostgreSQL 18; PR CI
`integration`). Each step needs Peter's go; the release coordinator runs it:

1. Snapshot production and record its name.
2. As `neondb_owner`: `bun run --cwd server db:migrate` applies `0012_memos` (journal 13
   entries). Its foreign keys to `users` briefly block writes to `users` (sign-ups,
   deletions) until it commits; it sets a 5 s lock limit, so on a lock timeout it rolls back
   whole and is simply rerun.
3. As `neondb_owner`, at once:
   `psql -X -v ON_ERROR_STOP=1 -f server/migrations/014-memos-roles.sql` (one transaction;
   rerunning converges).
4. Check as the owner: the seven tables exist and are empty, and the grants match 014:

   ```sql
   SELECT r, t, has_table_privilege(r, 'public.' || t, 'SELECT') AS sel,
     has_table_privilege(r, 'public.' || t, 'INSERT') AS ins,
     has_table_privilege(r, 'public.' || t, 'DELETE') AS del,
     has_column_privilege(r, 'public.memos', 'final', 'UPDATE') AS can_reword_memo
   FROM unnest(ARRAY['milton_app_runtime','milton_mcp_runtime']) r,
     unnest(ARRAY['memos','memo_kinds','tweaks','tweak_citations','served_reports',
       'cover_sheets','memo_settings']) t ORDER BY 1, 2;
   ```

   `can_reword_memo` is `f` on every row. Then `check-runtime-role.ts` prints `ok` for app
   and MCP.

5. Release one server image to `milton-admit` (digest in [admit.service.json](../server/deploy/admit.service.json)),
   `milton-app` and `milton-mcp` (`--no-traffic` tag, then `update-traffic`), and move
   `milton-e2e-daily` to it in the same step: the new check expects three tools and the old
   one fails against the new MCP, and the daily alert pages after 13 hours without a pass.
6. Verify: health ×3, MCP 401 unauthenticated, forms probe, one manual
   `milton-e2e-daily` run (steps below), and no `permission denied` or `store_unavailable`
   in app or MCP logs. Peter opens his TPS page. Connected AIs see the new tools only after
   they reconnect.
7. Peter tells live accounts their writing was reset; the other account's notice is his
   to send (drafted for him, never sent for him).

Rollback: code only, to the revisions under "Now serving" before this release; they never
name the new tables, so 0012 and 014 stay. Memos saved meanwhile stay in the new tables,
invisible to the old code, and old-table writes resume. The snapshot is 0012's rollback only
before the new code serves; there is no down script.

After the drop below, this rollback no longer exists: code older than #76 reads the dropped
tables.

## 2026-11-09: Auth mail hardening (PR #75)

Code only: no migration, no new table (the per-address cap is a `take_rate` bucket in
`milton_guard.rate_bucket`). One auth image carries all of it; build, then deploy it to
`milton-auth` and both jobs exactly as in the last auth release (check the serving revision
and move traffic with `update-traffic`).

- **Domain check and per-address cap:** nothing to configure. Auth's Cloud Run service must
  resolve public DNS (the default metadata resolver does). After release, a sign-up at a
  domain with a null MX logs `auth_mail_skipped` (`undeliverable_domain`) in milton-auth's
  log, and a fourth reset for one address in an hour logs `account_cap`.
- **Reply-To:** nothing to configure: `AUTH_MAIL_REPLY_TO` defaults to
  `support@meetmilton.com` (set it only to change that). It is bound into each encrypted
  message, so the mail job must run the same image as the service: update
  `milton-auth-mail` in the same step. A message the old image queued (no Reply-To) still
  sends under the new one; rolling the job back to an older image fails, as `failed`, any
  message the new image queued in the previous 15 minutes, so roll back service and job
  together. Check: reply to one real verification email and see it reach support.
- **Mail alert (after the image is on `milton-auth-mail`):** the job now logs each pass as
  one JSON line (`{"message":"auth_mail_pass",…}`), not the old text line, and one line
  per failed or throttled send (`{"message":"auth_mail_send","outcome":…}`) and per pause a
  throttle sets (`{"message":"auth_mail_pause","seconds":N}`). Once a pass has run on the
  new image, confirm it parsed:
  `gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="milton-auth-mail" AND jsonPayload.message="auth_mail_pass"' --project=milton-510506 --freshness=10m --limit=1`
  returns an entry. Then `bun server/scripts/monitoring.ts` (plan: create the log metrics
  `milton-auth-mail-problems` and `milton-auth-mail-long-pause` and the page policy
  `milton-auth-mail`, the rest unchanged) and `--apply`; a second plan is all unchanged. It
  pages on 3 or more failed or throttled sends combined in 15 minutes (Peter's decision,
  2026-11-09), or on one pause over 15 minutes. The pause metric's numeric comparison
  (`jsonPayload.seconds>900`) is unverified against live entries until the first throttle.
  Applying before the image only means the metrics count nothing until it lands.

## 2026-11-08: Stripe reads off the row lock (Drizzle 0011, PR #70)

Checkout's live read and the webhook now read Stripe with no transaction open and write by
compare-and-set on `trial_accounts.stripe_revision` (server README). Sign-in enrolment and
account deletion are unchanged: they still call Stripe under their locks (TODO.md). 0011 is
additive; older code never names the column. Older revisions' writes of the Stripe state (the
webhook, checkout, and sign-in enrolment on admit) do not advance the revision, so while both
versions serve, a new read in flight could land over one of them, where the old row lock kept
them apart, and record its event, so a redelivery is deduplicated and repairs nothing. A
stale state would last until that customer's next Stripe event. Checkout does not repair it:
it sends a stored trialing, active, past_due, unpaid or paused status to the portal without
reading Stripe. So the release ends with a one-off resync that re-reads every stored
customer:

1. Rehearse (`check-auth-integration.ts` applies 0011), then snapshot production.
2. As `neondb_owner`: `bun run --cwd server db:migrate` applies `0011_stripe_revision`
   (journal 12 entries). Old code runs on it unchanged.
3. In a quiet window (no webhook delivery, checkout or admission in milton-app's and
   milton-admit's request logs for the last 2 minutes), release the image to `milton-app`
   and `milton-admit` back to back, so the mixed window stays short, then wait until neither
   previous revision serves a request (app timeout 60 s, admit 30 s).
4. Once both services run the new image and the old revisions have drained, run the resync
   from a checkout of the released commit, set up as for the backfill below:
   `bun --no-env-file scripts/backfill-subscriptions.ts --resync` (dry run: the count of
   stored customers), then the same with `--apply`. It re-reads each from Stripe as a webhook
   does and writes through the same compare-and-set, at about 5 a second. A nonzero exit
   means a read failed or a write conflicted twice: rerun it until it exits 0.

Rollback: code to the previous revision, which runs on 0011; the pre-migration snapshot is
0011's rollback, and there is no down script.

## 2026-11-08: Deletion removes sign-in grants and AI registrations (native 008, PR #68)

Native 008 adds `milton_guard.client_link` (account, registration), written by
`consent_gate` whenever an account consents to an AI registration, and
`milton_guard.cleared_client` (SHA-256 of each cleared or deleted registration's client
ID, no foreign key) with the `keep_cleared` insert-and-update trigger, and replaces
`consent_gate` and `cleanup_operation`: a deletion's cleanup now also takes the account's
links (deleting a registration no other account links, otherwise clearing its `name` and
`contacts`, and marking it either way) and, in the same step as the native user, its
sign-in grant bindings. It backfills links from existing consents, consented bindings and
native's disconnect records (`milton_guard.security_operation`), each matched to the
user's recorded identity incarnation, applies the rule to registrations named by a
consented binding or disconnect record of a deleted identity, and then deletes bindings
of deleted identities that nothing references. App and MCP code do not change. The same
release's auth image adds the UserInfo binding check (live `binding_status` before native
answers); it uses only 003's functions, so the image and 008 can go in either order, and
any recorded revision runs on either schema.

Its first statement locks `milton_auth."user"`, `"oauthClient"`, `"oauthClientResource"`,
`"oauthConsent"`, `"oauthAccessToken"`, `"oauthRefreshToken"` and
`milton_guard.authorization_binding` in EXCLUSIVE mode with NOWAIT. If any sign-in,
consent, token, registration, disconnect or deletion is writing them, 008 fails at once
with `55P03` (lock not available), applies nothing and records no ledger row: run step 2
again. Once it holds them, no service transaction or cleanup can hold or take a lock it
needs, so none can deadlock with it. It can still wait on another owner session (one
holding the migration ledger, or running owner DDL): open no other owner session while
it runs (the migrator's advisory lock already keeps a second migrator out). Until it commits, reads
continue (MCP, app sessions, pages) and every write to those tables waits: sign-in,
consent, token issue and refresh, registration, disconnect and deletion. The rehearsal
took 25 ms on empty tables; production time scales with the clients, consents and
bindings it scans, and is unmeasured. Rehearse on a disposable branch or database first
(both integration suites apply it), then:

1. Snapshot.
2. As `milton_auth_delegate` assuming `milton_auth_owner`:
   `node --experimental-strip-types apps/auth/scripts/migrate.ts up --apply` applies
   `008-deletion-links` (native ledger 001–008). On `55P03`, rerun.
3. Check as the owner that no binding the sweep should have removed remains (the same
   exclusions as 008's sweep: an unfinished operation, or a token, consent or code
   still referencing it, keeps a binding on purpose); this returns 0:

   ```sql
   SELECT count(*) FROM milton_guard.authorization_binding b
    WHERE NOT EXISTS(SELECT 1 FROM milton_auth."user" u WHERE u.id=b.origin_user AND u."miltonIdentityIncarnation"=b."miltonIdentityIncarnation")
    AND NOT EXISTS(SELECT 1 FROM milton_auth."oauthAccessToken" a WHERE a."referenceId"=b.reference)
    AND NOT EXISTS(SELECT 1 FROM milton_auth."oauthRefreshToken" r WHERE r."referenceId"=b.reference)
    AND NOT EXISTS(SELECT 1 FROM milton_auth."oauthConsent" c WHERE c."referenceId"=b.reference)
    AND NOT EXISTS(SELECT 1 FROM milton_auth.verification v WHERE v.id=b.code_record)
    AND NOT EXISTS(SELECT 1 FROM milton_guard.security_operation o WHERE o.progress<>'complete' AND b.reference=ANY(o.targets));
   ```

   and `check-runtime-role.ts` prints `ok` for app and MCP.

Untraceable and kept as they are: a registration whose only authorizations before 008,
by a live or a deleted account, left no consent, binding or disconnect record by the time
008 runs (the AI revoked its own grant, or the grant expired unused, and
maintenance pruned both). `public.assistant_disconnects` cannot help: nothing has written
it since native auth (commit `bcb59e7`), so it names no native registration. Rollback is
the pre-migration snapshot; there is no down script.

## 2026-11-08: Admission service release order (PR #63)

Each step touches production: milton-duo runs them with Peter's go. Record the current
revisions, images and secret versions first.

**1. Create `milton-admit` and its IAM.** Build and push the runtime image as for an
app/MCP release, but do not move app or MCP yet. In a no-history shell inside a private
temporary directory (`umask 077`), as in [Runtime role](https://github.com/zoneofdanger/milton/blob/d4d04913e8b65c09cb7f323dd149b2096601d3f8/server/deploy/README.md#runtime-role) step 4:

```sh
P=--project=milton-510506
SA=milton-admit@milton-510506.iam.gserviceaccount.com
gcloud iam service-accounts create milton-admit $P --display-name='Milton admission'
# The app's current payload: the version milton-app's serving revision mounts.
gcloud secrets versions access <N> --secret=milton-app-env $P > app-current.env
export DOTENV_PRIVATE_KEY="$(gcloud secrets versions access <K> --secret=milton-app-key $P)"
dotenvx decrypt -f app-current.env --stdout \
  | grep -E '^(DATABASE_URL|AUTH_ISSUER|AUTH_ADMISSION_SECRET|MILTON_TRIAL_FINGERPRINT_KEY|STRIPE_SECRET_KEY|STRIPE_PRICE_ID)=' \
  > .env
# The app's key must not encrypt the new payload: its own keypair, generated now.
# Encrypt it as `.env`: dotenvx names the keypair after the file (admit.env gave
# DOTENV_*_KEY_ADMITDEVELOPMENT), and the service reads plain DOTENV_PRIVATE_KEY.
unset DOTENV_PRIVATE_KEY
dotenvx encrypt -f .env --env-keys-file admit.keys
mv .env admit.env
grep -c '="encrypted:' admit.env   # must print 6
# Unsuffixed, and the public keys differ (they are not secret):
grep '^DOTENV_PUBLIC_KEY=' app-current.env admit.env
grep -c '^DOTENV_PRIVATE_KEY=' admit.keys   # must print 1
gcloud secrets create milton-admit-env $P --replication-policy=automatic --data-file=admit.env
# printf '%s' so the stored key has no trailing newline (grep's would be kept).
printf '%s' "$(grep '^DOTENV_PRIVATE_KEY=' admit.keys | cut -d= -f2- | tr -d '"')" \
  | gcloud secrets create milton-admit-key $P --replication-policy=automatic --data-file=-
for s in milton-admit-env milton-admit-key; do
  gcloud secrets add-iam-policy-binding $s $P --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
done
```

Match the replication of the existing secrets (`gcloud secrets describe milton-app-env`).
From the repository checkout, audit the login through the payload (`<dir>` is the
temporary directory), with the key the service will read, as it reads it:
`DOTENV_PRIVATE_KEY="$(gcloud secrets versions access latest --secret=milton-admit-key $P)" MILTON_SERVICE=app dotenvx run -f <dir>/admit.env -- bun --no-env-file server/scripts/check-runtime-role.ts`
prints `ok`. Then copy the encrypted payload to private release storage, delete the
directory, set the image digest in [admit.service.json](../server/deploy/admit.service.json),
and create the service and its one invoker:

```sh
R="--project=milton-510506 --region=us-east4"
gcloud run services replace server/deploy/admit.service.json --dry-run $R
gcloud run services replace server/deploy/admit.service.json $R
gcloud run services add-iam-policy-binding milton-admit $R \
  --member=serviceAccount:milton-auth@milton-510506.iam.gserviceaccount.com --role=roles/run.invoker
gcloud run services get-iam-policy milton-admit $R   # exactly that one binding
gcloud run services describe milton-admit $R \
  --format='value(metadata.annotations."run.googleapis.com/invoker-iam-disabled")'   # empty
```

Verify (the service URL is `https://milton-admit-419545871671.us-east4.run.app`; check it
with `--format='value(metadata.annotations."run.googleapis.com/urls")'`):

```sh
U=https://milton-admit-419545871671.us-east4.run.app
curl -s -o /dev/null -w '%{http_code}\n' -X POST $U/internal/auth/admit   # 403: no ID token
# With your own identity (project Owner): reaches the container, which refuses without its bearer.
T="$(gcloud auth print-identity-token)"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $T" $U/internal/auth/admit   # 401
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $T" $U/health   # 404: the admit role
unset T
```

Plan and apply the alerts (`bun server/scripts/monitoring.ts`, then `--apply`): the shared
metrics, the release gate and milton-instance-start now include `milton-admit`.

**2. Release auth pointing at it.** Deploy the auth image from this change with the URL in
the same revision (the image refuses to start without it), and move `milton-auth-mail` with
the same variable:

```sh
gcloud run deploy milton-auth $R --image=<AUTH_IMAGE@sha256> \
  --update-env-vars=AUTH_ADMISSION_URL=https://milton-admit-419545871671.us-east4.run.app
gcloud run jobs update milton-auth-mail $R --image=<AUTH_IMAGE@sha256> \
  --update-env-vars=AUTH_ADMISSION_URL=https://milton-admit-419545871671.us-east4.run.app
gcloud run jobs update milton-auth-maint $R --image=<AUTH_IMAGE@sha256>
```

Verify a sign-in admits: run `milton-e2e-daily` once (it signs in through auth), or sign
in to the app, then
`gcloud logging read 'resource.labels.service_name="milton-admit" AND httpRequest.requestUrl:"/internal/auth/admit"' --project=milton-510506 --freshness=15m --limit=5 --format='value(httpRequest.status,httpRequest.latency)'`
shows 204, and auth's log has no `auth_admission_identity`.

**3. Release app and MCP without the routes** (the image from step 1), then verify through
the load balancer:

```sh
for h in app mcp; do for p in admit preserve-eligibility; do
  curl -s -o /dev/null -w "$h $p %{http_code}\n" -X POST https://$h.meetmilton.com/internal/auth/$p
done; done   # 404 each
```

**Afterwards (optional, recommended):** mint the next `milton-app-env` version without
`AUTH_ADMISSION_SECRET`, which the app no longer reads, so the app's account no longer
holds it. Older app revisions keep their pinned version.

**Rollback.** `milton-admit` rolls back by revision like any service. App or MCP may roll
back to a pre-change revision: that only reopens the old public route, which nothing calls.
**After step 3, rolling auth back to an image from before this change breaks sign-in:** it
calls `https://app.meetmilton.com/internal/auth/admit`, which now answers 404, so every
authorize and consent accept fails with `admission_retry_required` and unlink with
`eligibility_preservation_retry_required`. Treat the step 2 auth revision as auth's rollback
floor. If an older auth must run, first roll the app back to a revision that still serves
the routes (for example `milton-app-e2e-7938dd5`; code only, schema compatible), and move
it forward again once auth is current.

## 2026-11-08: Drop the app session's access-token column (owner file 013, PR #64)

Since #62 the app never writes `milton_app.session.access_token` and nothing has ever read
it; 012 made it nullable, and production has stored no token since `milton-*-token-0f7d5aa`
began serving (2026-11-08 17:47Z). 013 drops the column, so no SQL can read the tokens
older rows still hold, each expired within an hour of its sign-in. DROP COLUMN is a
catalog change with no table rewrite: it does not erase those bytes, which stay in the
tuples until the expired rows are reclaimed and vacuumed, and in WAL and snapshots until
they age out (snapshots are kept 14 days); 013 sets a 5 s lock limit in its own transaction because it briefly
locks `session` exclusively. Apply only while the app serves `milton-app-token-0f7d5aa` or
later: older app code inserts the column, so every sign-in on it fails after the drop. MCP
never touches sessions. Rehearse on a disposable database first
(`server/scripts/check-auth-integration.ts` applies 012 and 013 twice each), then:

1. Snapshot production.
2. As the `milton_app` owner, `milton_app_owner` (as for 008 and 012), through the direct
   host: Neon's pooler refuses the `role` startup option:
   `psql -X -v ON_ERROR_STOP=1 -f server/migrations/013-drop-session-access-token.up.sql`
   (one transaction; rerunning converges).
3. Check as the owner; expect no rows:
   `SELECT column_name FROM information_schema.columns WHERE table_schema='milton_app' AND table_name='session' AND column_name='access_token';`
   Then `check-runtime-role.ts` must print `ok` for app and MCP, and a fresh sign-in must
   succeed (the daily check signs in; or watch `milton-app-errors-log` for a
   `column "access_token"` error).

No code release follows; the serving images already run on either schema. After 013 the
app never rolls back to an image older than #62 (`milton-app-token-0f7d5aa` is the floor;
`milton-app-guards-1a82fde` and older write the column). If 013 fails (its lock limit, say),
its transaction rolls back and changes nothing; rerun it. Otherwise a failed migration's
rollback is the pre-migration snapshot; there is no down script.

## 2026-11-08: Test accounts (Drizzle 0009, owner file 011, PR #57)

0009 adds `users.test_account boolean NOT NULL DEFAULT false`, the owner-only mark on the
fictional end-to-end check account (see [Test account and daily check](deploy/e2e.md)).
It is additive: one column with a constant default is a catalog change with no rewrite,
every existing account reads false, and serving app/MCP code never names the column, so
traffic stays open. App/MCP code from this change on reads it (the test-account exemption
from trials and billing), so release that code only after 0009. Roll that code back like
any schema-compatible release, code only, keeping 0009 and 011 (see [Rolling back past the
test-account release](https://github.com/zoneofdanger/milton/blob/d4d04913e8b65c09cb7f323dd149b2096601d3f8/server/deploy/README.md#rolling-back-past-the-test-account-release)); never restore the
snapshot for it, which would discard every later save. 011 narrows app's INSERT on `users` to `id`, `status` and `created_at` (the
only columns it could insert before) so no runtime login can set the mark. 0009 sets a 5 s
lock limit in its own transaction: the ADD COLUMN briefly locks `users` exclusively. Rehearse
on a disposable branch or database first (`server/scripts/check-auth-integration.ts` applies
both), then:

1. Snapshot production.
2. As `neondb_owner`: `bun run --cwd server db:migrate` applies `0009_test_account`
   (journal 10 entries).
3. As `neondb_owner`, at once:
   `psql -X -v ON_ERROR_STOP=1 -f server/migrations/011-test-account-roles.sql` (one
   transaction; rerunning converges).
4. Check as the owner. The first row is `boolean`, `false`, `NO` and 0; the next two list
   `f` for every runtime login:

   ```sql
   SELECT data_type, column_default, is_nullable,
     (SELECT count(*) FROM users WHERE test_account) AS marked
   FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'test_account';
   SELECT r, has_column_privilege(r, 'public.users', 'test_account', 'INSERT') AS can_insert,
     has_column_privilege(r, 'public.users', 'test_account', 'UPDATE') AS can_update
   FROM unnest(ARRAY['milton_app_runtime','milton_mcp_runtime','milton_auth_runtime']) r;
   ```

   Then `check-runtime-role.ts` must print `ok` for app and MCP. Account creation's
   `INSERT INTO users (id)` under the narrowed grant is covered by the rehearsal; in
   production the next new sign-up exercises it, so watch `milton-app-errors-log` for a
   `permission denied` after applying 011.

A failed migration's rollback is the pre-migration snapshot, used only before any code that
reads the column serves; there is no down script. Every recorded app/MCP revision runs on
either schema, so rolling code back never needs it.

### Production order

Each step needs Peter's go; the release coordinator runs it.

1. Release auth (`d2a7e78`: no mail to `.invalid` addresses), service and both jobs, and
   check health and a password sign-in.
2. Snapshot production.
3. Apply 0009, then 011, with their checks (the section above).
4. Release app and MCP (the explicit test-account exemption, which reads 0009's column).
5. Provision the account; confirm the snapshot gate (Run the check); run the check once by
   hand.
6. Create `milton-e2e-daily` (below; milton-duo).

## 2026-11-08: Usage retention and the daily allowance's leftovers (Drizzle 0008, owner file 010, PR #55)

0008 drops `usage_daily`, removes the stored `daily_calls` key from the `store_config` row
(idempotent) and from the column default, adds the index `usage_calls_by_at`, and creates
`public.prune_usage_calls(batch)`: SECURITY DEFINER as the table owner, fixed search path,
EXECUTE revoked from PUBLIC. It deletes at most `batch` (1–10,000) usage rows older than 90
days, oldest first, skipping rows an erasure has locked. Owner file 010 lets only
`milton_auth_owner` execute it. The auth maintenance job (`milton-auth-maint`, every 15
minutes, as `milton_auth_owner` through `milton-auth-owner-url`'s `milton_auth_delegate`)
then runs it after its auth cleanup: 1,000 rows per batch, at most 20 batches per run, each
batch its own transaction whose `SET LOCAL` 10 s statement and 2 s lock limits are read back
before its one DELETE (Neon drops connect-time limits, and 007 sets none for the delegate).

Since PR #40 nothing reads or writes `usage_daily` or `daily_calls`. Serving app/MCP
`*-save-b85f428` and the recorded rollback `*-rnd3-64435ee` both contain #40 (`90af817`), so
traffic stays open. App/MCP code before #40 requires `daily_calls` and refuses every tool
call without it: after 0008, roll app/MCP back no further than #40 unless the snapshot is
restored first. Auth reads no writing table. 0008 sets, in its own transaction, a 5 s lock
and a 5 s statement limit (under the runtimes' 10 s lock limit): the drop briefly locks
`users`, and the plain index build blocks usage appends until commit (each reply still waits
at most 250 ms). On a disposable PostgreSQL 18 the whole migration took 49 ms with 25,500
usage rows, and the index build alone 205 ms on 1,000,000. Rehearse on a disposable branch
or database first, then:

1. Snapshot production. It is the only copy of the dropped rows and key.
2. Size gate, read-only as the owner: `SELECT count(*) FROM usage_calls;`. Expected today:
   a few thousand at most (one row per admitted call since 2026-11-08, two accounts).
   Proceed only below 1,000,000 rows, where the plain build stays well inside 0008's 5 s
   limit. At or above it, stop: with Peter's go, first run
   `CREATE INDEX CONCURRENTLY IF NOT EXISTS usage_calls_by_at ON usage_calls USING btree (at);`
   as the owner, outside a transaction (it blocks no appends), confirm
   `SELECT indisvalid FROM pg_index WHERE indexrelid='usage_calls_by_at'::regclass` is true
   (drop and rebuild an invalid one), then continue; 0008's `IF NOT EXISTS` keeps it.
3. As `neondb_owner`: `bun run --cwd server db:migrate` applies `0008_usage_retention`
   (journal 9 entries).
4. As `neondb_owner`: `psql -X -v ON_ERROR_STOP=1 -f server/migrations/010-usage-retention-roles.sql`
   (one transaction; rerunning converges).
5. Check as the owner. The first two columns are null and false; the ACL lists only
   `neondb_owner` and `milton_auth_owner`:

   ```sql
   SELECT to_regclass('public.usage_daily') AS daily,
     (SELECT limits_json ? 'daily_calls' FROM store_config) AS key,
     (SELECT proacl FROM pg_proc WHERE oid='public.prune_usage_calls(integer)'::regprocedure) AS acl;
   ```

   Then `check-runtime-role.ts` must print `ok` for app and MCP.

6. Release an auth image built from this source to `milton-auth-maint` (an auth release
   moves the service and both jobs). Before steps 3–4 its prune fails (the job exits 1 after
   its auth cleanup and `milton-auth-jobs-errors-log` alerts), so release it after them. Its
   log line `Usage rows past retention removed: N` reads 0 until about 2027-02-06, 90 days
   after the first usage row.

Rollback is the pre-migration Neon snapshot `snap-snowy-haze-b8dl4hvc`; there is no down
script. Older auth images run on either schema (they never prune). Before restoring the snapshot, move the auth jobs back
to an image without the prune, or each run fails on the missing function.

## 2026-11-07: Runtime role timeouts (owner file 007, TODO #29)

Neon's proxy and pooler drop the `statement_timeout`/`lock_timeout` the pools pass at
connect (measured 2026-11-07: `SHOW` returned 0 for both through either host, while local
PostgreSQL 18 applied them), so production has no server statement or lock limit and
billing's waiter does not get its 10 s 503. One owner file sets them on the runtime logins,
in database `milton`: app and MCP 20 s statement / 10 s lock, auth 5 s statement, the values
the code already passes. Serving revisions need no change (only a statement or lock wait past
its limit now fails, as the code intends), so traffic stays open. Apply it before releasing
code whose `check-runtime-role.ts` requires it. Rehearse on a disposable Neon branch first,
then:

1. Snapshot.
2. As `neondb_owner` (ALTER ROLE needs CREATEROLE and ADMIN on each login, which the
   role that created them holds):
   `psql -X -v ON_ERROR_STOP=1 -f server/migrations/007-role-timeouts.up.sql`. One
   transaction; rerunning converges.
3. Check as the owner. This lists exactly `milton_app_runtime` and `milton_mcp_runtime`
   with `{statement_timeout=20s,lock_timeout=10s}` and `milton_auth_runtime` with
   `{statement_timeout=5s}`:

   ```sql
   SELECT r.rolname, s.setconfig FROM pg_db_role_setting s
   JOIN pg_roles r ON r.oid = s.setrole JOIN pg_database d ON d.oid = s.setdatabase
   WHERE d.datname = 'milton' ORDER BY 1;
   ```

   Then `check-runtime-role.ts` must print `ok` for app and MCP (it now requires these
   settings).

4. A role setting reaches only sessions that start after it, and Neon's pooler keeps its
   own server connections open, independent of ours, so new Cloud Run revisions do not
   pick it up. In the 2026-11-07 rehearsal on a disposable branch, `SHOW` through the
   pooler still read 0/0 after the file applied (the direct host read 20s/10s). Only
   after a compute restart did the pooler read the new values. Then a 7 s sleep as auth
   was cancelled at 5.8 s (57014) and an MCP read behind an owner's lock was refused at
   10.7 s (55P03). So restart the production compute
   (`restart_postgres_endpoint`) in a quiet moment: every open connection drops once,
   in-flight queries fail as `store_unavailable`, and the pools discard the broken
   connections. Then run `SHOW statement_timeout;` and `SHOW lock_timeout;` as each
   runtime login through the pooler host and expect 20s/10s (app, MCP) and 5s/0 (auth).

Rollback is the pre-migration Neon snapshot from step 1. There is no down script. Code whose
role audit requires these settings fails that audit after the restore, so roll such code back
first.
