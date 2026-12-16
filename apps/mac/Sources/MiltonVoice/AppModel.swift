import AppKit
@preconcurrency import AVFoundation
import MiltonVoiceCore
import Observation
import SwiftUI

/// The app's one coordinator: capture, the journal, uploads, transcript sync, auth, sleep and
/// wake, and permission state, published to the menu bar, pill, library and settings.
@MainActor @Observable
final class AppModel {
    // MARK: Wiring

    let journal: RecoveryJournal?
    let auth: AuthStore
    private(set) var api: VoiceAPIClient
    private(set) var uploads: UploadManager?
    private(set) var sync: TranscriptSyncEngine?
    @ObservationIgnored private var sleepController: SleepSealController?
    @ObservationIgnored private var capture: CaptureEngine?
    @ObservationIgnored private var session: RecordingSession?
    @ObservationIgnored private var background: Task<Void, Never>?
    @ObservationIgnored var pill: FloatingPillController?

    // MARK: Published state

    var isRecording = false
    var recordingStartedAt: Date?
    var levels = CaptureEngine.Levels()
    var captureMode: CaptureMode {
        didSet { UserDefaults.standard.set(captureMode.rawValue, forKey: "captureMode") }
    }
    /// Seconds until the silence auto-stop, while the 14-minute warning shows.
    var silenceCountdown: Double?
    var micPermission: AVAuthorizationStatus = CapturePermissions.microphone
    var systemAudio: SystemAudioPermissionDetector.Verdict = .pending
    var signedIn: String?
    var statusLine = "Idle"
    var lastError: String?
    var library: [RecoveryJournal.LibraryRow] = []
    var local: [RecoveryJournal.Recording] = []
    var settings: VoiceSettings?
    var byokKeys: [ByokKeyInfo] = []
    var transcriptsFolder: URL {
        didSet { UserDefaults.standard.set(transcriptsFolder.path, forKey: "transcriptsFolder"); rebuildSync() }
    }

    var paused: [RecoveryJournal.Recording] { local.filter { $0.state == .quotaPaused } }
    var permissionProblem: String? {
        if micPermission == .denied || micPermission == .restricted { return "Microphone access is off." }
        if systemAudio == .systemAudioPermissionDenied { return "System audio recording is off: only your mic is heard." }
        return nil
    }

    init() {
        let defaults = UserDefaults.standard
        captureMode = CaptureMode(rawValue: defaults.string(forKey: "captureMode") ?? "") ?? .dualTrack
        transcriptsFolder = defaults.string(forKey: "transcriptsFolder").map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? TranscriptSyncEngine.defaultRoot()
        let transport = URLSessionTransport()
        auth = AuthStore(keychain: SystemKeychainStore(), oauth: OAuthClient(transport: transport))
        let base = defaults.string(forKey: "voiceAPIBaseURL").flatMap(URL.init(string:)) ?? VoiceAPIClient.defaultBaseURL
        api = VoiceAPIClient(baseURL: base, transport: transport, auth: auth)
        do {
            let j = try RecoveryJournal(directory: try RecoveryJournal.defaultDirectory())
            journal = j
            uploads = UploadManager(journal: j, api: api, storage: URLSessionTransport(timeout: 120))
        } catch {
            journal = nil
            lastError = "The recording journal could not open: \(error)"
        }
        rebuildSync()
        sleepController = SleepSealController(
            onWillSleep: { [weak self] in MainActor.assumeIsolated { self?.sealForSleep() } },
            onWake: { [weak self] in Task { @MainActor in await self?.recoverAndUpload() } })
        Task { await self.launch() }
    }

    private func rebuildSync() {
        guard let journal else { return }
        sync = TranscriptSyncEngine(journal: journal, api: api, root: transcriptsFolder)
    }

    /// At launch: recover anything a crash left open, then upload, sync and refresh.
    private func launch() async {
        signedIn = (try? await auth.credential())?.summary
        await recoverAndUpload()
        background = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5 * 60 * 1_000_000_000)
                await self?.recoverAndUpload()
            }
        }
    }

    func refreshLocal() {
        guard let journal else { return }
        library = (try? journal.library()) ?? []
        local = (try? journal.recordings(in: [.sealed, .encoded, .uploading, .uploaded, .quotaPaused])) ?? []
        micPermission = CapturePermissions.microphone
    }

    // MARK: Recording

    func toggleRecording() { isRecording ? stop(reason: "user_stop") : start() }

    func start() {
        guard !isRecording, let journal else { return }
        let sink: @Sendable (CaptureEngine.Event) -> Void = { [weak self] event in
            Task { @MainActor in self?.handle(event) }
        }
        Task {
            if CapturePermissions.microphone == .notDetermined { _ = await CapturePermissions.requestMicrophone() }
            micPermission = CapturePermissions.microphone
            guard micPermission == .authorized else { lastError = "Allow Microphone for Milton Voice in System Settings."; return }
            var created: RecordingSession?
            do {
                _ = try CrashRecovery.recoverAll(journal)
                let s = try RecordingSession(journal: journal, captureMode: captureMode)
                created = s
                let engine = CaptureEngine(session: s, onEvent: sink)
                try engine.start()
                session = s
                capture = engine
                isRecording = true
                recordingStartedAt = Date()
                systemAudio = .pending
                silenceCountdown = nil
                lastError = nil
                pill?.show()
            } catch {
                lastError = "Recording could not start: \(error)"
                // Nothing was captured: close the empty recording so it is never uploaded.
                if let s = created {
                    _ = try? s.sealAll(reason: "start_failed")
                    try? journal.setState(s.id, .discarded, reason: "start_failed")
                }
            }
        }
    }

    func stop(reason: String, trimAt: Double? = nil) {
        guard isRecording, let engine = capture else { return }
        isRecording = false
        pill?.hide()
        silenceCountdown = nil
        capture = nil
        session = nil
        do { _ = try engine.stop(reason: reason, trimAt: trimAt) } catch { lastError = "Stopping failed: \(error)" }
        Task { await recoverAndUpload() }
    }

    func keepRecording() {
        capture?.keepRecording()
        silenceCountdown = nil
    }

    private func handle(_ event: CaptureEngine.Event) {
        switch event {
        case .levels(let l): levels = l
        case .permission(let v): systemAudio = v
        case .routeChange: break
        case .error(let e): lastError = e
        case .silence(let e, let remaining):
            switch e {
            case .warningStarted: silenceCountdown = remaining
            case .warningCancelled: silenceCountdown = nil
            case .autoStop(_, let trimAt): stop(reason: "silence_auto_stop", trimAt: trimAt)
            case .capReached: stop(reason: "four_hour_cap")
            }
        }
    }

    /// `willSleep`: seal the open segments locally (F_FULLFSYNC, no network) right now.
    private func sealForSleep() {
        guard isRecording, let engine = capture else { return }
        _ = try? engine.sealForSleep()
        isRecording = false
        capture = nil
        session = nil
        pill?.hide()
    }

    // MARK: Upload and sync

    func recoverAndUpload() async {
        if let journal, !isRecording { _ = try? CrashRecovery.recoverAll(journal) }
        refreshLocal()
        guard signedIn != nil, let uploads else { return }
        statusLine = "Uploading…"
        let results = await uploads.processPending()
        let kept = results.values.filter { if case .preserved = $0 { true } else { false } }.count
        statusLine = kept == 0 ? "Up to date" : "\(kept) waiting to upload"
        await syncNow()
    }

    func syncNow() async {
        guard signedIn != nil, let sync else { return }
        do {
            let r = try await sync.syncNow()
            if !r.conflicts.isEmpty { lastError = "Kept your edits; Milton's update saved beside them (\(r.conflicts.count))." }
        } catch { lastError = "Sync failed: \(Self.describe(error))" }
        refreshLocal()
    }

    func retry(_ localID: String) {
        guard let uploads else { return }
        Task {
            let o = await uploads.retryQuotaPaused(localID)
            if case .preserved(let why) = o { lastError = why == "quota_paused" ? "Still over this period's hours." : why }
            await syncNow()
        }
    }

    static func describe(_ e: Error) -> String {
        switch e {
        case let e as VoiceAPIError: e.message
        case let e as VoiceError: e.description
        default: e.localizedDescription
        }
    }

    // MARK: Auth

    func signInWithBrowser() {
        Task {
            do {
                try await auth.signInWithBrowser { url in Task { @MainActor in NSWorkspace.shared.open(url) } }
                signedIn = (try? await auth.credential())?.summary
                await recoverAndUpload()
                await loadSettings()
            } catch { lastError = Self.describe(error) }
        }
    }

    func signIn(connectionKey: String) {
        Task {
            do {
                try await auth.signIn(connectionKey: connectionKey)
                signedIn = (try? await auth.credential())?.summary
                await recoverAndUpload()
                await loadSettings()
            } catch { lastError = Self.describe(error) }
        }
    }

    func signOut() {
        Task {
            try? await auth.signOut()
            signedIn = nil
            settings = nil
            byokKeys = []
        }
    }

    // MARK: Settings

    func loadSettings() async {
        guard signedIn != nil else { return }
        do {
            settings = try await api.settings()
            byokKeys = try await api.byokKeys().keys
        } catch { lastError = Self.describe(error) }
    }

    func update(_ change: SettingsChange) {
        Task {
            do { settings = try await api.updateSettings(change) } catch { lastError = Self.describe(error) }
        }
    }

    func saveKey(provider: String, key: String) {
        Task {
            do {
                _ = try await api.saveByokKey(provider: provider, apiKey: key)
                byokKeys = try await api.byokKeys().keys
            } catch { lastError = Self.describe(error) }
        }
    }

    func revokeKey(provider: String) {
        Task {
            do {
                _ = try await api.revokeByokKey(provider: provider)
                byokKeys = try await api.byokKeys().keys
            } catch { lastError = Self.describe(error) }
        }
    }

    // MARK: Library actions

    func detail(_ id: String) async -> RecordingDetail? {
        do { return try await api.recording(id) } catch {
            lastError = Self.describe(error)
            return nil
        }
    }

    func rename(recording: String, speaker: String, to name: String?) async {
        do { _ = try await api.renameSpeaker(recording: recording, speaker: speaker, SpeakerRename(displayName: name)) } catch {
            lastError = Self.describe(error)
        }
    }

    func resummarize(_ id: String) async {
        do { _ = try await api.resummarize(id) } catch { lastError = Self.describe(error) }
    }

    /// Deletes everywhere. Local audio of a recording not yet accepted is discarded first, so
    /// the tombstone the next sync brings never re-uploads it.
    func delete(_ id: String) async {
        if let journal, let rec = try? journal.recording(serverID: id) {
            try? journal.deleteLocalAudio(rec.id)
            try? journal.setState(rec.id, .discarded)
        }
        do { _ = try await api.delete(id) } catch { lastError = Self.describe(error) }
        await syncNow()
    }

    func fileURL(_ id: String) -> URL? {
        guard let rel = (try? journal?.manifest(id))??.relativePath else { return nil }
        let url = transcriptsFolder.appendingPathComponent(rel)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func revealInFinder(_ id: String) {
        if let url = fileURL(id) { NSWorkspace.shared.activateFileViewerSelecting([url]) }
    }

    func copyMarkdown(_ id: String) {
        guard let url = fileURL(id), let text = try? String(contentsOf: url, encoding: .utf8) else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func openTranscriptsFolder() {
        try? FileManager.default.createDirectory(at: transcriptsFolder, withIntermediateDirectories: true)
        NSWorkspace.shared.open(transcriptsFolder)
    }

    func openPrivacySettings() {
        let pane = micPermission == .authorized ? "Privacy_AudioCapture" : "Privacy_Microphone"
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") { NSWorkspace.shared.open(url) }
    }
}
