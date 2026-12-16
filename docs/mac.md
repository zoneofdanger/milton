---
name: mac
description: The Milton Voice Mac app: capture, the durable journal, FLAC, sign-in, upload, ~/Transcripts sync, the menu bar UI, bundling and what is unverified
type: behaviour
covers:
  - apps/mac/**
---

# Mac app

Milton Voice for macOS (`apps/mac`) records a call on the Mac, keeps every sample durable
on disk, uploads the audio to the voice API, and writes each transcript into
`~/Transcripts` as Markdown. It is a SwiftPM package (Swift 6, macOS 14.2 or later) using
Apple's frameworks and `sqlite3` only, with no third-party package. It is not released or
signed for distribution yet, and the voice API it calls is not deployed.

## Targets and checks

- `MiltonVoiceCore` (library): capture, journal, FLAC, auth, the API client, upload and
  sync. Everything but the live audio devices runs headlessly.
- `MiltonVoice` (executable): the SwiftUI and AppKit menu bar app.
- `MiltonVoiceCrashWriter` (executable): a test helper the crash test starts and kills;
  never bundled.
- `MiltonVoiceCoreTests`: XCTest, run with `cd apps/mac && swift test`. It reaches no real
  server (the voice API, Cloud Storage and the auth service are in-process fakes; only the
  sign-in test opens a listener on `127.0.0.1`), writes no real Keychain item and asks for
  no microphone permission.
- `swift build`, `swift build -c release` and `swift test` are run by hand; CI does not
  build the app yet. `.build/` and `.swiftpm/` are ignored, and no image or site upload
  reads `apps/mac` ([checks](checks.md)).

## The UI

- A menu bar item (`LSUIElement`, no Dock icon) opens a dropdown: Start or Stop, Dual
  track or Mic only, a permission banner with Open System Settings, upload and quota
  status with Retry for recordings paused over quota, five recent recordings, Open Library
  (⌘L), Open `~/Transcripts`, Settings (⌘,) and Quit.
- While recording, a dark frosted pill (a 268 × 42 non-activating panel on every Space,
  never taking focus, remembering where it was dragged) shows a pulsing stamp-red light,
  the elapsed time, mic and system levels, the capture mode and Stop; during the silence
  warning it adds a countdown bar and Keep.
- The library window lists recordings (search by title, filter by status) and shows one:
  TL;DR, summary, speakers with rename and Accept for a suggested name (with the quoted
  evidence), the verbatim `[HH:MM:SS]` transcript without mic bleed, Copy Markdown, Reveal
  in Finder, Re-summarize, Retry and Delete (confirmed).
- Settings: sign in with Milton or paste a Read and write connection key, sign out; the
  transcripts folder and Sync Now; default audio retention (`keep`, `30d`,
  `delete_after_stt`); whether AIs may read transcripts (`mcp_transcripts_enabled`); the
  period's quota; provider keys (stored and revoked; v0 transcribes on Gemini).
- Colors come from the Carbon Copy theme (`packages/theme/base.css`), light and dark;
  timers and metadata are monospaced.

## Capture

- Mic: `AVAudioEngine` input with voice processing off. System audio (Dual track): a
  private Core Audio process tap of everything but this app, in a private aggregate device
  with drift compensation. Both are converted to 16 kHz mono 16-bit PCM, and the converter
  is flushed at stop so no track loses its tail.
- System-audio permission fails silently (the tap delivers zeros), so a private, muted
  tap of the app's own quiet tone runs for the first 3 seconds: zeros on both mean the
  permission is off, and the UI says so.
- Each track gets a clock anchor (sample index, buffer host time) every 10 s; a default
  device change is journaled as a discontinuity that no alignment interpolates across.
  Mic anchors are sent as `time_anchors` (at most 2,000).
- Silence auto-stop is shared by both tracks: a 20 ms frame counts when it is 9 dB above
  that track's adaptive noise floor and above −70 dBFS, three times within 300 ms. After
  14 minutes without activity the pill warns; at 15 minutes recording stops and both
  tracks are trimmed at the last activity plus 2 s. Recordings stop at 4 hours, the
  server's limit.

## Durability

- Audio goes into rolling 30 s CAF segments written by hand: the data chunk is open-ended,
  so a file cut short by a crash is still valid up to its last whole frame. Sealing patches
  the size and calls `F_FULLFSYNC`.
- The journal is SQLite (`~/Library/Application Support/MiltonVoice/journal.db`, WAL,
  `synchronous=FULL`, `fullfsync` and `checkpoint_fullfsync` on), in a folder excluded from
  Time Machine. It holds recordings, segments, anchors, route changes, upload sessions with
  their confirmed offsets, each FLAC's size, SHA-256 and CRC32C, the sync manifest and the
  sync cursor. It holds no token or key.
- On sleep (`NSWorkspace.willSleepNotification`) the open segments are sealed locally, with
  no network call. At launch and on wake, crash recovery seals whatever a crash left open
  (dropping a torn trailing frame), then each recording is trimmed and encoded, its
  encode proved lossless, and its upload resumed.

## Upload

- FLAC is encoded with Core Audio's own encoder (16 kHz, mono, 16-bit), streamed so a
  4-hour track never sits in memory, and checked: the decoded samples' SHA-256 equals the
  source's and STREAMINFO is the format the server accepts. A dual-track recording whose
  system track captured nothing uploads as mic only.
- `POST /v1/recordings` declares each track's size and CRC32C. Each track then goes to its
  Cloud Storage resumable session in 8 MiB `PUT`s (`Content-Range`), the last carrying
  `x-goog-hash: crc32c=`; a dropped connection is resumed from a `bytes */N` probe (308).
  The Mac re-checks the FLAC's SHA-256 before uploading and never sends its sign-in to
  Cloud Storage.
- Local audio is deleted only when `POST …/finalize` answers 200 with `transcribing`,
  `transcript_ready`, `summarizing` or `ready`. A 5xx, a network error, a 4xx (such as
  `invalid_flac` or a CRC mismatch) or `200 quota_paused` keeps it; a paused recording
  waits for Retry. An expired session, a recording the server reaped, or a taken id starts
  the upload again under a new recording id from the FLAC on disk.

## Sign-in

- OAuth 2.0 with PKCE (S256) against `auth.meetmilton.com`: discovery, dynamic
  registration as a native public client, the authorize page in the browser with
  `resource=https://mcp.meetmilton.com/mcp` and scopes `openid milton:read milton:write`,
  and a one-request listener on `http://127.0.0.1:<port>/callback`. Or a pasted `mk_`
  connection key, which must be Read and write.
- Credentials live only in the Keychain, as one item
  (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`), so the access and refresh tokens
  always change together. Refresh is single-flight: however many requests find the token expired or get a 401, one refresh
  spends the single-use refresh token and every caller waits for its successor, which is
  kept in the Keychain first (or, if the Keychain refuses, in memory until the next
  request saves it). A refused grant signs out; a network error does not.

## Transcript sync

- `GET /v1/sync` is paged from a saved cursor, which moves only after a page is applied.
- Each recording has one file, `YYYY/MM/YYYY-MM-DD-HHmm-<first 8 of its id>.md` in the
  Mac's time zone when first written, so a retitle keeps it. Writes go to a temp file
  beside it and `rename()`.
- A file is replaced only while its SHA-256 is the one Milton last wrote. If the person
  edited it, their file stays and the server's version is written to
  `<stem>.conflict-YYYYMMDD-HHmmss.md`, with `-2`, `-3`… so no conflict file is
  overwritten. A file the person deleted is written again only when the server's text
  changes.
- On a deletion, an unmodified file moves to `~/Transcripts/.trash/` and an edited one stays,
  flagged `tombstoned_local_edit`. If the journal still holds audio the server never
  accepted under that id (the Mac was offline over a day and the server reaped the stale
  upload), the audio is kept and uploaded again under a new id. Deleting from the app
  discards the local audio first, so its own deletion is never re-uploaded.

## Bundle

`apps/mac/scripts/bundle-app.sh` builds release and assembles `.build/MiltonVoice.app`
with `Support/Info.plist` (`com.meetmilton.voice`, `LSUIElement`, and only the
microphone and system-audio usage strings). It signs ad hoc unless
`MILTON_VOICE_SIGN_IDENTITY` names a Developer ID identity, which adds the hardened runtime
and `Support/MiltonVoice.entitlements` (audio input). No key is in the repository.

## Unverified

Checked only by hand or not at all, because tests cannot reach the hardware or services:

- live capture on real devices: the process tap, the permission probe and its prompts,
  AirPods and Bluetooth route changes mid-call, and drift on real clocks;
- the sleep seal's timing on a real sleep, and resuming after real sleep and network loss;
- the sign-in against the live auth service (dynamic registration of a loopback redirect,
  and a later sign-in reusing a registration with another port) and the real Keychain;
- the voice API itself, which is not deployed: its address (`voice.meetmilton.com`, set
  by the `voiceAPIBaseURL` default) and real Cloud Storage session URLs;
- notarization, Developer ID signing and the app's look on screen.
