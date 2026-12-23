import AppKit
@preconcurrency import AVFoundation
import MiltonVoiceCore
import Observation
import SwiftUI

/// The app's one coordinator: capture, uploads, transcript sync, auth, sleep and wake, and
/// permission state, published to the menu bar, pill, library and settings. It holds no
/// journal: every journal read and write goes through `LocalStore` and is awaited, so the
/// main actor never waits on a disk sync (the capture path writes from its own queues).
@MainActor @Observable
final class AppModel {
    // MARK: Wiring

    /// The journal's one way in; nil until it has opened (or if it could not).
    private(set) var store: LocalStore?
    let auth: AuthStore
    let api: VoiceAPIClient
    /// Sends the audio to Cloud Storage's upload sessions (`UploadManager`).
    @ObservationIgnored private let storage: HTTPTransport
    /// Where the capture mode and transcripts folder are kept.
    @ObservationIgnored private let defaults: UserDefaults
    /// The launch (`launch`): journal, sign-in, recovery, the first pass. Tests wait on it.
    @ObservationIgnored private(set) var launching: Task<Void, Never>?
    private var uploads: UploadManager? { store?.uploads }
    private(set) var sync: TranscriptSyncEngine?
    /// The replaced sync engines' stops, chained (`rebuildSync`).
    private var stopping: Task<Void, Never>?
    /// Bumped on every change of folder or account, so a sync engine made for an older one is dropped.
    @ObservationIgnored private var syncGeneration = 0
    /// Sign-in and Milton's account check, as `AccountSession` runs them (with the journal
    /// once it is open).
    private var account: AccountSession { store?.account ?? AccountSession(auth: auth, api: api, journal: nil) }
    /// Orders snapshots: one that finishes after a newer one was asked for is dropped.
    @ObservationIgnored private var refreshAsked = 0
    @ObservationIgnored private var refreshShown = 0
    @ObservationIgnored private var sleepController: SleepSealController?
    @ObservationIgnored private var capture: CaptureEngine?
    @ObservationIgnored private var session: RecordingSession?
    @ObservationIgnored private var background: Task<Void, Never>?
    @ObservationIgnored private var countdown: Task<Void, Never>?
    @ObservationIgnored private var silenceStopDeadline: Date?
    /// Recordings whose capture failed, with why: marked `damaged` before any crash recovery
    /// runs, in case the journal refused that mark when capture stopped.
    @ObservationIgnored private var failedCaptures: [String: String] = [:]
    /// Captures still ending off the main actor (a stop sealing, or the end an interrupted
    /// sleep seal queued), by recording: Quit waits for them. Crash recovery and Upload
    /// anyway refuse a recording its writer still holds (`RecoveryJournal.requireNoWriter`).
    @ObservationIgnored private var ending: [String: Task<Void, Never>] = [:]
    /// Held for the life of the app: one running copy per user (MiltonVoiceApp). The journal
    /// opens only through it.
    @ObservationIgnored private let instanceLock: InstanceLock?
    /// Why this copy cannot record or open its recordings at all (the instance lock or the
    /// journal could not be opened): shown for as long as the app runs, with Start off.
    private(set) var unavailable: String?
    @ObservationIgnored var pill: FloatingPillController?

    // MARK: Published state

    var isRecording = false
    /// From the click on Start until capture runs or fails to start, so a second click (say
    /// while the microphone prompt is up) and crash recovery never touch the recording being
    /// started.
    var isStarting = false
    /// Set once the app is ending: no recording starts after it.
    private(set) var isQuitting = false
    @ObservationIgnored private var starting: Task<Void, Never>?
    /// Set once a start in flight has finished checking recordings left open and goes on to
    /// make its recording and start the devices: only then does Quit wait for it.
    @ObservationIgnored private var startMakingRecording = false
    /// The capture a start in flight is bringing up, from just before its devices start until
    /// it is the active recording or has failed, so a sleep meanwhile seals it (`sealForSleep`).
    @ObservationIgnored private var startingCapture: CaptureEngine?
    /// Set by a sleep that arrived while a start was in flight: that start then never makes
    /// its recording the active one (`start`).
    @ObservationIgnored private var sleptWhileStarting = false
    var recordingStartedAt: Date?
    var levels = CaptureEngine.Levels()
    var captureMode: CaptureMode {
        didSet { defaults.set(captureMode.rawValue, forKey: "captureMode") }
    }
    /// Seconds until the silence auto-stop, while the 14-minute warning shows.
    var silenceCountdown: Double?
    var micPermission: AVAuthorizationStatus = CapturePermissions.microphone
    var systemAudio: SystemAudioPermissionDetector.Verdict = .pending
    /// The signed-in credential's summary (shown even before Milton confirms its account).
    /// Set only from the auth store (`showAuthState`).
    private(set) var signedIn: String?
    /// The verified Milton account id recordings upload to; nil until `GET /v1/settings`
    /// has named it (`AccountVerification`). Set only from the auth store (`showAuthState`).
    private(set) var accountKey: String?
    /// The auth store's sign-in generation shown (`AuthStore.authGeneration`): Sign out acts
    /// on this sign-in, never on a newer one that took its place before it ran.
    private(set) var authGeneration: UInt64 = 0
    /// The menu's upload status: what is running, else what the last snapshot counted
    /// (`Snapshot.uploadStatus`: every recording not yet safely on Milton).
    var statusLine: String {
        if savingForQuit { return "Saving the recording…" }
        guard let snapshot else {
            if unavailable != nil { return "Recordings unavailable" }
            return problems[.recordings] == nil ? "Opening…" : "The recordings on this Mac could not be read"
        }
        if uploadPasses > 0, !snapshot.waiting.isEmpty { return "Uploading…" }
        if let uploadFailure { return "Not uploading: \(uploadFailure)" }
        return snapshot.uploadStatus(signedIn: signedIn != nil)
    }
    /// The last snapshot read (`refreshLocal`).
    private var snapshot: LocalStore.Snapshot?
    /// Upload passes running now.
    private var uploadPasses = 0
    /// Why the last upload pass could not even list what to upload.
    private var uploadFailure: String?
    private var savingForQuit = false
    /// The last thing that went wrong with a recording itself (it could not start, stop or
    /// be saved): true of that recording whatever happens after, so it stays until the next
    /// recording starts.
    var lastError: String?
    /// Background work that went wrong, by where it came from. Each pass sets its own entry,
    /// and clears it the next time it succeeds, so nothing shown is out of date.
    enum Problem: CaseIterable { case recordings, recovery, discards, signIn, account, folder, sync }
    private(set) var problems: [Problem: String] = [:]
    /// What the menu and Settings list under the status, most lasting first.
    var notices: [String] { ([lastError] + Problem.allCases.map { problems[$0] }).compactMap { $0 } }
    /// The five newest recordings for the menu; the library window pages through the journal.
    var recent: [RecoveryJournal.LibraryRow] = []
    /// Bumped whenever the local state is re-read, so an open library window reloads its page.
    var libraryRevision = 0
    /// A recording the menu asked the library window to open (one of the five recent); the
    /// window takes it and clears it.
    var libraryOpenRequest: String?
    /// This account's recordings held on this Mac for the person: paused, stopped, damaged
    /// or deleted on the server.
    var attention: [RecoveryJournal.Recording] = []
    /// This account's recordings not yet on Milton that wait for no one: being saved, or
    /// waiting to upload (due now or backing off). Listed in the library's "On this Mac".
    var waiting: [RecoveryJournal.Recording] = []
    /// Every recording on this Mac the library lists with its actions, but another account's.
    var onThisMac: [RecoveryJournal.Recording] { cleanup + attention + waiting + unowned }
    /// Recordings that belong to another account: kept, never uploaded here.
    var otherAccount: [RecoveryJournal.Recording] = []
    /// Recordings the person discarded or deleted whose files could not all be removed yet:
    /// listed (whatever their account) until they are, and tried again on every pass.
    var cleanup: [RecoveryJournal.Recording] = []
    /// Recordings made while signed out: kept on this Mac until the person adds them to an
    /// account (asked once per sign-in, `askToAddUnowned`) or discards them.
    var unowned: [RecoveryJournal.Recording] = []
    /// Recordings left `recording` with no writer in this copy (`Snapshot.leftOpen`): listed
    /// with Reveal Audio and Discard rather than as being recorded.
    var leftOpen: Set<String> = []
    /// The once-per-sign-in question: add the recordings made while signed out to this account?
    var askToAddUnowned = false
    /// Transcripts that failed for good in this folder.
    var parkedTranscripts = 0
    /// This account's recordings the person chose to delete everywhere that Milton has not
    /// confirmed deleting (`RecoveryJournal.StillOnMilton`), kept in the journal from before
    /// the deletion starts until Milton confirms it, a sync shows it deleted, or it is dismissed.
    var stillOnMilton: [RecoveryJournal.StillOnMilton] = []
    /// The confirmed account's settings and quota as Milton last answered, and when.
    var settings: VoiceSettings? {
        didSet { settingsReadAt = settings == nil ? nil : Date() }
    }
    @ObservationIgnored private var settingsReadAt: Date?
    /// Milton has confirmed the signed-in account since launch (`verifyAccount`). One restored
    /// from the Keychain at launch is used at once but checked on the next pass; after that,
    /// passes check it again only while it is unknown (a new sign-in clears it) or while no
    /// transcript sync calls Milton for them (`recoverAndUpload`).
    @ObservationIgnored private var accountConfirmed = false

    // MARK: What the person's actions came to

    /// What each action the person took came to, by the control it belongs to: a held
    /// recording's local id, `detail:<server id>` (and `detail:<server id>:<speaker>`), or
    /// a named control (`unowned`, `folder`, `settings:account`, …). Kept here rather than in
    /// the view, because an action can remove or replace the row or detail it was pressed in
    /// (Discard, Delete everywhere, Upload again, Retry, a sign-out or account switch), and a
    /// view's own state goes with it.
    private(set) var notes: [String: ActionResult] = [:]
    /// The controls with an action running: their buttons are off meanwhile.
    private(set) var busy: Set<String> = []
    /// What an action came to when the row or detail it was pressed in is no longer shown
    /// once it finished: listed under On this Mac and in the menu until dismissed, but only
    /// while the account it concerns is the one shown (`Outcome.account`), so one account's
    /// recordings are never named under another's.
    var outcomes: [Outcome] { allOutcomes.filter { $0.account == nil || $0.account == accountKey } }
    private var allOutcomes: [Outcome] = []
    struct Outcome: Identifiable, Equatable {
        let id = UUID()
        var title: String
        var result: ActionResult
        /// The account whose recording or transcript it names; nil when it names none of an
        /// account's (a setting, the folder, a recording made while signed out).
        var account: String?
    }

    /// Whether `key`, or any control under it (`key:…`), has an action running.
    func isBusy(_ key: String) -> Bool { busy.contains { $0 == key || $0.hasPrefix(key + ":") } }

    /// Runs the person's action for the control `key`, one at a time per control. Its result
    /// goes to `notes[key]` while `stillShown` says the control is still on screen; a failure
    /// whose control is not goes to `outcomes` (titled `title`, for `account`, the account
    /// whose recording `title` names) as well, so it is seen without going back to it, while
    /// a success is only kept for the control (it does not nag).
    /// `then` runs after, for the view that started it (it may be gone by then).
    func perform(_ key: String, title: String, account: String? = nil, stillShown: @escaping @MainActor () async -> Bool = { true },
                 then: (@MainActor (ActionResult) -> Void)? = nil, _ action: @escaping @MainActor () async -> ActionResult) {
        guard !busy.contains(key) else { return }
        busy.insert(key)
        notes[key] = nil
        Task {
            let result = await action()
            busy.remove(key)
            notes[key] = result
            if result.failed, !(await stillShown()) { allOutcomes.append(Outcome(title: title, result: result, account: account)) }
            then?(result)
        }
    }

    /// Whether the library window is open, and the recording whose detail it shows now (nil
    /// while it is closed), and whether Settings is open. Set by those windows; they decide
    /// whether an action's failure is seen where it was pressed (`perform`).
    var libraryOpen = false
    var settingsOpen = false
    var displayedDetail: String?

    /// Runs an action pressed in a held recording's row; its result outlives the row.
    func perform(on r: RecoveryJournal.Recording, _ action: @escaping @MainActor () async -> ActionResult) {
        let id = r.id
        perform(id, title: r.title ?? "Recording", account: r.accountKey, stillShown: { [weak self] in
            guard let self else { return false }
            // Listed in the menu (where the outcomes are listed too), or in the library's On
            // this Mac while the window is open: rows waiting to upload are only there.
            return (self.cleanup + self.attention + self.unowned).contains { $0.id == id }
                || (self.libraryOpen && (self.onThisMac + self.otherAccount).contains { $0.id == id })
                // Delete everywhere Milton has not confirmed: its entry there says why. Found by
                // the local id, since the server id this row showed may have changed.
                || self.stillOnMilton.contains { $0.localID == id }
        }, action)
    }

    /// Sets or clears a control's note directly (a result read when a view appears).
    func setNote(_ key: String, _ result: ActionResult?) { notes[key] = result }

    func dismissOutcome(_ id: UUID) { allOutcomes.removeAll { $0.id == id } }
    var transcriptsFolder: URL {
        didSet {
            defaults.set(transcriptsFolder.path, forKey: "transcriptsFolder")
            sync?.invalidate() // at once: no page of the old folder's sync writes after this
            Task { await rebuildSync() }
        }
    }

    var permissionProblem: String? {
        if micPermission == .denied || micPermission == .restricted { return "Microphone access is off." }
        if systemAudio == .systemAudioPermissionDenied { return "System audio recording is off: only your mic is heard." }
        return nil
    }

    /// `instance`: the single-instance lock, or why it could not be taken. Without it nothing
    /// opens the journal, recovers or records.
    convenience init(instance: Result<InstanceLock, Error>) {
        let defaults = UserDefaults.standard
        let transport = URLSessionTransport()
        let auth = AuthStore(keychain: SystemKeychainStore(), oauth: OAuthClient(transport: transport))
        // A configured address is honoured only in a debug build (`VoiceEndpoints.baseURL`).
        let api = VoiceAPIClient(baseURL: VoiceEndpoints.baseURL(configured: defaults.string(forKey: "voiceAPIBaseURL")),
                                 transport: transport, auth: auth)
        self.init(instance: instance, auth: auth, api: api, storage: URLSessionTransport(timeout: 120), defaults: defaults)
    }

    /// The app's wiring, given: the app passes the Keychain, URLSession and the standard
    /// defaults (`init(instance:)`); the tests pass fakes, a temporary folder and their own defaults.
    init(instance: Result<InstanceLock, Error>, auth: AuthStore, api: VoiceAPIClient, storage: HTTPTransport, defaults: UserDefaults) {
        self.defaults = defaults
        self.storage = storage
        captureMode = CaptureMode(rawValue: defaults.string(forKey: "captureMode") ?? "") ?? .dualTrack
        transcriptsFolder = defaults.string(forKey: "transcriptsFolder").map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? TranscriptSyncEngine.defaultRoot()
        self.auth = auth
        self.api = api
        switch instance {
        case .failure(let error):
            instanceLock = nil
            unavailable = "Milton Voice could not check that no other copy of it is running (\(Self.describe(error))), so it "
                + "is not recording or touching your recordings. Quit and open it again."
        case .success(let lock):
            instanceLock = lock
            unavailable = nil
        }
        sleepController = SleepSealController(
            onWillSleep: { [weak self] in MainActor.assumeIsolated { self?.sealForSleep() } },
            onWake: { [weak self] in Task { @MainActor in await self?.recoverAndUpload() } })
        launching = Task { await self.launch() }
    }

    /// A transcript sync for the chosen folder and the active account, replacing the one in
    /// use; one made for a folder or account changed since is dropped.
    private func rebuildSync() async {
        if let previous = sync {
            previous.invalidate()
            sync = nil
            let prior = stopping
            stopping = Task { await prior?.value; await previous.cancel() }
        }
        guard let store else { return }
        syncGeneration += 1
        let generation = syncGeneration
        // The engines replaced stop first: an invalidated run may still be finishing one file,
        // and the new engine may write the same folder and settles files left beside its
        // transcripts, so two engines never write one folder at once.
        await stopping?.value
        guard generation == syncGeneration else { return }
        do {
            let engine = try await store.syncEngine(root: transcriptsFolder)
            if generation == syncGeneration {
                sync = engine
                problems[.folder] = nil
            } else { engine.invalidate() }
        } catch {
            problems[.folder] = "Could not switch transcript sync to this folder: \(Self.describe(error))"
        }
    }

    /// At launch: open the journal (off the main actor), restore the sign-in, recover anything
    /// a crash left open, then upload, sync and refresh.
    private func launch() async {
        if let lock = instanceLock {
            do {
                store = try await LocalStore.open(holding: lock, auth: auth, api: api, storage: storage)
            } catch {
                unavailable = "The recording journal could not open: \(Self.describe(error))"
            }
        }
        if let id = await account.state().accountKey, let store {
            do { try await store.activateAccount(id) } catch {
                problems[.account] = "Could not switch to this account: \(Self.describe(error))"
            }
        }
        // Showing a confirmed account builds its transcript sync (`showAuthState`); otherwise
        // it is built here: once either way.
        await showAuthState()
        if accountKey == nil { await rebuildSync() }
        await recoverAndUpload()
        background = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(Self.idlePassSeconds) * 1_000_000_000)
                await self?.recoverAndUpload()
            }
        }
    }

    /// Reads what the menu and library show from the journal (`LocalStore.snapshot`). A
    /// journal that cannot be read says so rather than showing nothing held. Only what
    /// changed is assigned, and the library window is told to reload (`libraryRevision`)
    /// only when the snapshot changed or the last read failed: a pass that changed nothing
    /// redraws nothing.
    func refreshLocal() async {
        assignIfChanged(\.micPermission, CapturePermissions.microphone)
        guard let store else { return }
        refreshAsked += 1
        let asked = refreshAsked
        do {
            let s = try await store.snapshot()
            guard asked > refreshShown else { return } // a newer snapshot is already shown
            // Read for an account no longer the one signed in: never shown (the switch's own
            // read follows).
            guard s.accountKey == nil || s.accountKey == accountKey else { return }
            refreshShown = asked
            // After a failed read (here or the library's page) the library reloads even if
            // nothing changed, as its page may not have been read.
            let failedBefore = problems[.recordings] != nil
            if failedBefore { problems[.recordings] = nil }
            guard s != snapshot || failedBefore else { return }
            snapshot = s
            assignIfChanged(\.waiting, s.waiting)
            assignIfChanged(\.recent, s.recent)
            assignIfChanged(\.attention, s.attention)
            assignIfChanged(\.otherAccount, s.otherAccount)
            assignIfChanged(\.cleanup, s.cleanup)
            assignIfChanged(\.unowned, s.unowned)
            assignIfChanged(\.leftOpen, s.leftOpen)
            assignIfChanged(\.askToAddUnowned, s.askToAddUnowned)
            assignIfChanged(\.parkedTranscripts, s.parkedTranscripts)
            assignIfChanged(\.stillOnMilton, s.stillOnMilton)
        } catch {
            problems[.recordings] = "Could not read the recordings on this Mac: \(Self.describe(error)). What is listed may be out of date."
        }
        libraryRevision &+= 1
    }

    /// Assigns only a changed value: an observed property assigned its own value still
    /// redraws every view that reads it.
    private func assignIfChanged<T: Equatable>(_ property: ReferenceWritableKeyPath<AppModel, T>, _ value: T) {
        if self[keyPath: property] != value { self[keyPath: property] = value }
    }

    /// The credential can vanish under us (an expired grant, or one the voice API refused):
    /// reflect it, and say why when Milton ended it. Local recordings are untouched.
    private func refreshAuthState() async {
        let wasSignedIn = signedIn != nil
        await showAuthState()
        if signedIn == nil {
            if wasSignedIn, let why = await auth.signedOutReason { problems[.signIn] = why }
            settings = nil
        }
    }

    /// Shows what the auth store holds: signed in or not, and the account Milton confirmed. A
    /// new account's library and transcript sync are switched to here.
    private func showAuthState() async {
        // The generation is read first: a sign-in between the two reads leaves an older one,
        // which Sign out then refuses (it never ends a sign-in it was not pressed for).
        let generation = await auth.authGeneration
        let state = await account.state()
        signedIn = state.signedIn ? "Signed in with Milton" : nil
        authGeneration = generation
        if signedIn != nil { problems[.signIn] = nil } // why the last sign-in ended
        if state.accountKey != accountKey {
            accountKey = state.accountKey
            // The previous account's recordings leave the screen now, whether or not the
            // journal can be read below: a failed read never leaves them listed.
            snapshot = nil
            recent = []
            attention = []
            waiting = []
            // Which recordings are another account's depends on the account: the new
            // account's own may be among them.
            otherAccount = []
            stillOnMilton = []
            libraryOpenRequest = nil // one of its recent recordings, not yet opened
            parkedTranscripts = 0
            askToAddUnowned = false
            libraryRevision &+= 1
            problems[.sync] = nil // the previous account's sync
            uploadFailure = nil // and its upload pass
            lastError = nil // its advice was about the previous account's recordings; each row keeps its own status
            // Another account's (or no account's) settings and quota are never shown.
            if settings?.accountId != accountKey { settings = nil }
            if accountKey != nil { await rebuildSync() } // that account's own sync state
            await refreshLocal() // that account's own library
        }
    }

    // MARK: Recording

    func toggleRecording() { isRecording ? stop(reason: .userStop) : start() }

    func start() {
        guard !isRecording, !isStarting, !isQuitting, let store else { return }
        isStarting = true
        sleptWhileStarting = false
        starting = Task {
            defer { isStarting = false; startMakingRecording = false }
            if CapturePermissions.microphone == .notDetermined { _ = await CapturePermissions.requestMicrophone() }
            micPermission = CapturePermissions.microphone
            guard micPermission == .authorized else { lastError = "Allow Microphone for Milton Voice in System Settings."; return }
            var created: RecordingSession?
            var engineMade: CaptureEngine?
            do {
                // Any pass in flight finishes first, then one more: nothing a crash left open
                // is mixed up with this recording, and no pass sees it. Only a pass that did
                // not finish (Quit stopped it, or the recordings left open could not even be
                // listed) refuses the start, with why; one recording it could not hold is
                // listed for the person and does not.
                guard await recoverLeftOpen() else {
                    if !isQuitting { lastError = "Recording did not start: \(problems[.recovery] ?? "recordings left open could not be checked")" }
                    return
                }
                guard !isQuitting else { return } // the app is ending: nothing new starts
                // The Mac slept before anything was made (say during the permission prompt):
                // nothing starts after the wake on its own.
                guard !sleptWhileStarting else { lastError = Self.sleptBeforeStart; return }
                startMakingRecording = true // checked and set with no await between: Quit waits from here
                // Unowned when no account is confirmed: it waits for the person to add it.
                let s = try await store.newRecording(captureMode: captureMode, accountKey: accountKey)
                created = s
                // Slept while it was being made: closed below as a start that failed.
                if sleptWhileStarting { throw VoiceError.audio("the Mac went to sleep as it was starting") }
                let engine = CaptureEngine(session: s, onEvent: eventSink(for: s.id))
                engineMade = engine
                session = s // before start, so its first events are this recording's
                systemAudio = .pending
                startingCapture = engine // from here a sleep seals it (`sealForSleep`)
                try await Self.offMain { try engine.start() } // devices start off the main actor
                startingCapture = nil
                if sleptWhileStarting {
                    // The Mac slept while the devices were starting: `sealForSleep` ended it as
                    // a sleep during a recording does (sealed, or cut short with everything
                    // captured written), so it never becomes the active recording. Its devices
                    // are stopped and its end awaited here, tracked like any capture ending.
                    session = nil
                    if lastError == nil { lastError = "Recording stopped: the Mac went to sleep as it was starting." }
                    endOffMain(s.id) { _ = try? await Self.offMain { try engine.stop(reason: .willSleep) } }
                    return
                }
                capture = engine
                isRecording = true
                recordingStartedAt = Date()
                clearCountdown()
                lastError = nil
                pill?.show()
                // Capture can fail while the devices are still starting, before it counted
                // as recording: stop it now, as the failure asked.
                if let why = failedCaptures[s.id] { captureFailed(why) }
            } catch {
                lastError = sleptWhileStarting ? Self.sleptBeforeStart : "Recording could not start: \(error)"
                session = nil
                startingCapture = nil
                // Start failed before the recording began. Its capture ends as a failed one
                // does (inputs stopped, what was queued written, held damaged), and it is
                // discarded only if its files prove it holds no audio: devices that started
                // before another failed may have recorded some, which stays for the person.
                if let s = created {
                    let why = "it could not start: \(Self.describe(error))", engine = engineMade
                    _ = try? await Self.offMain {
                        if let engine {
                            engine.failCapture(why)
                            engine.waitUntilEnded()
                        } else { _ = try? s.fail(reason: .captureFailed, error: why) }
                    }
                    do {
                        if try await !store.closeFailedStart(s.id) {
                            lastError = "Recording could not start (\(Self.describe(error))) after it had begun: what it recorded "
                                + "is kept on this Mac; choose Upload anyway or Discard."
                        }
                    } catch {
                        lastError = "Recording could not start, and its files could not be removed: \(Self.describe(error))"
                    }
                }
                // Whichever way it ended (discarded, held for Upload anyway or Discard, or
                // listed as not yet deleted), an open menu or library shows it now.
                await refreshLocal()
            }
        }
    }

    static let sleptBeforeStart = "Recording did not start: the Mac went to sleep as it was starting."

    /// Delivers one capture's events to `handle`, tagged with its recording.
    private func eventSink(for id: String) -> @Sendable (CaptureEngine.Event) -> Void {
        { [weak self] event in Task { @MainActor in self?.handle(event, recording: id) } }
    }

    /// Stops recording at once in the UI; the engine stops and seals off the main actor
    /// (draining and F_FULLFSYNC can wait on a slow or stalled disk), then uploads.
    func stop(reason: SealedReason, trimAt: Double? = nil) {
        guard isRecording, let engine = capture, let id = session?.id else { return }
        isRecording = false
        pill?.hide()
        clearCountdown()
        capture = nil
        session = nil
        endOffMain(id) {
            do { _ = try await Self.offMain { try engine.stop(reason: reason, trimAt: trimAt) } } catch {
                self.lastError = "Stopping failed: \(Self.describe(error)). What was recorded is kept on this Mac."
            }
        }
    }

    /// Runs the end of `id`'s capture off the main actor, tracked in `ending` until it has
    /// finished; uploads start after, outside it, so Quit never waits on the network.
    private func endOffMain(_ id: String, _ end: @escaping @MainActor () async -> Void) {
        ending[id] = Task {
            await end()
            ending[id] = nil
            Task { await recoverAndUpload() }
        }
    }

    /// Quit: AppKit asks the app delegate, as it does at logout, restart and shutdown, and
    /// the delegate waits on `sealBeforeQuit` within `QuitSeal.budget`.
    func quit() { NSApp.terminate(nil) }

    /// Whether ending the app now would cut a recording short: one is recording, starting or
    /// still ending.
    var hasCaptureToSeal: Bool { isRecording || isStarting || !ending.isEmpty }

    /// Stops any recording (after a start in flight settles) and waits until every capture
    /// still ending has sealed. Nothing starts after it is called.
    func sealBeforeQuit() async {
        isQuitting = true
        stop(reason: .quit) // a recording running now stops before anything is awaited
        // A start still checking recordings left open starts nothing once quitting, so Quit
        // never waits on that hashing: its own pass is cancelled and it is not awaited. One
        // already making its recording is waited for, then stopped.
        starting?.cancel()
        if startMakingRecording { await starting?.value }
        stop(reason: .quit) // one whose devices were already starting when Quit came
        savingForQuit = !ending.isEmpty
        for t in Array(ending.values) { await t.value }
    }

    /// Blocking work (devices starting and stopping, disk syncs, hashing every segment) on a
    /// global queue, so the main actor never waits on it.
    nonisolated static func offMain<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { c in
            DispatchQueue.global(qos: .userInitiated).async { c.resume(with: Result { try work() }) }
        }
    }

    func keepRecording() {
        capture?.keepRecording()
        clearCountdown()
    }

    /// The 14-minute warning's countdown, ticking once a second toward its deadline.
    private func startCountdown(_ remaining: Double?) {
        guard let remaining else { return }
        let deadline = Date().addingTimeInterval(remaining)
        silenceStopDeadline = deadline
        silenceCountdown = remaining
        countdown?.cancel()
        countdown = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let self, let d = self.silenceStopDeadline, !Task.isCancelled else { return }
                self.silenceCountdown = max(0, d.timeIntervalSinceNow)
            }
        }
    }

    private func clearCountdown() {
        countdown?.cancel()
        countdown = nil
        silenceStopDeadline = nil
        silenceCountdown = nil
    }

    /// Events from the capture of `recording`; one from an earlier capture changes nothing.
    private func handle(_ event: CaptureEngine.Event, recording: String) {
        if case .failed(let why) = event { failedCaptures[recording] = why }
        guard session?.id == recording else { return }
        switch event {
        case .levels(let l): levels = l
        case .permission(let v): systemAudio = v
        case .routeChange: break
        case .failed(let why):
            if isRecording { captureFailed(why) } // still starting: `start` stops it once it has
        case .silence(let e, let remaining):
            switch e {
            case .warningStarted: startCountdown(remaining)
            case .warningCancelled: clearCountdown()
            case .autoStop(_, let trimAt): stop(reason: .silenceAutoStop, trimAt: trimAt)
            case .capReached: stop(reason: .fourHourCap, trimAt: RecordingLimits.maxRecordingSeconds)
            }
        }
    }

    private func captureFailed(_ why: String) {
        stop(reason: .captureFailed)
        lastError = "Recording stopped: \(why). What was recorded is kept on this Mac; choose Upload anyway or Discard."
    }

    /// `willSleep`: seal the open segments locally (F_FULLFSYNC, no network) right now. A
    /// start in flight is told (`sleptWhileStarting`) and never carries on across the sleep;
    /// one whose devices are starting is sealed here exactly as a running recording is.
    private func sealForSleep() {
        if isStarting { sleptWhileStarting = true }
        guard let engine = isRecording ? capture : startingCapture, let id = session?.id else { return }
        do {
            if let why = try engine.sealForSleep().interrupted {
                lastError = "The recording was cut short: \(why). What was recorded is kept on this Mac; choose Upload anyway or Discard."
                // Its end may be queued behind a stalled write: crash recovery waits for it. A
                // start in flight waits for it itself once its devices have started.
                if isRecording { endOffMain(id) { _ = try? await Self.offMain { engine.waitUntilEnded() } } }
            }
        } catch {
            lastError = "The recording could not be saved as the Mac went to sleep: \(Self.describe(error)). Milton Voice checks it after waking."
        }
        guard isRecording else { return } // a start in flight finishes this itself (`start`)
        isRecording = false
        capture = nil
        session = nil
        clearCountdown()
        pill?.hide()
    }

    // MARK: Upload and sync

    /// Seconds between idle passes (`recoverAndUpload`): a recording waiting to upload, a
    /// transcript Milton finished and a sign-in Milton ended are picked up within this.
    static let idlePassSeconds: TimeInterval = 5 * 60

    /// `confirmed`: the caller has just had Milton check the account.
    func recoverAndUpload(confirmed: Bool = false) async {
        if !isRecording, !isStarting { await recoverLeftOpen() }
        if let uploads {
            // Discards whose files would not go: try again, and say so while any remain.
            do {
                let stuck = try await uploads.finishPendingDiscards()
                problems[.discards] = stuck.values.first.map {
                    "\(stuck.count) discarded or uploaded recording(s) could not be removed from this Mac (\($0)). "
                        + "Milton Voice keeps trying; Reveal Audio shows the files."
                }
            } catch {
                problems[.discards] = "Could not check for discarded recordings still on this Mac: \(Self.describe(error))"
            }
        }
        await refreshLocal()
        // The held credential (one Milton has not confirmed yet, offline at sign-in, or a
        // relaunch) is checked first; uploads go only to the account Milton confirmed. Once
        // confirmed it is not asked again each pass: Milton names the same account for a
        // credential whichever time it is asked, and only a sign-in changes the credential
        // (clearing the account until its own check). A revoked one is refused on its next
        // call to Milton, which signs it out: the sync below makes one every pass, so the
        // check still runs whenever no sync engine is ready or the last sync failed.
        if !confirmed {
            await refreshAuthState() // what the auth store holds now (an expiry, say): no call to Milton
            if accountKey == nil || !accountConfirmed || sync == nil || problems[.sync] != nil { await verifyAccount() }
        }
        guard signedIn != nil, let accountKey, let uploads else { return }
        uploadPasses += 1
        var touched = true
        do {
            touched = !(try await uploads.processPending(accountKey: accountKey)).isEmpty
            if self.accountKey == accountKey { uploadFailure = nil }
        } catch {
            // Shown as the upload status, only while the account it listed for is shown.
            if self.accountKey == accountKey { uploadFailure = Self.describe(error) }
        }
        uploadPasses -= 1
        await refreshAuthState()
        // What the upload pass did is shown now, while sync runs. A pass that drove no
        // recording changed nothing since the read above, and sync reads again when it ends.
        if touched { await refreshLocal() }
        await syncNow(background: true)
    }

    /// Crash recovery for recordings left open (`CrashRecovery`), off the main actor (it
    /// hashes every segment), one pass at a time; the core skips one still ending here. A failed
    /// capture is marked first so recovery never calls it merely interrupted.
    ///
    /// What Start's wait on this protects: no pass runs while a recording is being made, so
    /// none can hold a recording this copy is about to write, and every recording a crash left
    /// open has been looked at first. It returns false (and Start refuses, saying why) only
    /// when the pass did not finish: Quit stopped it, or the journal could not list the
    /// recordings left open. A recording the pass could not hold (the journal refused the
    /// change) does not stop it or Start: it stays `recording` with no writer, listed in the
    /// menu and the library with Reveal Audio and Discard (`leftOpen`), the reason is shown,
    /// and the next pass tries again.
    @discardableResult
    private func recoverLeftOpen() async -> Bool {
        guard let store else { return false }
        do {
            let pass = try await store.recoverLeftOpen(failedCaptures: Set(failedCaptures.keys))
            for id in pass.marked { failedCaptures[id] = nil }
            problems[.recovery] = pass.failed.values.first.map {
                "\(pass.failed.count) recording(s) left open could not be checked (\($0)). Each is listed with Reveal Audio "
                    + "and Discard, and Milton Voice checks again on the next pass."
            }
            // What it held or could not hold is listed now, not at the next refresh.
            if pass.held > 0 || !pass.failed.isEmpty { Task { await refreshLocal() } }
            return true
        } catch is CancellationError {
            return false // Quit stopped the pass; the next launch checks again
        } catch {
            problems[.recovery] = "Could not check recordings left open on this Mac: \(Self.describe(error))"
            return false
        }
    }

    /// What one sync came to (`syncNow`).
    struct SyncRun {
        /// What to tell the person; nil when none could be asked for (signed out, or no account
        /// Milton confirmed).
        var result: ActionResult?
        /// Its pass went through to the end for the account still shown
        /// (`TranscriptSyncEngine.Report.complete`), so the journal holds what Milton had then.
        var completed = false
    }

    /// Transcript sync for the active account: a failure is shown in the menu and Settings;
    /// where it kept an edit of the person's is listed until they dismiss it (`noteKeptEdits`).
    /// `retryParked`: the person's Sync Now, which tries transcripts that failed for good again.
    /// `background`: the idle pass's sync, which has just read the journal itself
    /// (`recoverAndUpload`), so a sync that went through and touched nothing reads nothing
    /// again; any other (one that failed part way included) reads the journal once after.
    /// Nothing that did not run, could not be built or stopped part way is ever said as done.
    @discardableResult
    func syncNow(retryParked: Bool = false, background: Bool = false) async -> SyncRun {
        guard signedIn != nil, let account = accountKey else {
            if !background { await refreshLocal() }
            return SyncRun()
        }
        // An engine that could not be made before (say a journal error) is made by the sync
        // that needs it, so transcripts never stop syncing until a relaunch.
        if sync == nil { await rebuildSync() }
        let pass: Result<TranscriptSyncEngine.Report, Error>?
        if let sync {
            do { pass = .success(try await sync.syncNow(retryParked: retryParked)) } catch { pass = .failure(error) }
        } else { pass = nil }
        // One read after, on success and failure alike (except a background sync that went
        // through and touched nothing): an account change here reads that account's library
        // itself (`showAuthState`).
        await refreshAuthState()
        let report = try? pass?.get()
        if TranscriptSyncEngine.Report.shouldRefresh(background: background, report: report) { await refreshLocal() }
        // Where it kept the person's edits is listed for the account it synced, whichever is
        // shown by now.
        if let report { noteKeptEdits(report, account: account) }
        // A sync for an account no longer shown says nothing about the one shown now.
        guard accountKey == account else { return SyncRun(result: .failed("Not synced: \(LocalStore.accountChangedReason).")) }
        // Milton moved a recording on, which may change the quota shown: read it again (the
        // account check no longer reads it every pass).
        if let report, !report.touchedNothing { _ = await loadSettings() }
        let result: ActionResult
        switch pass {
        case nil:
            // Not made again either: why is under `problems[.folder]` when the build failed.
            let why = problems[.folder] ?? "transcript sync could not start"
            result = .failed("Not synced (\(why)). Choose Sync Now in Settings to try again.")
        case .success(let r) where !r.complete && r.failed.isEmpty:
            // Stopped part way without an error (replaced by a folder or account change):
            // nothing to show as this account's sync problem. One held by an item that failed
            // says why below.
            return SyncRun(result: .failed("Not synced: the transcripts folder or account changed while it ran. Choose Sync Now again."))
        case .success(let r):
            if parkedTranscripts > 0 {
                result = .failed("\(parkedTranscripts) transcript(s) could not be saved in the transcripts folder. Fix the "
                    + "problem, then choose Sync Now in Settings to try them again.")
            } else if !r.failed.isEmpty {
                result = .failed("Could not save \(r.failed.count) transcript(s); will retry.")
            } else if let kept = r.displacedEdits.first {
                result = .done("You saved a transcript just as Milton updated it; your version is kept beside it as \(kept).")
            } else if let kept = r.keptLocalEdits.first {
                result = .done(Self.keptAfterDeletion(kept))
            } else if !r.conflicts.isEmpty {
                result = .done("Kept your edits; Milton's update saved beside them (\(r.conflicts.count)).")
            } else {
                result = .ok
            }
        case .failure(VoiceError.signedOut(let why)):
            result = .failed(why)
        case .failure(VoiceError.transcriptsFolderUnsupported):
            result = .failed(VoiceError.transcriptsFolderUnsupported.description)
        case .failure(let error):
            result = .failed("Sync failed: \(Self.describe(error))")
        }
        problems[.sync] = result.failed ? result.message : nil
        return SyncRun(result: result, completed: report?.complete == true)
    }

    /// The person's Sync Now: transcripts that failed for good are tried again too, and what
    /// it came to is shown beside the button.
    /// `account`: the account shown when it was pressed; a sync of another is not this one's.
    func syncNowPressed(account: String?) async -> ActionResult {
        guard signedIn != nil, let account else { return .failed("Sign in, and let Milton confirm the account, to sync.") }
        guard account == accountKey else { return .failed("Not synced: \(LocalStore.accountChangedReason).") }
        // No result: none could be asked for after all, never "synced".
        return await syncNow(retryParked: true).result ?? .failed("Not synced: sign in, and let Milton confirm the account.")
    }

    /// Where a sync kept the person's own edits (`TranscriptSyncEngine.Report`): a save
    /// displaced by Milton's update, an edited transcript whose recording was deleted, and
    /// Milton's update saved beside an edited file. Each is listed with its path, under On
    /// this Mac and in the menu, until the person dismisses it; one already listed is not
    /// listed twice.
    private func noteKeptEdits(_ r: TranscriptSyncEngine.Report, account: String) {
        let found = r.displacedEdits.map { "You saved a transcript just as Milton updated it; your version is kept beside it as \($0)." }
            + r.keptLocalEdits.map(Self.keptAfterDeletion)
            + r.conflicts.map { "You had edited this transcript, so it is unchanged; Milton's update is saved beside it as \($0)." }
        for message in found where !allOutcomes.contains(where: { $0.result.message == message }) {
            allOutcomes.append(Outcome(title: "Transcript in your transcripts folder", result: .done(message), account: account))
        }
    }

    /// An edited transcript a deletion on Milton left in place (or in `.trash`, where a new
    /// file took its place): where it is.
    static func keptAfterDeletion(_ path: String) -> String {
        path.hasPrefix(".trash/")
            ? "A recording was deleted on Milton after you edited its transcript; your edited file is kept in the transcripts folder's \(path)."
            : "A recording was deleted on Milton after you edited its transcript; your edited file is kept at \(path)."
    }

    /// Retry on a held recording: finalize again (paused), ask Milton to transcribe its copy
    /// again (failed there), resume (stopped), upload what is there (damaged), upload now
    /// (waiting), or upload again under a new id (deleted on the server, or its audio gone
    /// there). What came of it is returned for the row.
    /// `account`: the account shown when it was pressed; uploads go only to it, and only while
    /// it is still the one signed in (`UploadManager.retry`).
    func retry(_ localID: String, account accountKey: String?) async -> ActionResult {
        guard let uploads, let accountKey else { return .failed("Sign in to the account it was recorded under to upload it.") }
        let outcome = await uploads.retry(localID, accountKey: accountKey)
        await refreshAuthState()
        await refreshLocal()
        Task { await syncNow() } // the library's status follows
        switch outcome {
        case .finalizedAndDeleted: return .done("Uploaded to Milton.")
        case .finalizedKeepingLocal(_, let why):
            return .done("Uploaded to Milton, but this Mac's copy of its audio could not be removed yet (\(why)). "
                + "Milton Voice keeps trying.")
        case .preserved("already uploading"): return .done("It is uploading now.")
        case .preserved(let why): return .failed(Self.retryMessage(why))
        }
    }

    /// Why a Retry left the recording on this Mac, in words.
    static func retryMessage(_ why: String) -> String {
        switch why {
        case "quota_paused": ServerRetryOutcome.stillQuotaPaused.message
        case "failed": "Transcription failed on Milton again. Try Retry later."
        case "audio_gone": "Milton no longer has this recording's audio. Choose Upload again to send this Mac's copy as a new recording."
        case "retry_limit": "Milton has retried this recording as many times as it allows, so retrying again, now or later, will not "
            + "work. Choose Upload again to send this Mac's copy as a new recording."
        case "audio_gone_damaged", "retry_limit_damaged":
            (why == "audio_gone_damaged" ? "Milton no longer has this recording's audio" : "Milton has retried this recording as many times as it allows")
                + ", and this Mac's copy of its audio has changed since it was recorded. It is held as damaged: Upload anyway "
                + "sends what is there as a new recording, Reveal Audio shows the files, and Discard removes them."
        case RecordingState.deletedOnServer.rawValue:
            "Milton no longer has it (it may have been deleted there). It is kept on this Mac: Upload again sends it as a new "
                + "recording, or Discard removes it."
        case "account changed": "Not uploaded: \(LocalStore.accountChangedReason)."
        case "belongs to another account": "Not uploaded: it belongs to another Milton account than the one signed in."
        case "recorded while signed out": "Not uploaded: add it to this account first."
        case "changed meanwhile", "cancelled": "Not uploaded: it was discarded, deleted or changed meanwhile."
        case "unknown recording": "This recording is no longer on this Mac."
        case "reupload": "Not uploaded: starting it again under a new id failed too. It is kept on this Mac and tried again later."
        case RecordingState.recording.rawValue: "Not uploaded: it is still being recorded or saved on this Mac."
        case HoldReason.noLocalAudio.rawValue:
            "Neither Milton nor this Mac has its audio any more, so there is nothing to upload. Discard removes it from this list."
        case RecordingState.finalized.rawValue: "It is already on Milton."
        case RecordingState.discarding.rawValue, RecordingState.discarded.rawValue: "Not uploaded: it was discarded."
        case "verification: " + Packager.noAudio:
            "None of its audio is left on this Mac, so there is nothing to upload. It is removed from this list."
        default: "Not uploaded: \(why). It is kept on this Mac."
        }
    }

    /// The person's answer to the once-per-sign-in question about the recordings it listed
    /// (`ids`), or "Add to this account" on one row (`question` false). Only the account
    /// shown when it was pressed (`account`), while Milton still confirms it
    /// (`AccountVerification`), can take them; a "no" leaves them unowned, and the question is
    /// not asked again until the next sign-in.
    func answerUnowned(add: Bool, ids: [String], question: Bool, account accountKey: String?) async -> ActionResult {
        guard let store, let accountKey else { return .failed("Sign in, and let Milton confirm the account, to add recordings to it.") }
        do { try await store.claimUnowned(accountKey: accountKey, only: ids, add: add, remember: question) } catch {
            return .failed("Could not add the recordings: \(Self.describe(error))")
        }
        await refreshLocal()
        if add { Task { await recoverAndUpload() } }
        return .ok
    }

    /// Shows a held recording's audio files (or its folder) in Finder.
    func revealAudio(_ localID: String) async -> ActionResult {
        guard let store else { return .failed("The recordings on this Mac cannot be read.") }
        do {
            let files = try await store.audioFiles(localID)
            guard !files.isEmpty else { return .failed("Its audio is no longer on this Mac.") }
            if files.count == 1, files[0].hasDirectoryPath { NSWorkspace.shared.open(files[0]) } else {
                NSWorkspace.shared.activateFileViewerSelecting(files)
            }
            return .ok
        } catch { return .failed("Could not find its audio: \(Self.describe(error))") }
    }

    /// Deletes a held recording's audio from this Mac (the person confirmed it), after any
    /// upload of it in flight has stopped (`UploadManager.discard`).
    func discard(_ localID: String) async -> ActionResult {
        guard let uploads else { return .failed("The recordings on this Mac cannot be read.") }
        let result: ActionResult
        do {
            result = try await uploads.discard(localID, reason: .discarded) ? .ok
                : .failed("Not discarded: it changed meanwhile (it may have finished uploading). Its status is shown above.")
        } catch VoiceError.stillBeingSaved {
            result = .failed(VoiceError.stillBeingSaved(localID).description)
        } catch {
            result = .failed("Could not delete it from this Mac: \(Self.describe(error)). It stays listed, and Milton Voice keeps trying.")
        }
        await refreshLocal()
        return result
    }

    /// What a held recording is waiting for, in words.
    /// `leftOpen`: still `recording` with no writer in this copy (`Snapshot.leftOpen`).
    static func status(_ r: RecoveryJournal.Recording, leftOpen: Bool = false) -> String {
        if leftOpen { return "Left open when Milton Voice or the Mac stopped, and not checked yet" }
        return switch r.state {
        case .quotaPaused: "Paused: over this period's hours"
        case .damaged: damaged(r.sealedReason) + (r.lastError.map { ": \($0)" } ?? "")
        case .needsAttention where r.holdReason == .retryLimit:
            "Transcription failed on Milton, and Milton has retried it as many times as it allows; Upload again sends this "
                + "Mac's copy as a new recording"
        case .needsAttention where r.serverStatus == "failed": "Transcription failed on Milton" + (r.lastError.map { " (\($0))" } ?? "")
        case .needsAttention: "Upload stopped" + (r.lastError.map { ": \($0)" } ?? "")
        case .deletedOnServer: switch r.holdReason {
            case .audioGone: "Milton no longer has its audio; this Mac's copy can be uploaded again as a new recording"
            case .uploadGone:
                "Milton no longer has its upload (it may have been deleted there); Upload again sends this Mac's copy as a new recording"
            case .noLocalAudio: "Deleted on Milton, and its audio is no longer on this Mac either; Discard removes it from this list"
            case .retryLimit, nil: "Deleted on Milton; the audio is still on this Mac"
            }
        case .discarding: "Could not be deleted from this Mac yet" + (r.lastError.map { ": \($0)" } ?? "")
        case .finalized: (r.lastError ?? RecoveryJournal.acceptedAudioLeft) + ". Milton Voice keeps trying"
        case .recording: "Being recorded, or still being saved on this Mac"
        default: "Waiting to upload"
            + (r.nextAttemptAt.flatMap { $0 > Date().timeIntervalSince1970 ? $0 : nil }.map {
                ", next try at \(Date(timeIntervalSince1970: $0).formatted(date: .omitted, time: .shortened))"
            } ?? "")
            + (r.lastError.map { " (\($0))" } ?? "")
        }
    }

    /// How a damaged recording came to be held, by why it was (`SealedReason`).
    private static func damaged(_ why: SealedReason?) -> String {
        switch why {
        case .captureFailed: "Recording stopped early"
        case .sleepInterrupted: "Cut short when the Mac slept"
        case .interrupted: "Cut short"
        case .sealFailed: "Cut short when saving failed"
        case .packaging: "Audio missing or changed"
        default: "Cut short, with audio missing or changed"
        }
    }

    static func describe(_ e: Error) -> String { LocalStore.describe(e) }

    // MARK: Auth

    /// Signs in through the browser; Milton confirms the account straight away
    /// (`AccountSession`), and only then does anything upload to it. What came of it is
    /// returned for the button.
    func signInWithBrowser() async -> ActionResult {
        let problem = await verifyAccount {
            try await $0.signInWithBrowser { url in Task { @MainActor in NSWorkspace.shared.open(url) } }
        }
        Task { await recoverAndUpload(confirmed: true) }
        if let problem { return .failed(problem) }
        return signedIn == nil ? .failed("Not signed in.") : .ok
    }

    @ObservationIgnored private var signInAttempt = 0

    /// Settings' Sign in: another press starts over, and only the newest attempt's result is
    /// shown (`notes["settings:account"]`).
    func signInPressed() {
        signInAttempt += 1
        let attempt = signInAttempt
        notes["settings:account"] = .done("Finish signing in in your browser.")
        Task {
            let result = await signInWithBrowser()
            if attempt == signInAttempt { notes["settings:account"] = result }
        }
    }

    /// Asks Milton which account the signed-in credential is and makes it the active account
    /// (`AccountVerification`): local rows that carried the owner once derived from this
    /// credential move to it, and on a switch the transcript sync starts on that account's
    /// own state. A refused credential is signed out with the reason; one Milton could not
    /// confirm stays signed in but inactive, checked again on the next pass.
    /// `check` defaults to asking Milton about the credential already held. Returns what went
    /// wrong, if anything, for the caller to show.
    @discardableResult
    private func verifyAccount(_ check: (AccountSession) async throws -> AccountVerification.Outcome? = { try await $0.confirm() }) async -> String? {
        var problem: String?
        var confirmedSettings: VoiceSettings?
        do {
            switch try await check(account) {
            case nil:
                break // signed out
            case .active(let id, _, let s, let switched):
                accountConfirmed = true
                if switched && id == accountKey {
                    // The journal moved to the account already shown: its own sync state and library.
                    await rebuildSync()
                    await refreshLocal()
                }
                confirmedSettings = s
            case .superseded:
                break // a newer sign-in, a sign-out, or Milton ending this grant: shown below
            case .unconfirmed(let why):
                // An account confirmed before (a relaunch while offline) carries on as it was.
                if await account.state().accountKey == nil {
                    problem = "Signed in, but Milton could not confirm the account yet (\(why)). Recordings wait on this Mac."
                }
            }
        } catch is CancellationError {
            // A newer sign-in took its place.
        } catch VoiceError.auth(let why) {
            problem = "Sign-in failed: \(why)"
        } catch {
            problem = "Could not switch to this account: \(Self.describe(error))"
        }
        await refreshAuthState()
        // Shown once the account it was read for is the one shown (a new sign-in's is shown by
        // `refreshAuthState`), and never if another took its place meanwhile.
        if let s = confirmedSettings, s.accountId == accountKey { settings = s }
        problems[.account] = problem
        return problem
    }

    /// Signs out the sign-in shown when it was pressed (`generation`, `authGeneration`): one
    /// that a newer sign-in replaced meanwhile is already over, and the newer one is not
    /// ended. The previous account's library, settings and sync leave the screen whatever
    /// happens, and a sign-out the Keychain refused is returned.
    /// The sign-in ends on this Mac first; only then, the screen already signed out, is Milton
    /// asked once to revoke its grant (`AuthStore.revoke`, at most 5 s), and if it did not
    /// confirm, the note says so.
    func signOut(generation: UInt64) async -> ActionResult {
        sync?.invalidate() // at once: no page of the signed-out account's sync writes after this
        let ended = await auth.endSignIn(ifGeneration: generation)
        if ended == nil, await account.state().signedIn {
            await rebuildSync() // the newer sign-in's own
            await showAuthState()
            return .failed("Not signed out: a newer sign-in took its place. Choose Sign out again to end it.")
        }
        settings = nil
        try? await store?.forgetUnownedQuestion()
        await rebuildSync()
        await showAuthState()
        await refreshLocal()
        var revoked = true
        if let ended { revoked = await auth.revoke(ended) }
        let notRevoked = revoked ? nil
            : "Signed out on this Mac. Milton may still list it under Connected AIs until you disconnect it there."
        if let why = ended?.keychainError { return .failed("Could not sign out: \(why)" + (notRevoked.map { " \($0)" } ?? "")) }
        return .done(notRevoked)
    }

    // MARK: Settings

    /// Reads the confirmed account's settings; what went wrong is returned for Settings.
    func loadSettings() async -> ActionResult {
        guard signedIn != nil, let account = accountKey else {
            return .failed("Sign in, and let Milton confirm the account, to see its settings.") // not read
        }
        do {
            let s = try await api.settings(for: .account(account))
            // Only the account shown: an answer for one no longer shown changes nothing, so it
            // never clears the settings the account now shown has read meanwhile.
            guard s.accountId == accountKey else { return .failed("Not loaded: \(LocalStore.accountChangedReason).") }
            settings = s
            return .ok
        } catch {
            await refreshAuthState()
            return .failed("Could not load settings: \(Self.describe(error))")
        }
    }

    /// The menu's quota when the menu opens: read again if the last answer is older than an
    /// idle pass, so it is never staler than when every pass read it (a new period's hours).
    func refreshSettingsIfStale() async {
        if let at = settingsReadAt, Date().timeIntervalSince(at) < Self.idlePassSeconds { return }
        _ = await loadSettings()
    }

    /// Changes a setting of `account`, the account shown when it was changed; on failure the
    /// shown value goes back to what Milton holds.
    func update(_ change: SettingsChange, account: String?) async -> ActionResult {
        guard let account else { return .failed("Not changed: sign in, and let Milton confirm the account.") }
        do {
            let s = try await api.updateSettings(change, account: account)
            if s.accountId == accountKey { settings = s } // never another account's, nor cleared by one
            return .ok
        } catch {
            let why = Self.describe(error)
            _ = await loadSettings()
            return .failed("Not changed: \(why)")
        }
    }

    // MARK: Library actions

    /// One page of the active account's library, newest first, with how many match in all.
    func libraryPage(titleContains: String, filter: LocalStore.LibraryFilter, limit: Int) async -> (rows: [RecoveryJournal.LibraryRow], total: Int) {
        guard let store else { return ([], 0) }
        do { return try await store.libraryPage(titleContains: titleContains, filter: filter, limit: limit) } catch {
            problems[.recordings] = "Could not read the library: \(Self.describe(error))"
            return ([], 0)
        }
    }

    /// The version of `id` the last sync applied (its library row's `sync_seq`), or nil once
    /// it is deleted or not in the active account's library, so an open detail reloads when a
    /// sync changes it and closes when it goes.
    func libraryVersion(_ id: String) async throws -> Int64? {
        try await store?.libraryVersion(id)
    }

    /// A recording's detail from Milton, or why it could not be loaded (shown in the detail pane).
    func detail(_ id: String) async -> Result<RecordingDetail, ActionFailure> {
        guard let account = accountKey else { return .failure(ActionFailure(message: "Sign in to see this recording.")) }
        do { return .success(try await api.recording(id, account: account)) } catch {
            await refreshAuthState()
            return .failure(ActionFailure(message: "Could not load this recording from Milton: \(Self.describe(error))"))
        }
    }

    /// What an action that changes a recording on Milton came to, and the version of that
    /// recording the open detail waits for (`RecordingDetailView.change`): the one Milton
    /// answered with (rename), else the one the journal holds once the sync the action ran
    /// applied it. Nil when there is neither.
    struct Changed {
        var result: ActionResult
        var version: Int64?
    }

    /// Syncs after a change to `id` on Milton, and the version of `id` the journal holds then;
    /// nil when the sync did not go through (nothing in the journal is known to hold the
    /// change) or the journal could not be read.
    private func syncAfterChange(of id: String) async -> Int64? {
        guard await syncNow().completed else { return nil }
        return (try? await libraryVersion(id)) ?? nil
    }

    /// Renames a speaker of `recording` for `account`, the account shown when the name was
    /// given (the request goes only as that account, `RequestOwner`).
    func rename(recording: String, speaker: String, to name: String?, account: String?) async -> Changed {
        guard let account else { return Changed(result: .failed("Not renamed: sign in first.")) }
        let renamed: RenameResponse
        do {
            renamed = try await api.renameSpeaker(recording: recording, speaker: speaker, SpeakerRename(displayName: name), account: account)
        } catch {
            await refreshAuthState()
            return Changed(result: .failed("Not renamed: \(Self.describe(error))"))
        }
        // Milton keeps the new name as a new version of the recording and answers with it (its
        // sync_seq): the open detail waits for that version, whatever the sync below reaches;
        // the sync shows the new name in the library and the transcripts folder.
        await syncNow()
        return Changed(result: .ok, version: renamed.syncSeq)
    }

    /// Retry on a recording Milton holds as failed or paused (this Mac no longer has its
    /// audio): the outcome in plain words, then a sync so the library shows the new status.
    func retryOnServer(_ id: String, account: String?) async -> Changed {
        guard let account else { return Changed(result: .failed("Not retried: sign in first.")) }
        let outcome = await api.retryRecording(id, account: account)
        let version = await syncAfterChange(of: id)
        if case .underWay = outcome { return Changed(result: .done(outcome.message), version: version) }
        return Changed(result: .failed(outcome.message), version: version)
    }

    func resummarize(_ id: String, account: String?) async -> Changed {
        guard let account else { return Changed(result: .failed("Not summarized again: sign in first.")) }
        do {
            _ = try await api.resummarize(id, account: account)
        } catch {
            await refreshAuthState()
            return Changed(result: .failed("Not summarized again: \(Self.describe(error))"))
        }
        return Changed(result: .done("Summarizing again; the new summary shows when Milton has it."),
                       version: await syncAfterChange(of: id))
    }

    /// Deletes everywhere (`LocalStore.deleteEverywhere`). Done only when Milton deleted it
    /// (or no longer has it); otherwise why. One Milton still holds stays listed as still on
    /// Milton (`stillOnMilton`) until it is deleted there or dismissed, wherever Delete was
    /// chosen.
    /// `account`: the account shown when the person chose Delete; it alone may delete it.
    func delete(_ id: String, account: String?) async -> ActionResult {
        guard let store else { return .failed("Not deleted: the recordings on this Mac cannot be read.") }
        guard let account else { return .failed("Not deleted: sign in to the account it belongs to.") }
        return await delete({ $0.serverID == id }, account: account) {
            await store.deleteEverywhere(serverID: id, account: account)
        }
    }

    /// Delete everywhere on a recording this Mac holds, by its local id: whatever server id
    /// it has by the time its upload has stopped is the one deleted on Milton
    /// (`LocalStore.deleteEverywhere(localID:account:)`), never one a row drawn earlier showed.
    /// `shownAs`: the server id it was chosen under in the library's detail, deleted too if the
    /// recording has another by then.
    func deleteHeld(_ localID: String, account: String?, shownAs chosen: String? = nil) async -> ActionResult {
        guard let store else { return .failed("Not deleted: the recordings on this Mac cannot be read.") }
        guard let account else { return .failed("Not deleted: sign in to the account it belongs to.") }
        return await delete({ $0.localID == localID || $0.serverID == chosen }, account: account) {
            await store.deleteEverywhere(localID: localID, account: account, shownAs: chosen)
        }
    }

    /// Delete on Milton again, for an entry still on Milton: as the account it was chosen for.
    func deleteOnMiltonAgain(_ item: RecoveryJournal.StillOnMilton) async -> ActionResult {
        guard let store else { return .failed("Not deleted: the recordings on this Mac cannot be read.") }
        let id = item.serverID
        return await delete({ $0.serverID == id }, account: item.account) {
            await store.deleteEverywhere(serverID: id, account: item.account)
        }
    }

    /// `entry`: finds the deletion's entry still on Milton, if one is listed after. Done
    /// (`.ok`) only once a sync has brought the tombstone of every recording Milton deleted
    /// (`DeleteOutcome.deletedIDs`, whatever ids the caller knew), so no transcript of them is
    /// left in the transcripts folder; otherwise it says that one goes at the next sync.
    private func delete(_ entry: (RecoveryJournal.StillOnMilton) -> Bool, account: String,
                        _ deletion: () async -> LocalStore.DeleteOutcome) async -> ActionResult {
        let outcome = await deletion()
        await refreshAuthState()
        await syncNow() // reads the journal after it, whatever it came to
        let listed = stillOnMilton.contains(where: entry) ? " It stays listed until Milton confirms the deletion." : ""
        switch outcome {
        case .deleted(let ids):
            for id in ids {
                do {
                    if try await store?.transcriptAwaitsDeletion(id, account: account, root: transcriptsFolder) == true {
                        return .done("Deleted on Milton; its transcript on this Mac will be removed at the next sync.")
                    }
                } catch {
                    // Not known to be gone, so never "done": said as not checked.
                    return .done("Deleted on Milton. Whether its transcript on this Mac is gone could not be checked "
                        + "(\(Self.describe(error))); one left here is removed at the next sync.")
                }
            }
            return .ok
        case .deletedLeavingLocal(let why, _):
            return .failed("Deleted on Milton, but this Mac's copy of its audio could not be removed yet (\(why)). It stays "
                + "listed under On this Mac, and Milton Voice keeps trying.")
        case .notDeleted(let why, localRemoved: true):
            return .failed("Removed from this Mac, but Milton did not delete it: \(why).\(listed)")
        case .notDeleted(let why, _): return .failed("Not deleted: \(why).\(listed)")
        }
    }

    /// The person's Dismiss on an entry still on Milton: no longer listed; Milton keeps it.
    func dismissStillOnMilton(_ serverID: String) async -> ActionResult {
        guard let store else { return .failed("The recordings on this Mac cannot be read.") }
        do { try await store.dismissStillOnMilton(serverID) } catch {
            return .failed("Could not dismiss it: \(Self.describe(error))")
        }
        await refreshLocal()
        return .ok
    }

    /// The transcript file sync wrote for `id` in the transcripts folder, if it is there.
    /// One whose place cannot be read is nil here (its buttons are off); Reveal and Copy say why.
    func fileURL(_ id: String) async -> URL? {
        (try? await store?.transcriptFile(id, root: transcriptsFolder)) ?? nil
    }

    /// `root`: the transcripts folder when it was pressed.
    func revealInFinder(_ id: String, root: URL) async -> ActionResult {
        let found: URL?
        do { found = try await store?.transcriptFile(id, root: root) } catch {
            return .failed("Could not look up its transcript: \(Self.describe(error))")
        }
        guard let url = found else { return .failed("Its transcript is not in the transcripts folder yet.") }
        NSWorkspace.shared.activateFileViewerSelecting([url])
        return .ok
    }

    /// `root`: the transcripts folder when it was pressed.
    func copyMarkdown(_ id: String, root: URL) async -> ActionResult {
        guard let store else { return .failed("The recordings on this Mac cannot be read.") }
        let text: String?
        do { text = try await store.transcriptText(id, root: root) } catch {
            return .failed("Could not read its transcript: \(Self.describe(error))")
        }
        guard let text else { return .failed("Its transcript is not in the transcripts folder yet.") }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        return .done("Copied.")
    }

    /// Opens the transcripts folder, made first (off the main actor: it may be on a slow or
    /// unmounted volume).
    /// `folder`: the transcripts folder when it was pressed.
    /// Settings' Choose…: a folder whose volume cannot keep transcripts safely
    /// (`TranscriptSyncEngine.checkFolder`, probed off the main actor) is refused saying why,
    /// and the folder in use stays.
    func chooseTranscriptsFolder(_ folder: URL) async -> ActionResult {
        do { try await Self.offMain { try TranscriptSyncEngine.checkFolder(folder) } } catch VoiceError.transcriptsFolderUnsupported {
            return .failed(VoiceError.transcriptsFolderUnsupported.description)
        } catch {
            return .failed("Could not use this folder for transcripts: \(Self.describe(error))")
        }
        transcriptsFolder = folder
        return .ok
    }

    func openTranscriptsFolder(_ folder: URL) async -> ActionResult {
        do { _ = try await Self.offMain { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) } } catch {
            return .failed("Could not make the transcripts folder: \(Self.describe(error))")
        }
        return NSWorkspace.shared.open(folder) ? .ok : .failed("Could not open the transcripts folder.")
    }

    func openPrivacySettings() {
        let pane = micPermission == .authorized ? "Privacy_AudioCapture" : "Privacy_Microphone"
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") { NSWorkspace.shared.open(url) }
    }
}

/// What came of an action the person took, shown beside the control they used: nothing,
/// a note, or why it did not happen.
enum ActionResult: Equatable {
    case done(String?)
    case failed(String)
    static let ok = ActionResult.done(nil)
    var message: String? {
        switch self {
        case .done(let note): note
        case .failed(let why): why
        }
    }
    var failed: Bool { if case .failed = self { true } else { false } }
}

struct ActionFailure: Error, Equatable { var message: String }
