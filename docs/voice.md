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
through MCP ([mcp](mcp.md#the-transcript-tools)). The Mac app comes later, and neither service is
deployed yet.

## Tables

- Drizzle `0019` adds eleven tables, all empty until the voice service writes them,
  each with `user_id NOT NULL` and cascading from `users` directly or through composite
  `(user_id, …)` foreign keys ([database](database.md#what-the-schema-enforces)):
  - `voice_accounts`: one row per account using voice: the sync counter
    (`last_sync_seq`), default audio retention (`keep`, `30d` or `delete_after_stt`),
    an optional own speech-to-text provider and model, whether AIs may read transcripts
    (`mcp_transcripts_enabled`, on by default), `voice_test_enabled` (set only by the
    owner, for test accounts) and `deleting`, which the purge sets first.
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
    `sync_seq` (unique per account) and a `deleted_at` tombstone.
  - `voice_stt_jobs`: one speech-to-text job per recording track (`mic` or `system`).
  - `voice_people`, `voice_speakers`, `voice_segments`: named people, each recording's
    diarized speakers (`self`, `remote` or `unknown`; deleting a person clears only the
    speaker's `person_id`) and the verbatim transcript, one row per utterance, with
    `bleed_suppressed` for mic speech the system track overlapped.
  - `voice_chunks`: bounded transcript and summary chunks (at most 8,000 characters)
    with speaker names, searched through a generated `simple` text-search vector.
  - `voice_summaries`: summary versions, at most one current per recording.
- `usage_calls` accepts `list_transcripts`, `search_transcripts` and `get_transcript`
  beside the existing tools.

## Who may touch them

- `milton_voice_runtime` is the login of the voice API and voice worker, created by
  owner file `018-voice-roles.sql`; its exact grants and the MCP's read-only,
  column-scoped ones are in [database](database.md#runtime-roles). It reads no memo
  and no app storage, and may run only the two native status checks (native `012`).
- MCP may read transcripts, people, speakers, summaries and chunks, and whether the
  account lets AIs read them; never a stored key, usage, a job or an operational column.
- The app has no voice table grant. It records the purge in `milton_app.voice_purge`.

## The voice API

`server/dist/voice-api.js` (`createVoiceApi`, `api.ts`) serves the Mac app and any other
client of the person's, on its own origin (`VOICE_ORIGIN`) with a 60 s request timeout,
above its login's 30 s statement timeout.

- It accepts what MCP accepts, checked the same way: a sign-in token for MCP's resource
  (`MCP_RESOURCE`) whose native binding is read live, or a connection key (`mk_…`,
  with the same lookup limits). `milton:read` (a `read` key) reads; changing anything
  needs `milton:write` (a `read_write` key), or it answers 403 `insufficient_scope`.
  Errors are JSON: `{error, message, …}`.
- `POST /v1/recordings` takes the Mac app's recording id, capture mode, recording time,
  optional title, space, retention and time anchors, and each track's size (and
  optional CRC32C). `dual_track` sends `mic` and `system`, `mic_only` sends `mic`. It
  answers 201 with one Cloud Storage resumable upload URL per track (made outside any
  transaction, so a retry with the same id gets the same URLs) and the seconds left.
- `POST /v1/recordings/{id}/finalize` checks each upload is there, the declared size
  (and checksum), and that its first 64 KiB is 16 kHz mono 16-bit FLAC
  (`flac`), at most 4 hours long; a refusal is 422 (`invalid_upload`, `invalid_flac`
  with the track and reason, `too_long`) and keeps the upload. Then it copies the
  tracks from `staging/` to `audio/`, reserves the longest track's seconds and queues
  transcription, or, over the allowance, keeps the audio in `quota_paused`. A repeat
  answers the status it has.
- `POST /v1/recordings/{id}/cancel` (before transcription) and `DELETE
/v1/recordings/{id}` tombstone the recording: its words, speakers, summaries, chunks
  and jobs go at once, unused reserved seconds go back, and its upload sessions and
  stored objects are ended and deleted, best effort (what remains expires or is swept).
- `GET /v1/sync?after_seq=&limit=` (1 to 50, default 20, at most 8 MiB) answers changes
  in order: each recording as it is, with its Markdown once readable, or
  `{id, sync_seq, deleted: true}`, then `next_seq` and `has_more`. Every change a
  person or stage makes takes the account's next `sync_seq`.
- `GET /v1/recordings/{id}` gives the speakers, current summary and segments.
  `PATCH /v1/recordings/{id}/speakers/{speaker}` names a speaker and rebuilds the
  recording's search chunks in the same transaction. `POST …/resummarize` queues a new
  summary (202), at most 3 tries a recording (429 `summarize_limit`).
- `GET` and `PATCH /v1/settings`: default retention, whether AIs may read transcripts,
  the quota, and an own speech-to-text provider, which v0 refuses (422
  `byok_provider_unsupported`): transcription always runs on Gemini.
- `GET /v1/byok-keys` lists stored provider keys by provider, version, last 4
  characters and date; `PUT /v1/byok-keys/{provider}` seals a new version with Cloud
  KMS (`VOICE_KMS_KEY`; unset, 503 `byok_unavailable`), and `DELETE` revokes it. No
  response holds a key or its ciphertext.

## The worker

`server/dist/voice-worker.js` (`createVoiceWorker`, `worker.ts`) is private: Cloud Run's
invoker check admits only the services that call it, and the worker secret
(`VOICE_WORKER_SECRET`, compared in constant time) is its second check. Cloud Tasks puts
its own OIDC token in `Authorization`, so tasks carry the secret in
`X-Voice-Worker-Secret`; deletion's purge sends it as the bearer. Its request timeout is
900 s, the longest a task delivery waits; each stage stops itself at 840 s.

- `POST /internal/voice/tasks/transcribe` and `…/summarize` take
  `{user_id, recording_id, stage_version}` (task names `<recording>-<stage>-<version>`,
  so a repeat enqueue is a no-op). A stage leases the recording for 960 s under its
  version; a task for an older version, a deleted recording or a closing account
  answers 200 and does nothing, and a publish whose lease is no longer current is
  discarded, so a late or duplicate delivery never overwrites newer work.
- Transcribe reads each track, skips one without speech, sends a track of at most
  25 minutes whole (as its `gs://` object) and a longer one as verbatim FLAC windows
  under `stt-raw/` (deleted once sent), stitches speakers, tags mic bleed, and
  publishes speakers, segments and chunks in one transaction. The reservation settles
  on the seconds the provider counted (never more than reserved) and Gemini's seconds
  are added to the period. With `delete_after_stt` the audio is then deleted. Audio
  that does not decode fails at once; other errors are retried 3 times in all
  (503 for rate limits and outages, so Cloud Tasks backs off).
- Summarize sends the transcript without bleed (none left: `summary_failed`), and
  publishes the title (unless the person set one), the TL;DR, the Markdown summary as
  the current version, suggested speaker names, and chunks, retried 3 times.
- `POST /internal/voice/reap` (for Cloud Scheduler) requeues up to 50 stages whose
  lease expired or that were never leased, failing those past their tries, and fails
  recordings left in `quota_paused` over 14 days, deleting their audio.
- `POST /internal/voice/purge-user` `{user_id, phase}`: deletion's storage purge, below.
- Not built yet: deleting audio kept under `30d` retention after 30 days, and any
  provider other than Gemini.

## Quota

The allowance is `voiceAllowance` (below), read with `store_config` and the account's
trial row in the same transaction that locks the account. Finalize reserves a
recording's seconds against the period, keyed by recording so a retry reserves once;
transcription settles them on what the provider counted, and deleting an unsettled
recording returns them. Over the allowance a recording waits in `quota_paused` with
its audio kept, up to 14 days.

## Deletion

- Account erasure removes every voice row through the cascades
  ([deletion](deletion.md#account-deletion)); the deletion inventory classifies each
  voice column.
- With `VOICE_WORKER_URL` and `VOICE_WORKER_SECRET` set on the app and admission
  services (all or nothing; unset, deletion runs as before and storage is not purged),
  account deletion calls the worker twice:
  - pre-erase, after Stripe and before the account's rows are erased: the account is
    marked `deleting` and every recording's stage version moves on, so no request
    writes and no stage publishes from then on; its open upload sessions are ended and
    its `staging/`, `audio/` and `stt-raw/` objects deleted. The erase refuses to run
    until this is on record.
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
  Cloud Storage, Cloud Tasks, KMS and the models (`voice-fixtures.ts`, FLAC made with
  `encodeFlacVerbatim`): upload to summary, sync and its tombstone, a rename that
  reindexes, a corrupt FLAC refused (422) with its upload kept, `quota_paused`, write-only
  provider keys, read keys refused writes, two accounts kept apart, the worker secret, and
  the pre-erase fence.
- `server/test/voice-deletion.test.ts` runs account deletion through the app with the
  worker behind its purge: pre-erase while the account exists, post-erase after, both on
  record, and a purge outage that erases nothing until a retry finishes.
- `server/test/voice-mcp.test.ts` calls the transcript tools through the MCP server: the
  tool lists, paging by cursor, search by speaker, pages under their byte limits that
  move past an oversized line, escaped line separators, the framing, the switch, the
  trial gate, usage rows, and `get_report` unchanged.
- Two PostgreSQL 18 stages in the server rehearsal ([checks](checks.md#ci)), on the real
  logins: `voice-api-real-roles` (native tokens and connection keys at the voice API,
  read connections refused writes, upload to summary on `milton_voice_runtime`, the
  transcript tools on `milton_mcp_runtime`, a second account seeing nothing, composite
  keys refusing cross-account rows even for the owner, and each login refused what its
  grants leave out) and `voice-deletion-purge` (a deletion stopped by a purge outage
  erases nothing; then pre-erase, a stage leased before it refused its publish, the erase,
  post-erase, and another account's rows, audio and upload untouched).

## The voice package

`packages/voice` (`@milton/voice`) is source only, with no runtime dependencies; the
voice API and worker import it. Its tests (`voice.test.ts`) use fictional people, fake fetches
and a stand-in for Cloud KMS, so they make no network or paid call.

- `types`: the enums the 0019 checks allow, and the limits, each beside its reason:
  - Quotas count recorded seconds, once per recording whatever its tracks: 5.0 hours
    (18,000 s) per Stripe billing period on the paid plan, while `active` or within
    3 days of the period's start when `past_due`; 1.0 hour (3,600 s) for a trial's
    lifetime (`trialing`, or a trial row with no subscription yet); none for a test
    account unless the owner sets `voice_test_enabled`. Early access, read as
    [billing](billing.md) reads it (trials off, or no trial row and no subscription),
    gets the paid hours per UTC month (period `early:YYYY-MM`). Ended or unknown
    statuses get none (`voiceAllowance`).
  - Fair use: recordings of at most 4 hours; transcription windows of at most
    25 minutes (the model diarizes at most 30); Gemini audio up to twice a period's
    quota, since a dual-track recording is transcribed twice; summaries of at most
    8,192 output tokens, tried 3 times before `summary_failed`.
- `flac`: checks an upload is FLAC as the Mac app records it (16 kHz, mono, 16-bit,
  at least one sample, a frame after the metadata) and reads its exact duration from
  STREAMINFO; anything else is refused by code (`not_flac`, `truncated`,
  `no_streaminfo`, `unsupported_format`, `no_samples`, `no_audio_frames`).
- `flac-codec`: decodes such a file to its 16-bit samples (constant, verbatim, fixed
  and LPC subframes, every frame's CRC-8 and CRC-16 checked; anything else is refused),
  for the worker's energy gate, windows and bleed tagging, and writes a window of a long
  track as an uncompressed (verbatim) FLAC for the provider. Its test decodes a file
  another encoder (ffmpeg) made, to the samples that encoder decodes.
- `stt/provider`: the `TranscriptionProvider` interface (one track in, timed diarized
  utterances and billed audio seconds out) and a registry of providers by id, so a
  person's own provider can be added beside the default without changing callers.
- `stt/energy-gate`, on 16-bit PCM:
  - Speech is 300 ms or more of 30 ms frames above −40 dBFS; a track without it is
    never sent to a provider.
  - Tracks over 25 minutes are planned as windows of at most 25 minutes with
    30 seconds of overlap, cut at the latest pause after half a window, or at the
    bound when speech never pauses. Each window owns the time up to the middle of its
    overlap with the next.
  - Speaker labels, which restart in each window, are matched one to one across
    windows by the words both windows heard (two or more agreeing), then renamed
    `speaker_1`, `speaker_2` and so on in order of first speech.
  - Mic speech is bleed when at least half of it falls in 20 ms frames where the
    system track is above −50 dBFS, or within 200 ms after; bleed stays in the
    transcript rows but out of the Markdown, the chunks and the summary.
- `stt/gemini-transcribe`: the default provider, `gemini-3.5-transcribe` through
  Vertex AI's `v1beta1` API in `locations/global`, asking for verbatim, diarized text
  with word timestamps from a `gs://` file or inline FLAC. Times are shifted to the
  whole track; one- and two-character fragments outside detected speech are dropped;
  billed seconds come from the AUDIO tokens (25 a second). A reply cut short
  (`MAX_TOKENS`) or blocked is refused, a silent one is empty, and 429 and 5xx errors
  are marked retryable. Errors carry the HTTP status, never the reply's text.
- `summarize/gemini-summarize`: `gemini-4-hydrogen` through Vertex AI's `v1` API in
  `locations/global`, with low thinking and JSON output: a title, a one-line TL;DR, a
  Markdown summary and suggested names for remote speakers, each kept only with the
  words that justify it. The transcript is sent as fenced data the model is told not
  to follow, and every field is checked against the 0019 bounds before it is kept.
- `crypto/byok`: a person's own provider key is sealed with a fresh 256-bit data key
  (AES-256-GCM, 96-bit nonce) that Cloud KMS wraps; both layers bind the account,
  provider and key version as additional authenticated data, so a row copied to
  another account, provider or version does not open. Only the last 4 characters are
  shown. The Cloud KMS adapter calls the REST `encrypt` and `decrypt` methods.
- `markdown`: the file a recording syncs to, `YYYY/MM/YYYY-MM-DD-HHmm-<id>.md` in the
  person's time zone, where `<id>` is the first 8 characters of the recording id, so a
  retitled recording keeps its file: YAML frontmatter, the title, the TL;DR and
  summary, then one `[HH:MM:SS] **Name:** text` line per utterance, escaped as plain
  text. It also packs transcript lines and summary paragraphs into the bounded
  `voice_chunks` rows.
