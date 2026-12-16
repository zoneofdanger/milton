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

- Drizzle `0019` added the voice tables and `0021` dropped those nothing used (below);
  each has `user_id NOT NULL` and cascades from `users` directly or through composite
  `(user_id, …)` foreign keys ([database](database.md#what-the-schema-enforces)):
  - `voice_accounts`: one row per account using voice: the sync counter
    (`last_sync_seq`), default audio retention (`keep`, `30d` or `delete_after_stt`),
    whether AIs may read transcripts (`mcp_transcripts_enabled`, on by default),
    `voice_test_enabled` (set only by the owner, for test accounts) and `deleting`,
    which the purge sets first.
  - `voice_usage_periods` and `voice_usage_reservations`: recorded seconds per billing
    period and the Gemini audio seconds spent in it, and the seconds held against a
    period while a recording transcribes, settled on the provider's reported duration.
  - `voice_recordings`: one recording, its id chosen by the Mac app, with its capture
    mode (`dual_track` or `mic_only`), retention, status (`uploading`, `quota_paused`,
    `transcribing`, `transcript_ready`, `summarizing`, `ready`, `summary_failed`,
    `failed`), stage version and lease, its stage's tries, upload and track details,
    `sync_seq` (unique per account), a `deleted_at` tombstone, `finalized_at` (when
    finalize accepted the audio: the `30d` clock) and `storage_cleared_at` (when every
    object and upload session was confirmed gone; a tombstone without it still owes
    storage). Four partial indexes serve the reaper's scans (stalled stages, pending
    clears, retention due, stale uploads), so none reads the whole table.
  - `voice_speakers`, `voice_segments`: each recording's diarized speakers (`self`,
    `remote` or `unknown`) and the verbatim transcript, one row per turn, with
    `bleed_suppressed` for mic speech the system track overlapped.
  - `voice_chunks`: bounded transcript and summary chunks (at most 8,000 characters)
    with speaker names, searched through a generated `simple` text-search vector. The
    speaker filter compares each name in lower case on the account's chunks the query
    already matched, so it has no index of its own.
  - `voice_summaries`: summary versions, at most one current per recording.
  - `voice_reaper` (`0020`): one row (`singleton = 1`) holding where the orphan sweep
    stopped (`orphan_cursor`, an `audio/` object name or NULL). It names no account and
    holds nothing a person wrote.
- `0021` dropped what no code used, once the code had stopped
  ([migrations](deploy/migrations.md#the-voice-cleanup)): own-provider keys
  (`voice_byok_keys`, the `byok_stt_provider` and `byok_stt_model` settings, `used_byok`,
  `byok_seconds` and the `byok_key_error` status), named people (`voice_people` and
  `voice_speakers.person_id`; nothing could create one), per-track jobs
  (`voice_stt_jobs`; a stage's tries are counted on the recording), the never-read
  `time_anchors`, `language_mode` and `requested_template_id` of recordings and
  `template_id` of summaries, and the GIN index on chunks' speaker names, which the
  speaker filter could not use.
- `usage_calls` accepts `list_transcripts`, `search_transcripts` and `get_transcript`
  beside the existing tools.
- `store_config.voice_enabled` (default false) is the owner's activation switch: set it
  when the voice services first serve, and never clear it while any account may hold
  voice storage. From then on every account deletion requires the voice purge, even if
  the purge's configuration is lost (the rollback floor; [deletion](#deletion)).

## Who may touch them

- `milton_voice_runtime` is the login of the voice API and voice worker, created by
  owner file `018-voice-roles.sql`; its exact grants and the MCP's read-only,
  column-scoped ones are in [database](database.md#runtime-roles). It reads no memo
  and no app storage, and may run only the two native status checks (native `012`);
  it calls only `binding_status`, and the `connection_key_status` grant is unused and
  due for removal.
- MCP may read transcripts, speakers, summaries and chunks, and whether the account
  lets AIs read them; never usage or an operational column.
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
  `invalid_token`, as a missing or expired token does, with
  `WWW-Authenticate: Bearer error="invalid_token", scope="milton:voice"`. A voice
  token without `milton:voice` answers 403 `insufficient_scope`. Every route needs the
  same token; there is no read-only access. Errors are JSON: `{error, message, …}`.
- `POST /v1/recordings` takes the Mac app's recording id, capture mode, recording time,
  optional title, space and retention, and each track's size (and
  optional CRC32C), each at most about 484 MB (1.05 times 4 hours of 16 kHz 16-bit
  PCM). `dual_track` sends `mic` and `system`, `mic_only` sends `mic`. It answers 201
  with one Cloud Storage resumable upload URL per track (made outside any transaction)
  and the seconds left. A retry with the same id and the same capture mode and tracks
  gets the same URLs; one declaring anything else is 409 `recording_exists`. When two
  retries race, the first to record its sessions wins and the other's are ended, as are
  sessions made for a recording gone or moved on meanwhile. It refuses an account with
  no allowance (402 `subscription_required`, or 403 `voice_disabled` for a test account
  without voice) and one already holding 20 recordings waiting for uploads or 20 paused
  over quota (429 `too_many_pending`), bounding the storage one account can claim.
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
  waits in `quota_paused`. If the finalize fails because the account or recording is gone or
  deleted, the copies are deleted; on a transient failure while still live, the copies
  stay so a concurrent finalize retry cannot lose its audio, and stale uploads and
  orphans are reaped. A repeat answers the status it has.
- `POST /v1/recordings/{id}/retry` (write, no body) is the person's Retry. A `failed`
  recording whose audio is still stored is admitted again as at finalize: its
  automatic counts start afresh, it takes a new stage version and is queued (200
  `{"status":"transcribing"}`), or, as its failure gave its reserved seconds back and
  the quota is decided again, it waits in `quota_paused` (200
  `{"status":"quota_paused"}`, its paused time starting anew). A `quota_paused` one has
  its quota checked again, as a repeated finalize would. Other statuses answer 409
  `not_retryable`; audio no longer stored, 409 `audio_gone`. At most 3 retries of a
  failed recording start a transcription (429 `retry_limit`): each runs a whole
  transcription again, up to 15 provider tries a track.
- `POST /v1/recordings/{id}/cancel` (before transcription) and `DELETE
/v1/recordings/{id}` tombstone the recording: its words, speakers, summaries and
  chunks go at once, and unused reserved seconds go back. The tombstone keeps its
  upload sessions and tracks until its storage is cleared: every session ended, every
  object under its prefixes deleted and a full listing empty; only then is
  `storage_cleared_at` set. If Cloud Storage fails, the removal still answers 200 and
  the reaper finishes the clear.
- `GET /v1/sync?after_seq=&limit=` (1 to 50, default 20, at most 8 MiB) answers changes
  in order: each recording as it is, with its Markdown once readable, or
  `{id, sync_seq, deleted: true}`, then `next_seq` and `has_more`. Every change a
  person or stage makes takes the account's next `sync_seq`. The readable recordings'
  speakers, segments and summaries are read 10 recordings at a time
  (`SYNC_CONTENT_BATCH`), three queries a batch, and rendering stops at the byte
  budget. A summarize stage moving a recording to `summarizing` takes a new `sync_seq` on purpose: the Mac app
  shows the status and files `summarizing` under processing. Whether AIs may read
  transcripts (`mcp_transcripts_enabled`) does not touch the API: AIs reach transcripts
  only through MCP's tools, which enforce it, and the Mac app keeps syncing.
- `GET /v1/recordings/{id}` gives the speakers, current summary and segments, leaving
  out mic echoes of the system track (`bleed_suppressed`, which the Mac app hides; the
  field stays, always false). The 4-hour cap bounds the rest.
  `PATCH /v1/recordings/{id}/speakers/{speaker}` names a speaker and rebuilds the
  recording's search chunks in the same transaction. `POST …/resummarize` queues a new
  summary (202) of a `ready` or `summary_failed` recording, at most 3 requests a
  recording (429 `summarize_limit`), counted (`resummarize_requests`) apart from the
  summary's automatic tries, so an outage never uses up the person's.
- `GET` and `PATCH /v1/settings`: the account (`account_id`, the Milton user id, `m_`
  and a UUID), then default retention, whether AIs may read transcripts and the
  quota. Transcription always runs on Gemini: there is no own
  provider key, setting or route.

## The worker

`server/dist/voice-worker.js` (`createVoiceWorker`, `worker.ts`) is private: Cloud Run's
invoker check admits only the services that call it, and a secret compared in constant
time is its second check, one per caller. Stages and the reaper take only the worker
secret (`VOICE_WORKER_SECRET`): Cloud Tasks puts its own OIDC token in
`Authorization`, so tasks and the Cloud Scheduler reap job carry it in
`X-Voice-Worker-Secret`; during a rotation the worker also admits the secret before
it (`VOICE_WORKER_SECRET_PREVIOUS`, optional, never the purge secret;
[cloud](deploy/cloud.md#voice-services)). The purge takes only the purge secret (`VOICE_PURGE_SECRET`,
32 to 512 characters, never equal to the worker secret) as its bearer, so neither
caller can act as the other. Its request timeout is 900 s, the longest a task delivery
waits; each stage stops itself at 840 s. It runs one request per instance with 4 GiB of
memory ([cloud](deploy/cloud.md#voice-services)): a 4-hour call's two tracks of samples
(about 460 MB each), one track's file beside them while it decodes, and four windows in
flight (about 96 MB each), about 1.4 GB at the peak by arithmetic, not measured.

- `POST /internal/voice/tasks/transcribe` and `…/summarize` take
  `{user_id, recording_id, stage_version}` (task names `<recording>-<stage>-<version>`,
  so a repeat enqueue is a no-op). A stage leases the recording for 960 s under its
  version; a task for an older version, a deleted recording or a closing account
  answers 200 and does nothing, and a publish whose lease is no longer current is
  discarded, so a late or duplicate delivery never overwrites newer work. A task body
  that does not parse answers 200 (it never would on a retry) and prints one fixed line,
  `{"severity":"ERROR","message":"voice_task_invalid","stage":…}`, never its payload.
- Transcribe reads each track and checks it is the file finalize recorded (its size
  and STREAMINFO duration) before decoding, letting the file go once decoded and before
  the next track is read, so a file is held beside samples only while it decodes. It
  skips a track without speech, sends a track of at most 25 minutes whole (as its
  `gs://` object) and a longer one as verbatim FLAC windows under `stt-raw/` (deleted
  once sent). Both tracks' windows go through one pool, four at a time
  (`WINDOW_CONCURRENCY`): a 4-hour dual-track call is 20 to 40 windows, 5 to 10 rounds
  of provider calls; whether that fits in 840 s has not been measured, as no call that
  long has been run. Then it stitches each track's speakers.
  Each window's transcript is kept as it returns, under `stt-raw/` as JSON named by a
  hash of the track's bytes, the provider and the window's bounds, so a retry of the
  same audio and window (after another window's failure, a failed publish, a slow round
  or the person's Retry within the bucket's one day) reads it instead of paying again,
  costing no provider seconds and counting none; another recording, track, window or
  stored file never matches. These hold transcript text: a published transcript deletes
  them, a recording's or account's deletion and retention clear them with its other
  prefixes, a stage stopped because its recording went away clears them again once
  nothing runs, and the bucket deletes any left after a day. Their contents are never
  logged. Once every track is stitched it splits their utterances into turns, then tags mic
  bleed on each turn (`stt/energy-gate`), orders all turns by start time, and publishes
  speakers, segments and chunks in one transaction. Before every track
  read, window write and provider call it checks the lease still holds (recording
  live, account active and not deleting); if not, it stops and answers `discarded`.
  Each provider call's Gemini seconds are added to the reservation's period as the call
  returns, even if the recording is later deleted or fails. A usage write that fails is
  tried 3 times (`USAGE_WRITE_TRIES`, 0.5 s and 1 s apart) and never fails the window:
  seconds still uncounted are added by whatever ends the stage, in its own transaction
  (the publish, a release, or a discard), so the paid transcript is kept and the seconds
  still count. Only if that last write fails too are they lost. Publishing settles only
  the recorded seconds, on what the provider counted and never more than reserved. With
  `delete_after_stt` the audio and windows are then deleted, and forgotten
  (`storage_cleared_at`) only once all deletes succeeded; otherwise the reaper retries.
  Only errors that may pass later are retried: rate limits and 5xx, a dropped, reset or
  refused connection to Vertex AI, Cloud Storage, Cloud Tasks or the metadata server
  (recorded as `network_error`), a deadline (`timeout`), and a reply that could not be
  read or parsed. They are tried 3 times a round, the first two answering 503 so Cloud
  Tasks backs off (30 to 300 s). The third ends the round: the recording keeps its
  status (`transcribing` or `summarizing`; no new status), records the code, and waits
  for a slow round (`retry_round`, `retry_at`): 15 minutes, then 1, 4 and 12 hours
  (`SLOW_RETRY_SECONDS`, about 17 hours in all, so an outage or a spent daily quota
  can pass). The delivery answers 200 `waiting`, so Cloud Tasks drops it, and prints
  `{"severity":"WARNING","message":"voice_stage_waiting","stage":…,"reason":…}` (2 in
  2 hours page, [alerts](deploy/alerts.md)); the
  reaper requeues it when due with the round's tries counted afresh, and a delivery
  that arrives meanwhile is skipped. Only the last round's last try fails it. A refused
  file, a blocked or truncated reply or another 4xx fails at once. Any error other than
  the provider's or summarizer's own refusal or a refused file is logged by class and
  code (`unexpected_error`). A failed publish is tried again the same way.
- Summarize sends the transcript without bleed (none left: `summary_failed`), and
  publishes the title (unless the person set one), the TL;DR, the Markdown summary as
  the current version, suggested speaker names, and chunks, tried in the same rounds.
  Each stage counts its round's tries on the recording (`transcribe_attempts`,
  `summarize_attempts`); a transcript published starts the summary's count and rounds
  afresh.
- A stage that ends failed for good prints one line on stdout: an error that is never
  retried, or a retryable one on the last try of the last slow round, fails on that
  delivery (through the release); a stage whose round's tries were already used by
  deliveries that never answered (a worker that died, say on a file that runs it out of
  memory) fails at the next delivery (`transcribe_attempts`, `summary_attempts`) and
  gets no slow rounds, which only errors that may pass earn; the reaper fails a stalled
  one the same way, as `stalled`. The line is
  `{"severity":"ERROR","message":"voice_stage_failed","stage":"transcribe"|"summarize","reason":…}`,
  `reason` being the fixed code the recording stores: never an account, recording, text
  or provider message. A retry, a discard and a silent call (`no_speech`) print none. The
  log metric `milton-voice-stage-failed` pages on it ([alerts](deploy/alerts.md)).
- `POST /internal/voice/reap` (a Cloud Scheduler job sending `X-Voice-Worker-Secret`)
  does one bounded pass, each item on its own so one failure never ends it, and only
  for active accounts not being deleted (the purge owns those):
  - requeues, under a new stage version, up to 50 stages Cloud Tasks lost: a lease past
    its expiry (its worker died), a version whose enqueue is not on record 2 minutes
    after it was set (`enqueued_at`, written when an enqueue succeeds or a delivery
    answers retry; the enqueue runs right after the commit and gives up after 10 s), or
    one queued 6 hours and never leased (2 dispatches at once and stages of at most 15
    minutes clear a backlog of 48 in that time); and, under a new version too, stages
    whose slow round is due (`retry_at`). A stage only waiting its turn in the queue, or
    its slow round, is left alone. Every condition is rechecked under the row lock, and
    a lost stage past its round's tries is failed;
  - tombstones up to 50 uploads left in `uploading` over 24 hours;
  - clears up to 50 tombstones' storage (sessions ended, prefixes deleted, a listing
    empty) and sets `storage_cleared_at`;
  - deletes the audio of up to 50 recordings due under their retention, one query per
    mode: `delete_after_stt` ones readable (a transcribe could not clear them) or
    `failed` 7 days ago (`FAILED_AUDIO_DAYS`, the person's window to Retry, which needs
    the audio; a failed row's `updated_at` is when it failed), then readable or `failed`
    `30d` ones 30 days after `finalized_at`;
  - deletes the audio of up to 50 recordings paused over quota 60 days after
    `finalized_at` (`PAUSED_AUDIO_DAYS`: past the next monthly period with margin), then
    ends each `failed` with `quota_expired`, which a sync shows; meanwhile finalize and
    Retry answer 409 `audio_gone` for it;
  - walks `audio/` pages from where the last pass stopped (up to 10 pages of 1,000
    objects, 200 deletes or 60 s per pass) and deletes objects older than 10 minutes (a
    finalize may still be committing) whose recording is not live on an active account.
    The last object name it examined is kept in `voice_reaper.orphan_cursor`, saved even
    when the pass threw, and the next pass lists from it; a walk that reaches the end
    clears it, so the next starts at the top. At one pass every 5 minutes that walks
    2.88 million objects a day, so the whole bucket is checked within a day up to that
    size.
  - if any step or item threw (a lost enqueue, a storage or database error), finishes
    the rest but answers 503 with its counts, so a reap that keeps failing stops the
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
spends, so a queued try, a Cloud Tasks retry or a slow round that finds the cap reached
moves the recording to `quota_paused` too (its reserved seconds back, its 60 days from
then), for the person's Retry or a repeated finalize to admit again. Retries never
spend without bound.

## Deletion

- Account erasure removes every voice row through the cascades
  ([deletion](deletion.md#account-deletion)); the deletion inventory classifies each
  voice column.
- The purge is required for a deletion when it is configured (`VOICE_WORKER_URL` and
  `VOICE_PURGE_SECRET` on the app and admission services, all or nothing),
  `store_config.voice_enabled` is set, the account has a `voice_accounts` row, or the
  deletion already began a purge. A required purge without its configuration fails the
  deletion closed: nothing is erased and the operation is never marked complete. The
  erase rechecks this with the account row locked. Each call names the deletion
  (`operation_id`), and the worker answers 403 and touches nothing unless the database
  shows that deletion of that account at the phase's step (pre-erase: Stripe ended, or
  writing erased with no pre-erase on record; post-erase: writing erased). Account
  deletion calls the worker twice:
  - pre-erase, after Stripe and before the account's rows are erased: the account is
    marked `deleting` and every recording's stage version moves on, so no request
    writes and no stage publishes from then on; every open upload session is ended
    (any failure fails the call, the sessions kept for its retry), its `staging/`,
    `audio/` and `stt-raw/` objects deleted (16 at once, `DELETE_CONCURRENCY`, up to
    10,000 a prefix a call; the first failed delete fails the call), and only then
    are the sessions forgotten.
    The erase refuses to run until this is on record.
  - post-erase, once the rows are gone: up to 5 sweeps of those prefixes, answering
    what remains; the deletion goes on only when nothing does.
- `milton_app.voice_purge` (owner file `019-voice-purge.up.sql`) keeps, per deletion
  operation, the account id and when the pre-erase and the post-erase sweep finished,
  so a retry (the person's or `milton-finish`'s) resumes where it stopped. It cascades
  from the lifecycle operation, not from `users`, so the sweep can still find the
  account's storage after its rows are gone. The lifecycle's five progress states do
  not change. A purge that fails leaves the operation incomplete and retryable.
- For a `run.app` worker the purge call carries a Google ID token in
  `X-Serverless-Authorization` for Cloud Run's invoker check.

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
  - Fair use: recordings of at most 4 hours; transcription windows of at most
    25 minutes (the model diarizes at most 30); tracks of at most about 484 MB; Gemini
    audio up to three times a period's quota (`fairUseGeminiSeconds`): a dual-track
    recording is transcribed twice, and the third share is headroom for retries;
    summaries of at most 8,192 output tokens, tried
    3 times before `summary_failed`.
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
  so it is never copied (a 25-minute window is about 48 MB). Its test decodes a file
  another encoder (ffmpeg) made, to the samples that encoder decodes.
- `stt/provider`: the `TranscriptionProvider` interface (one track in, timed diarized
  utterances and billed audio seconds out), which Gemini, the only provider, implements.
- `stt/energy-gate`, on 16-bit PCM:
  - Speech is 300 ms or more of 30 ms frames above −40 dBFS; a track without it is
    never sent to a provider.
  - Tracks over 25 minutes are planned as windows of at most 25 minutes with
    30 seconds of overlap, cut at the latest pause after half a window, or at the
    bound when speech never pauses. A cut falls 1 second after the speech before the
    pause (`CUT_AFTER_SPEECH_MS`, or the pause's middle when sooner), so the next
    window's 30 seconds of shared audio hold that speech even after a pause of a
    minute or more. Each window owns the time from its start's cut to its end; one
    whose own time holds no speech is not sent.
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
  with word timestamps from a `gs://` file or inline FLAC. Times are shifted to the
  whole track; one- and two-character fragments outside detected speech are dropped;
  billed seconds come from the AUDIO tokens (25 a second). A blocked prompt or a reply
  cut short (`MAX_TOKENS`) or ending other than `STOP` is refused; one with no
  candidate, no finish reason or no AUDIO token count, a body that could not be read
  or parsed, or one of the wrong shape is malformed and retryable; a `STOP` with no
  parts is silence. A word missing a timestamp takes its other end, or the end of the
  word before it, so it keeps its place without adding or removing a pause. 429 and
  5xx errors are marked retryable, and their body is cancelled unread. A deadline or
  abort while the body streams stays a `TimeoutError` or `AbortError`. Text loses NUL
  characters and lone surrogates, which Postgres would refuse. Errors carry the HTTP
  status, never the reply's text.
- `summarize/gemini-summarize`: `gemini-4-hydrogen` through Vertex AI's `v1` API in
  `locations/global`, with low thinking and JSON output: a title, a one-line TL;DR, a
  Markdown summary and suggested names for remote speakers, each kept only when its
  quoted evidence appears in the non-bleed transcript (ignoring case, spacing and curly
  quotes). The transcript is sent as fenced data the model is told not to follow, and
  every field is checked against the 0019 bounds and cleared of NUL and lone surrogates
  before it is kept. The Markdown summary is made inert before it is kept (`inertMarkdown`):
  headings, lists, emphasis and code stay, but every `[`, `]`, `<`, `@`, the `:` of
  `://` and the `.` of `www.` not already escaped gets a backslash, so speech can make no
  link, image, autolink or raw HTML in a file another app opens. A blocked or truncated
  reply is refused; a malformed or empty one is retried.
- `markdown`: the file a recording syncs to, `YYYY/MM/YYYY-MM-DD-HHmm-<id>.md` in the
  person's time zone, where `<id>` is the first 8 characters of the recording id, so a
  retitled recording keeps its file: YAML frontmatter, the title, the TL;DR and
  summary (made inert again, which changes nothing in one stored inert and covers any
  stored before; `GET /v1/recordings/{id}` does the same), then one
  `[HH:MM:SS] **Name:** text` line per turn, escaped as plain text. It also packs transcript lines and summary paragraphs into the bounded
  `voice_chunks` rows, cleared of NUL and lone surrogates after every cut.
