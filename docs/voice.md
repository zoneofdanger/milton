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

Milton Voice records a call on the Mac, transcribes it and summarizes it, and lets the
person's AIs search the transcripts. Written memos and `get_report` do not change: no
spoken words reach a report. This file describes what is built: the voice API
(`milton-voice`) and its worker (`milton-voice-worker`), both in `server/src/voice/`, the
`@milton/voice` package they share, and the three read-only transcript tools AIs call
through MCP ([mcp](mcp.md#the-transcript-tools)). The Mac app ([mac](mac.md)) is their
client. Both services serve in production; which revisions serve is in
[serving](deploy/serving.md).

## Tables

- Drizzle `0019` adds eleven tables, all empty until the voice service writes them,
  each with `user_id NOT NULL` and cascading from `users` directly or through composite
  `(user_id, …)` foreign keys ([database](database.md#what-the-schema-enforces)):
  - `voice_accounts`: one row per account using voice: the sync counter
    (`last_sync_seq`), default audio retention (`keep`, `30d` or `delete_after_stt`),
    an optional own speech-to-text provider and model, whether AIs may read transcripts
    (`mcp_transcripts_enabled`, on by default), `voice_test_enabled` (set only by the
    owner, for test accounts), `deleting`, which the purge sets first, and
    `writes_settle_at` (`0020`), until when a write begun before that marking may land.
  - `voice_byok_keys`: a person's own provider key, envelope-encrypted (wrapped data
    key, ciphertext, 12-byte nonce) per (account, provider, key version), with only its
    last characters in the clear. A new key is a new version; revoking sets
    `revoked_at`.
  - `voice_usage_periods` and `voice_usage_reservations`: recorded seconds per billing
    period, split by who transcribed them, and the seconds held against a period while
    a recording transcribes, settled on the provider's reported duration.
  - `voice_recordings`: one recording, its id chosen by the Mac app, with its capture
    mode (`dual_track` or `mic_only`), retention, status (`uploading`, `quota_paused`,
    `byok_key_error`, `transcribing`, `transcript_ready`, `summarizing`, `ready`,
    `summary_failed`, `failed`), stage version and lease, upload and track details,
    `sync_seq` (unique per account), a `deleted_at` tombstone, `finalized_at` (when
    finalize first accepted the audio: the `30d` clock, set once and never reset),
    `status_changed_at` (`0020`: when it entered its current status, the clock of the
    7-day failed and 60-day paused rules, moved only by a status change, so a rename, a
    lease or a re-finalize that keeps it paused leaves it; existing rows start at the
    migration) and `storage_cleared_at` (when every
    object and upload session was confirmed gone; a tombstone, or a live recording
    whose audio was claimed for deletion, without it still owes storage). Partial
    indexes serve the reaper's scans (pending clears, retention due, claimed audio,
    stale uploads), so none reads the whole table; `voice_recordings_active_stage`
    is unused since `0020`. `voice_recordings_pending` (`0020`, `(user_id, status)` over
    uploads and paused recordings) serves the counts create and finalize take under the
    account's lock, so neither reads the account's other recordings.
  - `voice_stt_jobs`: one speech-to-text job per recording track (`mic` or `system`).
  - `voice_people`, `voice_speakers`, `voice_segments`: named people, each recording's
    diarized speakers (`self`, `remote` or `unknown`; deleting a person clears only the
    speaker's `person_id`) and the verbatim transcript, one row per turn, with
    `bleed_suppressed` for mic speech the system track overlapped. `0020` indexes the
    segments' speaker foreign key (`voice_segments_speaker`), which `0019` left
    unindexed, so deleting a speaker no longer scans its recording's segments.
  - `voice_chunks`: bounded transcript and summary chunks (at most 8,000 characters)
    with speaker names, searched through a generated `simple` text-search vector. Since
    `0020` its GIN index is on `(user_id, tsv)` (`voice_chunks_user_tsv`, through the
    `btree_gin` extension), so a search reads only its own account's postings; `0019`'s
    `voice_chunks_tsv` on `tsv` alone, which read every account's, is dropped.
  - `voice_summaries`: a recording's summary, one row; publishing a new version
    deletes the older one in the same transaction. `version` rises with each publish
    and is served as the API's `summary.version`, the only part of the versioning the
    contract needs. Code reads the newest version and never names `is_current` (given
    a default by `0020`), `template_id` or the unique indexes on `version` and
    `is_current`; `0021` drops them.
  - `0020` adds to `voice_recordings` a stage's one retry schedule, `attempts` (failed
    tries without progress) and `next_attempt_at` (when its next try is due, served by
    `voice_recordings_due`), and the person's own counts, `person_retries` and
    `resummarize_requests`; `summarize_attempts` (`0019`) is unused.
  - `voice_reaper` (`0020`): one row (`singleton = 1`) holding where the orphan sweep
    stopped (`orphan_cursor`, an object name or NULL). It names no account and holds
    nothing a person wrote.
- `usage_calls` accepts `list_transcripts`, `search_transcripts` and `get_transcript`
  beside the existing tools.
- `store_config.voice_enabled` (default false) was the owner's activation switch, set
  when the voice services first served. Code no longer reads it: whether a deletion
  needs the voice purge is decided by the account's `voice_accounts` row
  ([deletion](#deletion)). Revisions before the voice hardening release still read it,
  so leave it set: with it they keep requiring the purge for every deletion.

## Who may touch them

- `milton_voice_runtime` is the login of the voice API and voice worker, created by
  owner file `018-voice-roles.sql`; its exact grants and the MCP's read-only,
  column-scoped ones are in [database](database.md#runtime-roles). It reads no memo
  and no app storage, no connection key (owner file `020` and native `013` revoke what
  `018` and `012` granted on them), and may run only the native `binding_status` check.
- MCP may read transcripts, people, speakers, summaries and chunks, and whether the
  account lets AIs read them; never a stored key, usage, a job or an operational column.
- The app reads only `voice_accounts.user_id` (which accounts touched voice, so deletion
  can fail closed) and records the purge in `milton_app.voice_purge`.
- The voice login reads, never writes, the deletion a purge names: `kind`, `user_id`
  and `progress` of `milton_app.lifecycle`, and the account and step times of
  `milton_app.voice_purge` (owner file 019).

## The voice API

`server/dist/voice-api.js` (`createVoiceApi`, `api.ts`) serves only the Mac app, on its
own origin (`VOICE_ORIGIN`) with a 60 s request timeout, above its login's 30 s
statement timeout (its pool sets the same 30 s).

- Every request body other than a GET's is read up to 64 KiB before authentication or
  any route: larger is 413 `request_too_large`, a body the client broke off is 400.
- It accepts only a Milton Voice token: a native access token whose audience is the
  voice resource (`VOICE_ORIGIN`, `https://voice.meetmilton.com`) and whose every scope
  is `offline_access` or `milton:voice`, its native binding read live for that resource
  as MCP reads its own, so disconnecting Milton Voice or a security change ends it at
  once. Auth issues one only to an app on the person's computer, after its own consent
  screen ([accounts](accounts.md#the-auth-service)). No AI's credential gets in: an MCP
  token, whatever its scope, and a connection key (`mk_…`) both answer 401
  `invalid_token`, as a missing or expired token does, with the message "Sign in to
  Milton Voice again." and
  `WWW-Authenticate: Bearer error="invalid_token", scope="milton:voice"` (a request
  with no `Authorization` header gets the bare `Bearer scope="milton:voice"` and
  `unauthorized` in the body). A voice
  token without `milton:voice` answers 403 `insufficient_scope`. Every route needs the
  same token; there is no read-only access. Errors are JSON: `{error, message, …}`.
- `POST /v1/recordings` takes the Mac app's recording id, capture mode, recording time,
  optional title, space and retention, and each track's size (and
  optional CRC32C), each at most about 484 MB (1.05 times 4 hours of 16 kHz 16-bit
  PCM). `dual_track` sends `mic` and `system`, `mic_only` sends `mic`. It answers 201
  with one Cloud Storage resumable upload URL per track (made outside any transaction)
  and the seconds left. The URL declares the track's size, but nothing relies on Cloud
  Storage holding it to that size: whoever holds the URL (the person's Mac app, or
  anyone it leaked to) may upload more under `staging/`. Such
  an upload is never kept: finalize refuses a size other than the declared one, and
  the bucket's one-day rule deletes it, so the exposure is a day of storage cost. A retry with the same id and the same capture mode and tracks
  gets the same URLs; one declaring anything else is 409 `recording_exists`. When two
  retries race, the first to record its sessions wins and the other's are ended, as are
  sessions made for a recording gone or moved on meanwhile. It refuses an account with
  no allowance (402 `subscription_required`, or 403 `voice_disabled` for a test account
  without voice) and one already holding 20 recordings waiting for uploads or 20 paused
  over quota, or a trial account 2 paused (`MAX_TRIAL_PAUSED_RECORDINGS`) (429
  `too_many_pending`), bounding the storage one account can claim: each paused
  recording keeps up to two 4-hour tracks (about 0.97 GB) for up to 60 days, so about
  19 GB for a paid or early-access account and about 1.9 GB for a trial, whose one
  hour leaves its paused calls waiting for a subscription. A recording paused when its
  transcription try finds the fair-use cap reached (below) is not held to this cap: it
  was already admitted against the allowance, and once a period reaches the cap finalize
  pauses instead of admitting (held to this cap), so what can pause that way is bounded
  by the seconds each period reserved before reaching it (for a trial, its one hour of
  audio, about 0.24 GB in two tracks), and refusing it would leave nothing to do with
  the audio but fail it.
- `POST /v1/recordings/{id}/finalize` first checks the recording is live and the
  account active and not being deleted, then that each upload is there, the declared
  size (and checksum), and that its first 64 KiB is 16 kHz mono 16-bit FLAC (`flac`),
  at most 4 hours long, and that the file is no larger than that much audio can be
  (`maxTrackBytes`: the 64 KiB holding its metadata plus 1.05 times 32,000 bytes a
  second of the header's duration); a refusal is 422 (`invalid_upload`, `invalid_flac` with the
  track and reason, `too_long`) and keeps the upload. The header read and the copy from
  `staging/` to `audio/` are pinned to the generation it checked, so a later upload
  through a leftover session is never what is kept. Then it reserves the longest
  track's seconds, sets `finalized_at` and queues transcription; over the allowance, or
  once the period's Gemini seconds reach the fair-use cap ([quota](#quota)), the audio
  waits in `quota_paused`, unless that would pass the account's paused cap above: then
  it answers 429 `too_many_pending` and changes nothing (the upload is reaped as stale
  a day later). If the finalize fails because the account or recording is gone or
  deleted, the copies are deleted; on a transient failure while still live, the copies
  stay so a concurrent finalize retry cannot lose its audio, and stale uploads and
  orphans are reaped. A repeat answers the status it has.
- `POST /v1/recordings/{id}/retry` (write, no body) is the person's Retry. A `failed`
  recording whose audio is still stored is admitted again as at finalize: its
  schedule starts afresh, it takes a new stage version and is queued (200
  `{"status":"transcribing"}`), or, as its failure gave its reserved seconds back and
  the quota is decided again, it waits in `quota_paused` (200
  `{"status":"quota_paused"}`, its paused time starting as it enters `quota_paused`;
  past the paused cap, 429
  `too_many_pending`, still failed). A recording in a stage (running, due, or waiting
  for its next scheduled try) answers 200 with its status and changes nothing: its
  schedule runs on its own, and the Mac app offers Retry only on a failed recording. A
  `quota_paused` one
  has its quota checked again, as a repeated finalize would. Other statuses answer 409
  `not_retryable`; audio no longer stored, or past the time it is kept for a Retry
  (failed under `delete_after_stt` 7 days ago, failed under `30d` 7 days ago and 30
  days past finalize, paused 60 days ago; the reaper may be deleting it), 409
  `audio_gone`. At most 3 retries take a
  recording out of `failed`, queued or paused alike (a fourth is 429 `retry_limit`):
  each may run a whole transcription again, up to 7 tries a stage. Rechecking a paused one counts none.
- `POST /v1/recordings/{id}/cancel` (before transcription) and `DELETE
/v1/recordings/{id}` tombstone the recording: its words, speakers, summaries and
  chunks go at once, and unused reserved seconds go back. Its storage is cleared at
  once (every session ended, every object under its prefixes deleted), but a stage
  that passed its lease check just before may still write a window, so the tombstone
  keeps its upload sessions and tracks until the reaper clears it again at least
  `RECORDING_SETTLE_SECONDS` after `deleted_at` ([deletion](#deletion)) and a
  full listing is empty; only then is `storage_cleared_at` set. If Cloud Storage fails,
  the removal still answers 200 and the reaper finishes the clear.
- `GET /v1/sync?after_seq=&limit=` (1 to 50, default 20, at most 8 MiB) answers changes
  in order: each recording as it is, with its Markdown once readable, or
  `{id, sync_seq, deleted: true}`, then `next_seq` and `has_more`. Every change a
  person or stage makes takes the account's next `sync_seq`. The readable recordings'
  speakers, segments and summaries are read 10 recordings at a time
  (`SYNC_CONTENT_BATCH`), three queries a batch, and rendering stops at the byte
  budget. A page's rows and their content are read in one read-only `REPEATABLE READ`
  transaction, so a recording deleted between the two reads is served whole and its
  tombstone comes on a later page, never `ready` with an empty transcript. A summarize stage moving a recording to `summarizing` takes a new `sync_seq` on purpose: the Mac app
  shows the status and files `summarizing` under processing. Whether AIs may read
  transcripts (`mcp_transcripts_enabled`) does not touch the API: AIs reach transcripts
  only through MCP's tools, which enforce it, and the Mac app keeps syncing.
- `GET /v1/recordings/{id}` gives the speakers, current summary and segments, leaving
  out mic echoes of the system track (stored with `bleed_suppressed`, which the summary
  reads; the response has no such field). The 4-hour cap bounds the rest.
  `PATCH /v1/recordings/{id}/speakers/{speaker}` names a speaker and rebuilds the
  recording's search chunks in the same transaction. `POST …/resummarize` queues a new
  summary (202) of a `ready` or `summary_failed` recording, at most 3 requests a
  recording (429 `summarize_limit`), counted (`resummarize_requests`) apart from the
  summary's automatic tries, so an outage never uses up the person's. Like create, it
  refuses an account with no allowance (402 `subscription_required`, 403
  `voice_disabled`), as a summary is a paid call.
- `GET` and `PATCH /v1/settings`: the account (`account_id`, the Milton user id, `m_`
  and a UUID), then default retention, whether AIs may read transcripts and the
  quota; like every route, 403 `account_unavailable` once the account is being deleted.
  Transcription always runs on Gemini: there is no own provider key, setting or route.

## The worker

`server/dist/voice-worker.js` (`createVoiceWorker`, `worker.ts`) is private: Cloud Run's
invoker check admits only the services that call it, and a secret compared in constant
time is its second check, one per caller. Stages and the reaper take only the worker
secret (`VOICE_WORKER_SECRET`): Cloud Tasks puts its own OIDC token in
`Authorization`, so tasks and the Cloud Scheduler reap job carry it in
`X-Voice-Worker-Secret`; during a rotation the worker also admits the secret before
it (`VOICE_WORKER_SECRET_PREVIOUS`, optional, never the purge secret;
[cloud](deploy/cloud.md#voice-services)), and never takes it as a bearer. The purge
takes only the purge secret (`VOICE_PURGE_SECRET`, 32 to 512 characters, never equal
to a worker secret; during a rotation also `VOICE_PURGE_SECRET_PREVIOUS`) as its
bearer, so neither caller can act as the other. Its request timeout is the longest a task delivery waits; each stage stops itself
`STAGE_TIMEOUT_MS` after taking its lease, and `STAGE_TAIL_MS` covers taking it, the
publish or release, and the cleanup after a publish (the summary's enqueue, every
storage delete under one `CLEANUP_STORAGE_MS` signal, the rest left to the reaper, and
forgetting deleted audio), held inside the request timeout by a test. The publish's and
the cleanup's shares are budgets, not bounds: each statement is bounded, a transaction
is not (`STAGE_TIMEOUT_MS`' comment gives each share). Its instances cover the queue's dispatches, one reap pass and one purge
call at once (`server/deploy/voice-runtime.json`, held there by a test). It runs one
request per instance with 4 GiB of
memory ([cloud](deploy/cloud.md#voice-services)): one 4-hour track's samples (about
460 MB) and its file (at most about 484 MB) while it decodes, then the samples and up to
four windows in flight (about 19 MB each); the process measured about 1.0 to 1.2 GB at
its peak ([below](#long-calls-measured-and-unmeasured)). A track with more than one
window is finished, a cut-off window's pieces included, before the next track is read,
so no track is read or decoded twice; its file is freed once decoded and its samples
once its windows end (detached, not left for the collector).

- `POST /internal/voice/tasks/transcribe` and `…/summarize` take
  `{user_id, recording_id, stage_version}` (task names `<recording>-<stage>-<version>`,
  so a repeat enqueue is a no-op: Cloud Tasks refuses a second task of one name, 409,
  while it holds the first and for about an hour after; the reaper's later rounds add
  `-r<round>`, below). Every try of a stage is recorded under a version of its own. A try leases the recording for `LEASE_SECONDS` under its version, only when no lease is
  recorded: the fence is the version, never a task's name, so of several deliveries
  for one version only the first runs, and a later one answers 200 `leased` or
  `stale`; a lease that expired is left for the reaper to count (`stalled`). A task
  for an older version, a deleted recording or a closing account answers 200 and does
  nothing, and a publish or release whose lease is no longer current is discarded (200
  `discarded`), so a late or duplicate delivery never overwrites newer work. A task body
  that does not parse answers 200 (it never would on a retry) and prints one fixed line,
  `{"severity":"ERROR","message":"voice_task_invalid","stage":…}`, never its payload.
- Transcribe fails at once as `no_audio` on a recording with no tracks recorded.
  Otherwise it works one track at a time:
  - **Reading.** Each track is checked to be the file finalize recorded (its size, else
    `truncated`, and its STREAMINFO duration) before it is decoded; the file goes once
    decoded and the samples once the track's windows end. A track without speech is
    skipped. A track of at most a window's length with no long pause at either end is
    sent whole (its `gs://` object); otherwise each window is written as verbatim FLAC
    under `stt-raw/`, named with the same hash of its bounds as its kept transcript (so a
    piece never shares its parent's name, and a late delete of one cannot remove
    another), and its copy deleted as the window ends (within `WINDOW_COPY_DELETE_MS`). A spliced window is sent as one file from 0, and its
    reply's times are mapped back to the track: a time on the splice that ends a range
    begun before it stays before the pause, one that starts a range after it, and a
    range of no length there (a word missing a timestamp) stays beside what came just
    before it, so nothing is stretched across the pause or heard twice.
  - **The pool.** Windows run `WINDOW_CONCURRENCY` at a time: a track with more than one
    window runs its own (with any track waiting with one window) before the next track
    is read; tracks of one window each run together. A window starts only if the time
    left could plausibly carry its call (`WINDOW_CALL_BASE_MS` plus
    `WINDOW_CALL_MS_PER_AUDIO_MINUTE`, an estimate given in their comment, not a
    measurement). When one window fails no new window starts, and those running finish
    and are kept; the pool aborts nothing. A long call takes several tries, each going
    on from what the last kept; none of the longest has been run.
  - **Out of time.** A window not started for lack of time, or calls stopped at the
    deadline (a track's read included), end the try as `deadline`, keeping what
    finished: one that kept a new window goes on at once (`continued`), using no slot
    and printing nothing; one that kept nothing uses a slot.
  - **Cut off and refused.** A reply cut off at the model's output limit (`cut_off`)
    would be cut off again, so its window is split into pieces of at most about half
    its audio, planned as a track's windows are (cut at pauses, sharing the stitching
    overlap) over the audio it sends after any skipped pause; a spliced window's shared
    audio and skip stay with its first piece, so no piece sends the pause, and a piece
    whose own time holds no speech is not sent. They are transcribed one after
    the other, kept under their part numbers and stitched; a piece cut off again is
    split the same way while it sends at least `SPLIT_FLOOR_MS` (a judgement given in
    its comment), and one shorter fails. A cut-off window or piece keeps a marker that
    sends a retry straight to its pieces, so no try pays for the same cut-off call
    twice; keeping one where none was is progress, as a kept transcript is. A reply the
    model refused (`blocked`) keeps a marker too, so a Retry within the bucket's one
    day fails it again without paying. A paid reply that could not be read
    (`malformed_response`) keeps a count of such replies for that window and audio. The
    try's next is due after `RETRY_SECONDS[count - 1]` (the highest count a window
    reached in it), whether or not it kept other windows, so the window's calls are
    spaced the same in a short call and a long one (0 s, 30 s, 2.5 min, 17.5 min, about
    77 min); the count is not progress, so the try uses a slot unless it kept new
    windows. The `UNREADABLE_TRIES`th fails the recording, not retried, so a window
    unreadable every time costs at most that many paid calls (and one more for each
    Retry while the count is kept). Known limit: one blocked window fails the whole
    recording; publishing around a gap is not built, as a transcript silently missing
    minutes is worse than a failure the person sees (no blocked reply has been seen).
  - **Kept windows.** Each window's transcript is kept as it returns, under `stt-raw/`
    as JSON named by a hash of the track's bytes, the provider and the window's bounds,
    so a later try or the person's Retry within the bucket's one day reads it instead
    of paying again, counting nothing; nothing else matches it. It is used only when its
    `v` is `KEPT_VERSION` (fields it does not know are ignored); one not found, damaged
    or of another version is paid for again, and that is not progress, so a form a
    revision cannot read costs one payment a try and ends with the schedule. Any other
    failure to read one ends the try as that error, so a passing storage error never
    pays twice. A failure to write or read one is logged by class and code
    (`voice_keep_window`, `voice_read_window`), never its contents. They go when the
    transcript is published, with the recording's or account's deletion or retention,
    by the orphan sweep, or by the bucket after a day.
  - **The lease.** Before every track read, window write and provider call it checks
    the lease still holds (recording live, account active and not deleting), else stops
    and answers `discarded`. Each `stt-raw/` write is given `STT_WRITE_TIMEOUT_MS` from
    before that check, so a deletion can wait out any write that passed it.
  - **Usage.** A call whose successful reply arrived counts its audio seconds as sent,
    whatever was wrong with the reply (cut off, blocked, unreadable, or stopped while its
    body was read), as the provider billed it; an error status counts nothing. The
    seconds are added to the reservation's period after the reply is kept (or its keep
    failed), so the usage write cannot push a keep past the deadline, and count even if
    the recording later goes. A usage write is tried `USAGE_WRITE_TRIES` times and never
    fails the window; its comment gives what one that still fails, or a lost reply,
    does to the count. The count is the fair-use cap's soft limit and a record of
    transcription's provider spend (summary calls write none); billing does not read
    it. Known gap, not measured: a call stopped before its reply arrived counts nothing,
    though Vertex AI may bill the audio it read; the start estimate keeps it rare.
  - **Publish.** Once every track's speakers are stitched it splits the utterances into
    turns, tags mic bleed on each (`stt/energy-gate`), orders them by start time, and
    publishes speakers, segments and chunks in one transaction. It settles the recorded
    seconds on what the provider counted of the audio each window owns (the overlap
    sent twice is counted once; the provider usage above counts everything sent), never
    more than reserved. With `delete_after_stt` the audio is then claimed, deleted with
    the windows, and recorded gone (`storage_cleared_at`) only once all deletes
    succeeded; otherwise the reaper finishes it.
- **One retry schedule.** Only errors that may pass later are retried: rate limits,
  a request timeout (408) and 5xx, a dropped, reset or refused connection to Vertex AI, Cloud Storage, Cloud
  Tasks or the metadata server (recorded as `network_error`), a deadline (`timeout`),
  a reply that could not be read or parsed, or that stopped for a reason other than the
  model's own refusal (`OTHER`, unspecified; `malformed_response`), and a publish the
  database could not take for now (unavailable or busy; `publish_failed`); a publish
  the database refused for its data (SQLSTATE class 22 or 23: a constraint or a data
  exception) would be again, so it fails at once, with the store's code where it has
  one (`unique_violation`, `check_violation`), else `publish_failed`. Only Vertex AI's content refusals are `blocked`, never retried:
  finish reasons `SAFETY`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `SPII`, `RECITATION` and
  `MODEL_ARMOR` (`refusedFinish`), or a prompt blocked outright.
  Each error class that may pass says so in its own typed `retryable`. The recording
  carries one counter for its current stage, `attempts`, and one due time,
  `next_attempt_at`; nothing else decides when a stage runs. A try that fails on an
  error that may pass and kept no new window (made no progress) uses the next slot of
  `RETRY_SECONDS` (together long enough for a blip, an outage or a spent daily quota
  to pass); one that kept new windows uses none, whatever error ended it. Its next try is recorded under a new
  stage version, due then, and enqueued with Cloud Tasks' `scheduleTime` at that
  moment. The recording keeps its status (`transcribing` or `summarizing`; no new
  status) and records the code. Once every slot is used it fails. A refused file, a
  blocked reply or another 4xx fails at once. The worker answers 200 for every
  outcome it recorded (done, retry, failed, discarded), so Cloud Tasks' own retries
  (5 attempts, 30 to 300 s) cover only a worker that did not answer. A try that enters a wait of `WAITING_LINE_SECONDS` or more prints
  `{"severity":"WARNING","message":"voice_stage_waiting","stage":…,"reason":…}` (2 in
  2 hours page, [alerts](deploy/alerts.md)). Any error other than the provider's or
  summarizer's own refusal or a refused file is logged by class and code
  (`unexpected_error`).
- Summarize sends the transcript without bleed (none left: `summary_failed`), and
  publishes the title (unless the person set one), the TL;DR, the Markdown summary as
  the current version, suggested speaker names, and chunks, on the same schedule; a
  transcript published starts the summary's schedule afresh. A stored summary is
  replaced only when a new one is published, so a re-summarize that fails for good
  ends the recording `ready` again, the stored summary still served, with the
  failure's code in `error_code`; `summary_failed` means no summary is stored.
- A stage that ends failed for good prints one line on stdout: an error that is never
  retried, or a retryable one once the schedule is used, fails on that delivery
  (through the release); a worker that died mid-try (its lease expired) uses a slot
  as `stalled` when the reaper finds it, so one that keeps dying (say on a file that
  runs it out of memory) fails as `stalled` once the schedule is used. The line is
  `{"severity":"ERROR","message":"voice_stage_failed","stage":"transcribe"|"summarize","reason":…}`,
  `reason` being the fixed code the recording stores: never an account, recording, text
  or provider message. A retry, a discard and a silent call (`no_speech`) print none. The
  log metric `milton-voice-stage-failed` pages on it ([alerts](deploy/alerts.md)).
- `POST /internal/voice/reap` (a Cloud Scheduler job sending `X-Voice-Worker-Secret`)
  does one bounded pass, each item on its own so one failure never ends it, and only
  for active accounts not being deleted (the purge owns those):
  - is the only backstop for a lost stage: it takes up to `REAP_BATCH` stages due more
    than `REAP_MARGIN_SECONDS` ago (longer than an enqueue right after its commit can
    take) with no live lease: those whose lease expired first, then
    those with none, each oldest due first (`next_attempt_at`, one query each, which
    `voice_recordings_due` serves), so a backlog of waiting stages longer than a batch
    never hides a worker that died; each is rechecked under the row lock. One whose lease
    expired (its worker died) uses a slot of the schedule (`stalled`): its next try is
    recorded under a new version and enqueued, or it fails once the schedule is used.
    One with no lease is enqueued again, its version and due time kept, under the name
    of its round (`REAP_ROUND_SECONDS`): in its first round past due the name is the stage's own task's, which Cloud Tasks refuses while that task
    still waits in the queue (nothing changes: the stage keeps its place, its version
    and its task) and accepts if the enqueue was lost; each later round is a name of its own (`-r1`, `-r2`, …), which gets past a name Cloud Tasks still holds for
    about an hour after it gave up on a task (5 deliveries the worker never answered,
    about 8 minutes of backoff). So, with the reaper every 5 minutes: a lost enqueue
    is enqueued again within the margin plus 5 minutes of its due time; a task Cloud
    Tasks gave up on is replaced within a round plus 5 minutes of giving up; a worker
    that died has its next try scheduled within its lease plus 5 minutes. A stage that only waits its turn behind a busy worker
    keeps its place and causes no new try; past its first round each round adds at most
    one task of the same version, which answers 200 after one transaction if the first
    has run (or runs the try and leaves the first to do nothing). A stage scheduled for
    later or running is left alone. A stage still overdue `OVERDUE_LINE_SECONDS` after it was
    due prints `{"severity":"WARNING","message":"voice_stage_overdue","stage":…}` on each
    pass, which pages ([alerts](deploy/alerts.md)): every task
    is held up (a paused queue, a worker that answers the reaper but cannot run a
    stage) or the queue is that far behind. A stage whose deliveries never take a
    lease uses no slot, so it is enqueued again every round without end and pages on
    every pass from its first hour; it ends only by a person's action (deleting the
    recording) or an operator's;
  - tombstones up to a batch of uploads left in `uploading` over 24 hours;
  - clears up to a batch of tombstones' storage (sessions ended, prefixes deleted, a listing
    empty) and sets `storage_cleared_at`, only for tombstones deleted at least
    `RECORDING_SETTLE_SECONDS` before, so nothing can be written after;
  - deletes the audio of up to a batch of recordings due under their retention, one query per
    rule: `delete_after_stt` ones readable (a transcribe could not clear them) or
    `failed` `FAILED_AUDIO_DAYS` ago (the person's window to Retry, which needs
    the audio; `status_changed_at` is when it failed), readable `30d` ones 30 days after
    `finalized_at` and `failed` ones once also `FAILED_AUDIO_DAYS` past failing (so one that waited
    paused past its 30 days and then failed still has its days to Retry), then ones
    paused over quota `PAUSED_AUDIO_DAYS` ago (`status_changed_at`; past the next
    monthly period with margin). Retry and finalize refuse one past its time (`audio_gone`). Each is first
    claimed in the database, under the account lock and only if still due: its
    `audio_tracks` are cleared (a paused one also ends `failed` with `quota_expired`,
    which a sync shows), so from then a Retry or finalize answers 409 `audio_gone`
    and nothing admits it while its objects go. Then its objects are deleted, and only
    then is `storage_cleared_at` set. A claim whose deletes failed keeps
    `storage_cleared_at` empty and is finished by a later pass
    (`voice_recordings_audio_claimed`);
  - walks the bucket's pages (`audio/`, `staging/` and `stt-raw/`, in name order) from
    where the last pass stopped (up to `ORPHAN_MAX_PAGES` pages, `ORPHAN_DELETE_CAP`
    deletes or `ORPHAN_BUDGET_MS` a pass) and deletes objects older than
    `ORPHAN_GRACE_MS` (a create or finalize may still be committing) whose recording is
    not live on an active account, `DELETE_CONCURRENCY` at a time; an object under any other top-level prefix (`VOICE_PREFIXES`
    names the three) is never a candidate, whatever its name. The time bounds every list and delete call and is checked
    before each delete starts; a page that comes back empty does not count toward the
    pages, so only the time bounds a run of them.
    The last object name it examined is kept in `voice_reaper.orphan_cursor`, saved even
    when the pass threw, and the next pass lists from it. It stops before the first
    orphan not deleted for want of time or the cap, and passes over one whose delete
    failed (the pass answers 503 and the next walk finds it again). Only a walk that
    reaches the end clears it, so the next starts at the top; a pass that ran out of
    time before moving on keeps its place. `ORPHAN_PAGE_SIZE`'s comment gives how large a bucket one day of passes walks.
  - every step before the orphan sweep shares one deadline
    (`REAP_ITEMS_BUDGET_MS`): its storage and task calls are bounded by it and no
    item starts after it, the rest left for the next pass, so the pass ends inside
    Cloud Scheduler's attempt deadline (the constant's comment gives the sum);
  - if any step or item threw (a lost enqueue, a storage or database error) or was
    left for want of time, finishes the rest but answers 503 with its counts, so a reap that keeps failing stops the
    200s that page when missing ([alerts](deploy/alerts.md)). Cloud Scheduler does not
    retry a failed run (its retry count is 0, seen 2026-12-16); the next comes 5
    minutes later. A second pass would be harmless: each item commits on its own, and a
    requeue rechecks its row under the row lock.
- `POST /internal/voice/purge-user` `{operation_id, user_id, phase}`: deletion's
  storage purge, below.
- Not built yet: any provider other than Gemini.

## Quota

The allowance is `voiceAllowance` (below), read with `store_config` and the account's
trial row in the same transaction that locks the account. Finalize reserves a
recording's seconds against the period, keyed by recording so a retry reserves once;
transcription settles them on what the provider counted, and deleting an unsettled
recording returns them. Over the allowance a recording waits in `quota_paused` with
its audio kept for up to 60 days, until the person's Retry or a repeated finalize
finds room; then the reaper deletes the audio and fails it (`quota_expired`). Gemini
seconds count per provider call (a window re-used from an earlier try counts none). At
three times the period's allowance (`fairUseGeminiSeconds`; a period of dual-track
calls legitimately costs twice, so the third share is headroom for retries), or with no
allowance at all, no transcription starts: finalize and the person's Retry leave the
recording in `quota_paused`, and every transcription try checks again before it
spends, against the period its seconds are charged to (its reservation's, which can be
an earlier period than the current one), so a queued try, a Cloud Tasks retry or a scheduled try that finds the cap reached
moves the recording to `quota_paused` too (its reserved seconds back, its 60 days from
then), for the person's Retry or a repeated finalize to admit again. Retries never
spend without bound.

## Deletion

- Account erasure removes every voice row through the cascades
  ([deletion](deletion.md#account-deletion)); the deletion inventory classifies each
  voice column.
- The purge is required for a deletion when the account has a `voice_accounts` row or
  the deletion already began a purge. Every voice write follows a transaction that made
  that row (each voice request takes the account's `users` row lock and inserts it first;
  an upload session is made only after the recording's create commits), so an account
  without one holds no voice storage, and its deletion makes no purge call, configured
  or not. A required purge without its configuration (`VOICE_WORKER_URL` and
  `VOICE_PURGE_SECRET` on the app and admission services, all or nothing) fails the
  deletion closed: nothing is erased and the operation is never marked complete. The
  erase rechecks this inside its transaction after locking the account's `users` row,
  which a voice request's lock conflicts with, so a row committed after the first check
  stops the erase until the pre-erase is on record, and a request still waiting for the
  lock finds no account once the erase commits. Each call names the deletion
  (`operation_id`), and the worker answers 403 and touches nothing unless the database
  shows that deletion of that account at the phase's step (pre-erase: Stripe ended, or
  writing erased with no pre-erase on record; post-erase: writing erased). Account
  deletion calls the worker in two phases, each called until it finishes (up to
  `PURGE_CALLS_PER_PHASE` calls a phase in one attempt) and then recorded once:
  - pre-erase, after Stripe and before the account's rows are erased: the account is
    marked `deleting` and, at that first marking only, the stage version of every
    recording leased or in a stage moves on, so no request writes and no stage
    publishes from then on (and no try takes a lease, so later calls fence nothing); every open
    upload session is ended through the same bounded pool as deletes
    (`DELETE_CONCURRENCY`), and each recording's sessions are forgotten as soon as all
    of its own are ended (a failed abort fails the call, the rest kept for its retry),
    so a retry does not start over. No abort starts in the last `UPLOAD_CLEAR_MS` of the
    call's budget, and forgetting the ended sessions has that long of its own, so aborts
    that landed are recorded even when the budget ran out around them; as that bound is
    its own, its failure (its own timeout included) is a fault, answered 5xx. The marking also records whether a write could
    still be in flight: a stage holding a lease, an upload not yet finalized, an upload
    session a removed recording still holds (the reaper ends it later, so its bytes may
    still be landing however long ago it was removed), or a recording changed within
    `ACCOUNT_SETTLE_SECONDS`. If so, the account's `voice_accounts.writes_settle_at` is
    set that far ahead (`ACCOUNT_SETTLE_SECONDS` bounds the longest write that passed
    its check before the marking: a stage's `stt-raw/` write, `STT_WRITE_TIMEOUT_MS`, or
    a finalize request's copies into `audio/`, bounded by the voice API's request
    timeout, `API_REQUEST_TIMEOUT_MS`, plus a margin for Cloud Storage to finish a
    request already sent; chosen, not measured), and until then the call answers 200
    `{"finished":false}` there, sweeping and deleting nothing, since a later write
    would need another sweep anyway. With nothing in flight it is the marking itself.
    Once settled, its `staging/`, `audio/` and `stt-raw/` objects are deleted
    (`DELETE_CONCURRENCY` at once, up to `DELETE_PREFIX_LIMIT` a prefix a call; the first
    failed delete fails the call), then its recordings in batches of `PURGE_ROW_BATCH`,
    each statement taking their transcripts, speakers, summaries, chunks and
    reservations with them through the foreign keys' indexes, so the erase's one
    cascade from `users` (the app login's statement timeout) has little left on a
    large account. The erase refuses to run until the pre-erase is on record.
  - post-erase, once the rows are gone: nothing can still land, so it makes one
    sweep of those prefixes at once and answers what remains (`{"remaining":n}`, or
    `{"finished":false}` when objects remain and it deleted none); the deletion goes on
    only when nothing does. So once an account's deletion completes no object of it
    exists or can appear; a recording's deletion is confirmed the same way, from a
    clear begun at least `RECORDING_SETTLE_SECONDS` after `deleted_at` (it bounds the
    deletion's own transaction, a dozen statements each ended by the voice login's
    statement timeout, then the write's `STT_WRITE_TIMEOUT_MS` and the margin to land).
  - No call sleeps. Everything one call does, its storage calls and database
    statements, ends within `PURGE_BUDGET_MS` (forgetting ended upload sessions within
    `UPLOAD_CLEAR_MS` after it): before each statement its timeout is set
    to what is left of the budget, and none starts once it is spent, so a transaction's
    statements together never outrun it (`transaction_timeout` would end the
    connection, not the statement); its COMMIT runs under the login's own timeout, set
    back after the last statement, so a commit is never cancelled at the few
    milliseconds that statement had (why, beside `bounded`). After its first statement, no database step (the
    marking, a batch of recordings) starts with less than `PURGE_STEP_MIN_MS` left, as
    one bounded by a few milliseconds would only be cancelled and rolled back (the
    margin's reason is beside it). One that runs out answers `{"finished":false}`, keeping what it
    did, and is retried. Running out means the budget is spent, and the call stopped by
    it: between steps (or under that margin before one), a storage call (`TimeoutError` or `AbortError`), or a statement
    the database cancelled (SQLSTATE 57014, which the store marks: `statementCancelled`);
    each prints one WARNING line, `voice_purge_out_of_time` with the phase only, never
    the account or operation. Any other error answers 5xx even with the budget nearly
    spent, and so does a timeout or cancel with budget left (a metadata token's own 5 s,
    a statement cancelled for another reason), so a fault is never read as time. The
    orphan sweep reads its own budget the same way. A statement cancelled at the
    budget it was bounded by prints no store `unexpected_error` line (the store is told
    its deadline for the whole transaction, each `set_config`, the reset and a ROLLBACK
    included: `withStatementDeadline`), so a purge out of time opens no release
    gate; one cancelled with budget left prints it, code 57014, as any database error
    does. The app waits at most `PURGE_TIMEOUT_MS` for an answer, so a
    person's request (milton-app's request timeout) holds both calls, and advancing an
    operation starts no purge call that could end after its caller's deadline:
    `APP_ADVANCE_MS` from when a person's request begins to find or start the operation, `RUN_DEADLINE_MS` into a `milton-finish`
    run (under its `TASK_TIMEOUT_MS`), which starts no operation after `BUDGET_MS`
    (room for one operation: Stripe's calls, two purge calls and the erase's `ERASE_MS`). A call of either
    phase that ran out of its budget after deleting something (objects or rows) answers
    `{"finished":false,"more":true}` (objects left after it deleted some, `{"remaining":n}`,
    is read the same way), and its caller calls again at once while its deadline leaves room for another
    call, up to `PURGE_CALLS_PER_PHASE` calls a phase in one advance, so a large account finishes
    in one `milton-finish` run or a few rather than one slice per run. One that ran out
    having deleted nothing (a storage call that hung, a database too slow), or left
    objects it could not delete, answers `{"finished":false}` alone, as waiting for writes to settle does; that, or a 429,
    ends the attempt, as another call at once could only wait or hang again. A deletion
    stopped this way is not finished and its next attempt goes on.
  - Not finished is expected, not a fault: the worker answers it 200 (a 5xx from the
    purge route means something is wrong), and Cloud Run's 429, no worker instance free,
    is read the same way, as the worker did nothing; the app and `milton-finish` leave the
    deletion incomplete but not failed, logging nothing: the person gets the "Finish
    account deletion" page with 202, and the job counts it neither finished nor failed.
    One that stays unfinished pages through `lifecycle_stalled` once it is 24 hours old
    ([deletion](deletion.md#finishing-what-stalled)).
  - The last backstop is the orphan sweep: an object of a deleted account that still
    appeared (a Cloud Storage request that outlived its bound) is found within a day by
    the reaper's walk of the bucket and deleted.
- `milton_app.voice_purge` (owner file `019-voice-purge.up.sql`) keeps, per deletion
  operation, the account id and when the pre-erase and the post-erase sweep finished,
  so a retry (the person's or `milton-finish`'s) resumes where it stopped. It cascades
  from the lifecycle operation, not from `users`, so the sweep can still find the
  account's storage after its rows are gone. The lifecycle's five progress states do
  not change. A purge that fails leaves the operation incomplete and retryable.
- For a `run.app` worker the purge call carries a Google ID token in
  `X-Serverless-Authorization` for Cloud Run's invoker check.

## Long calls: measured and unmeasured

Every transcription try reads, checks and decodes both tracks before it knows which
windows are already kept. Measured on 2026-12-16 on an Apple M3 Pro (36 GB, macOS),
Bun 1.4.4, with a throwaway script (not in the repository) on two synthetic 4-hour
16 kHz mono tracks of speech-like noise bursts and pauses (about 800 speech regions
and 10 windows a track at the 25-minute bound then), read from local disk:

| Track files                                        | Read, size and STREAMINFO check, SHA-256 | `decodeFlac`     | Bleed tags, gate, `planWindows` | Both tracks | Peak resident memory |
| -------------------------------------------------- | ---------------------------------------- | ---------------- | ------------------------------- | ----------- | -------------------- |
| Compressed (ffmpeg FLAC, level 5: 291 and 304 MB)  | 0.1 s a track                            | 7.2 s and 11.5 s | 0.3 s and 0.2 s                 | 19.5 s      | 2.34 GB              |
| Verbatim, the largest a track can be (461 MB each) | 0.2 s a track                            | 4.0 s and 5.6 s  | 0.3 s and 0.2 s                 | 10.5 s      | 2.77 GB              |

So decode and planning take about 10 to 20 s of a 690 s try, under the 60 s at which
keeping each track's plan under `stt-raw/` (to skip decoding a track whose windows are
all kept) would have been worth building; it is not built.

Memory was measured on 2026-12-16 by a second throwaway script driving
`transcribeRecording` itself over the same two tracks, with a stand-in Cloud Storage
reading local disk and a stand-in provider answering each window after 1 ms per second
of its audio, the third system window cut off once and split. It ran in the production
runtime image (Node 26.13, linux/amd64 under emulation on that laptop, in a container
of 4 GB and 2 CPUs), as Cloud Run runs Linux; the peak is the process's maximum
resident memory. The first four columns planned 25-minute windows (12 and 10 a track,
22 calls), the last the 10-minute windows of `GEMINI_CHUNK_MAX_MS` (27 and 25, 52 calls):

| Track files | Both tracks read, then one pool, each subframe a new array (before) | The same, decode reusing its buffers | Track by track, left to the collector | Track by track, freed | Track by track, freed, 10-minute windows (now) |
| ----------- | ------------------------------------------------------------------- | ------------------------------------ | ------------------------------------- | --------------------- | ---------------------------------------------- |
| Compressed  | 1.45 GB                                                             | 1.42 GB                              | 1.44 GB                               | 0.87 GB               | 1.00 GB                                        |
| Verbatim    | 1.65 GB                                                             | 1.58 GB                              | 1.59 GB                               | 1.02 GB               | 1.16 GB                                        |

Now one track's file and samples are the largest thing live, and each is freed when done
rather than left for the collector: left to it, a finished track's 460 MB of samples
were still held as the next track was read. The peak falls while the second track
decodes, its file and samples beside about 240 MB of what the first track's windows left
for the collector (more windows leave more, hence the last column). On macOS the allocator keeps freed pages,
so the same run shows 1.5 to 1.8 GB there (and the first table's 2.3 to 2.8 GB, measured
on Bun before tracks were read one at a time). The order cost no wall time to measure: 95.8 s against
95.5 s (compressed) and 48.2 s against 46.9 s (verbatim), decode dominating under
emulation. By arithmetic it costs at most one partly filled round of provider calls for
each track of more than one window, and a cut-off window's pieces run without the other
track's windows beside them.

Unmeasured: the same steps on Cloud Run's 2 vCPU (expect slower than this laptop, by
an unknown factor), reading the tracks from Cloud Storage instead of local disk,
Core Audio's own FLAC (the measurement used ffmpeg's encoder), the provider's time per
10-minute window, and the model's output limit (its documentation, read on 2026-12-16,
gives none for `gemini-3.5-transcribe`, so no `maxOutputTokens` is set; whether a dense
window's transcript fits it is unknown) (a reply cut short is split and retried, [the
worker](#the-worker)), and the summarizer's: a summary cut off at it fails
(`cut_off`) and is not retried shorter. For the summarizer, Gemini's documentation
(ai.google.dev, read 2026-12-16; no Vertex AI page for the model was found) says thinking
tokens count against `maxOutputTokens`, and gives output limits only for
`gemini-4-argon` (32,768 a non-streaming request on one page, 65,536 on another), none
for `gemini-4-hydrogen`; so `SUMMARY_MAX_OUTPUT_TOKENS` stays 8,192, and the prompt asks
for a summary of at most `SUMMARY_MAX_WORDS` (600) words however long the call, leaving
most of the cap to the model's low thinking (the arithmetic is beside the constant).
Whether real summaries of long calls now fit has not been observed: no paid call was
made.

## Decided: kept as built

Raised in review and kept on purpose (2026-12-16); raise one again only with a new
reason.

- The worker and purge secrets stay two, each with its `_PREVIOUS`: a worker secret
  (Cloud Tasks, the reap job) never opens the purge, and a rotation refuses no call.
- `voice_reaper` and its `orphan_cursor` stay: each pass resumes the bucket walk where
  the last stopped, so the whole bucket is walked within a day.
- The surrogate `id` columns on `voice_segments`, `voice_chunks` and `voice_summaries`
  stay until there is a reason to rewrite those tables.
- `voice_summaries.version` stays while the API serves it as `summary.version`.
- `voice_usage_reservations` stays its own table: a reservation is made at admission,
  settled at publish or failure and moved to the current period by a Retry, apart from
  the recording's row.
- The purge runs inside the person's deletion request, with its budget, margins and
  call cap, and keeps its three answer shapes (`{"remaining":n}`, `{"finished":false}`,
  `{"finished":false,"more":true}`) and its callers' `PURGE_CALLS_PER_PHASE` cap until
  the voice hardening release has passed; then one shape, `{finished, more}`, no call
  cap, and, if it still earns it, purging only from `milton-finish`.
- `milton-voice-worker` scales from zero, so a purge call that waits on a cold start can
  time out at its client; the deletion's next attempt finishes it.
- The reaper takes the account's and the row's locks to recheck a stage that is only
  waiting its turn, which it then leaves alone (at most `REAP_BATCH` a pass); no
  contention has been measured.
- A summary cut off at the summarizer's output limit fails and is not retried shorter:
  the limit is unmeasured ([above](#long-calls-measured-and-unmeasured)).
- Every try reads and decodes every track, including tracks whose windows are all
  kept: proportionate today ([above](#long-calls-measured-and-unmeasured)).
- `list_transcripts` reads an account's recordings through `voice_recordings_by_user`
  (`user_id`, `recorded_at`), stepping past tombstones, and breaks ties on `recorded_at`
  by id. No partial index for live recordings is added until such a scan is measured
  slow, as each index is a cost on every write. The four partial indexes `0020` adds
  for the reaper (`voice_recordings_due`, `_paused`, `_delete_after_stt`,
  `_audio_claimed`) were added before any scan was measured, and stay: each reaper scan
  runs every 5 minutes across every account, and without its index would read the
  whole table, which grows with every account's history; `list_transcripts` reads one
  account's rows, already narrowed by its index.
- `search_transcripts` matches an account's chunks through the per-account search
  index and then orders the matches by recording date, so a common word in an account
  with about a thousand recordings reads every matching chunk before its limit. No
  date is copied onto `voice_chunks` until a search is measured slow; today's accounts
  hold a few dozen recordings.
- A try stops starting windows once too little time is left for a provider call, even
  when the remaining windows were kept by an earlier try and need none; the next try
  reads them. Letting kept windows through would need the pool to tell a deadline from
  a failure.
- `voice_summaries.structured_json` keeps the reply's `title` and `speaker_suggestions`
  beside `tldr`, though only `tldr` is read from it.
- `store_config.voice_enabled` is unread and stays until a later dropping migration,
  once the app's rollback floor has passed this release.

## Checks

- `server/test/voice-api.test.ts` runs the API and worker on PGlite through stand-ins for
  Cloud Storage, Cloud Tasks and the models (`voice-fixtures.ts`, FLAC made with
  `encodeFlacVerbatim`): upload to summary, sync and its tombstone, a rename that
  reindexes, a corrupt FLAC and a file too large for its header's duration refused
  (422) with its upload kept, `quota_paused`, connection keys, MCP tokens and voice tokens holding an AI's scope
  refused (401), the AI switch leaving the app's reads alone, two accounts kept apart, each secret opening
  only its own routes, the pre-erase fence and its operation check, bodies bounded before
  sign-in, create's refusals (no allowance, too many waiting, a changed retry), Gemini
  seconds counted per call and a deletion stopping the next, a mismatched track failing
  at once, a reaper pass (a removal whose storage failed, a stale upload, `30d`
  audio and an orphan cleared; paused audio kept), and a dual-track call returned as
  one part per track stored as alternating turns, with an echo on the mic tagged as
  bleed on its own.
- `server/test/voice-deletion.test.ts` runs account deletion through the app with the
  worker behind its purge: pre-erase while the account exists, post-erase after, both on
  record, a purge outage that erases nothing until a retry finishes, and deletion failing
  closed without the purge configured, on a failed upload abort, or for a forged purge.
- `server/test/voice-adapters.test.ts` drives the real Google adapters against a
  stand-in `fetch`: Cloud Storage (head, a pinned range, a two-call rewrite, an upload
  session refused outside Cloud Storage, errors carrying only a status, and a prefix
  clear deleting 16 at once that fails on any refused delete), the Cloud Tasks task
  (name, secret header, OIDC audience, 409 as already queued), the metadata access
  and ID tokens (cached until 5 minutes before expiry, bad answers refused), the
  purge call (its secret and a `run.app` worker's ID token; any failure one retryable
  refusal), and both services' settings refusing startup when malformed.
- `server/test/voice-mcp.test.ts` calls the transcript tools through the MCP server: the
  tool lists, paging by cursor, search by speaker, pages under their byte limits that
  move past an oversized line, a first page whose summary leaves no room for a segment,
  escaped line separators, the framing, the switch, the trial gate, usage rows (none for
  a bad cursor or an unknown recording), and `get_report` unchanged.
- Two PostgreSQL 18 stages in the server rehearsal ([checks](checks.md#ci)), on the real
  logins: `voice-api-real-roles` (a Mac-shaped voice sign-in through native, upload to
  summary with its token on `milton_voice_runtime`, MCP tokens and connection keys
  refused at the voice API and the voice token refused at MCP, the transcript tools on
  `milton_mcp_runtime`, a second account with its own voice sign-in seeing nothing,
  disconnecting Milton Voice on Connected AIs ending its token, composite
  keys refusing cross-account rows even for the owner, and each login refused what its
  grants leave out) and `voice-deletion-purge` (a deletion stopped by a purge outage
  erases nothing; then pre-erase, a stage leased before it refused its publish, the erase,
  post-erase, and another account's rows, audio and upload untouched). Two deletion
  stages elsewhere in the rehearsal delete accounts holding voice rows, so they run a
  stand-in purge; `stripe-delete-retry-cleanup` first checks the deletion fails closed
  without it.

## The voice package

`packages/voice` (`@milton/voice`) is source only, with no runtime dependencies; the
voice API and worker import it. Its tests (`voice.test.ts`) use fictional people and fake
fetches, so they make no network or paid call.

- `types`: the enums the 0019 checks allow, and the limits, each beside its reason:
  - Quotas count recorded seconds, once per recording whatever its tracks: 5.0 hours
    (18,000 s) per Stripe billing period on the paid plan, while `active` or within
    3 days of the period's start when `past_due`; 1.0 hour (3,600 s) for a trial's
    lifetime (`trialing`, card on file or not, or a trial row with no subscription
    yet: the paid hours start only when Stripe reports `active`); none for a test
    account unless the owner sets `voice_test_enabled`. Early access, read as
    [billing](billing.md) reads it (trials off, or no trial row and no subscription),
    gets the paid hours per UTC month (period `early:YYYY-MM`). Ended or unknown
    statuses get none (`voiceAllowance`).
  - Fair use: recordings of at most 4 hours; transcription windows of at most 10 minutes
    (`GEMINI_CHUNK_MAX_MS`: the model diarizes at most 30, but a 25-minute reply of fast
    speech is 56k to 70k output tokens, which a try could start only early and a cut-off
    one is paid twice; at about 3 percent more audio sent, as each window resends 30 s
    of the one before); tracks of at most about 484 MB; Gemini
    audio up to three times a period's quota (`fairUseGeminiSeconds`): a dual-track
    recording is transcribed twice, and the third share is headroom for retries;
    summaries of at most 8,192 output tokens, thinking included, asked to keep their
    Markdown to 600 words.
- `flac`: checks an upload is FLAC as the Mac app records it (16 kHz, mono, 16-bit,
  at least one sample, a frame after the metadata) and reads its exact duration from
  STREAMINFO; anything else is refused by code (`not_flac`, `truncated`,
  `no_streaminfo`, `unsupported_format`, `no_samples`, `no_audio_frames`).
- `flac-codec`: decodes such a file to its 16-bit samples (constant, verbatim, fixed
  and LPC subframes, every frame's CRC-8 and CRC-16 checked, every frame at 16 kHz;
  more than 4 hours of samples is refused before any buffer is allocated, and a frame
  past STREAMINFO's count or bytes after the last frame are refused, never cut),
  for the worker's energy gate, windows and bleed tagging, and writes a window of a long
  track as an uncompressed (verbatim) FLAC for the provider, into a buffer sized exactly
  so it is never copied (a 10-minute window is about 19 MB). Its test decodes a file
  another encoder (ffmpeg) made, to the samples that encoder decodes.
- `stt/provider`: the `TranscriptionProvider` interface (one track in, timed diarized
  utterances and billed audio seconds out), which Gemini, the only provider, implements.
- `stt/energy-gate`, on 16-bit PCM:
  - Speech is 300 ms or more of 30 ms frames above −40 dBFS; a track without it is
    never sent to a provider.
  - Tracks are planned as windows that send at most 10 minutes, 30 seconds of overlap
    included. A window is cut at the last pause before that bound when no speech
    follows it before the bound (wherever in the window it falls), else at the latest
    pause after half its own audio, or at the bound when speech never pauses. A cut
    falls 1 second after the speech before the pause (`CUT_AFTER_SPEECH_MS`, or the
    pause's middle when sooner), so the next window's 30 seconds of shared audio hold
    that speech. A pause of 30 seconds or more (`SKIP_PAUSE_MS`) is never sent at a
    window's edge: the first window starts a second before the first speech, the last
    ends a second after the last, and after a cut at such a pause the next window
    sends the 30 seconds before the cut spliced to the audio from a second before the
    next speech (`skip`), so a pause longer than a window is never sent at all. Each
    window owns the time from its start's cut to its end; one whose own time holds no
    speech is not sent. Known limits: a pause inside a window that is not cut there is
    still sent, and a speaker who said nothing in the 30 seconds before a cut gets a
    new label after it, as no shared word matches them.
  - Speaker labels, which restart in each window, are matched one to one across
    windows by the words both windows heard (two or more agreeing), then renamed
    `speaker_1`, `speaker_2` and so on in order of first speech. An utterance that
    crosses a cut is split at it by word start (without words, it goes whole to the
    side holding its midpoint), so no speech is lost or doubled.
  - Turns: a provider may return one utterance per speaker run, and a one-speaker
    track is one run across the other party's turns, so after stitching every
    utterance is split between two consecutive words when the silence between them
    (from one word's end to the next's start) is at least 2 s (`TURN_PAUSE_MS`), or at
    least 300 ms (`TURN_MIN_GAP_MS`) and a word on another track of the recording
    starts inside it. A piece keeps its speaker, takes its text from its words (joined
    with spaces, as a cut does) and its times from its first and last word; an
    utterance not split is kept as it was, and one without words is never split. No
    word is lost, doubled or reordered. Splitting changes nothing sent to the provider
    and no billed or counted seconds.
  - Mic speech is bleed when at least half of a turn falls in 20 ms frames where the
    system track is above −50 dBFS, or within 200 ms after; bleed stays in the
    transcript rows but out of the Markdown, the chunks and the summary.
- `stt/gemini-transcribe`: the default provider, `gemini-3.5-transcribe` through
  Vertex AI's `v1beta1` API in `locations/global`, asking for verbatim, diarized text
  with word timestamps from a `gs://` file (the only source it takes). Times are shifted to the
  whole track; one- and two-character fragments outside detected speech are dropped;
  billed seconds come from the AUDIO tokens (25 a second). A blocked prompt or a reply
  cut short (`MAX_TOKENS`) or ending other than `STOP` is refused; one with no
  candidate, no finish reason or no AUDIO token count, a body that could not be read
  or parsed, or one of the wrong shape is malformed and retryable; a `STOP` with no
  parts is silence. A word missing a timestamp takes its other end, or the end of the
  word before it, so it keeps its place without adding or removing a pause. 408, 429
  and 5xx errors are marked retryable (`httpMayPass`; the summarizer's too), and their
  body is cancelled unread. A deadline or
  abort while the body streams keeps the name `TimeoutError` or `AbortError`
  (`ReplyAbortedError`). Every error after a successful reply arrived says so
  (`replied`, `replyArrived`), so the caller counts the billed call. Text and speaker
  labels lose NUL characters and lone surrogates, which Postgres would refuse. Errors carry the HTTP
  status, never the reply's text.
- `summarize/gemini-summarize`: `gemini-4-hydrogen` through Vertex AI's `v1` API in
  `locations/global`, with low thinking and JSON output: a title, a one-line TL;DR, a
  Markdown summary and suggested names for remote speakers, each kept only when its
  quoted evidence appears in the non-bleed transcript (ignoring case, spacing and curly
  quotes). The transcript is sent as fenced data the model is told not to follow, and
  every field is checked against the 0019 bounds and cleared of NUL and lone surrogates
  before it is kept. The Markdown summary is kept as written, so search finds its words
  (an email, an address), and made inert wherever it is served to be rendered: the
  synced file and `GET /v1/recordings/{id}` (`inertMarkdown`; an AI reading it through
  MCP gets it as text, as it gets the transcript):
  headings, lists, emphasis and code stay, but every `[`, `]` and `<` not already
  escaped gets a backslash, and a word joiner (U+2060, invisible) goes inside each
  `://`, between a word-initial `www` and its `.` and before each `@` (`unlinkable`), so
  speech can make no link, image, autolink or raw HTML in a file another app opens. A
  backslash alone does not stop a bare URL, `www.` host or email: renderers that find
  them after parsing (remark-gfm's kind) see the escaped character again; checked on
  2026-12-16 with `satteri` 0.11.7, the GitHub-flavored renderer the site's Astro
  already installs, which links all three through a backslash and none through a joiner. A blocked or cut-off
  reply is refused; a malformed or empty one is retried.
- `markdown`: the file a recording syncs to, `YYYY/MM/YYYY-MM-DD-HHmm-<id>.md` in the
  person's time zone, where `<id>` is the first 8 characters of the recording id, so a
  retitled recording keeps its file: YAML frontmatter, the title, the TL;DR and
  summary (made inert, which changes nothing in a summary stored inert before
  2026-12-16; `GET /v1/recordings/{id}` does the same), then one
  `[HH:MM:SS] **Name:** text` line per turn. The title, TL;DR, names and turns are
  escaped as plain text (`escapeInline`), with no bare link either (`unlinkable`, as
  above): the title and TL;DR come from a model reading the call, and a caller can
  dictate an address. It also packs transcript lines and summary paragraphs into the bounded
  `voice_chunks` rows, cleared of NUL and lone surrogates after every cut.
