---
name: voice
description: Milton Voice v0 as built so far: the voice tables and who may touch them, the voice purge record, deletion, and the @milton/voice package
type: behaviour
covers:
  - packages/voice/**
  - server/migrations/018-voice-roles.sql
  - server/migrations/019-voice-purge.up.sql
  - apps/auth/migrations/012-voice-auth-grants.up.sql
---

# Voice

Milton Voice records a call on the Mac, transcribes it and summarizes it, and lets the
person's AIs search the transcripts. Written memos and `get_report` do not change: no
spoken words reach a report. This file describes what is built; the services, the Mac
app and the transcript tools come later. The `@milton/voice` package holds the pieces
they will share.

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

## Deletion

- Account erasure removes every voice row through the cascades
  ([deletion](deletion.md#account-deletion)); the deletion inventory classifies each
  voice column.
- `milton_app.voice_purge` (owner file `019-voice-purge.up.sql`) keeps, per deletion
  operation, the account id and when the voice storage pre-erase and the post-erase
  sweep finished. It cascades from the lifecycle operation, not from `users`, so the
  sweep can still find the account's storage after its rows are gone. The lifecycle's
  five progress states do not change.

## The voice package

`packages/voice` (`@milton/voice`) is source only, with no runtime dependencies; no
service imports it yet. Its tests (`voice.test.ts`) use fictional people, fake fetches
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
