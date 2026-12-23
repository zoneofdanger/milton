---
name: mac
description: The Milton Voice Mac app: capture, the durable journal, FLAC, sign-in, upload, ~/Transcripts sync, the menu bar UI, bundling and what is unverified
type: behaviour
covers:
  - apps/mac/**
---

# Mac app

Milton Voice for macOS (`apps/mac`) records a call, keeps every sample durable on disk,
uploads the audio to the voice API ([voice](voice.md)) and writes each transcript into
`~/Transcripts` as Markdown. It is a SwiftPM package (Swift 6, macOS 14.2 or later) using
Apple's frameworks and `sqlite3` only. It is not released or signed for distribution. The
voice API is live ([serving](deploy/serving.md)), but the app has never been launched and
nothing in it has run on real audio hardware. Its core ran against the real services once,
from a command-line harness, on 2026-12-18 ([history](history.md)); everything else below
is tested headlessly against fakes, or not at all ([Unverified](#unverified)).

## Targets and checks

- `MiltonVoiceCore` (library): capture, journal, FLAC, auth, the API client, upload and
  sync; everything but the live audio devices runs headlessly.
- `MiltonVoice` (executable): the SwiftUI and AppKit menu bar app.
- `MiltonVoiceCrashWriter` (executable, never bundled) and `MiltonVoiceTestSupport`
  (library under `Tests/`, never linked by the app): the crash test's helper and the
  deterministic test signal.
- `MiltonVoiceCoreTests`: XCTest, `cd apps/mac && swift test`. The voice API, Cloud Storage
  and the auth service are in-process fakes (only the sign-in test opens a listener on
  `127.0.0.1`); no real Keychain item is written and no microphone permission asked. Its
  `AppModelTests` drive the app's `AppModel` (`@testable import MiltonVoice`) on the same
  fakes, through the initializer that takes its wiring, with the journal, transcripts folder
  and defaults the test's own.
- `swift build`, `swift build -c release` and `swift test` are run by hand; CI does not
  build the app, and no image or site upload reads `apps/mac` ([checks](checks.md)).

## Invariants

The sections below rely on these rather than restate them.

- **Audio on disk is never made worse by a later step.** Recovery, packaging and upload
  read audio and write beside it. Only the person's Upload anyway repairs an open segment,
  and only Milton's acceptance or the person's Discard deletes audio
  (`RecoveryJournal.DeletionGround`). Any other close (`no_audio`, `start_failed`, or one
  with no reason) deletes only once the folder itself shows no audio: each file gone or a `.caf` no longer
  than its header. A FLAC, any other file or one that cannot be looked at holds it
  `damaged`, files untouched. A FLAC is renamed into place only once proved; a failed or
  cancelled step removes only its own file.
- **The journal never claims more than the disk holds.** A segment row is `open` before
  its file exists; its durable frame count moves only after `F_FULLFSYNC`; it is `sealed`
  with its SHA-256 only after its header is patched and synced; a FLAC's size and digests
  are journaled only after it is synced.
- **A state change and its guard are one journal transaction.** Each change names the
  states (and, where it matters, the server id) it expects in its own
  `UPDATE … WHERE state IN (…)`, so a step finishing after a network call never overwrites
  what a Discard, Delete or sync did meanwhile; it stops instead.
- **Absence is proven, never inferred.** A file is missing only when `lstat` answers
  `ENOENT` (`FileProbe`). A path that cannot be looked at or read is unreadable: damage to
  recovery, a reason to wait to upload, a reason to keep to deletion and sync. Work asked
  to stop comes back stopped, never as changed or missing audio.
- **An action's target is fixed when the person asks** (when pressed, or when its
  question opens): a recording by its local id, or by the server id and account shown; a
  list, folder or sign-in as shown. Nothing is looked up from the screen again, and an
  account change meanwhile makes the action fail, saying so.
- **A held recording is named by its local id.** Its server id can change (an expired
  session, a taken id, a sync tombstone), so each step about a server id acts only while
  the recording still has it.
- **Nothing touches a recording this copy may still write.** The journal keeps the
  recordings whose `RecordingSession` is live; recovery, packaging, Discard and Delete
  everywhere leave them alone ("still being saved on this Mac; try again in a moment").
- **Every voice API call names its account** (`RequestOwner`), with no default; the
  credential is checked to belong to it before sending and before a retry after a
  refresh. Local reads and writes for an account name it too.
- **One at a time:** one copy of the app per user, one recovery pass, one upload or
  deletion of a recording, one sync run, one refresh, one browser sign-in.
- **The main actor never calls the journal,** and no journal call, Keychain call or long
  file work runs on Swift's shared cooperative threads.
- **The transcripts folder must swap atomically and rename without replacing,** proved on
  the folder itself, never from the volume's name.

## Recording states

`state` (`RecordingState`), checked by the journal's schema. Every listed recording also
offers Reveal Audio. The upload button is the one action that can succeed, from one function
the held row, the library's detail and the uploader's Retry all read
(`Recording.uploadAction`); `sealed_reason` never changes it. One made signed out offers Add
to this account instead, and another account's none.

| State               | Meaning                                                               | Actions                                                 |
| ------------------- | --------------------------------------------------------------------- | ------------------------------------------------------- |
| `recording`         | Being written, or left open by a crash until recovery holds it        | Discard, if no writer holds it                          |
| `sealed`            | Whole on disk, waiting to be encoded                                  | Upload now, Discard                                     |
| `encoded`           | FLACs proved, waiting for upload sessions                             | Upload now, Discard                                     |
| `uploading`         | Upload sessions open on Milton                                        | Upload now, Discard                                     |
| `uploaded`          | Every byte sent; finalize next                                        | Upload now, Discard                                     |
| `finalized`         | Milton accepted it; its audio is deleted here                         | Remove again, if some is left                           |
| `quota_paused`      | Milton holds it, over this period's hours                             | Retry, Discard                                          |
| `needs_attention`   | A refusal retrying cannot fix (another 4xx, `failed`, a failed check) | Retry (Upload again if `retry_limit`), Discard          |
| `damaged`           | Cut short, or audio missing or changed; files as found                | Upload anyway, Discard                                  |
| `deleted_on_server` | Finalize was asked and Milton's copy is gone                          | Upload again, Discard; only Discard if `no_local_audio` |
| `discarding`        | Discarded or deleted, but some files could not be removed             | Delete again                                            |
| `discarded`         | Closed                                                                | —                                                       |

`sealed` to `uploaded` wait on the uploader with backoff (`pendingUpload`); `quota_paused`,
`damaged`, `needs_attention` and `deleted_on_server` wait for the person (`needingPerson`).
A `finalized` recording with files left says "On Milton, but this Mac's copy of its audio
could not be removed yet"; every pass removes the rest (`finishPendingDiscards`).

`sealed_reason` (`SealedReason`): why it ended, was held or was closed.

| Value                                                                   | Meaning                                                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `user_stop`, `silence_auto_stop`, `four_hour_cap`, `quit`, `will_sleep` | Sealed whole                                                                |
| `crash_recovery`                                                        | Recovery sealed it, or held it "Cut short, with audio missing or changed"   |
| `damage_accepted`                                                       | Upload anyway sealed it; packaging never holds it again for a loss accepted |
| `capture_failed`                                                        | Held: "Recording stopped early"                                             |
| `sleep_interrupted`                                                     | Held: "Cut short when the Mac slept"                                        |
| `interrupted`                                                           | Held: "Cut short" (never sealed, nothing on disk lost)                      |
| `seal_failed`                                                           | Held: "Cut short when saving failed"                                        |
| `packaging`                                                             | Held: "Audio missing or changed"                                            |
| `discarded`, `deleted`, `start_failed`, `no_audio`                      | Closed                                                                      |

`hold_reason` (`HoldReason`): why it is held, where that decides what Retry does or says.
It is set and cleared in the step that moves the recording, and the schema allows each
only in its own state.

| Value            | State               | Meaning                                                                    |
| ---------------- | ------------------- | -------------------------------------------------------------------------- |
| `retry_limit`    | `needs_attention`   | Milton retried it as often as it allows; Retry becomes Upload again        |
| `audio_gone`     | `deleted_on_server` | "Milton no longer has its audio"; this Mac's copy is intact; Upload again  |
| `upload_gone`    | `deleted_on_server` | "Milton no longer has its upload": a session went after finalize was asked |
| `no_local_audio` | `deleted_on_server` | This Mac has no audio either; only Discard                                 |

`last_error` is only words for the person; no code compares it.

## Capture

- Mic: `AVAudioEngine` input, voice processing off. System audio (Dual track): a private
  Core Audio process tap of everything but this app, in a private aggregate device with
  drift compensation. Both become 16 kHz mono 16-bit PCM; the converter is flushed at stop
  so no track loses its tail.
- Device changes run on one serial queue, off the main thread. Samples are copied out in
  the device callback and converted and written on a second queue, which may hold at most
  10 s of a track (`CaptureEngine.maxPendingSeconds`: a healthy writer is well under the
  1 s checkpoint, so 10 s behind means storage is not keeping up).
- A capture failure (a write, the journal, a conversion, a device rebuild, the queue
  falling that far behind, no memory for a buffer) stops the recording rather than drop
  buffers: what is queued is written, segments are sealed as far as the disk allows, and it
  is held `capture_failed`. A recording ends once: a later Stop or seal returns the first
  end's result and touches nothing, so an Upload anyway chosen in between stands.
- A failed seal stays failed: Stop shows the error, the recording is held `seal_failed`,
  and a second seal throws the same error. If the journal refuses even that, it stays
  `recording` for crash recovery.
- A new input device or format restarts the engine with a new tap and converter; a change
  of default output away from the system tap's device rebuilds that tap. The old
  converter's tail is written, the new clock's start journaled at the track's sample
  count, and the next buffer anchors it. A rebuild that fails is a capture failure.
- System-audio permission fails silently (the tap delivers zeros), so a muted tap of the
  app's own process listens for the first 3 s, at most 5
  (`SystemAudioPermissionDetector.window` plus 2 s), while the app plays a quiet tone it
  starts after and stops before that tap, so it is never heard. Zeros on both mean the
  permission is off, and the UI says so.
- Each track gets a clock anchor (sample index, host time) every 10 s
  (`ClockAnchorTracker.interval`; a device drifts about 1 ms over it), counted from the
  input frames given to the converter, which starts with no latency (measured), so both
  tracks count alike. Anchors never leave the Mac.
- Silence auto-stop (`SilenceDetector.Config`) watches both tracks: a 20 ms frame counts
  when it is 9 dB above its track's adaptive noise floor and above −70 dBFS, three times
  within 300 ms, so clicks and steady noise never count. After 14 minutes without activity
  the pill warns; at 15 the recording stops, trimmed at the last activity plus 2 s. Each
  silence buffer holds at most 30 s (`fifoCapSamples`); a track stalled 2 s
  (`stallSamples`) counts as silence.
- Recordings stop at 4 hours, the server's limit (`RecordingLimits.maxRecordingSeconds`):
  by the detector, by a once-a-second check of time and samples, and in the packager, which
  never encodes more than 230,400,000 samples a track (`maxTrackFrames`).

## Journal and segments

- Audio goes into rolling 30 s CAF segments (`segmentSeconds`) with an open-ended data
  chunk, so a file cut short is valid up to its last whole frame. A short `write` is
  continued, so samples never shift; one that fails partway (a full disk) leaves the
  segment counting the whole frames its file holds. Sealing patches the size and calls
  `F_FULLFSYNC`.
- Once a second every open segment is `F_FULLFSYNC`ed, then their durable frame counts and
  the anchors since are committed in one transaction: one sync a second, however many
  tracks.
- The journal is SQLite (`~/Library/Application Support/MiltonVoice/journal.db`, WAL,
  `synchronous=FULL`, `fullfsync` and `checkpoint_fullfsync` on), excluded from Time
  Machine. It holds recordings, segments, anchors, device restarts, upload sessions with
  confirmed offsets, each FLAC's size, SHA-256 and CRC32C, and per account and folder the
  sync cursor, manifest and failed items; no token or key.
- Two commits skip their own disk barrier (`withoutCommitBarrier`): a chunk's upload
  offset, which a probe re-asks, and a sync item's bookkeeping, which a page replay
  rebuilds.
- Once a recording's audio is gone, its segment, anchor, device-restart and upload rows
  are deleted in one transaction, so no upload session URL (the capability to write to it)
  outlives the upload; the recording row stays.
- One copy runs per user: `LSMultipleInstancesProhibited` and an exclusive `flock` on
  `app.lock` beside the journal, taken before crash recovery. The journal opens only
  through that lock; without it the app says why and keeps Start off.
- The app reaches the journal only through `LocalStore`, an actor on its own serial queue,
  so a stalled disk suspends an `await` instead of freezing the menu; Stop, the sleep seal
  and the quit reply await no journal call before what has the deadline. The uploader, the
  sync engine and the auth store are actors on their own queues.
- Packaging, crash recovery and digests (about a gigabyte on a 4-hour call) run on
  `FileWork`, which checks for a stop between pieces (a segment, 64 Ki samples, 1 MiB). A
  Discard during packaging removes the FLAC being made and goes on at once.
- The schema is created whole and recorded by its SHA-256 (`schemaFingerprint`). A journal
  with another schema is from another build: the app says so and leaves it and every
  recording folder untouched.

## Sleep and quit

- On sleep (`CaptureEngine.sealForSleep`) the inputs stop within 0.2 s, then the capture
  queue gets 2 s to write what it holds and seal the segments, with no network call; then
  the recording is sealed whole. macOS documents no deadline; these stay well inside the
  30 s it allows an IOKit client to acknowledge sleep (QA1340). Inputs that will not stop
  in time still get the 2 s, and the recording is held `sleep_interrupted`. If that does
  not finish, the handler marks it interrupted without taking a stalled write's lock and
  returns; the write finishes, nothing more is written, and the queued end holds it.
- A sleep during a start never lets the recording carry on: before the devices start, the
  start stops, and a recording already made for it ends as a failed start; once they are
  starting, the sleep seal seals it.
- Quit, logout, restart and shutdown with a recording open, starting or sealing get
  `.terminateLater`: the app stops it, waits for every seal and replies (`QuitSeal`),
  waiting at most 5 s (`QuitSeal.budget`: the sleep seal's budgets plus a journal commit
  and a slow fsync, short because a logout waits on it).

## Crash recovery and Upload anyway

- At launch, on wake and before each recording, crash recovery holds every recording
  still `recording` that no writer holds (a crash, a kill, a power cut, an unfinished sleep
  seal) as `damaged`, files as found: "Cut short" when every segment checks out, otherwise
  "Cut short, with audio missing or changed" and what: a segment missing, a sealed one's
  SHA-256 changed, an open one shorter than the journal's durable count, a file unreadable
  (with the system's reason) or with bytes past a header this writer did not write.
- It closes on its own only a recording whose files prove it holds no audio
  (`CrashRecovery.provenEmpty`: no frame journaled, every segment absent or no longer than
  its 68-byte header, written before any sample).
- One recording never stops a pass: one the journal refuses to hold stays `recording`,
  listed as left open with the reason, and the next pass tries again. Only Quit or a
  journal that cannot list them ends a pass early, and only that makes Start refuse.
  Start waits for the pass.
- **Upload anyway** syncs every open segment (dropping a torn trailing frame) before the
  journal calls it recovered, then seals the recording `damage_accepted` for packaging. It
  refuses while a segment is unreadable, since finalize would delete that file with the
  folder.
- What it accepts is never held again: a segment gone, no longer than its header, or with
  no frame gives nothing; a track with nothing goes as silence; a system track that
  provably saved nothing is dropped (mic only); a recording with no audio at all closes as
  `no_audio`, and Retry says so. Before acceptance, a frame count the files do not prove
  holds it `packaging`.

## Packaging to FLAC

- Every sealed or recovered segment must be on disk with its journaled SHA-256, and every
  one never journaled as sealed must provably hold nothing, or the recording is held
  `packaging` and no shorter FLAC is made. After Upload anyway a missing segment is
  silence; an unreadable one is never encoded around.
- Each segment keeps its own place on its track, at most its journaled frames: extra frames
  are left out, a shortfall is silence. A track with no audio goes as silence as long as
  the other.
- With anchors on both tracks, both go on the mic's timeline. Each track is a run of
  stretches, one per device clock; a stretch starting at least 10 ms after the last one
  ended leaves silence, and a smaller difference is clock disagreement and is closed
  (`ClockPiece.gapTolerance`: a device restart takes tens of milliseconds). The system
  track is mapped on (offset as silence or trim, drift as a dropped or repeated sample),
  never resampled across stretches and never stepping back.
- FLAC comes from Core Audio's encoder (16 kHz, mono, 16-bit), streamed and proved: the
  decoded samples' SHA-256 equals the source's and STREAMINFO is what the server accepts. A
  track under 4,608 samples (0.29 s) is padded with silence (`FLACCodec.blockFrames`: Core
  Audio writes no audio frame for fewer; measured on macOS 27.2). It is written to
  `<track>.encoding.flac` and renamed into place, the folder synced, both names unused
  (else `<track>-2…`; `RENAME_EXCL`). Packaging removes only its own failed file, never an
  earlier pass's or a changed FLAC; acceptance or Discard removes them with the folder.
- Packaging decides once what audio each track has, proved FLACs first. A FLAC an earlier
  pass proved (size, SHA-256 and CRC32C match) is kept as that track's audio, its segments
  not checked; one that cannot be read stops packaging. A track has no audio only with no
  proved FLAC and no segment holding anything; it goes as silence as long as the longest
  track sent, and a recording closes as `no_audio` only when every track has none.

## Upload

- `POST /v1/recordings` declares each track's size and CRC32C. Each track goes to its
  Cloud Storage resumable session in 8 MiB `PUT`s (`UploadManager.chunkSize`, a multiple of
  Cloud Storage's 256 KiB unit), each stating the track's total size in `Content-Range`
  and the last carrying `x-goog-hash: crc32c=`. A dropped
  connection, and any session opened before this pass, resumes from a `bytes */N` probe,
  so no byte goes twice. Three 308s in a row that do not move the offset stop the upload
  (`maxStalledResponses`). A `PUT` cut short by cancelling is never retried.
- Audio goes only to session URLs starting
  `https://storage.googleapis.com/upload/storage/v1/b/`, checked before every request; the
  sign-in never goes there. The voice API is `https://voice.meetmilton.com`; only a debug
  build honours `voiceAPIBaseURL`, naming HTTPS on `meetmilton.com` or a subdomain, or
  loopback HTTP. No redirect is followed.
- An upload in the pass that encoded checks each FLAC's size; a later pass hashes it. A
  changed or provably missing FLAC with intact segments is encoded again under a new
  recording id; otherwise the recording is held. One that cannot be read waits.
- Local audio is deleted only when `POST …/finalize` answers 200 for this recording's own
  id with `transcribing`, `transcript_ready`, `summarizing`, `ready` or `summary_failed`,
  claimed first in one guarded step (`RecoveryJournal.markAccepted`).
- A network error, 5xx or 429 retries with backoff, 1 minute doubling to 1 hour
  (`RecoveryJournal.backOff`). A refused credential signs out and leaves the recording as
  it is. Another 4xx (such as `invalid_flac`), `failed` or a failed check goes to
  `needs_attention`. `200 quota_paused` waits for Retry.
- `200 failed` holds it as "Transcription failed on Milton"; Retry then calls
  `POST /v1/recordings/:id/retry`: a stage under way goes back to finalize, `quota_paused`
  waits, `409 not_retryable` asks finalize again. On `409 audio_gone` or `429 retry_limit`
  (a fixed count), a copy here that still matches its checksums is held for Upload again;
  a changed one is held `damaged` under a new server id, since it could never pass a
  check.
- An expired session (404, 410 or 499), a taken id, or an upload the server reaped before
  finalize was asked (a first finalize answering 404) starts again under a new recording
  id, backing off if it fails again; each new id names the one it replaces and why
  (`RecoveryJournal.ReuploadReason`). Once finalize was asked, a missing server copy may
  have been accepted and deleted elsewhere, so the recording is held `deleted_on_server`.
- A recording belongs to the account confirmed when it was made. One made signed out
  uploads only once added to an account; another account's waits for it to sign in. An
  account is the `account_id` from `GET /v1/settings`.

## Discard and Delete everywhere

- Discard asks first, then deletes the recording's whole folder. The question says what is
  true of the other copies (`Recording.miltonCopy`): this is the only copy before its upload
  sessions open or after Milton deleted it; after that, or once finalize was asked or it is
  paused or failed on Milton, Milton may have it too, and the question also offers Delete
  everywhere for the signed-in account's recording.
- Both cancel any upload of the recording and wait for it, and journal the intent first: a
  file that cannot be removed leaves the recording `discarding` with the reason, tried
  again every pass.
- Delete everywhere reads the recording's server id now, notes the deletion for it
  (a `still_on_milton` row, "no answer from Milton yet") and marks it `discarding` in one fully
  synced transaction, then discards this Mac's copy and sends the DELETE
  (`LocalStore.deleteEverywhere`). If the id the person chose under differs by then, it is
  noted in the same transaction and deleted too. If the note cannot be written, nothing is
  deleted.
- A note is listed as not confirmed on Milton, with why, Delete on Milton again and
  Dismiss, until Milton confirms (or answers 404), a sync brings its tombstone, or the
  person dismisses it.
- The library's Delete takes this path when this Mac holds the recording; otherwise it
  deletes the server id chosen, with any local recording that still has that id once its
  upload has stopped. A deletion whose transcript sync wrote says "Deleted on Milton; its
  transcript on this Mac will be removed at the next sync"; one whose manifest cannot be
  read says that could not be checked, never done.

## Sign-in

- The app has its own credential for the voice resource, never the MCP credential AIs
  hold: OAuth 2.0 with PKCE (S256) against `auth.meetmilton.com` (`OAuthConfig.milton`).
  Discovery must name the issuer `https://auth.meetmilton.com/api/auth`, every endpoint
  HTTPS on its origin, and each request checks its endpoint again
  (`OAuthClient.checkedEndpoint`), the refresh's read from the Keychain item.
- Dynamic registration as a native public client names
  `"resources": ["https://voice.meetmilton.com"]`, as the auth service links a client to
  the voice resource only when asked. The authorize page, code exchange and every refresh
  send `resource=https://voice.meetmilton.com` (no trailing slash); scopes are
  `offline_access milton:voice`.
- The callback listener on `http://127.0.0.1:<port>/callback` answers another `state` with
  400 and keeps waiting; it reads a request line of at most 16 KiB within 5 s
  (`LoopbackRedirectServer.maxRequestLine`, `requestLineTimeout`) and closes anything else
  unanswered. The page after a good callback says to return to the app.
- The client id is kept per issuer and resource and reused. Each registration is a
  permanent row on the auth service, so it is forgotten only on `invalid_client` or
  `unauthorized_client`, never on a Deny, timeout or network error.
- Signing in is by browser only. Allow on the "Sign in to Milton Voice" screen, which
  offers no choice, gives the app full control of Milton Voice: uploading, reading every
  transcript, renaming speakers, deleting recordings and changing the Voice settings.
- A new sign-in or sign-out closes an older sign-in's listener, and an older one's code
  keeps none of its tokens: any it was given are revoked, as Sign out does, best effort.
- A credential becomes the active account only once `GET /v1/settings` names its
  `account_id` (`AccountSession`), checked after sign-in and on the first pass after
  launch. A later pass checks again only while the account is unconfirmed, no transcript
  sync is set up, or the last sync failed: `account_id` is the same for a credential every
  time, only a sign-in changes the credential, and a revoked one is refused on the sync's
  call every pass (signing it out). No `account_id` or a network error leaves it signed in
  but unconfirmed, uploading nothing (an account confirmed before stays active).
- Credentials live only in the Keychain, as one item, so the tokens change together.
  Refresh is single-flight: one refresh spends the single-use refresh token and every
  caller waits for its successor, saved first (in memory if the Keychain refuses). A
  network error keeps the grant; a refresh from an older sign-in generation changes
  nothing.
- A 401 one refresh does not cure, any 403 but `voice_disabled`, or a refresh refused for
  good (`OAuthClient.grantRefusals`) signs the app out with the reason; local recordings
  stay as they were until a sign-in to their account.
- After each confirmed sign-in the menu asks once whether to add recordings made here while
  signed out to that account; Not now leaves them unowned, each offering Add to this
  account.
- **Sign out** deletes the Keychain item at once, then sends one revocation POST (RFC 7009,
  the refresh token and client id) to the endpoint discovery named, waiting at most 5 s
  (`OAuthClient.revokeTimeout`: the person is waiting on the button). Without a 200 the
  note says "Signed out on this Mac. Milton may still list it under Connected AIs until
  you disconnect it there." A refused or expired credential is signed out without it.

## Transcript sync

- `GET /v1/sync` is paged from a saved cursor that moves only past items applied. A call
  during a run makes it pass once more and shares its result. An item whose id is not a
  lowercase UUID is skipped; one no newer than what was applied for its recording, or
  older than a deletion the library holds, is ignored.
- A failing item holds the cursor before it while the rest of the page applies, and the run
  stops after that page: with pages left it is not complete, and says which item failed.
  After five tries (`TranscriptSyncEngine.maxItemAttempts`: enough for a passing error such
  as a locked file, few enough not to stall the rest) it is parked and the app counts it; Sync
  Now fetches parked items again without moving the cursor back. A systemic storage error
  (unwritable folder, read-only volume, out of space, SQLite) stops the page.
- Each item's bookkeeping commits after its file is written; the page's cursor commit
  makes the page durable, and a page cut short is applied again. A parked item Sync Now
  applies again is already behind the cursor, so its bookkeeping is a durable commit of
  its own.
- Cursor, manifest and failed items belong to one account and folder. Switching either
  cancels any running sync and starts the new pair's once the old run has stopped; a pair
  never synced starts from the beginning, and switching back carries on.
- A sync engine that could not be made is made by the next sync that needs it. A run ends
  one of three ways (`Report.ending`): `complete`, `held` by a failing item with pages left,
  or `stopped` part way without an error (account or folder changed, cancelled, replaced). A
  sync that could not run, or did not complete, says so and never reads as done; a stopped
  one says the folder or account changed, even after an item failed.
- Each recording has one file, `YYYY/MM/YYYY-MM-DD-HHmm-<first 8 of its id>.md` in the
  Mac's time zone when first written, so a retitle keeps it, written via a temp file,
  `fsync` and `rename()`.
- A file is replaced only while its SHA-256 is the one Milton last wrote. If the person
  edited it, theirs stays and Milton's goes to `<stem>.conflict-YYYYMMDD-HHmmss.md` (`-2`,
  `-3`… never overwritten; text already in one is not written again). The replace is an atomic swap (`renamex_np`, `RENAME_SWAP`);
  the displaced file goes to `.trash` and is hashed: Milton's last version stays there,
  anything else is the person's save, kept as a conflict file and reported. A file removed
  just before the swap gets Milton's only if nothing appeared (`RENAME_EXCL`); one the
  person deleted is written again only when the server's text changes.
- `TranscriptSyncEngine.checkFolder` probes the folder with two empty temp files (a swap,
  then an exclusive rename) before an engine's first write and before Settings takes a
  folder. On failure sync writes nothing, and the app says "Milton Voice cannot keep
  transcripts in this folder. Choose a folder on this Mac's disk."
- A temp file a crash left (`.<name>.milton-XXXXXXXX.tmp`) is settled as a displaced file
  at an engine's first run, and again only after a swap, trash move or temp removal fails,
  or a sweep that could not read every folder or manifest (the next run, not the same one).
- On a deletion an unmodified file moves to `.trash/` and an edited one stays
  (`tombstoned_local_edit`); a file saved during the move goes back. Audio the journal holds under that id is never deleted (a
  folder that cannot be looked at counts as holding audio): it uploads again under a new
  id if finalize was never asked, and is held `deleted_on_server` otherwise. Delete in the
  app discards local audio first, so it never re-uploads.
- Where a sync kept the person's edits, the app lists each path until dismissed (see
  [Menu bar and library](#menu-bar-and-library)).

## Menu bar and library

- A menu bar item (`LSUIElement`, no Dock icon) opens: Start or Stop, Dual track or Mic
  only, a permission banner, upload status, quota, the recordings held here, five recent
  recordings, Open Library (⌘L), Open `~/Transcripts`, Settings (⌘,) and Quit.
- The quota is read again after a sync that changed a recording, and when the menu opens
  more than one idle pass (5 minutes) after the last read.
- Start shows Starting… and takes no second click. A failed start ends as a capture
  failure does, and is discarded (`start_failed`) only if its files prove it recorded
  nothing. Stop takes effect in the menu at once.
- Upload status says Uploading… during a pass; otherwise it counts every recording here
  not yet safely on Milton (waiting, held, made signed out, another account's), or says
  All recordings uploaded, signed out, or waiting for Milton to confirm the account.
- While recording, a dark frosted pill (a 268 × 42 non-activating panel on every Space,
  never taking focus) shows a pulsing stamp-red light, elapsed time, both levels, the
  capture mode and Stop; during the silence warning, a countdown bar and Keep.
- The library's On this Mac list and the menu show each recording held here with its
  state's actions and why; a waiting one says when it next tries.
- The library shows only the account Milton confirmed for the signed-in credential
  (`LocalStore.shownLibraryAccount`), else nothing. On an account change the previous
  account's lists leave the screen at once and a late read for it is dropped.
- The library lists recordings newest first, 200 at a time with Show more
  (`LibraryWindowView.pageSize`: a list that long draws at once). Title search and the
  filters (`LocalStore.LibraryFilter`) query the journal: All; Ready (`ready`,
  `transcript_ready`, `summary_failed`); Processing (`uploading`, `transcribing`,
  `summarizing`); Paused (`quota_paused`); Failed (`failed`).
- A recording shows TL;DR, summary (Markdown with every link removed), speakers with
  rename and Accept for a suggested name with its quoted evidence, the verbatim
  `[HH:MM:SS]` transcript, Copy Markdown, Reveal in Finder, Re-summarize, Retry and Delete.
  Delete closes it only once Milton has deleted it. Retry acts on audio this Mac holds,
  otherwise calls Milton's retry endpoint and says what it answered.
- The open recording reloads when a sync brings a newer version, one load at a time (a
  newer version the running load already brought loads nothing more), never replacing a
  newer answer with an older one, and keeping any speaker name typed but not saved. An
  action on it waits for the version its own sync brought (a rename, for the version
  Milton answered with), so its change is fetched once.
  It closes when the recording is deleted anywhere. One whose version cannot be read stays
  open, but only within one account: the library window's state (list, search, open
  recording, typed names, a load in flight) belongs to the account shown and is discarded
  when it changes or the person signs out, as is a held row's Discard question in the menu.
- Settings: sign in and out; the transcripts folder and Sync Now; default audio retention
  (`keep`, `30d`, `delete_after_stt`); whether AIs may read transcripts
  (`mcp_transcripts_enabled`); the period's quota. A refused setting reverts.
- Every action says what came of it beside its control: nothing, a note, or in stamp red
  why not. A view's buttons are off while one of its actions runs,
  except Sign in with Milton, which starts over. Results live in the app
  model (`AppModel.perform`), since an action can remove its own row; a failure whose control is off screen is also listed atop On
  this Mac and in the menu, with Dismiss, as is where a sync kept an edit; one naming an
  account's recording is listed only while that account is shown.
- Under the status, the menu and Settings list what is still wrong: the last problem with a
  recording, and each background problem by source. Each pass clears its own when it next
  succeeds.
- Colors come from the Carbon Copy theme (`packages/theme/base.css`), light and dark.

## Bundle

`apps/mac/scripts/bundle-app.sh` builds release and assembles `.build/MiltonVoice.app`
with `Support/Info.plist` (`com.meetmilton.voice`, `LSUIElement`,
`LSMultipleInstancesProhibited`, and only the microphone and system-audio usage strings).
It signs ad hoc unless `MILTON_VOICE_SIGN_IDENTITY` names a Developer ID identity, which
adds the hardened runtime and `Support/MiltonVoice.entitlements` (audio input). No key is
in the repository.

## Decided limits

- **No journal migration until launch.** A journal from another build is left as it is,
  and the app records nothing until the person moves the folder aside.
- **A new server id on every re-upload.** Keeping the id when only the upload sessions are
  gone is left for after the release; Upload again after a deletion on Milton needs a new
  id anyway.
- **A proved FLAC outlives its segments:** it is not encoded again even if they were lost.
- **Transcripts are written with `fsync`, not `F_FULLFSYNC`.** A transcript is a copy
  Milton can send again, and a drive-cache flush per file made a first sync of hundreds
  crawl. A power cut just after a write can leave one damaged, noticed only when an item
  for it applies again; it cannot be told from the person's edit, so it stays and Milton's
  text goes beside it as a conflict file. Milton's text is always in the library, and a
  new folder gets every transcript afresh.
- **Milton's last version stays in `.trash`, never deleted,** since an editor that opened
  it before a swap may still save into it.
- **No fallback for volumes without atomic swap and exclusive rename** (APFS and Mac OS
  Extended have both): no check before a rename can close the moment an editor saves.
- **The kept-edits list is in memory:** a relaunch clears the list, never the files.
- **A seal still running at the quit budget is let go;** recovery holds that recording at
  next launch ("Cut short").
- **The Keychain item's `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` is not
  enforced** in the file-based login keychain the app uses; the keychain's lock and the
  item's access control protect it instead.
- **Revoking on Sign out is best effort:** the sign-in ends here whatever the auth service
  answers, and the 30-day refresh token may stay usable until disconnected on Milton.
- **`AppModel` clears what belongs to an account field by field** when the account
  changes (the views are discarded whole by their account identity). Holding it all in
  one struct replaced on a change is the better shape; it waits until the app has run
  against the real service, since `AppModel`'s tests cover only a signed-out launch, one
  upload and sync, and an account switch (TODO.md).
- **A deleted Milton account leaves this Mac's copies.** The app signs out, but every
  recording and transcript file here stays as the person's copy; the recordings keep that
  account's id and never upload to another.

## Unverified

Checked only by hand or not at all, because tests cannot reach the hardware or services:

- live capture: the process tap, the permission probe (that the tone is never heard) and
  its prompts, AirPods and Bluetooth route changes mid-call, the engine restart and system
  tap rebuild (only the decision to rebuild is tested), drift on real clocks, restart gaps
  (tested only with written anchors), and where anchors land (the converter's latency was
  measured on synthetic 48 kHz and 44.1 kHz buffers, not real devices' timing);
- a real full disk: a partial write is tested with the process's file-size limit;
- device start and stop off the main thread (built from Apple's documented behavior), and
  quit, logout, restart and shutdown waiting for the seal (only `QuitSeal`'s decision and
  budget are tested; `.terminateLater`, the reply and a second request while one waits
  have never run);
- the sleep seal on a real sleep with live devices (whether 2 s is needed or too little),
  against a disk that really stalls (tested with writes slowed inside the session's lock),
  a sleep during a real device start (only a busy device queue is tested), and resuming
  after real sleep and network loss;
- how long a first sync of hundreds of transcripts takes (one barrier per page, by
  construction);
- that a call of several thousand turns scrolls smoothly (a lazy stack, by construction);
- the folder probe on a real volume without swap or exclusive rename (network share, FAT,
  exFAT; tested with renames answering `ENOTSUP`), and real editors saving during a swap
  (tested with one simulated save through the test's `FileMoves`);
- that the main actor stays free on a really stalled disk (tested by holding the journal's
  lock); the will-sleep seal waits on the main thread by design, within its budgets;
- the sign-in beyond one run of the core on 2026-12-18 ([history](history.md)). From a
  command-line harness, not the app, with the credential held in memory and Allow pressed
  by a script: registration with `resources` linked the voice resource, the authorize page
  accepted the loopback redirect and scopes and showed "Sign in to Milton Voice", the
  tokens worked on the voice API, and revocation answered 200 and took Milton Voice off
  Connected AIs. Not seen: the app's own sign-in through a browser, a token refresh, a
  later sign-in reusing the client on another port, what the real services answer a
  refused credential (assumed as under [Sign-in](#sign-in)), and the real Keychain;
- the app against the live voice API and real Cloud Storage session URLs. The core's
  account check, packaging, upload, finalize and transcript sync ran through them once,
  from the same harness, on two 53 s synthetic tracks fed in below the audio devices; the
  app has not. Retry on Milton's copy, including after `failed` and the `audio_gone`
  path, is tested only against fixtures;
- the app target, which has not been launched, and whose model is tested only for a
  signed-out launch, one upload and sync, and an account switch (`AppModelTests`), its views
  not at all: the menu's sign-in, held
  recordings and messages, the Discard question and Delete everywhere, the detail's
  reloading, closing and load order, typed speaker names across reloads, speaker labels,
  results beside their controls and listed when off screen (relying on the windows'
  `onDisappear`), still-on-Milton entries, the problem list, recent recordings, the
  account switch clearing the screen, the kept-edit list, the sync engine replaced only
  after the old run stops, and the message when the instance lock cannot be taken. The
  decisions behind the library shown, the upload status counts and Delete everywhere's
  outcome run in `MiltonVoiceCore` and are tested there;
- notarization, Developer ID signing and the app's look on screen.
