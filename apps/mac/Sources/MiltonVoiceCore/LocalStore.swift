import Foundation

/// The app's one way to the journal. Journal calls take the journal's lock, which a write
/// holds through SQLite's full-sync commit, so one stalled disk would freeze whatever called
/// in; the app's coordinator runs on the main actor, so it holds no `RecoveryJournal` at all
/// and reaches it only through this actor, whose every method runs on its own serial queue
/// (blocking SQLite and file work stays off Swift's shared threads too). The compiler enforces
/// it: from the main actor each call is an `await`, which suspends rather than blocks. What
/// the app shows comes back as finished values (`Snapshot`).
///
/// The capture path keeps its own direct, synchronous access: a `RecordingSession` made here
/// writes segments and anchors from the capture queue, never from the main actor.
public actor LocalStore {
    private let journal: RecoveryJournal
    private let auth: AuthStore
    private let api: VoiceAPIClient
    private let queue: DispatchSerialQueue
    /// Uploads, Discard and Delete everywhere: an actor of its own.
    public nonisolated let uploads: UploadManager
    /// Sign-in and Milton's account check (`AccountSession`), with this journal.
    public nonisolated let account: AccountSession

    public nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    /// `journal` already open (tests); the app opens it with `open(holding:…)`.
    public init(journal: RecoveryJournal, auth: AuthStore, api: VoiceAPIClient, storage: HTTPTransport,
                queue: DispatchSerialQueue = DispatchSerialQueue(label: "com.meetmilton.voice.journal")) {
        self.journal = journal
        self.auth = auth
        self.api = api
        self.queue = queue
        uploads = UploadManager(journal: journal, api: api, storage: storage)
        account = AccountSession(auth: auth, api: api, journal: journal)
    }

    /// Opens the journal through the instance lock this copy holds, on the store's own queue
    /// (opening creates the schema and syncs it to disk), never on the caller's thread.
    public static func open(holding lock: InstanceLock, auth: AuthStore, api: VoiceAPIClient,
                            storage: HTTPTransport) async throws -> LocalStore {
        let queue = DispatchSerialQueue(label: "com.meetmilton.voice.journal")
        let journal: RecoveryJournal = try await withCheckedThrowingContinuation { c in
            queue.async { c.resume(with: Result { try RecoveryJournal(holding: lock) }) }
        }
        return LocalStore(journal: journal, auth: auth, api: api, storage: storage, queue: queue)
    }

    // MARK: What the app shows

    /// Which account's library (the recordings sync listed, and any one opened from them) may
    /// be shown: the account Milton confirmed for the signed-in credential, and only once the
    /// journal's active account is that one too, since the cached library and sync state in
    /// use are the active account's. Nil (signed out, a credential lost or refused, a sign-in
    /// Milton has not confirmed yet, or the journal not yet switched): no library is shown.
    /// Local files stay on disk either way.
    public static func shownLibraryAccount(confirmed: String?, active: String?) -> String? {
        guard let confirmed, confirmed == active else { return nil }
        return confirmed
    }

    private func shownAccount() async throws -> String? {
        let confirmed = await auth.verifiedAccountID()
        return Self.shownLibraryAccount(confirmed: confirmed, active: try journal.activeAccountKey())
    }

    /// Everything the menu and the library's "On this Mac" list show, read in one go.
    public struct Snapshot: Sendable, Equatable {
        /// The account whose library and recordings the lists below were read for
        /// (`shownLibraryAccount`); nil when none may be shown.
        public var accountKey: String?
        /// The five newest recordings of that account's library; empty when there is none.
        public var recent: [RecoveryJournal.LibraryRow] = []
        /// That account's recordings not yet safely on Milton and not held for the person:
        /// being recorded or saved, or waiting to upload, whether due now or backing off.
        public var waiting: [RecoveryJournal.Recording] = []
        /// That account's recordings held on this Mac for the person.
        public var attention: [RecoveryJournal.Recording] = []
        /// Recordings of any other account (every account's, while none is shown): kept, never
        /// uploaded here.
        public var otherAccount: [RecoveryJournal.Recording] = []
        /// Discarded or deleted, or accepted by Milton (`finalized`), with files left that
        /// could not be removed yet.
        public var cleanup: [RecoveryJournal.Recording] = []
        /// Made while signed out: kept until the person adds them to an account.
        public var unowned: [RecoveryJournal.Recording] = []
        /// Recordings still `recording` that no writer in this process holds: left open by a
        /// crash and not yet held by a recovery pass (or one that could not hold them). Listed
        /// with those held for the person, with Reveal Audio and Discard.
        public var leftOpen: Set<String> = []
        /// The once-per-sign-in question: add `unowned` to this account?
        public var askToAddUnowned = false
        /// Transcripts that failed for good in the active account and folder.
        public var parkedTranscripts = 0
        /// That account's recordings the person chose to delete everywhere that Milton has
        /// not confirmed deleting (`StillOnMilton`), oldest first.
        public var stillOnMilton: [StillOnMilton] = []
        /// Notes of such a deletion that cannot be read, whatever their account: listed by
        /// key until dismissed, never dropped (each is the only record that a deletion on
        /// Milton is unconfirmed).
        public var unreadableStillOnMilton: [UnreadableStillOnMilton] = []

        /// What the menu's upload status says once no upload pass is running. It counts every
        /// recording on this Mac that is not yet safely on Milton, due or not, so nothing
        /// reads as uploaded that is not: "All recordings uploaded" only when none is left.
        public func uploadStatus(signedIn: Bool) -> String {
            let local = waiting.count + attention.count + unowned.count + otherAccount.count
            let onMac = local == 0 ? "" : ": \(local) recording(s) wait on this Mac"
            guard signedIn else { return "Signed out" + onMac }
            guard accountKey != nil else { return "Waiting for Milton to confirm the account" + onMac }
            var parts: [String] = []
            if !waiting.isEmpty { parts.append("\(waiting.count) waiting to upload") }
            if !attention.isEmpty { parts.append("\(attention.count) held on this Mac") }
            if !unowned.isEmpty { parts.append("\(unowned.count) made while signed out") }
            if !otherAccount.isEmpty { parts.append("\(otherAccount.count) from another account") }
            return parts.isEmpty ? "All recordings uploaded" : parts.joined(separator: ", ")
        }
    }

    public func snapshot() async throws -> Snapshot {
        let shown = try await shownAccount()
        var s = Snapshot(accountKey: shown)
        s.recent = try shown.map { try journal.library(account: $0, limit: 5) } ?? []
        // Every recording whose audio is on this Mac and not yet accepted by Milton, or held.
        let local = try journal.recordings(in: [.recording] + RecordingState.pendingUpload + RecordingState.needingPerson)
        for r in local {
            let leftOpen = r.state == .recording && !journal.isBeingWritten(r.id)
            if leftOpen { s.leftOpen.insert(r.id) }
            if r.accountKey == nil { s.unowned.append(r) } else if r.accountKey != shown { s.otherAccount.append(r) } else if leftOpen || RecordingState.needingPerson.contains(r.state) {
                s.attention.append(r)
            } else { s.waiting.append(r) }
        }
        s.askToAddUnowned = try shown != nil && !s.unowned.isEmpty && journal.meta(AccountSession.unownedAskedKey) != shown
        s.cleanup = try journal.recordings(in: [.discarding]) + journal.recordingsAwaitingAudioRemoval()
        s.parkedTranscripts = try shown.map {
            try journal.parkedSyncItems(minAttempts: TranscriptSyncEngine.maxItemAttempts,
                                        in: .init(account: $0, root: journal.syncRoot() ?? "")).count
        } ?? 0
        let notes = try stillOnMilton()
        s.unreadableStillOnMilton = notes.unreadable
        if let shown {
            for item in notes.readable where item.account == shown {
                // A tombstone sync brought: deleted on Milton after all (say on the web). Its
                // note goes; if that write fails, it is simply not listed and goes next time.
                if try journal.libraryRow(item.serverID, account: shown)?.deleted == true {
                    try? journal.deleteMeta(Self.stillOnMiltonKey + item.serverID)
                } else { s.stillOnMilton.append(item) }
            }
        }
        return s
    }

    /// The library window's status filters. Every status Milton can send lands in at least
    /// one besides All, so no recording can be found only by showing everything.
    public enum LibraryFilter: String, CaseIterable, Identifiable, Sendable {
        case all = "All", ready = "Ready", processing = "Processing", paused = "Paused", failed = "Failed"
        public var id: String { rawValue }

        /// Every recording status Milton's voice API sends (`RECORDING_STATUSES` in
        /// `packages/voice`).
        public static let serverStatuses = ["uploading", "quota_paused", "transcribing", "transcript_ready",
                                            "summarizing", "ready", "summary_failed", "failed"]

        /// The statuses it shows; nil for every one.
        public var statuses: [String]? {
            switch self {
            case .all: nil
            // Readable: the transcript is published, with or without a summary.
            case .ready: ["ready", "transcript_ready", "summary_failed"]
            case .processing: ["uploading", "transcribing", "summarizing"]
            // Waiting on the person: over this period's hours, or their own transcription key.
            case .paused: ["quota_paused"]
            case .failed: ["failed"]
            }
        }
    }

    /// One page of the shown account's library under `filter`, newest first, with how many
    /// match in all; nothing while no account's library may be shown.
    public func libraryPage(titleContains: String, filter: LibraryFilter, limit: Int) async throws
        -> (rows: [RecoveryJournal.LibraryRow], total: Int) {
        guard let shown = try await shownAccount() else { return ([], 0) }
        let statuses = filter.statuses
        let rows = try journal.library(account: shown, titleContains: titleContains, statuses: statuses, limit: limit)
        return (rows, try journal.libraryCount(account: shown, titleContains: titleContains, statuses: statuses))
    }

    /// The version of `id` the last sync applied (its library row's `sync_seq`), or nil once
    /// it is deleted, not in the shown account's library, or no library may be shown: an
    /// open recording closes then. A journal that cannot be read throws, never "gone".
    public func libraryVersion(_ id: String) async throws -> Int64? {
        guard let shown = try await shownAccount(), let row = try journal.libraryRow(id, account: shown), !row.deleted
        else { return nil }
        return row.syncSeq
    }

    /// The transcript file sync wrote for `id` under `root` for the shown account, unless it
    /// is provably gone (`FileProbe`): one that cannot be looked at is returned, so Reveal
    /// and Copy say why rather than "not there yet". A journal that cannot be read throws.
    public func transcriptFile(_ id: String, root: URL) async throws -> URL? {
        guard let shown = try await shownAccount(),
              let rel = try journal.manifest(id, in: .init(account: shown, root: root.standardizedFileURL.path))?.relativePath
        else { return nil }
        let url = root.appendingPathComponent(rel)
        return (try? FileProbe.exists(url.path)) == false ? nil : url
    }

    /// Whether the transcript sync wrote for `id` under `root` for `account` is still in
    /// place with no deletion applied to it (`tombstoned`): true from Delete everywhere until
    /// a sync brings its tombstone. One that cannot be looked at counts as still there, and a
    /// manifest that cannot be read throws, so neither reads as gone.
    public func transcriptAwaitsDeletion(_ id: String, account: String, root: URL) async throws -> Bool {
        guard let m = try journal.manifest(id, in: .init(account: account, root: root.standardizedFileURL.path)), !m.tombstoned
        else { return false }
        return (try? FileProbe.exists(root.appendingPathComponent(m.relativePath).path)) != false
    }

    /// Its text, read here rather than on the caller's thread.
    public func transcriptText(_ id: String, root: URL) async throws -> String? {
        guard let url = try await transcriptFile(id, root: root) else { return nil }
        return try String(contentsOf: url, encoding: .utf8)
    }

    /// A held recording's audio files on disk, or its folder when none is left, or nothing
    /// when the folder is provably gone too. A folder whose files cannot be looked at is
    /// shown itself, so Finder says why.
    public func audioFiles(_ localID: String) throws -> [URL] {
        let folder = journal.recordingDirectory(localID)
        let paths: [String]
        do { paths = try journal.localAudioFiles(localID) } catch VoiceError.sqlite(let why) { throw VoiceError.sqlite(why) } catch {
            return [folder]
        }
        guard paths.isEmpty else { return paths.map { URL(fileURLWithPath: $0) } }
        return (try? FileProbe.exists(folder.path)) == false ? [] : [folder]
    }

    /// What Delete everywhere came to, for the control the person used.
    public enum DeleteOutcome: Sendable, Equatable {
        /// Deleted on Milton (or already gone there), and this Mac's copy with it. `ids`: the
        /// recordings on Milton deleted or found gone, whose transcripts on this Mac go at
        /// the next sync.
        case deleted(ids: [String])
        /// Deleted on Milton, but this Mac's copy could not all be removed yet (why): it stays
        /// listed as being cleaned up, and every pass tries again.
        case deletedLeavingLocal(String, ids: [String])
        /// Not deleted on Milton (why): the recording is still there, and shown. `localRemoved`:
        /// this Mac's copy was discarded before Milton was asked.
        case notDeleted(String, localRemoved: Bool = false)

        /// The recordings on Milton this deletion deleted or found already gone.
        public var deletedIDs: [String] {
            switch self {
            case .deleted(let ids), .deletedLeavingLocal(_, let ids): ids
            case .notDeleted: []
            }
        }
    }

    /// Why an action made for one account did nothing: the account signed in changed first.
    public static let accountChangedReason = "the Milton account signed in changed, so nothing was sent for it"

    /// A recording the person chose to delete everywhere that Milton has not confirmed
    /// deleting: the request is in flight or the app ended before its answer, it failed, or
    /// an account change stopped it. Kept in the journal (its `meta` notes, so the journal's
    /// schema is unchanged), not in the row or detail the person pressed Delete in, which the
    /// deletion itself can remove (this Mac's copy is discarded before Milton is asked).
    /// Written before anything is deleted, and listed for `account` until a Delete
    /// everywhere of it succeeds, a sync shows it deleted on Milton, or the person dismisses
    /// it.
    public struct StillOnMilton: Sendable, Equatable, Codable, Identifiable {
        public var serverID: String
        /// The account the deletion was made for, and is retried as.
        public var account: String
        public var title: String?
        public var recordedAt: String?
        /// Why Milton has not deleted it, in words (`deletionUnconfirmed` until it answers).
        public var reason: String
        /// When it was last tried (seconds since 1970): orders the list.
        public var triedAt: Double
        /// The local recording it was chosen on, when this Mac held one: a held row finds its
        /// entry by it, whatever server id the recording had when the row was drawn.
        public var localID: String?
        public var id: String { serverID }
    }

    /// A `StillOnMilton` note that cannot be decoded (damaged, or written in another shape):
    /// its account and details are unknown, so it is listed by the recording id its key
    /// names, for the person to check on Milton and Dismiss.
    public struct UnreadableStillOnMilton: Sendable, Equatable, Identifiable {
        /// The recording on Milton its key names.
        public var serverID: String
        public var id: String { serverID }
    }

    static let stillOnMiltonKey = "still_on_milton:"

    /// Every note, oldest first; one that cannot be decoded is returned as unreadable, never
    /// dropped.
    private func stillOnMilton() throws -> (readable: [StillOnMilton], unreadable: [UnreadableStillOnMilton]) {
        var readable: [StillOnMilton] = []
        var unreadable: [UnreadableStillOnMilton] = []
        for (key, value) in try journal.meta(withPrefix: Self.stillOnMiltonKey) {
            if let entry = try? JSONDecoder().decode(StillOnMilton.self, from: Data(value.utf8)) { readable.append(entry) } else {
                unreadable.append(UnreadableStillOnMilton(serverID: String(key.dropFirst(Self.stillOnMiltonKey.count))))
            }
        }
        return (readable.sorted { $0.triedAt < $1.triedAt }, unreadable.sorted { $0.serverID < $1.serverID })
    }

    /// The person's Dismiss on a "still on Milton" entry, readable or not: it is no longer
    /// listed (Milton keeps the recording).
    public func dismissStillOnMilton(_ serverID: String) throws {
        try journal.deleteMeta(Self.stillOnMiltonKey + serverID)
    }

    /// Deletes a recording everywhere, for `account`: the account shown when the person
    /// chose Delete, captured then. Its local audio, if this Mac still holds any, is discarded
    /// first, so the tombstone the next sync brings never meets a copy that could upload
    /// again; one still being written is not touched, and nothing is deleted. Nothing happens
    /// unless `account` is still the one signed in and owns the local copy, and the DELETE
    /// goes out only as `account` (`RequestOwner`), so its answer, a 404 ("already gone")
    /// included, is about that account's recording; an account change before it is sent is a
    /// failure, never a success.
    ///
    /// The intent is kept in the journal before anything is touched: once the checks pass, a
    /// `StillOnMilton` entry ("not confirmed yet", `deletionUnconfirmed`) is committed with a
    /// full sync before this Mac's copy is discarded and before the DELETE is sent, so a
    /// quit, crash or power cut while it is in flight leaves it listed at the next launch
    /// with Delete on Milton again, never a local copy gone and nothing said. A failure then
    /// writes its reason into that entry; only Milton's confirmation (or 404) clears it here,
    /// and otherwise a sync's tombstone for it (`snapshot`) or the person's Dismiss. If even
    /// the entry cannot be written, nothing is deleted.
    ///
    /// This one names the recording on Milton (a library row, or Delete on Milton again). If
    /// this Mac holds a recording under that id, it is deleted as held (`deleteEverywhere(
    /// localID:account:)`) as long as it still has that id once its upload has stopped; one
    /// given another id meanwhile is another recording on Milton by then, and stays.
    public func deleteEverywhere(serverID: String, account: String) async -> DeleteOutcome {
        let local: RecoveryJournal.Recording?
        do { local = try journal.recording(serverID: serverID) } catch {
            return .notDeleted("the recordings on this Mac could not be read (\(Self.describe(error)))")
        }
        if let local, let outcome = await deleteHeld(local.id, account: account, expecting: serverID) { return outcome }
        // One deletion of a recording at a time (the actor lets a second call in while the
        // first awaits): a second one's answer could clear the entry only for the first's
        // failure to write it back, listing as undeleted a recording Milton deleted.
        guard deleting.insert(serverID).inserted else { return .notDeleted("its deletion is already under way") }
        defer { deleting.remove(serverID) }
        let known = (try? journal.libraryRow(serverID, account: account)) ?? nil
        let entry = StillOnMilton(serverID: serverID, account: account, title: known?.title, recordedAt: known?.recordedAt,
                                  reason: Self.deletionUnconfirmed, triedAt: Date().timeIntervalSince1970)
        do { try Self.note(entry, journal) } catch { return Self.notNoted(error) }
        guard await auth.verifiedAccountID() == account else { return finish(entry, .notDeleted(Self.accountChangedReason)) }
        return finish(entry, await deleteOnMilton(serverID, account: account, removed: false, leftHere: nil))
    }

    /// Delete everywhere on a recording this Mac holds, named by its local id, which never
    /// changes: its server id does (a new one when an upload session expires, on a
    /// conflicting upload, or on a sync tombstone), so a row drawn before that names it
    /// wrongly. Any upload of it is stopped first; then, with nothing able to give it a new id
    /// in between (`UploadManager.discardForDeletion`), its server id is read as it is now,
    /// the entry is noted for that id, and this Mac's copy is discarded; the DELETE goes to
    /// that id. As `deleteEverywhere(serverID:account:)` otherwise.
    ///
    /// `shownAs`: the server id the person chose it under (the library's detail of a recording
    /// this Mac holds). If the recording has another id by the time it is deleted, the one
    /// chosen is deleted on Milton too, so neither copy stays there; it is done only when both
    /// are. Both are noted, in the one transaction that reads the recording's id now, before
    /// either is deleted, and each entry is cleared only by its own confirmation: a crash
    /// between the two deletions leaves the other listed as still on Milton.
    public func deleteEverywhere(localID: String, account: String, shownAs chosen: String? = nil) async -> DeleteOutcome {
        let outcome = await deleteHeld(localID, account: account, expecting: nil, alsoNoting: chosen)
            ?? .notDeleted("it changed meanwhile") // only with an `expecting` id
        guard let chosen else { return outcome }
        // Skipped only when the recording provably still has the id chosen: one that cannot be
        // read is asked again (a 404 for one already deleted is "already gone").
        if case .some(.some(let rec)) = try? journal.recording(localID), rec.serverID == chosen { return outcome }
        let other = await deleteEverywhere(serverID: chosen, account: account)
        switch (outcome, other) {
        case (.notDeleted, _): return outcome
        case (.deleted, .notDeleted(let why, _)): return .notDeleted(why, localRemoved: true)
        case (.deletedLeavingLocal, .notDeleted(let why, _)): return .notDeleted(why)
        default:
            // Both deleted on Milton: done, with this Mac's copy left if either left some.
            let ids = outcome.deletedIDs + other.deletedIDs
            for case .deletedLeavingLocal(let why, _) in [outcome, other] { return .deletedLeavingLocal(why, ids: ids) }
            return .deleted(ids: ids)
        }
    }

    /// The recording's server id was not `expecting` once its upload had stopped.
    private struct GivenAnotherID: Error {}
    private struct OtherAccount: Error {}

    /// Delete everywhere on the held recording `localID`. `expecting`: the server id the
    /// person chose, if they chose one; nil is returned, with nothing done, when the
    /// recording no longer has it. `alsoNoting`: another server id the deletion covers (the
    /// one the person chose it under), noted with this one's entry, before anything is
    /// deleted, when the recording no longer has it; the caller deletes it.
    private func deleteHeld(_ localID: String, account: String, expecting: String?, alsoNoting other: String? = nil) async -> DeleteOutcome? {
        guard deletingHeld.insert(localID).inserted else { return .notDeleted("its deletion is already under way") }
        defer { deletingHeld.remove(localID) }
        guard await auth.verifiedAccountID() == account else { return .notDeleted(Self.accountChangedReason) }
        let journal = journal
        let start: UploadManager.DeletionStart
        do {
            start = try await uploads.discardForDeletion(localID) { rec in
                if let expecting, rec.serverID != expecting { throw GivenAnotherID() }
                guard rec.accountKey == account else { throw OtherAccount() }
                try Self.note(Self.heldEntry(rec, account: account, journal), journal)
                if let other, other != rec.serverID {
                    let known = (try? journal.libraryRow(other, account: account)) ?? nil
                    try Self.note(StillOnMilton(serverID: other, account: account, title: known?.title ?? rec.title,
                                                recordedAt: known?.recordedAt ?? rec.recordedAt, reason: Self.deletionUnconfirmed,
                                                triedAt: Date().timeIntervalSince1970), journal)
                }
            }
        } catch is GivenAnotherID {
            return nil
        } catch is OtherAccount {
            return .notDeleted("it was recorded under another Milton account than the one signed in")
        } catch VoiceError.stillBeingSaved {
            // Left alone, and nothing noted. (A writer is only ever made for a new recording,
            // so one not being written now never is again.)
            return .notDeleted(Self.stillBeingSavedReason)
        } catch { return Self.notNoted(error) }
        let serverID = start.recording.serverID
        guard deleting.insert(serverID).inserted else {
            return .notDeleted("its deletion is already under way", localRemoved: start.removed)
        }
        defer { deleting.remove(serverID) }
        return finish(Self.heldEntry(start.recording, account: account, journal),
                      await deleteOnMilton(serverID, account: account, removed: start.removed, leftHere: start.leftHere))
    }

    /// Recordings (server ids) whose Delete everywhere is running now.
    private var deleting: Set<String> = []
    /// Held recordings (local ids) whose Delete everywhere is running now.
    private var deletingHeld: Set<String> = []

    /// What a Delete everywhere entry says while Milton has not answered: the DELETE is in
    /// flight, or the app ended before it was answered.
    public static let deletionUnconfirmed = "no answer from Milton yet"

    static let stillBeingSavedReason = "it is still being saved on this Mac. Try again in a moment"

    static func notNoted(_ error: Error) -> DeleteOutcome {
        .notDeleted("this Mac could not note the deletion to finish it if interrupted, so nothing was deleted (\(describe(error)))")
    }

    /// A held recording's entry, not confirmed yet, under the server id it has now.
    static func heldEntry(_ rec: RecoveryJournal.Recording, account: String, _ journal: RecoveryJournal) -> StillOnMilton {
        let known = (try? journal.libraryRow(rec.serverID, account: account)) ?? nil
        return StillOnMilton(serverID: rec.serverID, account: account, title: known?.title ?? rec.title,
                             recordedAt: known?.recordedAt ?? rec.recordedAt, reason: deletionUnconfirmed,
                             triedAt: Date().timeIntervalSince1970, localID: rec.id)
    }

    static func note(_ entry: StillOnMilton, _ journal: RecoveryJournal) throws {
        try journal.setMeta(stillOnMiltonKey + entry.serverID, String(decoding: try JSONEncoder().encode(entry), as: UTF8.self))
    }

    /// The entry once Milton has answered: cleared when it deleted the recording (a failed
    /// write leaves it listed as not confirmed until sync brings the tombstone, Delete on
    /// Milton again answers 404, or the person dismisses it), and otherwise given why (a
    /// failed write leaves "not confirmed yet", which is still true).
    private func finish(_ entry: StillOnMilton, _ outcome: DeleteOutcome) -> DeleteOutcome {
        switch outcome {
        case .deleted, .deletedLeavingLocal: try? journal.deleteMeta(Self.stillOnMiltonKey + entry.serverID)
        case .notDeleted(let why, _):
            var e = entry
            e.reason = why
            e.triedAt = Date().timeIntervalSince1970
            try? Self.note(e, journal)
        }
        return outcome
    }

    /// The DELETE, once the intent is noted and this Mac's copy (if any) is discarded.
    private func deleteOnMilton(_ serverID: String, account: String, removed: Bool, leftHere: String?) async -> DeleteOutcome {
        do {
            _ = try await api.delete(serverID, account: account)
        } catch let e as VoiceAPIError where e.status == 404 {
            // Already gone on Milton: asked as `account`, so it is that account's answer.
        } catch VoiceError.accountChanged {
            return .notDeleted(Self.accountChangedReason, localRemoved: removed)
        } catch {
            return .notDeleted(Self.describe(error), localRemoved: removed)
        }
        return leftHere.map { .deletedLeavingLocal($0, ids: [serverID]) } ?? .deleted(ids: [serverID])
    }

    /// An error in words for the person: the API's message, the app's own wording, or the system's.
    public nonisolated static func describe(_ e: Error) -> String {
        switch e {
        case let e as VoiceAPIError: e.message
        case let e as VoiceError: e.description
        default: e.localizedDescription
        }
    }

    // MARK: Account and sync state

    /// Makes `id` the active account (the library and sync state in use).
    public func activateAccount(_ id: String) throws { try journal.activateAccount(id) }

    /// A transcript sync for `root`, made the active folder first.
    public func syncEngine(root: URL) throws -> TranscriptSyncEngine {
        try TranscriptSyncEngine.make(journal: journal, api: api, root: root)
    }

    /// The person's answer to adding the recordings made while signed out: `ids` (those the
    /// question or row listed when it was answered, never one listed only since), to
    /// `accountKey`; `remember` notes the question as asked for that account.
    /// Only while `accountKey` is still the account signed in (checked and written with no
    /// sign-in or sign-out in between); `VoiceError.accountChanged` otherwise.
    public func claimUnowned(accountKey: String, only ids: [String], add: Bool, remember: Bool) async throws {
        let journal = journal
        try await auth.whileAccount(accountKey) {
            try journal.transaction {
                if add { try journal.claimUnowned(accountKey: accountKey, only: ids) }
                if remember { try journal.setMeta(AccountSession.unownedAskedKey, accountKey) }
            }
        }
    }

    /// After a sign-out: the next sign-in asks about unowned recordings again.
    public func forgetUnownedQuestion() throws { try journal.setMeta(AccountSession.unownedAskedKey, "") }

    // MARK: Recording

    /// A new recording's session, its row journaled; `accountKey` nil keeps it unowned.
    public func newRecording(captureMode: CaptureMode, accountKey: String?) throws -> RecordingSession {
        try RecordingSession(journal: journal, captureMode: captureMode, accountKey: accountKey)
    }

    /// A recording whose start failed (or a sleep overtook), once its capture has ended:
    /// discarded only when its files prove it holds no audio (`CrashRecovery.provenEmpty`,
    /// then the folder itself, `RecoveryJournal.finishDiscard`), so it never lingers or
    /// uploads, and true is returned. Otherwise it is held damaged (as its capture ended it,
    /// or by the folder's refusal), for Upload anyway or Discard, and this returns false.
    /// Throws if a file of an empty one cannot be removed (it is then listed as not yet
    /// deleted, and tried again).
    public func closeFailedStart(_ id: String) async throws -> Bool {
        guard CrashRecovery.provenEmpty(try journal.segments(id)) else { return false }
        do { _ = try await uploads.discard(id, reason: .startFailed) } catch VoiceError.keptHoldingAudio { return false }
        return true
    }

    /// What a crash-recovery pass came to.
    public struct RecoveryPass: Sendable, Equatable {
        /// Failed captures marked damaged.
        public var marked: Set<String> = []
        /// Recordings left open it held (damaged, or sealed when provably empty).
        public var held = 0
        /// Recordings it could not mark or hold (the journal refused the change), with why:
        /// left as they were for the next pass, and listed for the person meanwhile.
        public var failed: [String: String] = [:]
    }

    /// Crash recovery (`CrashRecovery.recoverAll`), after marking `failedCaptures` damaged so
    /// recovery never calls one merely interrupted. It hashes every segment left open, so it
    /// runs on `FileWork` and the store keeps answering meanwhile; one pass at a time, a
    /// second waiting for the first. One recording it cannot mark or hold never stops it: it
    /// is reported in `failed` and the pass goes on. Cancelling the caller (Quit while a start
    /// waits on this) stops its own pass at the next segment, with `CancellationError`;
    /// whatever that pass had not reached is checked by the next one. Otherwise it throws only
    /// when the recordings left open cannot be listed at all.
    public func recoverLeftOpen(failedCaptures: Set<String>) async throws -> RecoveryPass {
        while let running = recovering {
            try Task.checkCancellation()
            _ = try? await running.value // another caller's pass: its outcome is that caller's
            // Finished, but its caller may not have run its clean-up yet: cleared here, or the
            // next await of a finished task need not suspend and this would loop holding the
            // store's queue, which that clean-up needs. Only that pass: a newer one stays.
            if recovering == running { recovering = nil }
        }
        try Task.checkCancellation()
        let journal = journal
        let pass = Task {
            try await FileWork.run { cancel in
                var out = RecoveryPass()
                for id in failedCaptures {
                    do {
                        try journal.run("""
                          UPDATE recordings SET state='damaged', sealed_reason='capture_failed', updated_at=? WHERE id=? AND state IN ('recording','sealed')
                          """, [.real(Date().timeIntervalSince1970), .text(id)])
                        out.marked.insert(id)
                    } catch { out.failed[id] = Self.describe(error) } // kept: marked again next pass
                }
                for r in try CrashRecovery.recoverAll(journal, cancel: cancel) {
                    if let why = r.failure { out.failed[r.recordingID] = why } else { out.held += 1 }
                }
                return out
            }
        }
        recovering = pass
        defer { if recovering == pass { recovering = nil } } // a waiter may have cleared it and started its own
        return try await withTaskCancellationHandler { try await pass.value } onCancel: { pass.cancel() }
    }

    /// The crash-recovery pass in flight, if any.
    private var recovering: Task<RecoveryPass, Error>?
}
