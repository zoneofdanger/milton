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
signed for distribution yet; the voice API it calls has been live since 2026-12-16
([serving](deploy/serving.md)), and the app has not been run against it.

## Targets and checks

- `MiltonVoiceCore` (library): capture, journal, FLAC, auth, the API client, upload and
  sync. Everything but the live audio devices runs headlessly.
- `MiltonVoice` (executable): the SwiftUI and AppKit menu bar app.
- `MiltonVoiceCrashWriter` (executable): a test helper the crash test starts and kills;
  never bundled.
- `MiltonVoiceTestSupport` (library, under `Tests/`): the deterministic test signal the
  tests and the crash writer share; the app never links it.
- `MiltonVoiceCoreTests`: XCTest, run with `cd apps/mac && swift test`. It reaches no real
  server (the voice API, Cloud Storage and the auth service are in-process fakes; only the
  sign-in test opens a listener on `127.0.0.1`), writes no real Keychain item and asks for
  no microphone permission.
- `swift build`, `swift build -c release` and `swift test` are run by hand; CI does not
  build the app yet. `.build/` and `.swiftpm/` are ignored, and no image or site upload
  reads `apps/mac` ([checks](checks.md)).

## The UI

- A menu bar item (`LSUIElement`, no Dock icon) opens a dropdown: Start or Stop (Start
  shows Starting… and takes no second click until capture runs or fails to start; a start
  runs crash recovery itself first, and the background passes skip it meanwhile; a failed
  start ends its capture as a capture failure does and is discarded only when its files
  prove it recorded nothing, any it cannot remove listed as not yet deleted and tried
  again, while one whose devices had begun recording is held damaged), Dual track or Mic only, a permission banner with Open System Settings, upload status
  (Uploading… while a pass runs and something waits to upload; otherwise it counts every recording on this Mac not yet
  safely on Milton, due now or backing off after a failure: how many wait to upload, are
  held, were made while signed out or are another account's, and All recordings uploaded
  only when none is left; signed out or waiting for Milton to confirm the account, it says
  so with how many wait),
  quota, the recordings held on this Mac, five recent recordings (each opens in the library
  window, search and filter cleared), Open Library (⌘L),
  Open `~/Transcripts`, Settings (⌘,) and Quit. Stop takes effect in the menu at once;
  the recording is drained and sealed off the main thread, so a slow disk never freezes
  the app. Quit, logout, restart and shutdown all reach the app delegate's
  `applicationShouldTerminate`: with a recording open, starting or still sealing, it
  answers `.terminateLater`, stops the recording (after a start in flight settles), waits
  for every seal, then replies so the system goes on (`QuitSeal`). Quit stops a running
  recording before it awaits anything, and a start still in flight starts nothing once
  the app is ending: one still checking recordings left open has that check stopped and is
  not waited for; one already making its recording is waited for, then stopped. It waits
  at most 5 s:
  the sleep seal's 0.2 s and 2 s budgets with room for the journal commit and a slow
  disk's full fsync, short because a logout or shutdown waits on it. A seal still running
  then is let go, and crash recovery holds that recording at next launch ("Cut short").
  Quit and Start are disabled meanwhile. Starting the devices runs off the main thread too.
- The library's On this Mac list shows each of those recordings: one waiting to upload says
  when it next tries and why the last try failed, with Upload now (no wait), Reveal Audio
  and Discard, including before Milton has registered it, when sync has no row for it
  yet. One still being recorded or saved offers nothing to do but Reveal Audio, and no
  Discard ever deletes the files of a recording this copy is still writing. One still
  `recording` that no writer in this copy holds (left open by a crash, before a recovery
  pass holds it or when one could not) is listed in the menu too, as left open and not
  checked yet, with Reveal Audio and Discard.
- A recording held on this Mac (paused over quota, upload stopped, transcription failed on
  Milton, damaged, or deleted on Milton or its audio gone there) shows what it waits for and
  offers Retry (Upload anyway when damaged, Upload again when deleted on Milton, its
  audio is gone there, or Milton has retried it as many times as it allows), Reveal Audio
  and Discard, which asks first and then deletes the
  recording's whole folder (segments, FLACs and anything an interrupted step left). The
  question says what is true of the other copies (`Recording.miltonCopy`): the only copy
  when the upload never completed or Milton deleted it; otherwise (every byte uploaded,
  finalize asked, paused over quota, failed on Milton) Milton may have it too, so Discard
  removes only this Mac's copy, and for the signed-in account's recording the question
  also offers Delete everywhere. Discard and Delete everywhere journal the
  intent first: if a file cannot be removed, or the recording's folder cannot be looked
  at (only the system's "no such file" counts as gone), the recording stays listed as not
  yet deleted from this Mac, with the reason, Delete again and Reveal Audio, nothing about it uploads,
  and every pass tries the deletion again. A recording Milton accepted whose audio could
  not all be removed from this Mac is listed the same way, as on Milton with the reason,
  with Remove again and Reveal Audio, until every pass's retry removes it. Another
  account's recordings are listed, never uploaded. One made while signed out offers Add to this account instead of Retry.
- After each sign-in, once Milton has confirmed the account, the menu asks once whether to
  add the recordings made on this Mac while signed out to that account; Not now leaves
  them unowned and on this Mac (each still offers Add to this account), and the question
  returns only at the next sign-in.
- While recording, a dark frosted pill (a 268 × 42 non-activating panel on every Space,
  never taking focus, remembering where it was dragged) shows a pulsing stamp-red light,
  the elapsed time, mic and system levels, the capture mode and Stop; during the silence
  warning it adds a countdown bar and Keep.
- The library window and the menu's five recent recordings show one account's library: the
  account Milton confirmed for the signed-in credential, once the journal has switched to
  it (`LocalStore.shownLibraryAccount`). Signed out, with the credential lost or refused, or
  signed in but not yet confirmed, no library is shown and an open recording closes; the
  recordings held on this Mac stay listed, as waiting for the Milton account they were
  recorded under. Settings and quota likewise show only the confirmed account's. When the
  account changes, the previous account's recordings, recent list, held and waiting
  lists, still-on-Milton entries and counts leave the screen at once, before the journal
  is read again, so a read that fails never leaves them listed, and a read made for the
  previous account that finishes after the switch is dropped. A journal that cannot be
  read says so in the status line rather than "Opening…".
- The library window lists every recording of the signed-in account, newest first, 200 at a
  time with Show more for older ones, read in order from an index on
  `library_items(account, deleted, recorded_at DESC, recording_id)`; search by title and
  the status filter query the journal, so they cover all of them. The filters
  (`LocalStore.LibraryFilter`) are All; Ready (`ready`, `transcript_ready` and
  `summary_failed`: the transcript is readable); Processing (`uploading`, `transcribing`,
  `summarizing`); Paused (`quota_paused`: waiting on the person); and
  Failed (`failed`). Every status Milton sends is under one besides All. It shows one recording:
  TL;DR, summary, speakers with rename and Accept for a suggested name (with the quoted
  evidence), the verbatim `[HH:MM:SS]` transcript as Milton sends it, Copy Markdown, Reveal
  in Finder, Re-summarize, Retry and Delete (confirmed). Delete closes the recording only
  once Milton has deleted it (or answers 404, already gone); otherwise it stays open and
  says why beside the actions, including when this Mac's copy was already discarded or is
  still being written, which is left alone with nothing deleted
  (`LocalStore.deleteEverywhere`). Wherever Delete everywhere was chosen (here or in a held
  recording's Discard question), once its checks pass its intent is committed to the
  journal with a full sync (`LocalStore.StillOnMilton`, a `meta` note saying "no answer
  from Milton yet") before this Mac's copy is discarded and before the DELETE is sent, so
  a quit, crash or power cut while it is in flight leaves it listed at the next launch.
  It is listed under On this Mac and in the menu as not confirmed on Milton, with why (a
  failure writes its reason there; an account change that stopped it says so), Delete on
  Milton again (as the account it was chosen for) and Dismiss, until Milton confirms the
  deletion (or answers 404), a sync brings its tombstone, or the person dismisses it. A
  note that cannot be read back (damaged, or in another shape) is never dropped: it is
  listed, whatever the account, by the recording id its key names, saying to check
  Milton, with Dismiss. If the note cannot be written, nothing is deleted and it says so. Delete is made for the account shown when the person
  chose it: if another account has signed in by the time the request would go out, nothing
  is sent (another account's 404 would only say it has no such recording) and it says so.
  A deletion Milton confirmed whose transcript sync wrote is still in place says "Deleted
  on Milton; its transcript on this Mac will be removed at the next sync." The ids checked
  are the ones the deletion itself reports deleted (`DeleteOutcome.deletedIDs`), so Delete
  everywhere on a held row (whose recording may already have a transcript, if finalize's
  answer was lost and a sync brought it) is checked too. A detail Milton cannot send says so with Try again, and
  a detail already shown stays. Retry acts on the audio this Mac
  still holds when it holds it; otherwise, for a recording Milton reports as `failed` or
  `quota_paused`, it calls `POST /v1/recordings/:id/retry` and says what Milton answered:
  transcribing again, or the stage it already has under way (transcribing, or its
  transcript ready and being summarized), still over this period's hours, no longer
  retryable, audio no longer on Milton, or retried as many times as Milton allows (a fixed
  count, so retrying later will not work either). The summary's inline Markdown is
  rendered with every link removed, so model or transcript text never becomes a clickable
  URL. The open recording follows the journal: when a sync brings a newer version of it
  (its transcript or summary arrived, it was renamed; a rename here syncs as soon as
  Milton accepts it) its detail loads again. Loads answer in any order: only the latest
  one's answer is used, never one older than the version shown, and every action that can
  change the recording reloads the detail itself once it ends, so a detail whose last load
  failed never stays behind. A reload keeps what is shown
  (the spinner appears only before anything is), and a speaker name typed but not yet
  held by Milton stays in its field across reloads. A speaker is shown by the name the
  person gave them, the person recorded as "You" only until named. When it
  is deleted (here, on the web or elsewhere), the account changes or the person signs out,
  it closes.
- Settings: sign in with Milton (in the browser), sign out; the
  transcripts folder (Choose… refuses one on a volume sync cannot write safely, see
  Transcript sync) and Sync Now; default audio retention (`keep`, `30d`,
  `delete_after_stt`); whether AIs may read transcripts (`mcp_transcripts_enabled`); the
  period's quota. A setting Milton refuses goes back to what Milton holds.
- Every action the person takes (each row's Retry, Upload now, Add to this account, Reveal
  Audio, Discard, Delete again and Delete everywhere; the detail's actions and each speaker
  rename; the menu's add-recordings question and Open `~/Transcripts`; Settings' sign-in,
  sign-out, Open, Sync Now and each setting) says what came of it beside the control used:
  nothing when it simply worked, a note, or in stamp red why it did not happen. A view's
  buttons are off while one of its actions runs, except Sign in with Milton: clicking it
  again while the browser waits starts over, and only the newest attempt's result shows.
  Results and running actions are kept in the app's model (`AppModel.perform`), never in
  the view, since an action can remove the row or detail it was pressed in (Discard,
  Delete everywhere, Upload again, Retry, a sign-out or account switch) or the person can
  select another recording or close the window. A failure whose control is not on screen
  when it finishes (the detail is not the one the open library window shows, the row is
  in neither the menu nor the open library window, or Settings has closed) is also listed at the top of On this
  Mac and in the menu, with Dismiss, so it is seen without going back to it; a success is
  kept only beside its control.
- Each action takes what it acts on when it is pressed, or when its question opens (the
  detail's Delete and a row's Discard, whose question holds that value and nothing else
  until answered): the recording by its local id, or by the server id shown with the
  account shown; the recordings the add-recordings question listed; the transcripts folder
  shown; and, for Sign out, the sign-in shown. Nothing is looked up again from what is on
  screen when the question is confirmed or while the action runs, so a recording given a
  new server id, an account switch or a new sign-in meanwhile is never acted on in its
  place: an account change makes the action fail saying so (`RequestOwner`), and Sign out
  pressed for a sign-in a newer one replaced ends nothing and says so.
- Under the status, the menu and Settings list what is still wrong: the last problem with a
  recording itself (it could not start, stop or be saved; kept until the next recording
  starts or the account changes), and each background problem by where it came from
  (reading the recordings, checking ones left open, deleting discarded files, why Milton
  ended the sign-in, confirming the account, the transcripts folder, transcript sync).
  Each pass clears its own the next time it succeeds, so nothing listed is out of date.
- Colors come from the Carbon Copy theme (`packages/theme/base.css`), light and dark;
  timers and metadata are monospaced.

## Capture

- Mic: `AVAudioEngine` input with voice processing off. System audio (Dual track): a
  private Core Audio process tap of everything but this app, in a private aggregate device
  with drift compensation (a tap or device that fails to set up is destroyed again). Both
  are converted to 16 kHz mono 16-bit PCM, and the converter is flushed at stop so no
  track loses its tail.
- Every device and engine change (start, stop, the sleep seal, a configuration change,
  ending the probe) runs on one serial queue; samples are copied out of the device buffer
  inside its callback and converted and written on a second serial queue. At most 10 s of
  a track's audio may wait on that queue (a healthy writer is well under the 1 s
  checkpoint); beyond that storage is not keeping up, and capture fails as below.
- A capture failure (a write, the journal, a conversion, a device rebuild, storage
  falling 10 s behind, or no memory to copy or convert a buffer, the converter's tail
  included) stops the recording at once rather than dropping buffers: the
  inputs stop, what is queued is written, each segment is sealed as far as the disk
  allows, and the recording is marked `damaged` ("Recording stopped early" and the
  reason) for the person to Upload anyway or Discard. A recording ends once: the end a
  failure queues and the Stop that follows it (or any later seal) return the first end's
  result and touch no file or journal row, so an Upload anyway chosen in between stands;
  after the end, no checkpoint, anchor or device change writes to the recording either.
- A seal that fails (a segment that cannot be synced or read back to hash, or the journal
  refusing the commit) stays failed: Stop shows the error, the recording is marked
  `damaged` ("Cut short when saving failed") for Upload anyway or Discard, and a second
  seal throws the same error instead of reporting success. If the journal refuses even that
  mark, the recording stays `recording` and crash recovery holds it.
- An engine configuration change (a new input device or format) replaces the old tap and
  converter with ones for the new format, and the engine restarts. On the capture queue,
  after the old device's last buffer, the old converter's tail is written and the new
  clock's start is journaled at the track's sample count there; the next buffer anchors
  the new clock.
- The system tap's aggregate device stays bound to the output it was made on, so when the
  default output changes (headphones plugged in or removed) and the default system output
  is no longer that device, the system tap is rebuilt the same way: the old tap stops, its
  converter's tail is written and the new clock's start journaled there, a tap on the new
  output with a converter for its format comes in, and its first buffer anchors the new
  clock. A rebuild that fails is a capture failure.
- System-audio permission fails silently (the tap delivers zeros), so a private, muted
  tap of the app's own process listens for the first 3 seconds (at most 5) while the app
  plays a quiet tone. The tap starts before the tone and the tone stops first, so the tone
  is never heard; if the tap cannot start, no tone plays. Zeros on both mean the
  permission is off, and the UI says so.
- Each track gets a clock anchor (sample index, buffer host time) every 10 s, the index
  being where that buffer's first frame lands on the track. It is counted from the input
  frames given to the converter, whose sample-rate conversion starts with no latency
  (measured), not from what the converter has emitted, which lags by what it holds back
  (about 11 samples at 48 kHz and 12 at 44.1 kHz, so the two tracks would differ), and from
  where that converter took the track over, so a previous converter's tail moves anchors
  exactly as it moves the recording; a buffer that emits nothing still anchors its time. A device restart (above) is a discontinuity no alignment interpolates
  across; a device change that restarts nothing journals nothing.
  When packaging a dual-track recording with anchors on both tracks, both tracks go on one
  common timeline. Each track is a run of stretches, one per device clock; a stretch that
  started at least 10 ms after the previous one ended (a device restarting after a route
  change) leaves a gap of silence, and a smaller difference is the clocks disagreeing and
  is closed. The timeline is the mic's, with silence inserted for its gaps, so the mic
  FLAC can be longer than the mic samples captured. The system track is mapped onto it
  (its start offset as silence or trimmed samples, clock drift as a dropped or repeated
  sample where needed, its own gaps as silence), never resampled across two stretches and
  never stepping back. A trim time counts mic samples and moves with them. Anchors stay
  on this Mac: they serve only that mapping and are never sent.
- Silence auto-stop is shared by both tracks: a 20 ms frame counts when it is 9 dB above
  that track's adaptive noise floor and above −70 dBFS, three times within 300 ms. After
  14 minutes without activity the pill warns; at 15 minutes recording stops and both
  tracks are trimmed at the last activity plus 2 s. The silence buffers hold at most 30 s
  per track, and a track stalled for 2 s counts as silence.
- Recordings stop at 4 hours, the server's limit: by the detector, by a once-a-second
  check of elapsed time and samples (so a stalled track cannot defeat it), and in the
  packager, which never encodes more than 230,400,000 samples per track.

## Durability

- Audio goes into rolling 30 s CAF segments written by hand: the data chunk is open-ended,
  so a file cut short by a crash is still valid up to its last whole frame. A short or
  interrupted `write` is continued, so samples never shift; one that fails partway (a full
  disk) leaves the segment counting the whole frames its file holds, a torn half-sample cut
  off, so the seal after the failure journals exactly the file it hashes (a file that cannot
  even be measured is left `open`, for crash recovery to measure). Sealing patches the size and
  calls `F_FULLFSYNC`. Once a second every open segment is `F_FULLFSYNC`ed, and only then
  are all their durable frame counts committed together in one journal transaction (one
  sync per second, however many tracks), so the journal never claims more than a file
  holds. The clock anchors noted since the last checkpoint go in that same transaction (an
  anchor is no commit of its own), and the end of the recording journals any left; only
  packaging reads anchors, never while the recording is being written.
- One copy of the app runs per user: `LSMultipleInstancesProhibited`, and an exclusive
  `flock` on `app.lock` beside the journal taken before crash recovery, so a second copy
  never seals the first copy's live recording. The journal opens only through that held
  lock: if the lock file cannot be opened or locked, the app says why, keeps Start off and
  opens no journal, so it neither recovers, records nor uploads until it is opened again.
- The app's main actor never calls the journal. A journal write holds the journal's lock
  through SQLite's full-sync commit, so one stalled disk would otherwise freeze the menu,
  Stop, the sleep seal and the quit reply. The app's coordinator holds no journal: it
  reaches it only through `LocalStore`, an actor whose every call runs on its own serial
  queue (opening the journal at launch included) and returns finished values to show, so
  from the main actor each call is an `await` that suspends rather than blocks. Stop, the
  sleep seal and the quit reply await no journal call before doing what has the deadline.
  Only the capture path writes the journal directly, from its own queues.
- No journal call, Keychain call or long file work runs on Swift's shared cooperative
  threads either: each runs on a serial queue its owner keeps for it. `LocalStore`, the
  uploader, the transcript sync and the auth store are actors on queues of their own (the
  auth store's holds every Keychain call and the journal writes a sign-in makes: switching
  the active account and asking again about recordings made while signed out), and the
  capture path writes from the capture queues. Packaging,
  crash recovery and file digests (on a 4-hour call, about a gigabyte read and hashed) run
  on a dispatch queue of their own (`FileWork`), so the actor that asked stays free: a
  Discard or Delete everywhere during packaging cancels it, packaging stops at its next
  piece (a segment, or 64 Ki samples encoded, decoded or hashed), removes the FLAC it was
  making (never one made before) and leaves the recording sealed, and Discard goes on at once. Every long step there
  (hashing a FLAC or a recording's segments, crash recovery, the checks that a recording's
  audio is still intact) takes the stop request as a required argument and checks it
  between files and 1 MiB pieces, and work that was asked to stop always comes back
  stopped, so a stopped check is never read as changed or missing audio. Only a single
  segment as it is sealed, or one transcript, is hashed without one.
- The journal is SQLite (`~/Library/Application Support/MiltonVoice/journal.db`, WAL,
  `synchronous=FULL`, `fullfsync` and `checkpoint_fullfsync` on), in a folder excluded from
  Time Machine. It holds recordings, segments, anchors, device restarts, upload sessions with
  their confirmed offsets, each FLAC's size, SHA-256 and CRC32C, and per account and
  transcripts folder the sync cursor, manifest and failed items. It holds no token or key.
  What decides Retry and the words a held recording shows is a closed set the schema
  checks, never free text: why it ended or was held damaged (`sealed_reason`,
  `SealedReason`), and why it is held where that matters (`hold_reason`, `HoldReason`:
  Milton's retry limit, or deleted on Milton because its audio or upload is gone there or
  this Mac has none either), set and cleared in the same guarded step that moves it into or
  out of that state and allowed by the schema only there. A recording's last error is
  only words for the person; no code compares it. Once a recording's audio is gone (finalized, or discarded), every file first, its
  segment, anchor, device-restart and upload rows are deleted in one transaction, so the
  journal does not grow with every recording ever made and keeps no upload session URL
  (the capability to write to that session) after it is done; the recording row stays.
  Packaging reads anchors and device restarts through indexes on the recording (and track
  and sample index), and the status line's and upload pass's queries by state through one
  on `recordings(state, created_at)`.
- The journal has one schema, created whole in a new file and recorded there by its
  SHA-256, so any change to the schema is a different schema. Until launch nothing is
  migrated: a journal with another schema was written by a different build, and the app
  says so and leaves it (and every recording folder) exactly as it is, recording nothing
  until the person moves the folder aside.
- On sleep (`NSWorkspace.willSleepNotification`) the inputs stop first (within 0.2 s),
  then the capture queue gets 2 s to write what it holds, write the converters' tails and
  seal the open segments locally, with no network call. Only then is the recording sealed
  as whole. If the inputs would not stop in time (the device queue is busy, say with a
  start), the recording is cut short but loses nothing already captured: the capture queue
  still gets its 2 s to write all it holds and the tails, then the recording is marked
  damaged ("Cut short when the Mac slept"). If that has not finished in time, the handler
  does not wait: it marks the recording interrupted without taking the lock a stalled
  write holds and returns. The write in progress finishes, nothing more is written, and
  the end queued behind it seals what is on disk and marks the recording damaged, for
  Upload anyway or Discard. macOS documents no deadline
  for that notification; the 30 s it allows an IOKit client to acknowledge sleep (QA1340)
  is the bound these budgets stay well inside.
- A sleep while a recording is starting never lets it carry on across the sleep. Before
  its devices start, the start stops: nothing starts after the wake, and a recording
  already made for it is closed as a failed start (discarded only if provably empty).
  Once its devices are starting, the capture being started is sealed by the same sleep
  seal as a running recording; when its start returns it never becomes the active
  recording, its devices are stopped and its end is awaited, and a device start that had
  not begun by then starts no device.
- At launch, on wake and before each recording starts, crash recovery (off the main
  thread, one pass at a time) looks for recordings still
  `recording`: never sealed, because the
  app crashed or was killed, the Mac lost power, or a sleep seal never finished. Each is
  held as damaged with its files exactly as found, never treated as whole, since it was
  cut short at a moment nothing recorded: "Cut short" when every segment checks out, or
  "Cut short, with audio missing or changed" and what is wrong when a segment is missing,
  a sealed segment's SHA-256 changed, an open one holds fewer frames than the journal
  had made durable, or a segment's file is unreadable: it is there but cannot be opened,
  read or hashed (permissions, an I/O error, a folder in its place; the system's reason is
  shown), or an open one has bytes past a header this writer did not write. Unreadable is
  damage, never read as zero frames. A file counts as missing only when the system says
  there is no such file (`FileProbe`, an `lstat` answering `ENOENT`); a path it cannot look
  at is unreadable, never absent. Nothing uploads or deletes it until the
  person chooses. Upload anyway recovers the open segments (dropping a torn trailing
  frame; every open segment is synced to disk before the journal calls it recovered,
  whether or not this pass changed it, since one that already reads as repaired may be an
  earlier repair whose sync failed, and one that cannot be synced fails, leaving the
  recording held), seals the recording, and it is trimmed and encoded, its encode proved lossless,
  and uploaded; with an unreadable segment it refuses and the recording stays held with
  that file as found (finalize would delete it with the folder), for Reveal Audio or
  Discard. Until the person accepts its damage, only a recording whose files prove it holds no audio
  (`CrashRecovery.provenEmpty`: no frame journaled, and every segment file absent or no
  longer than its 68-byte header, which the writer writes before any sample) is sealed
  and closed by packaging as holding no audio.
- One recording never stops a recovery pass: if the journal refuses to hold one, it stays
  `recording` (listed with Reveal Audio and Discard, as above), the reason is shown, the
  pass goes on to the others, and the next pass tries it again. Only cancellation (Quit)
  or a journal that cannot list the recordings left open ends a pass early, and only such
  a pass that did not finish makes Start refuse, saying why. Start waits for the pass so
  that none runs while its recording is being made.
- No path recovers, encodes or uploads a recording this copy may still write to. The
  journal keeps the recordings whose `RecordingSession` is still live, from its creation
  until its seal, failure or release, and crash recovery and packaging check it first: the
  launch and wake passes skip such a recording, and Upload anyway or Retry on it says "this
  recording is still being saved on this Mac; try again in a moment". This covers a stalled
  write still running after an interrupted sleep seal and a Stop still sealing.
- Packaging checks again: every sealed or recovered segment must be on disk with its
  journaled SHA-256 before a track is encoded, or the recording is marked `damaged` and no
  shorter FLAC is made; so is one with a segment the journal never recorded as sealed,
  unless that segment provably holds nothing. Upload anyway encodes what is there, with a missing segment as
  silence so the tracks keep their timeline. Each segment keeps its own place on its track,
  from its start to the next segment's start and at most its journaled frames: one that
  changed and now holds more gives only its first frames (what is past them is left out, so
  nothing after it moves later or is cut off at the 4-hour limit or the trim), and one that
  holds less is followed by silence to its place's end. A track left with no audio at all
  (every segment of it lost) goes as silence as long as the other track, so the other
  side's audio still uploads and Milton finds no speech on the silent one. A segment file
  that is there but cannot be
  read is never encoded around, even after Upload anyway (finalize would delete it with the
  folder): the recording is held `damaged` with the system's reason and the file as found.
- What the person accepted is never held again: once Upload anyway sealed the recording
  (`damage_accepted`), a segment whose file is gone or no longer than its header, or whose
  place holds no frame (recovery found none in its file), gives nothing, and that alone is
  no reason to hold it, since the next Upload anyway would find the same loss. A track whose
  every segment gives nothing goes as silence; a dual-track recording's system track that
  never saved a frame (its files prove it empty as above) is dropped and the recording
  uploads as mic only; and a recording where no track has any audio, proved empty or lost
  and accepted, is closed as holding no audio (`no_audio`, deleted from this Mac) and Retry
  says so. Before the person accepts, no frame counted with files that do not prove it
  holds the recording `damaged` ("Audio missing or changed") with every file kept. One test
  runs Upload anyway over every case of one track's segment (open or sealed; intact,
  missing, truncated, longer than journaled or unreadable; with or without durable frames)
  and checks the uploaded FLACs sample for sample.

## Upload

- FLAC is encoded with Core Audio's own encoder (16 kHz, mono, 16-bit), streamed so a
  4-hour track never sits in memory, and checked: the decoded samples' SHA-256 equals the
  source's and STREAMINFO is the format the server accepts. Core Audio's encoder writes no
  audio frame for fewer than 4,608 samples (a 42-byte file no decoder opens; measured on
  macOS 27.2), so a shorter track is padded with silence at its end to 4,608 samples (0.29
  s). Its path is journaled before
  the file is made, and its size and digests only after it is `F_FULLFSYNC`ed. It is encoded
  into a file of its own beside the FLAC (`<track>.encoding.flac`) and renamed over the FLAC
  only once proved, the folder synced, so a FLAC already there is never deleted or
  overwritten first; a failed or cancelled encode removes only its own file. A track whose
  FLAC an earlier pass proved (the file matches its journaled size, SHA-256 and CRC32C) keeps
  that FLAC and is not encoded again, and its segments are not checked, even if they were
  lost since; a FLAC that cannot be read to find out stops packaging rather than be replaced. A dual-track recording whose system track provably
  captured nothing uploads as mic only. Uploading right after encoding, in the same pass, checks
  only each FLAC's size, since encoding has just proved its digests; any later pass, or the
  first after a relaunch, hashes the file again before sending it.
- `POST /v1/recordings` declares each track's size and CRC32C. Each track then goes to its
  Cloud Storage resumable session in 8 MiB `PUT`s (`Content-Range`), the last carrying
  `x-goog-hash: crc32c=`; a dropped connection is resumed from a `bytes */N` probe (308).
  A session opened before the current pass (after a crash, sleep or relaunch) is probed
  the same way before anything is sent, whatever offset the journal holds, since Cloud
  Storage may have taken a chunk whose offset was never committed: no byte goes twice.
  Because of that probe, the offset saved after each chunk is only a hint and is committed
  without a disk barrier of its own (`synchronous=NORMAL` for that commit only); opening
  the sessions, finishing a track and marking the recording uploaded keep the full sync.
  More than three 308s in a row that do not move the offset stop the upload. The Mac
  never sends its sign-in to Cloud Storage.
- Audio goes only to a session URL starting
  `https://storage.googleapis.com/upload/storage/v1/b/`, checked when the voice API hands
  it out and again before every `PUT` and probe. The voice API's address is
  `https://voice.meetmilton.com` unless `voiceAPIBaseURL` names HTTPS on `meetmilton.com`
  or a subdomain (loopback HTTP only in a debug build). No HTTP redirect is ever followed.
- The Mac re-checks the FLAC's size and SHA-256 before uploading. If it changed (or is
  provably missing) and the segments are intact, the recording is encoded again from them
  (under a new recording id); otherwise it is held for the person. A FLAC or segment that
  cannot be looked at or read is neither: the upload waits and tries again.
- Local audio is deleted only when `POST …/finalize` answers 200 for this recording's own
  id with `transcribing`, `transcript_ready`, `summarizing`, `ready` or `summary_failed`.
  Anything else keeps it. That answer is first claimed in the journal: the recording
  becomes `finalized` in one guarded step, only while it is still `uploaded` or
  `quota_paused` under the id accepted (`RecoveryJournal.markAccepted`). A sync tombstone
  or Discard that moved it first wins and its audio stays; once it is `finalized`, neither
  can move it. Only then are its files deleted. A `finalized` recording that still has
  segment or upload rows is one whose files could not all be removed: it says "On Milton,
  but this Mac's copy of its audio could not be removed yet" with the reason, and every
  upload pass removes the rest, as it does for discards (`finishPendingDiscards`). A network error, a 5xx or a 429 waits and retries with backoff
  (1 minute doubling to 1 hour); a refused credential signs out (see Sign-in) and keeps
  the recording as it is; a refusal retrying cannot fix (another 4xx, such as
  `invalid_flac` or a CRC mismatch, `failed`, or a failed check) is held
  as needing attention for Retry; `200 quota_paused` waits for Retry.
- When finalize answers `200 failed` (Milton holds the audio but could not transcribe it),
  the recording is held as "Transcription failed on Milton" with its audio kept. Retry then
  calls `POST /v1/recordings/:id/retry` instead of asking finalize again, which would only
  answer `failed`: `200` with a stage under way (`transcribing`, `transcript_ready`,
  `summarizing`) goes back to finalize, which deletes the local audio once it answers an
  accepted status, and `quota_paused` waits. `409 not_retryable` asks finalize again.
  When Milton will never transcribe its copy, this Mac's is offered by its state. With
  the audio on this Mac still matching its checksums, `409 audio_gone` marks the recording
  deleted on Milton ("Milton no longer has its audio") and `429 retry_limit` (a fixed
  count per recording, so waiting never helps) keeps it held saying so; either way Retry
  becomes Upload again, which sends this Mac's copy as a new recording. With this Mac's
  copy changed since it was recorded, either holds it damaged under a new server id
  ("Audio missing or changed", with why), for Upload anyway, Reveal Audio or Discard,
  since a check of it could never pass.
- Every change of a recording's state names the states it expects, in the journal's own
  `UPDATE … WHERE state IN (…)`, so a step that finishes after a network call never
  overwrites what a Discard, a Delete or a sync did meanwhile; that step stops instead.
  Discard and Delete everywhere go through the uploader, which first cancels any upload of
  that recording in flight and waits for it to stop (and for any a Retry started meanwhile). A chunk `PUT` that cancelling cuts
  short stops the upload at once: it is not a dropped connection, so it is never retried,
  paused on or probed.
- A recording's server id can change under it (a new one when an upload session expires,
  on a taken id, or when a sync tombstone sends it again), so everything this Mac does to a
  recording it holds names it by its local id. Delete everywhere on a held recording stops
  its upload, then in one journal transaction reads the server id it has now, notes the
  deletion for that id and marks it `discarding` (after which no id is ever given to it),
  discards this Mac's copy and sends the DELETE for that id
  (`LocalStore.deleteEverywhere(localID:account:shownAs:)`). Delete in the library's detail
  goes this way when this Mac holds the recording shown, and if the recording has another
  id by then, the id shown is deleted on Milton too, done only when both are: both
  deletions are noted in that same transaction, before either is sent, and each note is
  cleared only by its own confirmation, so a crash between them leaves the other listed;
  otherwise, as Delete on Milton again
  does, it deletes the server id chosen, and a local recording that had that id is deleted
  with it only if it still has it once its upload has stopped. A sync tombstone, opening an
  upload's sessions and marking finalize asked each act only while the recording still has
  the id they are about, and finalize's acceptance deletes this Mac's audio only if the
  recording still has the id Milton accepted.
- An expired session (404, 410 or 499), a taken id, or a recording the server reaped before
  finalize was ever asked starts the upload again under a new recording id from the FLAC
  on disk, backing off exponentially if it fails again. A first finalize answered 404 is
  such a reaped upload: Milton never took a finalize, so its asked mark is cleared and the
  upload starts over. Every new id names the id it replaces and why
  (`RecoveryJournal.ReuploadReason`), and is given only while the recording still has that
  id and is in a state that reason allows; the automatic ones (an expired session, a taken
  id, a stale-upload tombstone) never once finalize has been asked. Keeping the id when only
  the upload sessions are gone (Milton opening fresh sessions for the same id) is left for
  after the release: the person's Upload again after a deletion on Milton needs a new id in
  any case, so the id change stays either way. Once finalize has been
  asked, a missing server copy (a 404 from finalize, an upload session gone, or a deletion
  from sync) may have been accepted and deleted elsewhere: the audio is kept as deleted on
  Milton ("Milton no longer has its upload" for a session gone) for the person to upload
  again or discard, never re-uploaded on its own. Only the person's Upload again takes a
  recording out of deleted on Milton. If this Mac no longer holds
  any of its files either (an accepted finalize's cleanup that a crash cut off before the
  recording was marked finalized, then a deletion on Milton), it is held saying so, for
  Discard, rather than claiming the audio is still here.
- Recordings belong to the account confirmed when they were made; one made signed out (or
  before Milton confirmed the sign-in) uploads only after the person adds it to an
  account. Only the signed-in account's recordings upload. Every voice API call names the
  account it is made for, with no default (`RequestOwner`): an upload or finalize the
  recording's owner, a sync page the cursor's account, and what the person does in the
  library or Settings the account shown when they acted. The credential is checked to
  belong to that account before the request is sent and again before a retry after a
  refresh, so switching accounts mid-flight sends nothing under the new account and
  overwrites none of its sync state; the step stops and the person sees why. Local changes
  made for an account (adding the recordings made while signed out) are checked the same
  way, with no sign-in or sign-out between the check and the write; and each read of the
  library, sync cursor or manifest names its account rather than taking whichever is
  active by then. The one call made before any account is known, the account check after
  sign-in, is made for that sign-in's credential only. Another account's recordings stay on this Mac untouched
  until that account signs in again. An account is the Milton account id
  `GET /v1/settings` names (`account_id`), so two sign-ins to the same account, or a grant
  revoked and replaced by a new sign-in, are the same account.

## Sign-in

- The app has its own credential, for the voice resource, never the MCP credential AIs
  hold. OAuth 2.0 with PKCE (S256) against `auth.meetmilton.com`: discovery, dynamic
  registration as a native public client whose body names
  `"resources": ["https://voice.meetmilton.com"]` (the auth service links a client to the
  voice resource only when its registration asks), the authorize page in the browser with
  `resource=https://voice.meetmilton.com` (no trailing slash) and scopes
  `offline_access milton:voice`, and a listener on `http://127.0.0.1:<port>/callback` that
  answers a callback with another `state` 400 and keeps waiting. It reads each connection
  until its request line ends, however TCP splits it (at most 16 KiB, within 5 s); one that
  closes, stalls or sends more first is closed unanswered and the sign-in keeps waiting. The page shown after a
  good callback says the app received the approval and to return to it to finish
  signing in, since the code exchange and account check are still to come. The code exchange and
  every refresh send the same resource. Discovery must name the issuer
  `https://auth.meetmilton.com/api/auth`, and every endpoint must be HTTPS on its origin.
  Each request checks again the endpoint it is about to use (`OAuthClient.checkedEndpoint`):
  a refresh reads its token endpoint from the Keychain item, and one that fails the check is
  never sent the refresh token; the grant ends and the app asks for a new sign-in.
  The registered client id is kept per issuer and resource and reused, so signing in again
  registers no new client, and a client registered for another resource is never reused.
  Each registration is a permanent row on the auth service, so a kept client is forgotten
  only when the auth service says it does not know it (`invalid_client` or
  `unauthorized_client`); a Deny, a refused code, a timeout or a network error keeps it.
- Signing in is by browser only: no connection key can be pasted, and the voice API
  accepts none. Allow on the auth service's "Sign in to Milton Voice" screen, which offers
  no permission choice, gives this app full control of Milton Voice: uploading
  recordings, reading every call transcript, renaming speakers, deleting recordings and
  changing the Voice settings, including whether AIs may read transcripts.
- One browser sign-in runs at a time: starting another or signing out closes the older one's listener, and an older one whose code arrives anyway keeps none
  of its tokens, so an abandoned browser tab never replaces the account signed in since.
- A credential becomes the active account only once `GET /v1/settings` names its
  `account_id`, checked as soon as a browser sign-in returns and again on every upload
  pass (`AccountSession`, the path the tests drive too); confirming the account already
  active only reads the journal, and only a switch writes it. What the app
  shows as signed in and active is read from the auth store each time, never kept as a
  separate flag. A refusal (below)
  signs out again with the reason; an answer without `account_id`, or a network error, keeps it
  signed in but not yet confirmed, with nothing uploading until a later check succeeds (an
  account confirmed before stays active). Every voice credential may write, so nothing
  else is asked of the answer. The account id is kept with the credential in its Keychain item, and a check
  overtaken by a newer sign-in or sign-out changes nothing.
- Credentials live only in the Keychain, as one item, so the access and refresh tokens
  always change together. The item asks for
  `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, but in the file-based login keychain
  the app uses, macOS does not enforce that attribute: the item is protected by the login
  keychain's lock and the item's access control instead.
- Refresh is single-flight: however many requests find the token expired or get a 401,
  one refresh spends the single-use refresh token and every caller waits for its
  successor, which is kept in the Keychain first (or, if the Keychain refuses, in memory
  until the next request saves it). A network error keeps the grant.
- The voice API accepts only voice credentials, so after sign-in a 401 that one refresh
  does not cure, or any 403 but `voice_disabled` (an account without voice, not a
  credential problem), means the credential was revoked or is not a voice credential. So
  does a refresh the auth service refuses for good (`invalid_grant`, `invalid_target` for
  a grant not for the voice resource, `invalid_client`, `unauthorized_client`,
  `invalid_scope`). Either way the app signs out and says why in plain words, and every
  local recording stays exactly as it was (no backoff, not held for attention) until a
  sign-in to its account uploads it. Each sign-in, sign-out and expiry starts a new
  generation, and a refresh from an older one changes nothing, so a late refresh never
  overwrites a newer sign-in or clears a fresh grant.
- Sign out ends the sign-in on this Mac at once (the Keychain item is deleted, and the
  screen shows signed out), whatever happens next. Then the app sends one POST to the
  revocation endpoint discovery named at sign-in (`revocation_endpoint`, checked like the
  other endpoints, and again before it is used) with the refresh token,
  `token_type_hint=refresh_token` and the client id alone, as the auth service lets a
  public client revoke its own token, so the 30-day refresh token can never be used again.
  It waits at most 5 s (the person is waiting on the button; a reachable auth service
  answers well within it). If the auth service did not answer 200, Sign out's note says
  "Signed out on this Mac. Milton may still list it under Connected AIs until you
  disconnect it there." A credential Milton refused or that expired is signed out without
  this request: its grant is already unusable.
- When the Milton account is deleted elsewhere (on the web, or by Milton), its credential
  is refused and the app signs out as above. By design it keeps every recording held on
  this Mac and every transcript file in the transcripts folder: they are the person's
  copies, and nothing on this Mac deletes them because the account is gone. The recordings
  keep that account's id in the journal and never upload to another account (signed in as
  another, they are listed as another account's); the transcript files stay until the
  person removes them.

## Transcript sync

- `GET /v1/sync` is paged from a saved cursor, which moves only past items applied. One
  run at a time, so pages never interleave: a call made while a run is in flight asks it
  to pass once more from the cursor it has reached and shares its result, so what the
  caller just changed on Milton (a rename, a delete) is fetched whatever page the run was
  on. Before fetching, the engine verifies the transcripts folder is writable. An item
  whose id is not a lowercase UUID is skipped, and one no newer than what was applied for
  its recording, or older than a deletion of it the library holds, is stale and ignored,
  so an older item never brings a deleted recording's transcript back.
  A per-item error holds the cursor just before it while the rest of the page still applies;
  after five failed tries it is parked: the cursor moves past it, but it stays listed in
  the journal and the app says how many could not be saved. Sync Now in Settings fetches
  the parked items again from just before the oldest (the saved cursor never moves back),
  stopping once every parked item has come by (the feed lists each recording once, at its
  latest change) rather than walking every page up to the cursor, and writes each one once
  whatever blocked it is fixed; a newer item for the same
  recording that applies also clears it. Five tries is enough for a passing error (a file
  briefly locked) and few enough that one bad item never stalls the rest for long. A systemic storage error (unwritable folder,
  read-only volume, out of space, or SQLite failure) stops the page immediately and never
  skips items.
- Each item's bookkeeping (library row, manifest, failed tries) is one transaction, after
  its file is written (or its failure noted, the library row still recorded), committed
  without a disk barrier of its own (`synchronous=NORMAL` for that commit only); the page's cursor commit,
  at `synchronous=FULL`, makes the whole page durable with one barrier, and a page cut
  short by a crash is applied again from the cursor. Capture commits, and every upload
  commit but a chunk's progress (see Upload), are always `FULL`.
- The cursor, manifest and failed items belong to one account and transcripts folder, and
  the cached library to one account; switching never clears another's. Choosing another
  folder or switching accounts invalidates and cancels any running sync, so a stale page
  never writes into the new pair, and the new pair's sync starts only once the old run
  has stopped (it may be finishing one file), so two never write one folder at once. A folder or account never synced starts from the
  beginning; switching back carries on where that pair left off, so a recording deleted
  on Milton meanwhile still has its unmodified file moved to `.trash`.
- Each recording has one file, `YYYY/MM/YYYY-MM-DD-HHmm-<first 8 of its id>.md` in the
  Mac's time zone when first written, so a retitle keeps it. Writes go to a temp file
  beside it, `fsync` (not `F_FULLFSYNC`: a transcript is a copy Milton can send again,
  and a drive-cache flush per file is what made a first sync of hundreds crawl) and
  `rename()`. So a power cut just after a write can leave that transcript damaged, and
  nothing checks the files already written: a damaged file is noticed only when an item
  for that recording is applied again, which happens when its page is replayed before the
  journal kept its manifest, or when Milton's copy next changes (a new title or summary,
  Re-summarize). Then it is treated as edited by the person: it stays, and Milton's text
  goes beside it as a conflict file. A damaged file cannot be told from the person's own
  edit, so it is never replaced. Milton's text is always in the library window, and
  choosing another transcripts folder in Settings writes every transcript there afresh
  (a folder never synced starts from the beginning).
- A file is replaced only while its SHA-256 is the one Milton last wrote. If the person
  edited it, their file stays and the server's version is written to
  `<stem>.conflict-YYYYMMDD-HHmmss.md`, with `-2`, `-3`… so no conflict file is
  overwritten; the same text already in a conflict file beside it is not written again.
  No check before a rename can close the moment in which an editor saves, so the replace
  itself never overwrites: Milton's version is swapped into place atomically
  (`renamex_np` with `RENAME_SWAP`) and the file it displaced is moved to `.trash` under
  the transcript's name and hashed there. Milton's last version stays in `.trash`, never
  deleted, since an editor that opened the transcript before the swap may still save into
  it. Anything else is the person's save: it is kept beside the transcript as a conflict
  file holding their text, and the app says so. A file the person removed just before the
  swap gets Milton's only if nothing appeared there meanwhile (`RENAME_EXCL`); a save that
  did keeps the place. A file is never moved onto another. A file the person deleted is
  written again only when the server's text changes.
- So the transcripts folder must be on a volume that swaps atomically and renames without
  replacing (APFS and Mac OS Extended do). Each sync engine, before its first write, and
  Settings, before it takes a folder, probe the folder itself with two empty temp files
  (a swap, then an exclusive rename onto the other), never trusting the volume's name
  (`TranscriptSyncEngine.checkFolder`). On any other volume sync writes nothing and the
  app says "Milton Voice cannot keep transcripts in this folder. Choose a folder on this
  Mac's disk."; Settings refuses such a folder with the same words and keeps the one in
  use. There is no fallback for other volumes.
- A crash between writing and settling can leave a temp file
  (`.<name>.milton-XXXXXXXX.tmp`, which after a swap holds the file it displaced) beside a
  transcript. Each run starts by settling them as displaced files: Milton's (its
  last version, or a new version that never reached its place) goes to `.trash`, and
  anything else may be the person's save and is kept beside the transcript as a conflict
  file and reported. Nothing is journaled for them: the file is the record.
- Where a sync kept the person's edits (a save displaced by Milton's update, an edited
  transcript of a recording deleted on Milton, Milton's update saved beside an edited
  file), the app lists each with its path under On this Mac and in the menu until the
  person dismisses it. The list is in memory: a relaunch clears it, never the files.
- On a deletion, an unmodified file moves to `~/Transcripts/.trash/` and an edited one stays,
  flagged `tombstoned_local_edit`. The file is hashed again after the move, so one saved in
  between goes back in place (or, if a new file took the place meanwhile, stays in `.trash`
  and is reported there) rather than being trashed as unedited. A transcript that cannot
  be looked at (its folder unreachable) is not taken for gone: the deletion fails like any
  item and is tried again, so the cursor never moves past it with the file left in place. Audio the journal still holds under that id is never
  deleted (a recording folder that cannot be looked at counts as holding audio): uploaded again under a new id if finalize was never asked (the Mac was offline
  over a day and the server reaped the stale upload), otherwise kept as deleted on Milton
  (see Upload). Deleting from the app discards the local audio first, so its own deletion
  is never re-uploaded.

## Bundle

`apps/mac/scripts/bundle-app.sh` builds release and assembles `.build/MiltonVoice.app`
with `Support/Info.plist` (`com.meetmilton.voice`, `LSUIElement`,
`LSMultipleInstancesProhibited`, and only the microphone and system-audio usage strings). It signs ad hoc unless
`MILTON_VOICE_SIGN_IDENTITY` names a Developer ID identity, which adds the hardened runtime
and `Support/MiltonVoice.entitlements` (audio input). No key is in the repository.

## Unverified

Checked only by hand or not at all, because tests cannot reach the hardware or services:

- live capture on real devices: the process tap, the permission probe (that the tone is
  never heard) and its prompts, AirPods and Bluetooth route changes mid-call, the engine
  restart after a configuration change, the system tap rebuild after an output change
  (only the decision to rebuild is tested), drift on real clocks, and the restart gaps the
  packager keeps as silence (tested only with written anchors, never with a real device
  restart), and where each anchor lands (the converter's lack of latency and look-ahead
  were measured on synthetic 48 kHz and 44.1 kHz buffers, never with real devices' buffer
  sizes and timestamps);
- a real full disk: a write that fails partway is tested with the process's file-size
  limit, which stops a write the same way, never with a full volume;
- starting and stopping the devices from a global queue instead of the main thread
  (built from Apple's documented behavior, never run with real devices), and Quit,
  logout, restart and shutdown waiting for the seal (only `QuitSeal`'s decision and budget
  are tested; the delegate's `.terminateLater` and reply have never run, nor a second
  termination request arriving while one waits);
- the sleep seal's timing on a real sleep with live devices (whether 2 s to drain and seal
  is ever needed, or ever too little), the interrupted seal against a disk that really
  stalls (tested only with writes slowed inside the session's lock), a sleep arriving while
  real devices start (only the seal with the device queue held busy is tested; the app's
  handling of the start around it has never run), and resuming after real sleep and
  network loss;
- how long a first sync of hundreds of transcripts takes now: one disk barrier per page
  is by construction, not measured;
- that the library opens and scrolls a call of several thousand turns smoothly: the
  transcript's rows are children of the detail's lazy stack, so only those on screen are
  laid out, by construction; no long call has been opened in the running app;
- the folder probe on a real volume without swap or exclusive rename (a network share,
  FAT or exFAT): the tests run on APFS, where it passes, and the refusal is tested with
  the renames answering `ENOTSUP` as such a volume does; and real editors saving into the
  window (tested with one simulated atomic save made by the test's own `FileMoves`, the
  rename the engine is given, just before the swap);
- that the main actor stays free in the running app while the journal is stalled: the
  tests hold the journal's lock and show a read through `LocalStore` waits off the main
  actor, but no real stalled disk has been tried, and the will-sleep seal still waits on
  the main thread by design, up to its 0.2 s and 2 s budgets;
- the sign-in: the app has never signed in against the real auth service, only against
  an in-process fake. Not observed: that registration with `resources` links the client to
  the voice resource, that the authorize page accepts the loopback redirect with
  `offline_access milton:voice` and shows the "Sign in to Milton Voice" screen, that the
  code exchange and refresh return voice tokens the voice API accepts, a later sign-in
  reusing that client with another port, what the real services answer a refused
  credential (the voice API's 401 or 403, and the auth service's refresh refusals, assumed
  to be those listed under Sign-in), that the real revocation endpoint accepts Sign out's
  request and that revoking the refresh token removes the Mac from Connected AIs (built
  from `apps/auth/src/provider-guards.ts` and tested against the fake), and the real
  Keychain;
- the app against the live voice API (`voice.meetmilton.com`, the `voiceAPIBaseURL`
  default) and its real Cloud Storage session URLs: a script has uploaded through them,
  the app has not. Its account check (`account_id` in `GET /v1/settings`) and Retry on
  Milton's copy (`POST /v1/recordings/:id/retry`, including after finalize answered
  `failed` and the `audio_gone` path to Upload again) are built to the agreed contract and
  tested only against fixtures;
- the app target itself has no tests: how the menu shows sign-in, held recordings and
  their messages, the Discard question's wording and Delete everywhere, the library
  detail reloading and closing as sync changes it, each action's result shown beside its
  control (and the detail staying open when Delete fails), a failure listed with Dismiss
  once its row or detail is off screen (`AppModel.perform`, which relies on the library
  and Settings windows' `onDisappear` running when they close), the still-on-Milton entries' Delete
  on Milton again and Dismiss, the problems listed and
  cleared under the status, a recent recording opening in the library, and the message
  when the instance lock cannot be taken are checked only by building it; the app has not
  been launched in this work. The decisions behind them run in `MiltonVoiceCore` and are
  tested there (which library may be shown, the upload status counts, Delete
  everywhere's outcome and the entry it keeps from before it starts); the detail's reload and
  close, which control a result belongs to, and the mapping of outcomes to words, are not;
  nor are the detail's ordering of loads and its typed speaker names kept across reloads,
  the speakers' labels, the account switch clearing what was shown, the kept-edit list,
  and the sync engine replaced only after the old run stops;
- notarization, Developer ID signing and the app's look on screen.
