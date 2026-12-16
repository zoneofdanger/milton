---
name: voice
description: Milton Voice v0 as built so far: the voice tables and who may touch them, the voice purge record, and what account deletion removes
type: behaviour
covers:
  - server/migrations/018-voice-roles.sql
  - server/migrations/019-voice-purge.up.sql
  - apps/auth/migrations/012-voice-auth-grants.up.sql
---

# Voice

Milton Voice records a call on the Mac, transcribes it and summarizes it, and lets the
person's AIs search the transcripts. Written memos and `get_report` do not change: no
spoken words reach a report. This file describes what is built; the services, the Mac
app and the transcript tools come later.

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
