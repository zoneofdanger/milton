---
name: voice
description: Milton Voice v0 as built: the voice API and worker, voice tables and grants, quota, deletion's storage purge, and the @milton/voice package
type: behaviour
covers:
  - packages/voice/**
  - server/src/voice/**
  - server/migrations/018-voice-roles.sql
  - server/migrations/019-voice-purge.up.sql
  - apps/auth/migrations/012-voice-auth-grants.up.sql
  - apps/auth/migrations/013-voice-drop-key-status.up.sql
---

# Voice

Milton Voice records a call on the Mac, transcribes and summarizes it, and lets the
person's AIs search the transcripts. Memos and `get_report` do not change: no spoken
words reach a report.

The parts:

- the voice API (`milton-voice`, `server/src/voice/api.ts`), which serves only the Mac
  app ([mac](mac.md));
- the worker (`milton-voice-worker`, `server/src/voice/worker.ts`): the transcribe and
  summarize stages, the reaper and deletion's purge;
- the `@milton/voice` package both import;
- the three read-only transcript tools AIs call through MCP
  ([mcp](mcp.md#the-transcript-tools)).

Which revisions serve is in [serving](deploy/serving.md). Instance sizes, the queue,
the reap schedule and the bucket's rules are in `server/deploy/voice-runtime.json`
([cloud](deploy/cloud.md#voice-services)).

## Invariants

Each is stated here once.

- **Lock order.** Every voice transaction locks the account (`users`, then
  `voice_accounts`) before a recording, and a recording before its rows
  ([database](database.md#timeouts-and-pools)).
- **No row, no storage.** Every voice write follows a transaction that made the
  account's `voice_accounts` row: each request locks the `users` row and inserts it
  first, and an upload session is made only after the recording's create commits.
- **Fencing.** A stage acts only under a lease taken for the recording's current
  `stage_version`; the fence is the version, never a task name. A publish or release
  whose lease is not current is discarded, so a late or duplicate delivery never
  overwrites newer work.
- **Checked before every write.** Before every track read, window write and provider
  call a stage checks its lease still holds (recording live, account active and not
  deleting). Each `stt-raw/` write is bounded from before that check
  (`STT_WRITE_TIMEOUT_MS`), so a deletion can wait out any write that passed it.
- **Deleting stops writes.** Once an account's deletion is confirmed (its lifecycle
  operation past `pending`) or it is marked `deleting`, no request writes, no stage
  takes a lease or publishes, the reaper skips it, and every route answers 403
  `account_unavailable`. A writer reads the deletion in a statement after it holds the
  users row, so one queued behind the request confirming it sees it.
- **Deletion fails closed.** A deletion that needs the purge is not erased until the
  pre-erase is on record, and not completed until the post-erase finds nothing left.
- **Storage confirmed gone.** `storage_cleared_at` is set only once every object and
  upload session is confirmed gone: for a tombstone, by a clear begun at least
  `RECORDING_SETTLE_SECONDS` after `deleted_at`; for claimed audio, once every delete
  succeeded.
- **Sync order.** Every change a person or stage makes takes the account's next
  `sync_seq`.
- **Paid calls are bounded.** The fair-use cap is checked before every transcription
  try, so retries never spend without bound ([quota](#quota)).
- **Never logged.** Failure lines carry fixed codes and error classes only: never an
  account, recording, transcript text, payload or provider message.
- **AIs read only through MCP**, whose tools enforce `mcp_transcripts_enabled`. The
  voice API accepts only a Milton Voice token.
- **Model output is inert.** Text from a model or from speech makes no link, image or
  raw HTML wherever it is served to be rendered ([package](#the-voice-package)).

## Tables

Drizzle `0019` adds the voice tables, `0020` the retry schedule, retention clocks and
reaper state, and `0021` drops what no code used. Each has `user_id NOT NULL` and
cascades from `users` directly or through composite `(user_id, …)` foreign keys
([database](database.md#what-the-schema-enforces)).

- `voice_accounts`: one row per account using voice: the sync counter
  (`last_sync_seq`), default audio retention (`keep`, `30d` or `delete_after_stt`),
  `mcp_transcripts_enabled` (on by default), `voice_test_enabled` (set only by the
  owner, for test accounts), `deleting`, and `writes_settle_at`, until when a write
  begun before the deleting mark may land.
- `voice_usage_periods` and `voice_usage_reservations`: recorded seconds per billing
  period and the Gemini audio seconds spent in it, and the seconds held while a
  recording transcribes.
- `voice_recordings`: one recording, its id chosen by the Mac app:
  - capture mode (`dual_track` or `mic_only`), retention, upload and track details;
  - status: `uploading`, `quota_paused`, `transcribing`, `transcript_ready`,
    `summarizing`, `ready`, `summary_failed` or `failed`;
  - the stage's `stage_version` and lease, `attempts` (failed tries without progress)
    and `next_attempt_at`;
  - the person's counts, `person_retries` and `resummarize_requests`;
  - `sync_seq` (unique per account) and the `deleted_at` tombstone;
  - `finalized_at`, set once: the `30d` clock;
  - `status_changed_at`, moved only by a status change: the clock of the failed and
    paused retention rules;
  - `storage_cleared_at`: without it, a tombstone or a recording whose audio was
    claimed still owes storage.

  Partial indexes serve each reaper scan, so none reads the whole table;
  `voice_recordings_pending` serves the counts create and finalize take.

- `voice_speakers`, `voice_segments`: each recording's diarized speakers (`self`,
  `remote` or `unknown`) and the verbatim transcript, one row per turn. Mic echoes of
  the system track are not stored; `bleed_suppressed` marks ones stored before, which
  no reader returns.
- `voice_chunks`: bounded transcript and summary chunks with speaker names, searched
  through a generated `simple` text-search vector. Its GIN index
  (`voice_chunks_user_tsv`, `user_id` through `btree_gin`) intersects the account's
  entry with each word's before reading the table, so a search reads only its own rows.
  The speaker filter compares names on the chunks the query already matched, so it has
  no index of its own.
- `voice_summaries`: one row a recording (`voice_summaries_recording`, unique on
  `(user_id, recording_id)`); a publish replaces it in the same transaction. `version`
  rises with each publish and is served as `summary.version`.
- `voice_reaper`: one row holding where the orphan sweep stopped (`orphan_cursor`).
- `usage_calls` accepts the three transcript tools.
- `store_config.voice_enabled` is unread; leave it set, as revisions before the voice
  hardening release read it to require the purge.
- `0021` dropped, once the code had stopped using them
  ([migrations](deploy/migrations.md#the-voice-cleanup)): own-provider keys
  (`voice_byok_keys`, the `byok_stt_provider` and `byok_stt_model` settings,
  `used_byok`, `byok_seconds` and the `byok_key_error` status), named people
  (`voice_people` and `voice_speakers.person_id`), per-track jobs (`voice_stt_jobs`),
  the never-read `time_anchors`, `language_mode` and `requested_template_id` of
  recordings, `template_id` and `is_current` of summaries with their unique indexes
  (it keeps only the newest row of each recording, so no summary served changes),
  `summarize_attempts`, `voice_chunks.speaker_ids`, the GIN index on chunks' speaker
  names and `voice_recordings_active_stage`.

## Who may touch them

- `milton_voice_runtime`, the voice API's and worker's login (owner file
  `018-voice-roles.sql`), reads no memo, app storage or connection key (owner file `020`
  and native `013` revoke what `018` and `012` granted) and may run only the native
  `binding_status` check. Its grants and MCP's are in
  [database](database.md#runtime-roles).
- MCP may read transcripts, speakers, summaries, chunks and the account's switch;
  never usage or an operational column.
- The app's login (the app and `milton-finish`) reads only `voice_accounts.user_id`
  and records the purge in `milton_app.voice_purge`.
- The voice login reads, never writes, `kind`, `user_id` and `progress` of
  `milton_app.lifecycle` (the deletion a purge names, and whether an account's deletion
  is confirmed) and `milton_app.voice_purge` (owner file 019).

## The voice API

`createVoiceApi` serves the Mac app on `VOICE_ORIGIN`. Errors are JSON
`{error, message, …}`. Every body except a GET's or HEAD's is read up to 64 KiB before
authentication: larger is 413 `request_too_large`, one broken off is 400.

**Sign-in.** Only a Milton Voice token gets in: a native access token whose audience
is `VOICE_ORIGIN` (`https://voice.meetmilton.com`) and whose every scope is
`offline_access` or `milton:voice`, issued only to an app on the person's computer
after its own consent screen ([accounts](accounts.md#the-auth-service)). Its native
binding is read live, so disconnecting Milton Voice or a security change ends it at
once.

- An MCP token, a connection key (`mk_…`), or a missing or expired token is 401
  `invalid_token`, "Sign in to Milton Voice again.", with
  `WWW-Authenticate: Bearer error="invalid_token", scope="milton:voice"`. With no
  `Authorization` header it is the bare `Bearer scope="milton:voice"` and
  `unauthorized`.
- A voice token without `milton:voice` is 403 `insufficient_scope`. Every route needs
  the same token.

**No allowance.** Create and resummarize, which lead to paid calls, refuse an account
with none: 402 `subscription_required`, or 403 `voice_disabled` for a test account.

**`POST /v1/recordings`** takes the recording id, capture mode, time, optional title,
space and retention, and each track's size (at most `MAX_TRACK_BYTES`) and optional
CRC32C (`dual_track`: `mic` and `system`; `mic_only`: `mic`). It answers 201 with one
resumable upload URL per track and the seconds left.

- The same id with the same mode and tracks gets the same URLs; anything else is 409
  `recording_exists`. Of two racing retries the first to record its sessions wins; the
  other's are ended.
- 429 `too_many_pending` when the account already holds `MAX_PENDING_RECORDINGS` (20)
  waiting for uploads or 20 paused over quota, or a trial account (or one with no
  period) `MAX_TRIAL_PAUSED_RECORDINGS` (2) paused.
- A recording a transcription try paused at the fair-use cap is not held to that cap:
  it was already admitted, and refusing it would leave nothing to do but fail it.
- Nothing relies on Cloud Storage holding an upload to its declared size. A larger
  upload under `staging/` is never kept (finalize refuses it) and the bucket deletes it
  within a day.

**`POST /v1/recordings/{id}/finalize`** checks the recording is live and the account
active, then each upload: present, the declared size (and checksum), 16 kHz mono
16-bit FLAC by its first 64 KiB, at most 4 hours, and no larger than that much audio
can be (`maxTrackBytes`). A refusal is 422 (`invalid_upload`, `invalid_flac` with track
and reason, `too_long`) and keeps the upload.

- The header read and the copy from `staging/` to `audio/` are pinned to the checked
  generation, so a later upload through a leftover session is never kept.
- It reserves the longest track's seconds (once per recording), sets `finalized_at`
  and queues transcription. Over the allowance or the fair-use cap the audio waits in
  `quota_paused`, unless that passes the paused cap: then 429 `too_many_pending` and
  nothing changes.
- A failure because the account or recording is gone deletes the copies; a transient
  one keeps them, so a concurrent retry cannot lose its audio. A repeat answers the
  current status.

**`POST /v1/recordings/{id}/retry`** is the person's Retry.

- A `failed` recording with its audio is admitted again as at finalize, its schedule
  afresh: 200 `{"status":"transcribing"}`, or `{"status":"quota_paused"}` as the quota
  is decided again (429 `too_many_pending` past the paused cap, still failed).
- A recording in a stage answers 200 with its status and changes nothing. A
  `quota_paused` one has its quota checked again.
- Other statuses are 409 `not_retryable`; audio gone or past its retention is 409
  `audio_gone`.
- At most `MAX_PERSON_RETRIES` (3) take a recording out of `failed`; a fourth is 429
  `retry_limit`. Rechecking a paused one counts none.

**`POST /v1/recordings/{id}/cancel`** (before transcription) and **`DELETE
/v1/recordings/{id}`** tombstone the recording: its words, speakers, summaries and
chunks go at once and unused reserved seconds go back. Its storage is cleared at once
and confirmed later by the reaper. A Cloud Storage failure, or a clear (or finalize's
delete of its staged copies) still running at `CLEANUP_TIMEOUT_MS` (5 s), still answers
200; only the failure logs.

**`GET /v1/sync?after_seq=&limit=`** (`limit` 1 to 50, default 20; a page at most
8 MiB) answers changes in `sync_seq` order: each recording as it is, with its Markdown
once readable, or `{id, sync_seq, deleted: true}`; then `next_seq` and `has_more`.

- Content is read in batches of `SYNC_CONTENT_BATCH` recordings.
- A page is read in one read-only `REPEATABLE READ` transaction, so a recording deleted
  mid-page is served whole and its tombstone comes later, never `ready` and empty. The
  check that the account may read is that transaction's first statement, so it and the
  page see one moment.
- Entering `summarizing` takes a new `sync_seq`, so the Mac app shows it.
- `mcp_transcripts_enabled` does not touch the API.

**`GET /v1/recordings/{id}`** gives speakers, current summary and segments without
bleed, read in one snapshot as a sync page is. **`PATCH /v1/recordings/{id}/speakers/{speaker}`** names a speaker and rebuilds
the recording's chunks in the same transaction.

**`POST …/resummarize`** queues a new summary (202) of a `ready` or `summary_failed`
recording, at most `MAX_RESUMMARIZE_REQUESTS` (3) a recording (429 `summarize_limit`),
counted apart from automatic tries so an outage never uses up the person's.

**`GET` and `PATCH /v1/settings`**: `account_id` (the Milton user id), default
retention, whether AIs may read transcripts, and the quota. There is no own provider
key route: transcription always runs on Gemini.

## The worker

`createVoiceWorker` is private. Cloud Run's invoker check admits only its callers, and
a secret compared in constant time is its second check, one per caller:

- stages and the reaper take only `VOICE_WORKER_SECRET` in `X-Voice-Worker-Secret`
  (Cloud Tasks puts its OIDC token in `Authorization`), or
  `VOICE_WORKER_SECRET_PREVIOUS` during a rotation;
- the purge takes only `VOICE_PURGE_SECRET` (32 to 512 characters, never a worker
  secret) or `VOICE_PURGE_SECRET_PREVIOUS` as its bearer.

It runs one request per instance. A stage stops itself `STAGE_TIMEOUT_MS` after taking
its lease; `STAGE_TAIL_MS` covers the lease, the keep of a reply that arrived just
before the deadline, the publish or release and the cleanup (storage deletes share
`CLEANUP_STORAGE_MS`, the rest left to the reaper). A test keeps the sum inside the
request timeout. Memory is sized for one 4-hour track's file and samples plus the
windows in flight ([measured](#long-calls-measured-and-unmeasured)).

### Stage tasks

`POST /internal/voice/tasks/transcribe` and `…/summarize` take
`{user_id, recording_id, stage_version}`.

- Task names are `<recording>-<stage>-<version>`, so Cloud Tasks refuses a repeat
  enqueue while it holds the name (and for about an hour after). The reaper's later
  rounds add `-r<round>`.
- Each try has a version of its own. It leases the recording for `LEASE_SECONDS` only
  when no lease is recorded; another delivery of that version answers 200 `leased` or
  `stale`. An expired lease is left for the reaper.
- A task for an older version, a deleted recording or a closing account answers 200
  and does nothing; a publish or release under a stale lease answers 200 `discarded`.
- A body that does not parse answers 200 and prints
  `{"severity":"ERROR","message":"voice_task_invalid","stage":…}`.
- Every recorded outcome answers 200, so Cloud Tasks' own retries cover only a worker
  that did not answer.

### Transcribe

No tracks fails at once as `no_audio`. Otherwise it works one track at a time, and a
track of several windows is finished before the next is read, so none is decoded
twice.

- **Reading.** Each track is checked against what finalize recorded (size, else
  `truncated`, and STREAMINFO duration), decoded, and freed as soon as its windows end.
  A track without speech is skipped.
- **Windows.** A short track with no long pause at either end is sent whole (its
  `gs://` object). Otherwise each window is written as verbatim FLAC under `stt-raw/`
  and deleted when done (`WINDOW_COPY_DELETE_MS`). A spliced window's reply times are
  mapped back to the track, so nothing spans the skipped pause or is heard twice.
- **The pool.** `WINDOW_CONCURRENCY` windows run at once. A window starts only if the
  time left could carry its call (`WINDOW_CALL_BASE_MS` plus
  `WINDOW_CALL_MS_PER_AUDIO_MINUTE`), checked again right before the call. When one
  fails no new one starts; those running finish and are kept.
- **Out of time.** The try ends as `deadline`, keeping what finished. If it kept a new
  window the next try starts at once (`continued`) and uses no slot; otherwise it uses
  one.
- **Cut off.** A reply cut off at the output limit (`cut_off`) splits its window into
  pieces of at most about half its audio, planned as windows are, run in turn and
  stitched. A piece cut off again splits while it sends at least `SPLIT_FLOOR_MS`, else
  fails. A marker keeps a retry from paying for the cut-off call again.
- **Refused.** A `blocked` reply keeps a marker too, so a Retry within the bucket's day
  fails without paying. One blocked window fails the recording.
- **Unreadable.** A `malformed_response` keeps a count for that window. The next try is
  due after `RETRY_SECONDS[count - 1]`, and the `UNREADABLE_TRIES`th fails the
  recording. A person's Retry starts every window's count again.
- **Kept windows.** Each transcript is kept under `stt-raw/`, named by a hash of the
  track, provider and bounds, so a later try or Retry within the bucket's day reads it
  instead of paying again. It is used only at `KEPT_VERSION`; one missing, damaged or
  of another version is paid for again. Another read failure ends the try, so a passing
  storage error never pays twice. A reply that arrived is kept (transcript or marker)
  even if the stage's deadline passes meanwhile: its write has only its own bound,
  `STT_WRITE_TIMEOUT_MS`. Keep and read failures log by class and code
  (`voice_keep_window`, `voice_read_window`).
- **Usage.** A call whose reply arrived counts its audio seconds, whatever was wrong
  with it, as the provider billed it; an error status counts nothing. The write is
  tried `USAGE_WRITE_TRIES` times and never fails the window. The count is the
  fair-use cap's soft limit and a record of transcription spend (summaries write none);
  billing does not read it.
- **Publish.** It splits utterances into turns, tags mic bleed, orders by start time,
  and publishes speakers, segments and chunks in one transaction. It settles the
  recorded seconds on what the provider counted of the audio each window owns, never
  more than reserved. Under `delete_after_stt` the audio is then claimed and deleted.

### One retry schedule

A stage has one counter, `attempts`, and one due time, `next_attempt_at`; nothing else
decides when it runs.

- **Retried:** rate limits, 408 and 5xx; dropped, reset or refused connections to
  Google services (`network_error`); a deadline (`timeout`); an unreadable reply or one
  that stopped for a reason other than refusal (`malformed_response`); a publish the
  database could not take for now (`publish_failed`). Each error class says so in its
  own `retryable`.
- **Failed at once:** a refused file, a `blocked` reply, another 4xx, and a publish the
  database refused for its data (SQLSTATE class 22 or 23), recorded with the store's
  code (`unique_violation`, `check_violation`) or `publish_failed`.
- A retryable failure that kept no new window uses the next slot of `RETRY_SECONDS`
  (`store.ts`, about 17.6 hours in all); one that kept new windows uses none. The next
  try gets a new stage version and is enqueued with Cloud Tasks' `scheduleTime`. The
  recording keeps its status and records the code. Once every slot is used it fails.

### Summarize

Summarize reads the recording's speakers and segments in one snapshot, sends the
transcript without bleed (none left: `summary_failed`) and publishes the title (unless
the person set one), TL;DR, Markdown summary, suggested speaker names and chunks, on
the same schedule, which a published transcript starts afresh. A stored summary is replaced only by a new one, so a re-summarize that fails
for good leaves the recording `ready` with the old summary and its `error_code`.
`summary_failed` means no summary is stored. A new summary's suggested names replace
the old ones, so a speaker it does not name keeps none.

### Log lines

- `{"severity":"WARNING","message":"voice_stage_waiting","stage":…,"reason":…}` when a
  try enters a wait of `WAITING_LINE_SECONDS` or more.
- `{"severity":"ERROR","message":"voice_stage_failed","stage":…,"reason":…}` when a
  stage fails for good: a never-retried error, the schedule used, or a worker that kept
  dying (`stalled`). `reason` is the stored code. A retry, a discard and a silent call
  (`no_speech`) print none.
- Any other error than a refusal is logged by class and code (`unexpected_error`).
- Which lines page is in [alerts](deploy/alerts.md).

### The reaper

`POST /internal/voice/reap` is called by Cloud Scheduler every 5 minutes. It makes one
bounded pass, each item on its own, only for active accounts not being deleted.

- **Lost stages.** It is the only backstop for one. It takes up to `REAP_BATCH` stages
  due over `REAP_MARGIN_SECONDS` ago with no live lease, expired leases first, oldest
  due first, each rechecked under the row lock.
  - An expired lease uses a slot (`stalled`): its next try is enqueued under a new
    version, or it fails once the schedule is used.
  - No lease: it is enqueued again, version kept, under its round's name
    (`REAP_ROUND_SECONDS`). The first round reuses the stage's own name, which Cloud
    Tasks refuses while that task waits and accepts if the enqueue was lost; later
    rounds get past a name Cloud Tasks still holds. A duplicate does nothing once one
    has run.
  - A stage still overdue `OVERDUE_LINE_SECONDS` after its due time prints
    `{"severity":"WARNING","message":"voice_stage_overdue","stage":…}` each pass. One
    whose deliveries never take a lease uses no slot and goes on until the recording is
    deleted or an operator acts.
- **Stale uploads** in `uploading` over `STALE_UPLOAD_HOURS` (24) are tombstoned.
- **Tombstones** deleted at least `RECORDING_SETTLE_SECONDS` before have their storage
  cleared (sessions ended, prefixes deleted, a listing empty) and `storage_cleared_at`
  set.
- **Retention.** Audio is deleted when due:
  - `delete_after_stt`: once readable, or `FAILED_AUDIO_DAYS` (7) after failing;
  - `30d`: 30 days after `finalized_at`, once readable or also 7 days after failing;
  - paused over quota: `PAUSED_AUDIO_DAYS` (60) after pausing; it then ends `failed`
    with `quota_expired`.

  Each is first claimed under the account lock (its `audio_tracks` cleared), then its
  objects are deleted, then `storage_cleared_at` is set; a later pass finishes a failed
  claim. Retry and finalize refuse audio past its time by its clock (409
  `audio_gone`), whatever the reaper's timing.

- **Orphans.** It walks `VOICE_PREFIXES` (`audio/`, `staging/`, `stt-raw/`; nothing
  else is a candidate) in name order from `voice_reaper.orphan_cursor`, deleting
  objects older than `ORPHAN_GRACE_MS` whose recording is not live on an active
  account. `ORPHAN_MAX_PAGES`, `ORPHAN_DELETE_CAP` and `ORPHAN_BUDGET_MS` bound a pass.
  The cursor is saved even when the pass throws; a walk stops before an orphan left for
  want of time or cap, passes over a failed delete, and only reaching the end clears
  it.
- **Budget.** The steps before the sweep share `REAP_ITEMS_BUDGET_MS`; no item starts
  after it, so the pass ends inside Cloud Scheduler's deadline.
- **Answer.** Any throw or leftover item still finishes the rest but answers 503 with
  its counts, so a reap that keeps failing stops the 200s whose absence pages. Cloud
  Scheduler does not retry; a second pass would be harmless.

The worker's third route, the purge, is under [deletion](#deletion). Not built: any
provider other than Gemini.

## Quota

The allowance is `voiceAllowance` ([package](#the-voice-package)), read in the
transaction that locks the account.

- Finalize reserves a recording's seconds against the period; transcription settles
  them on what the provider counted; deleting an unsettled recording returns them.
- Over the allowance a recording waits in `quota_paused`, audio kept up to
  `PAUSED_AUDIO_DAYS` (60), until a Retry or repeated finalize finds room; then the
  reaper fails it (`quota_expired`). An account with no paid or early-access period (a
  trial, or one whose trial or subscription ended) may hold
  `MAX_TRIAL_PAUSED_RECORDINGS` paused.
- Gemini seconds count per provider call (a kept window counts none). At
  `fairUseGeminiSeconds`, or with no allowance, no transcription starts. Each try
  checks the cap against its reservation's period (possibly an earlier one) and, if it
  is reached, moves the recording to `quota_paused` with its seconds returned and its
  60 days starting then.

## Deletion

- Account erasure removes every voice row through the cascades
  ([deletion](deletion.md#account-deletion)); the deletion inventory classifies each
  voice column.
- The purge is required when the account has a `voice_accounts` row or the deletion
  already began one. Without either, the deletion makes no purge call and completes in
  the person's request.
- Only `milton-finish` calls the purge. The person's request ends Stripe and stops
  (202); the job does the rest ([deletion](deletion.md#finishing-what-stalled)).
  Without `VOICE_WORKER_URL` and `VOICE_PURGE_SECRET` on the job (admission's payload,
  all or nothing) a required purge fails the deletion closed.
- The erase rechecks the requirement after locking the account's `users` row, which a
  voice request's lock conflicts with, so a row committed meanwhile stops the erase.
- Each call, `POST /internal/voice/purge-user` `{operation_id, user_id, phase}`,
  names the deletion (`operation_id`); the worker answers 403 and touches
  nothing unless the database shows that deletion of that account at the phase's step.
  For a `run.app` worker the call carries a Google ID token in
  `X-Serverless-Authorization`.

Two phases, each called until finished and then recorded once:

- **Pre-erase**, after Stripe, before the rows are erased:
  - The account is marked `deleting`; at that first marking every leased or in-stage
    recording's stage version moves on.
  - Open upload sessions are ended (`DELETE_CONCURRENCY` at a time); a recording's are
    forgotten once all are ended, and a failed abort fails the call.
  - If a write could still be in flight (a stage holding a lease, an unfinalized
    upload, a removed recording's session, or a recording changed within
    `ACCOUNT_SETTLE_SECONDS`), `writes_settle_at` is set that far ahead and the call
    waits until then before deleting anything, or answers not finished at once if its
    budget is too short.
  - It deletes the account's `staging/`, `audio/` and `stt-raw/` objects
    (`DELETE_PREFIX_LIMIT` a prefix a pass; the first failed delete fails the call),
    then its recordings in batches of `PURGE_ROW_BATCH`, so the erase's single cascade
    has little left on a large account.
- **Post-erase**, once the rows are gone: nothing can still land, so it deletes those
  prefixes at once, and the deletion goes on only when nothing is left.

**Answers.** 200 `{"finished":true}` once nothing is left; 200 `{"finished":false}`,
keeping what it did, when `PURGE_BUDGET_MS` is spent (its storage calls stop there) or
a pass deleted none of what it found. A 5xx means something is wrong.

- The client (`purge-client.ts`) counts a phase finished only on `{"finished":true}`;
  any other readable 2xx, or Cloud Run's 429 with no instance free, is not finished. It
  waits at most `PURGE_TIMEOUT_MS` and starts no call that could end after
  `RUN_DEADLINE_MS` (`server/scripts/finish.ts`).
- Each phase gets one call a run; not finished goes on in the job's next run.
- Not finished is expected and logs nothing; a deletion unfinished for 24 hours pages
  through `lifecycle_stalled`.
- The orphan sweep is the last backstop for an object that appeared late.

`milton_app.voice_purge` (owner file `019-voice-purge.up.sql`) keeps, per operation,
the account and when each phase finished, so the next run resumes. It cascades from
the lifecycle operation, not `users`, so the post-erase can find the storage after the
rows are gone. The lifecycle's five progress states do not change. Writing erased with
no pre-erase on record comes only from callers before the voice hardening release; the
job runs the pre-erase (which answers at once for an account already gone), then the
post-erase.

## Long calls: measured and unmeasured

Every try reads, checks and decodes both tracks before it knows which windows are kept.
Measured on 2026-12-16 with throwaway scripts on two synthetic 4-hour tracks of
speech-like bursts and pauses, from local disk:

- Reading, decoding and planning both took 10.5 s (verbatim FLAC) to 19.5 s
  (ffmpeg-compressed) on an Apple M3 Pro under Bun, small against a try. Keeping each
  track's plan to skip decoding would be worth building at about 60 s; it is not
  built.
- `transcribeRecording` itself, in the production image under emulation in a 4 GB,
  2-CPU container with stand-in storage and provider and one window split, peaked at
  1.00 GB (compressed) and 1.16 GB (verbatim) resident.
- Working track by track cost no measurable time. By arithmetic it costs at most one
  partly filled round of calls per multi-window track.

Unmeasured:

- the same on Cloud Run's 2 vCPU (expected slower) reading from Cloud Storage, and on
  Core Audio's FLAC;
- the provider's time per window, so `WINDOW_CALL_*` and whether a 4-hour call fits one
  try are estimates; no call of the longest length has been run;
- the transcription model's output limit: its documentation (read 2026-12-16) gives
  none for `gemini-3.5-transcribe`, so no `maxOutputTokens` is set;
- the summarizer's: Gemini's documentation (ai.google.dev, read 2026-12-16; no Vertex AI
  page found) counts thinking against `maxOutputTokens` and gives no limit for
  `gemini-4-hydrogen`, so `SUMMARY_MAX_OUTPUT_TOKENS` stays 8,192 and the prompt asks
  for `SUMMARY_MAX_WORDS` (600). Whether long calls' summaries fit has not been
  observed: no paid call was made;
- a call stopped before its reply arrived counts nothing, though Vertex AI may bill the
  audio it read; the start estimate keeps it rare;
- no blocked reply has been seen.

## Decided: kept as built

Raised in review and kept on purpose (2026-12-16); raise one again only with a new
reason.

- Two secrets, worker and purge, each with a `_PREVIOUS`: a worker secret never opens
  the purge, and a rotation refuses no call.
- `voice_reaper.orphan_cursor` stays, so the whole bucket is walked within a day.
- The surrogate `id` columns on `voice_segments`, `voice_chunks` and `voice_summaries`
  stay until there is a reason to rewrite those tables.
- `voice_summaries.version` stays while the API serves it.
- `voice_usage_reservations` stays its own table: a reservation is made at admission,
  settled at publish or failure, and moved by a Retry, apart from the recording.
- The worker scales from zero, so a purge call waiting on a cold start can time out;
  the job's next run finishes it.
- The reaper locks the account and row to recheck a stage only waiting its turn (at
  most `REAP_BATCH` a pass); no contention has been measured.
- A summary cut off at the output limit fails and is not retried shorter: the limit is
  unmeasured.
- Every try decodes every track, even one whose windows are all kept: proportionate
  today (measured above).
- One blocked window fails the whole recording: a transcript silently missing minutes
  is worse than a failure the person sees.
- `list_transcripts` reads through `voice_recordings_by_user` (`user_id`,
  `recorded_at`), stepping past tombstones, ties broken by id. No partial index for
  live recordings until such a scan is measured slow, as each index costs every write.
  The reaper's partial indexes stay unmeasured: each of its scans runs every 5 minutes
  across every account and would otherwise read the whole, growing table.
- `search_transcripts` orders an account's matches by recording date, so a common word
  in an account of about a thousand recordings reads every match before its limit. No
  date is copied onto `voice_chunks` until a search is measured slow; accounts hold a
  few dozen recordings today.
- A try stops starting windows when too little time is left for a call, even for
  windows already kept; the next try reads them. Letting them through would need the
  pool to tell a deadline from a failure.
- `voice_summaries.structured_json` keeps `title` and `speaker_suggestions` beside
  `tldr`, though only `tldr` is read.
- `store_config.voice_enabled` stays until a later dropping migration, once the app's
  rollback floor has passed this release.
- Suppressed mic echoes are not stored, so a wrong echo call cannot be undone once the
  audio is deleted.
- `milton-finish` waits `MIN_AGE_MINUTES` before taking any operation, voice deletions
  included.
- The pre-erase's settle wait (`writes_settle_at` and its sleep) stays until the voice
  hardening release has served without a rollback, then goes with the "writing erased
  with no pre-erase" branch: removing it changes deletion, worth doing only once the
  fence has run in production.
- A window's count of unreadable replies stays in its `stt-raw/` marker, keyed by the
  person's Retry count, apart from the recording's `attempts`: it ends a window that
  is unreadable every time after `UNREADABLE_TRIES` paid calls for each Retry, instead
  of one paid call on every try of the whole schedule. Folding it into `attempts`
  (every unreadable reply spends a slot) is simpler and changes when a long call
  fails; reconsider it with measurements from real long calls.
- The drift script compares `milton-finish`'s task timeout, retries, schedule and
  trigger state, not its trigger's target or service accounts: a trigger that cannot
  start the job is caught by the missed-run alert within 45 minutes, and the script
  stops growing here. If drift keeps mattering, the resources move to declared
  infrastructure.

## Tunables

Each constant's comment gives its derivation. What sizes it:

- `server/src/voice/config.ts`: `API_REQUEST_TIMEOUT_MS`, `WORKER_REQUEST_TIMEOUT_MS`
  and `VOICE_STATEMENT_TIMEOUT_MS` match Cloud Run's timeouts and the login's.
  `STT_WRITE_TIMEOUT_MS`: a window's copy at modest throughput.
  `ACCOUNT_SETTLE_SECONDS`: the longest write that passed its check (that, or a
  finalize's copies under the API's timeout) plus a chosen margin to land. They sit
  here, not in the store, so the purge client's callers do not load the voice store.
- `server/src/voice/store.ts`:
  - `RETRY_SECONDS`: outlasts a blip, an outage or a spent daily quota, bounded.
  - `MAX_PERSON_RETRIES`, `MAX_RESUMMARIZE_REQUESTS`: one recording's paid reruns.
  - `FAILED_AUDIO_DAYS`: the person's window to Retry. `PAUSED_AUDIO_DAYS`: past the
    next monthly period, with margin.
  - `LEASE_SECONDS`: the worker's request timeout plus a margin.
  - `REAP_MARGIN_SECONDS`: an enqueue right after its commit. `REAP_ROUND_SECONDS`:
    under the hour Cloud Tasks holds a given-up name. `OVERDUE_LINE_SECONDS`: longer
    than replacing a lost task takes.
  - `RECORDING_SETTLE_SECONDS`: a recording deletion's transaction under the statement
    timeout, plus a write and the settle margin.
  - `MAX_PENDING_RECORDINGS`, `MAX_TRIAL_PAUSED_RECORDINGS`: audio one account can keep
    for `PAUSED_AUDIO_DAYS`, and its storage cost.
- `server/src/voice/worker.ts`:
  - `STAGE_TIMEOUT_MS`, `STAGE_TAIL_MS`, `CLEANUP_STORAGE_MS`: inside the request
    timeout (tested).
  - `PURGE_ROW_BATCH`: one statement far inside the statement timeout (measured
    locally).
  - `REAP_ITEMS_BUDGET_MS`, `ORPHAN_BUDGET_MS`: inside Cloud Scheduler's deadline.
  - `ORPHAN_PAGE_SIZE` (Cloud Storage's largest page), `ORPHAN_MAX_PAGES`: the bucket
    walked within a day. `ORPHAN_DELETE_CAP`: what a misjudging pass could remove.
    `ORPHAN_GRACE_MS`: a create or finalize still committing.
  - `USAGE_WRITE_TRIES`: a connection blip. `WAITING_LINE_SECONDS`: past the
    schedule's first two waits.
- `server/src/voice/transcribe.ts`: `WINDOW_CONCURRENCY` (memory and Vertex AI's
  request rate), `WINDOW_CALL_*` (estimated output speed), `UNREADABLE_TRIES` (an hour
  of broken replies), `SPLIT_FLOOR_MS` (a judgement).
- `server/src/voice/purge-client.ts`: `PURGE_BUDGET_MS` (the settle wait plus deletes),
  `PURGE_TIMEOUT_MS` (the budget, a last batch, the token and reply).
- `packages/voice/src/types.ts`: below.

## Checks

- `server/test/voice-api.test.ts` runs the API and worker on PGlite with stand-ins for
  Cloud Storage, Cloud Tasks and the models: upload to summary, sync and tombstones,
  rename, refused FLAC, `quota_paused`, refused credentials, account isolation, each
  secret's routes, the pre-erase fence, bounded bodies, create's refusals, per-call
  Gemini seconds, the reaper, and dual-track turns with bleed.
- `server/test/voice-deletion.test.ts` runs account deletion through the app and
  `milton-finish` with the worker's purge: both phases, re-calls, an outage that erases
  nothing and is logged until the next run finishes, and failing closed (no
  configuration, a failed abort, a forged purge).
- `server/test/voice-adapters.test.ts` drives the real Google adapters (Cloud Storage,
  Cloud Tasks, metadata tokens, the purge call, settings) against a stand-in `fetch`.
- `server/test/voice-mcp.test.ts` calls the transcript tools through MCP: paging,
  search, byte limits, the switch, the trial gate, usage rows, and `get_report`
  unchanged.
- The server rehearsal ([checks](checks.md#ci)) runs `voice-api-real-roles` (the API,
  worker and tools on the real logins, credentials refused both ways, disconnect,
  cross-account refusals) and `voice-deletion-purge` (deletion through both phases,
  with a stale stage refused and another account untouched). Two other deletion stages
  use a stand-in purge; `stripe-delete-retry-cleanup` first checks it fails closed
  without one.

## The voice package

`packages/voice` (`@milton/voice`) is source only, with no runtime dependencies. Its
tests use fictional people and fake fetches, so they make no network or paid call.

- **`types`**: the enums the 0019 checks allow and the limits, each beside its reason.
  - Quotas count recorded seconds, once per recording whatever its tracks
    (`voiceAllowance`): 5.0 hours per Stripe billing period on the paid plan, while
    `active` or within 3 days of the period's start when `past_due`; 1.0 hour for a
    trial's lifetime (`trialing`, or a trial row with no subscription yet); early
    access, read as [billing](billing.md) reads it, the paid hours per UTC month
    (`early:YYYY-MM`); a test account none unless `voice_test_enabled`; other statuses
    none.
  - Fair use: recordings of at most 4 hours (`MAX_RECORDING_MS`), tracks of at most
    `MAX_TRACK_BYTES`, windows of at most `GEMINI_CHUNK_MAX_MS` (sized by the reply's
    output, not the model's diarization limit), Gemini audio up to
    `fairUseGeminiSeconds` (three times the allowance: dual-track is sent twice, plus
    headroom for retries), and summaries capped at `SUMMARY_MAX_OUTPUT_TOKENS`.
- **`flac`**: checks an upload is FLAC as the Mac app records it (16 kHz, mono, 16-bit,
  with samples and a frame) and reads its duration from STREAMINFO, refusing by code
  (`not_flac`, `truncated`, `no_streaminfo`, `unsupported_format`, `no_samples`,
  `no_audio_frames`).
- **`flac-codec`**: decodes such a file to samples, checking every frame's CRCs and
  rate, refusing more than 4 hours before allocating and refusing (never cutting)
  frames or bytes past STREAMINFO. It writes a window as verbatim FLAC. Its test decodes
  an ffmpeg file to ffmpeg's samples.
- **`stt/provider`**: the `TranscriptionProvider` interface, which Gemini implements.
- **`stt/energy-gate`** (thresholds named at the top of the file):
  - Speech is `GATE_MIN_FRAMES` frames in a row above a threshold set for each minute
    of the track: `GATE_MARGIN_DB` over that minute's own noise floor, never over
    `GATE_MAX_DBFS` nor under `GATE_MIN_DBFS`. So speech at a low input volume is found,
    and steady noise is not speech. A track without speech is never sent.
  - Known limits of the gate: it hears level, not words, so typing or breathing well
    above a quiet room is sent. So is noise that comes and goes: a fan that starts
    mid-call passes for up to a minute, and one that cycles every minute, or stretches
    of digital silence between room noise, can pass for most of the track. Quiet speech
    close to the room's noise is still missed, as is a lone clipped word that never
    holds 300 ms. The noise floor and margin were measured on synthetic speech and
    noise, not on real calls.
  - Windows send at most `GEMINI_CHUNK_MAX_MS`, `WINDOW_OVERLAP_MS` shared with the
    one before. A window is cut at the last pause before the bound when no speech
    follows it there, else at the latest pause after half its audio, or at the bound.
    The cut falls `CUT_AFTER_SPEECH_MS` after the speech, so the shared audio holds it.
  - A pause of `SKIP_PAUSE_MS` or more is never sent at a window's edge; after a cut at
    one, the next window splices the shared audio to just before the next speech
    (`skip`). A window whose own time holds no speech is not sent.
  - Known limits of windows: a pause inside a window that is not cut there is still
    sent, and a speaker silent through the shared audio gets a new label after the cut.
  - Speaker labels are matched across windows by two or more shared words, then
    renamed `speaker_1`, `speaker_2`, … by first speech. An utterance crossing a cut is
    split at it by word start, so nothing is lost or doubled.
  - Turns: an utterance is split where the silence between two words reaches
    `TURN_PAUSE_MS`, or `TURN_MIN_GAP_MS` with a word on another track inside it, as a
    one-speaker track may return one run across the other party's turns. One without
    words is never split; nothing sent or counted changes.
  - Bleed is what the mic heard of the call's own sound, and the words alone decide it
    (`separateEcho`): `ECHO_MIN_WORDS` or more in a row, in one turn, that the system
    track has too, in the same order and at nearly the same time (`ECHO_LATE_MS`,
    `ECHO_EARLY_MS`; `ECHO_MEAN_EARLY_MS` on average, over the run and over each
    `ECHO_MIN_WORDS` in it). Between two matched words, one misheard word
    goes with them when its letters mostly agree (`ECHO_MIN_SIMILARITY`), as does a
    compound cut or joined ("top soil"). They are cut out of the turn and not stored;
    every other mic word is kept as the person's, as is an utterance without word times.
    Rows stored as bleed before are left out in SQL wherever segments are read (TODO.md
    #50).
  - Loudness decides nothing. A rule that called mic speech bleed while the system track
    sounded dropped everything a person on headphones said over a remote who never
    paused.
  - Known limits of bleed, measured on simulated calls and on eight model replies to
    synthetic speech, not on real calls:
    - Echo can be kept as the person's words: a remote phrase of one or two words
      ("yeah", "got it") always is, and so is garbled echo. In the replies, clear echo
      left 0 to 3 words of about 147, and faint echo under the person's voice 35 of 143.
    - Echo about as loud as the person, or louder, can keep the model from hearing them
      at all: their words are then not in the reply, and nothing here can restore them.
    - The person's words are dropped when three or more in a row are said in unison with
      the other party, or one is the word the other party says at that moment, beside an
      echo. So is a short answer over one echoed word it looks like ("no" over "so").
    - The person's own voice can come back on the system track (a colleague's laptop in
      the same room), and what comes back soon can pass for an echo. Of 674 own words on
      simulated speaker calls with 40 ms timing error, 1 was lost at 200 ms, 49 at
      100 ms (126 with times rounded to 100 ms, as replies have them), 360 at 60 ms and
      595 at 30 ms.
    - Everyone the mic hears is stored as the person: the model's speaker labels on the
      mic track are not used.
- **`stt/gemini-transcribe`**: `gemini-3.5-transcribe` on Vertex AI (`v1beta1`,
  `locations/global`), verbatim and diarized with word timestamps, from a `gs://` file.
  - Billed seconds come from the AUDIO tokens; one- and two-character fragments outside
    speech are dropped.
  - A blocked prompt or content refusal (`refusedFinish`) is `blocked`; `MAX_TOKENS` is
    `cut_off`; neither is retried. No candidate, another finish reason than `STOP`, no
    AUDIO token count, or an unreadable or misshapen body is `malformed_response`,
    retryable. A `STOP` with no parts is silence.
  - 408, 429 and 5xx are retryable (`httpMayPass`, shared with the summarizer). An
    error after a reply arrived says so (`replyArrived`), so the call is counted. Errors
    carry the HTTP status, never the reply's text.
  - Text and labels lose NUL characters and lone surrogates, which Postgres refuses.
- **`summarize/gemini-summarize`**: `gemini-4-hydrogen` on Vertex AI (`v1`,
  `locations/global`), low thinking, JSON out: title, one-line TL;DR, Markdown summary
  and remote speaker names, each kept only when its quoted evidence is in the non-bleed
  transcript. The transcript is fenced data the model is told not to follow; every field
  is checked against the 0019 bounds. A blocked or cut-off reply is refused; a
  malformed or empty one is retried.
  - The summary is stored as written, so search finds its words, and made inert where
    served to be rendered: the synced file and `GET /v1/recordings/{id}`
    (`inertMarkdown`); MCP serves it as text. Every unescaped `[`, `]` and `<` gets a
    backslash, and a word joiner (U+2060) goes inside each `://`, after a word-initial
    `www` and before each `@` (`unlinkable`). A backslash alone does not stop a bare
    URL, host or email: `satteri` 0.11.7, the GitHub-flavored renderer the site's Astro
    installs, links all three through a backslash and none through a joiner (checked
    2026-12-16).
- **`markdown`**: the synced file, `YYYY/MM/YYYY-MM-DD-HHmm-<id>.md` in the person's
  time zone (`<id>` the recording id's first 8 characters, so a retitle keeps the
  file): frontmatter, title, TL;DR, the inert summary, then one
  `[HH:MM:SS] **Name:** text` line per turn. Title, TL;DR, names and turns are escaped
  as plain text (`escapeInline`) with no bare link (`unlinkable`), as a model writes
  them and a caller can dictate an address. It also packs transcript and summary into
  the bounded `voice_chunks` rows.
