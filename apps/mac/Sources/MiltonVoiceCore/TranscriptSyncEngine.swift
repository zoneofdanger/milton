import CryptoKit
import Darwin
import Foundation
import os

/// Pulls `GET /v1/sync` and keeps `~/Transcripts` in step without ever losing the person's
/// own edits:
///
/// - Each recording has one immutable file, `YYYY/MM/YYYY-MM-DD-HHmm-<shortid>.md` (the first
///   8 characters of its id, as `packages/voice/src/markdown.ts` names it), in this Mac's
///   time zone when first written; a retitled recording keeps its file.
/// - The folder must be on a volume that swaps files atomically and renames without
///   replacing (APFS and Mac OS Extended do), probed once per engine (`checkFolder`); on any
///   other, sync writes nothing and says so.
/// - Writes are atomic: a temp file in the same folder, then a rename that never replaces.
/// - A file is replaced only when its SHA-256 on disk is what Milton last wrote there. If the
///   person edited it, their file is left untouched and the server's version goes to
///   `<stem>.conflict-YYYYMMDD-HHmmss.md` (with `-2`, `-3`… so no earlier conflict file is
///   ever overwritten). The replace itself is an atomic swap, and the file it displaced goes
///   to `~/Transcripts/.trash/` and is checked there: Milton's last version stays in the
///   trash (never deleted, as an editor may still save into it), and a save by the person is
///   kept beside the transcript as a conflict file. A temp file a crash left
///   beside a transcript is settled the same way at the start of an engine's first run.
/// - A deletion (tombstone): an unmodified file moves to `~/Transcripts/.trash/`; an edited one
///   stays and the manifest flags `tombstoned_local_edit`. Local audio the server never
///   accepted under that id is never deleted: if finalize was never asked (the Mac was offline
///   over a day and the server reaped the stale upload) it uploads again under a new id;
///   if finalize was asked it is kept as `deleted_on_server` for the person to review.
/// - One run at a time: a `syncNow()` made while one runs makes it pass once more and shares
///   its result, so pages never interleave and the caller's change is fetched; an item older
///   than what was applied for its recording (or than its deletion), or with a malformed id,
///   is skipped; one item
///   that keeps failing is retried a few times and then parked, so it never wedges the rest.
///   A parked item stays in the journal: the person's Sync Now (`retryParked`) fetches it
///   again and applies it once whatever blocked it is fixed.
/// - The cursor, manifest and failures belong to one account and transcripts folder
///   (`RecoveryJournal.SyncScope`): a folder never synced starts over, and switching account
///   or folder and back carries on where that pair left off.
public actor TranscriptSyncEngine {
    public struct Report: Sendable, Equatable {
        /// How a run ended. Only `complete` went through, so only it says what Milton holds has
        /// been fetched; the app never reports any other as synced.
        public enum Ending: Sendable, Equatable {
            /// Went through to the end of the feed for the account and folder it started under.
            /// Items on the last page that may still succeed can be in `failed`; the next pass
            /// tries them again.
            case complete
            /// An item that failed and may still succeed (`by`, also in `failed`) held the
            /// cursor with pages left: what they hold was not fetched.
            case held(by: String)
            /// Stopped part way without an error: the account or folder changed, it was
            /// cancelled or replaced, or a call was still waiting for its pass.
            case stopped
        }

        public var written = 0
        public var unchanged = 0
        public var conflicts: [String] = []
        public var trashed: [String] = []
        public var keptLocalEdits: [String] = []
        public var reuploads: [String] = []
        public var heldDeletedOnServer: [String] = []
        public var skipped: [String] = []
        public var failed: [String] = []
        /// Conflict files holding a save the person made just as Milton replaced the file: it
        /// was displaced by Milton's version and kept beside it.
        public var displacedEdits: [String] = []
        public var pages = 0
        /// Items the pages brought, applied or not.
        public var items = 0
        public var ending = Ending.stopped
        /// The run went through to its end (`ending` is `complete`).
        public var complete: Bool { ending == .complete }
        public init() {}

        /// Nothing in the journal or the folder changed: no item came, and no leftover file
        /// was kept. What the app shows needs no new read after it.
        public var touchedNothing: Bool { items == 0 && displacedEdits.isEmpty }

        /// Whether the app reads the journal again after a sync (`AppModel.syncNow`): always,
        /// except after the idle pass's (`background`, which read it just before) when a pass
        /// that went through says it touched nothing. A pass that failed (`report` nil) may
        /// have applied pages before it threw, and one that did not complete may not count all
        /// it did (a cancelled run answers an empty report), so both read.
        public static func shouldRefresh(background: Bool, report: Report?) -> Bool {
            !(background && report.map { $0.complete && $0.touchedNothing } == true)
        }

        /// Two passes of one run as one report.
        mutating func add(_ o: Report) {
            written += o.written
            unchanged += o.unchanged
            conflicts += o.conflicts
            trashed += o.trashed
            keptLocalEdits += o.keptLocalEdits
            reuploads += o.reuploads
            heldDeletedOnServer += o.heldDeletedOnServer
            skipped += o.skipped
            failed = o.failed // what is still failing after the last pass
            displacedEdits += o.displacedEdits
            pages += o.pages
            items += o.items
            ending = o.ending // how the last pass ended
        }
    }

    private let journal: RecoveryJournal
    private let api: VoiceAPIClient?
    public let root: URL
    /// The engine's own serial queue: its journal calls and file writes never hold one of
    /// Swift's shared threads, so a stalled disk or transcripts volume stalls only this.
    private let queue = DispatchSerialQueue(label: "com.meetmilton.voice.sync")
    public nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    private let timeZone: TimeZone
    private let now: @Sendable () -> Date
    /// The one run in flight. A run is never started while another runs: a call made
    /// meanwhile asks it to pass once more (`askedAgain`) and waits for it.
    private var running: Task<Report, Error>?
    /// Which run `running` is, so only that run clears it.
    private var runNumber = 0
    /// A call arrived while the run was in flight: it passes once more before finishing, so
    /// the caller's change (a rename, a delete) is fetched even if the run was past its last
    /// page. `askedRetryParked`: one of those calls was the person's Sync Now.
    private var askedAgain = false
    private var askedRetryParked = false
    private let invalidated = OSAllocatedUnfairLock(initialState: false)
    /// How files are renamed into and out of place (`FileMoves.system` in the app).
    private let moves: FileMoves
    /// The folder's volume passed `checkFolder` for this engine (one folder per engine).
    private var folderChecked = false
    /// Whether a run must sweep the folder for leftover temp files (`settleLeftovers`): on
    /// this engine's first run (one engine per folder, so a new folder sweeps too), since only
    /// an earlier process's crash can have left one, and again only after a swap, a move to
    /// `.trash` or a temp file's removal failed in this engine. The sweep lists every file
    /// in the folder, too much for every 5-minute pass and every action.
    private var leftoversPossible = true
    /// Attempts at one item before it is parked: enough to ride out a passing error (a file
    /// briefly locked), few enough that one bad item never holds the cursor for long.
    public static let maxItemAttempts = 5

    public static func defaultRoot() -> URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Transcripts", isDirectory: true)
    }

    /// The one way to make a sync engine: `root` becomes the journal's active transcripts
    /// folder first, and the engine works only for as long as that folder and the journal's
    /// active account stay the ones in use now. An engine never makes its folder active
    /// itself, so one made for a folder since replaced never takes it back.
    public static func make(journal: RecoveryJournal, api: VoiceAPIClient?, root: URL,
                            timeZone: TimeZone = .current, now: @escaping @Sendable () -> Date = { Date() },
                            moves: FileMoves = .system) throws -> TranscriptSyncEngine {
        try journal.activateSyncRoot(root.standardizedFileURL.path)
        return TranscriptSyncEngine(journal: journal, api: api, root: root, timeZone: timeZone, now: now, moves: moves)
    }

    private init(journal: RecoveryJournal, api: VoiceAPIClient?, root: URL, timeZone: TimeZone,
                 now: @escaping @Sendable () -> Date, moves: FileMoves) {
        self.moves = moves
        self.journal = journal
        self.api = api
        self.root = root
        self.timeZone = timeZone
        self.now = now
    }

    /// `YYYY/MM/YYYY-MM-DD-HHmm-<first 8 of the id>.md` in `timeZone`.
    public static func relativePath(recordedAt: Date, recordingID: String, timeZone: TimeZone) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let c = cal.dateComponents([.year, .month, .day, .hour, .minute], from: recordedAt)
        let y = String(format: "%04d", c.year!), m = String(format: "%02d", c.month!), d = String(format: "%02d", c.day!)
        let hm = String(format: "%02d%02d", c.hour!, c.minute!)
        return "\(y)/\(m)/\(y)-\(m)-\(d)-\(hm)-\(recordingID.prefix(8).lowercased()).md"
    }

    /// Marks this engine obsolete synchronously (used on folder change or account switch) so
    /// an in-flight pass cannot touch the journal or disk even before cancellation runs.
    nonisolated public func invalidate() {
        invalidated.withLock { $0 = true }
    }

    private nonisolated var isInvalidated: Bool {
        invalidated.withLock { $0 }
    }

    /// Cancels an in-flight sync run (used on account switch or folder change, after
    /// `invalidate`, so the cancelled run writes nothing more) and returns once it has
    /// stopped. An invalidated run stops between items, so one may still be finishing a file
    /// when this is called; the engine replacing this one, which may write the same folder
    /// (and settles files left beside its transcripts), starts only after this returns.
    public func cancel() async {
        let run = running
        run?.cancel()
        running = nil
        askedAgain = false
        askedRetryParked = false
        _ = try? await run?.value
    }

    /// Pages through every change since the saved cursor. The saved cursor advances only past
    /// items fully applied (or parked); applying an item twice changes nothing. Exactly one
    /// run at a time: a call made while a run is in flight never starts another, it asks that
    /// run to pass once more (from the cursor it has reached) and waits for it, so what the
    /// caller just changed on Milton is fetched whatever page the run was on. `retryParked`
    /// (the person's Sync Now) first fetches the parked items again from just before the
    /// oldest, without moving the saved cursor back, so a transcript that failed for good
    /// earlier is written once the problem is fixed; asked of a run in flight, its extra pass
    /// does that.
    @discardableResult
    public func syncNow(pageSize: Int = 50, retryParked: Bool = false) async throws -> Report {
        if let running {
            askedAgain = true
            if retryParked { askedRetryParked = true }
            do { return try await running.value } catch is CancellationError where isInvalidated || running.isCancelled { return Report() }
        }
        runNumber += 1
        let number = runNumber
        let task = Task { try await self.passes(number, pageSize: pageSize, retryParked: retryParked) }
        running = task
        do {
            return try await task.value
        } catch is CancellationError where isInvalidated || task.isCancelled {
            return Report()
        }
    }

    /// One run: a pass, then one more for as long as a call asked for it meanwhile. It stops
    /// being the run in flight in the same step as it last finds no call waiting, with no
    /// suspension between, so no call can join it after its last pass.
    private func passes(_ number: Int, pageSize: Int, retryParked: Bool) async throws -> Report {
        defer {
            if runNumber == number {
                running = nil
                askedAgain = false
                askedRetryParked = false
            }
        }
        var report = try await run(pageSize: pageSize, retryParked: retryParked)
        while askedAgain, !isInvalidated, !Task.isCancelled {
            let parked = askedRetryParked
            askedAgain = false
            askedRetryParked = false
            report.add(try await run(pageSize: pageSize, retryParked: parked))
        }
        // Stopped with a call still waiting for its pass: that caller's change was not fetched.
        if askedAgain { report.ending = .stopped }
        return report
    }

    static let systemicErrnos: Set<Int32> = [EACCES, EPERM, EROFS, ENOSPC, EDQUOT, EIO, ENXIO, ENODEV]

    private func isSystemicStorageError(_ error: Error) -> Bool {
        if case VoiceError.sqlite = error { return true }
        if !FileManager.default.isWritableFile(atPath: root.path) { return true }
        if let e = error as? POSIXError, Self.systemicErrnos.contains(e.code.rawValue) { return true }
        if let e = error as? CocoaError,
           [.fileWriteNoPermission, .fileWriteVolumeReadOnly, .fileWriteOutOfSpace].contains(e.code) {
            return true
        }
        return false
    }

    private func run(pageSize: Int, retryParked: Bool) async throws -> Report {
        guard let api else { throw VoiceError.auth("not signed in") }
        guard !isInvalidated, !Task.isCancelled else { return Report() }
        let syncRoot = root.standardizedFileURL.path
        // Verify the transcripts folder is writable before touching the cursor or fetching.
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        guard FileManager.default.isWritableFile(atPath: root.path) else {
            throw VoiceError.io("Transcripts folder is not writable")
        }
        if !folderChecked {
            try Self.checkFolder(root, moves: moves)
            folderChecked = true
        }
        guard !isInvalidated, !Task.isCancelled else { return Report() }
        // The account this pass is for, read once before anything is fetched: every page is
        // asked for as that account, and nothing is written once it is no longer the active one.
        guard let activeAccount = try journal.activeAccountKey() else { return Report() }
        let scope = RecoveryJournal.SyncScope(account: activeAccount, root: syncRoot)
        func stillValid() throws -> Bool {
            guard !isInvalidated, !Task.isCancelled else { return false }
            return try journal.activeSyncScope() == scope
        }
        guard try stillValid() else { return Report() }
        var report = Report()
        if leftoversPossible {
            // Set again by a failure during the sweep itself, and kept when the sweep could
            // not look everywhere: the next run sweeps again (this one does not retry).
            leftoversPossible = false
            if !settleLeftovers(scope: scope, into: &report) { leftoversPossible = true }
        }
        /// One page after `seq`, or nil when the pass must stop quietly (account or folder
        /// changed, or cancelled).
        func fetch(after seq: Int64) async throws -> SyncPage? {
            do {
                let page = try await api.sync(afterSeq: seq, limit: pageSize, account: activeAccount)
                return try stillValid() ? page : nil
            } catch VoiceError.accountChanged {
                return nil
            } catch is CancellationError {
                return nil
            } catch let e as URLError where e.code == .cancelled && (isInvalidated || Task.isCancelled) {
                return nil
            }
        }
        var cursor = try journal.lastSyncSeq(in: scope)
        if retryParked {
            let parked = try journal.parkedSyncItems(minAttempts: Self.maxItemAttempts, in: scope)
            if let oldest = parked.values.min() {
                // Replays from just before the oldest parked item, never from 0, and only until
                // every parked item has come by (each recording appears once in the feed, at
                // its latest change) or the saved cursor is reached; the pass below takes what
                // comes after the cursor.
                var replay = oldest - 1
                var unseen = Set(parked.keys)
                // Each replayed item's bookkeeping is a full commit of its own, not `bookkeep`:
                // the cursor never moves past an item already behind it, so no page commit makes
                // it durable, and a power cut would leave it parked with its old library row
                // until the next Sync Now. Only parked items replay, so the barriers are few.
                while replay < cursor, !unseen.isEmpty {
                    guard let page = try await fetch(after: replay) else { return report }
                    report.pages += 1
                    report.items += page.items.count
                    for item in page.items where item.syncSeq <= cursor && parked[item.id] != nil {
                        unseen.remove(item.id)
                        guard try stillValid() else { return report }
                        do {
                            let applied = try apply(item, into: &report, scope: scope)
                            if !(try journal.ifSyncScope(scope) {
                                try record(item, applied, scope)
                                try journal.clearSyncFailure(item.id, in: scope)
                            }) { return report }
                        } catch VoiceError.accountChanged {
                            return report
                        } catch {
                            if isSystemicStorageError(error) { throw error }
                            guard try journal.ifSyncScope(scope, {
                                try record(item, nil, scope)
                                try journal.noteSyncFailure(item.id, syncSeq: item.syncSeq, error: "\(error)", in: scope)
                            }) else { return report }
                            report.skipped.append(item.id)
                        }
                    }
                    guard page.hasMore, page.nextSeq > replay else { break }
                    replay = page.nextSeq
                }
            }
        }
        while true {
            guard try stillValid() else { return report }
            guard let page = try await fetch(after: cursor) else { return report }
            report.pages += 1
            report.items += page.items.count
            // Held back to just before the first item that failed and may still succeed
            // (`holder`, when that item was not a systemic failure, which throws below).
            var hold: Int64?
            var holder: String?
            var systemic: Error?
            for item in page.items {
                guard try stillValid() else { return report }
                do {
                    let applied = try apply(item, into: &report, scope: scope)
                    if !(try bookkeep(scope) {
                        try record(item, applied, scope)
                        try journal.clearSyncFailure(item.id, in: scope)
                    }) { return report }
                } catch VoiceError.accountChanged {
                    return report
                } catch {
                    if isSystemicStorageError(error) {
                        // Never skip transcripts because the folder is unwritable or unmounted;
                        // the library still lists the recording.
                        guard try bookkeep(scope, { try record(item, nil, scope) }) else { return report }
                        report.failed.append(item.id)
                        hold = min(hold ?? .max, item.syncSeq - 1)
                        systemic = error
                        break
                    }
                    var n = 0
                    guard try bookkeep(scope, {
                        try record(item, nil, scope)
                        n = try journal.noteSyncFailure(item.id, syncSeq: item.syncSeq, error: "\(error)", in: scope)
                    }) else { return report }
                    if n >= Self.maxItemAttempts {
                        // Parked: kept in the journal for Sync Now, and the rest moves on.
                        report.skipped.append(item.id)
                    } else {
                        report.failed.append(item.id)
                        hold = min(hold ?? .max, item.syncSeq - 1)
                        if holder == nil { holder = item.id }
                    }
                }
            }
            guard try stillValid() else { return report }
            // The page's one full commit: it makes the page's bookkeeping durable with it.
            let committed = try journal.ifSyncScope(scope) {
                let saved = try journal.lastSyncSeq(in: scope)
                let target = min(page.nextSeq, hold ?? .max)
                if target > saved { try journal.setLastSyncSeq(target, in: scope) }
            }
            guard committed else { return report }
            if let systemic { throw systemic }
            if page.nextSeq > cursor { cursor = page.nextSeq } else { break }
            if !page.hasMore || page.items.isEmpty { break }
            // Held on an item that may still succeed, with pages left: what they hold was not
            // fetched, so the run is held, not complete.
            if let holder {
                report.ending = .held(by: holder)
                return report
            }
        }
        report.ending = .complete
        return report
    }

    /// A sync pass's bookkeeping for one item (library row, manifest, failure count, all in
    /// one transaction once its file is written, `record`), in
    /// `scope` only, committed without a disk barrier of its own: the page's cursor commit
    /// makes it durable, and a page cut short by a crash is replayed from the cursor, which
    /// rebuilds it. A first sync of hundreds of transcripts then waits on one barrier per page
    /// instead of several per transcript. Not for Sync Now's replay of parked items, which are
    /// behind the cursor.
    private func bookkeep(_ scope: RecoveryJournal.SyncScope, _ body: () throws -> Void) throws -> Bool {
        try journal.withoutCommitBarrier { try journal.ifSyncScope(scope, body) }
    }

    /// What applying an item left for its bookkeeping (`record`): the manifest its file left,
    /// and the library row's sequence `apply` already read (only this engine writes either
    /// table, one run at a time, so the read still holds when `record` writes).
    private struct Applied {
        var manifest: RecoveryJournal.ManifestRow?
        var librarySeq: Int64?
    }

    private func apply(_ item: SyncItem, into report: inout Report,
                       scope: RecoveryJournal.SyncScope) throws -> Applied? {
        // The id names a file path and a journal row: only a lowercase UUID is accepted.
        guard VoiceAPIClient.isRecordingID(item.id) else { report.skipped.append(item.id); return nil }
        let existing = try journal.manifest(item.id, in: scope)
        let lib = try journal.libraryRow(item.id, account: scope.account)
        var applied = Applied(librarySeq: lib?.syncSeq)
        // Never go back: an item no newer than what was applied for this recording is stale,
        // and so is one older than a deletion of it the library holds (a tombstone leaves no
        // manifest when sync never wrote its file, and a deleted recording never comes back).
        if let m = existing, item.syncSeq <= m.syncSeq { report.unchanged += 1; return applied }
        if let lib, lib.deleted, item.syncSeq < lib.syncSeq {
            report.unchanged += 1
            return applied
        }
        guard !isInvalidated, !Task.isCancelled else { throw VoiceError.accountChanged }
        if item.deleted {
            applied.manifest = try tombstone(item, existing, into: &report, scope: scope)
        } else if let markdown = item.markdown {
            applied.manifest = try write(markdown, item, existing, into: &report, scope: scope)
        }
        return applied
    }

    /// An item's library row (when newer than the one held) and the manifest its file
    /// left, written inside the item's one bookkeeping transaction. `applied`: what `apply`
    /// read and left; nil (it failed) reads the library row here.
    private func record(_ item: SyncItem, _ applied: Applied?, _ scope: RecoveryJournal.SyncScope) throws {
        guard VoiceAPIClient.isRecordingID(item.id) else { return }
        let held = try applied.map { $0.librarySeq } ?? journal.librarySyncSeq(item.id, account: scope.account)
        if item.syncSeq > (held ?? 0) {
            try journal.upsertLibrary(.init(id: item.id, syncSeq: item.syncSeq, status: item.deleted ? "deleted" : item.status,
                                            title: item.title, recordedAt: item.recordedAt, durationMs: item.durationMs,
                                            deleted: item.deleted), account: scope.account)
        }
        if let manifest = applied?.manifest { try journal.upsertManifest(manifest, in: scope) }
    }

    // MARK: Writes

    /// Writes the item's file; returns the manifest to record for it. `existing`: its manifest
    /// as `apply` read it.
    private func write(_ markdown: String, _ item: SyncItem, _ existing: RecoveryJournal.ManifestRow?, into report: inout Report,
                       scope: RecoveryJournal.SyncScope) throws -> RecoveryJournal.ManifestRow {
        let rel = existing?.relativePath ?? Self.relativePath(recordedAt: item.recordedAt.flatMap(ISO8601.date) ?? now(),
                                                             recordingID: item.id, timeZone: timeZone)
        let url = root.appendingPathComponent(rel)
        let data = Data(markdown.utf8)
        let newSHA = FileDigest.sha256Hex(data)
        var manifest = existing ?? .init(recordingID: item.id, relativePath: rel, lastSyncedSHA256: nil, syncSeq: item.syncSeq,
                                         tombstoned: false, tombstonedLocalEdit: false)
        manifest.syncSeq = item.syncSeq
        manifest.tombstoned = false
        let fm = FileManager.default
        // Removed only when the system says so (`FileProbe`): a file that cannot be looked at
        // throws, and the item is tried again.
        if try !FileProbe.exists(url.path) {
            // Unchanged on the server and removed by the person: leave it removed.
            if existing?.lastSyncedSHA256 == newSHA {
                report.unchanged += 1
            } else {
                try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try writeNew(data, to: url)
                manifest.lastSyncedSHA256 = newSHA
                report.written += 1
            }
        } else {
            let disk = try FileDigest.sha256Hex(smallFile: url)
            if disk == newSHA {
                manifest.lastSyncedSHA256 = newSHA
                report.unchanged += 1
            } else if let last = existing?.lastSyncedSHA256, disk == last {
                switch try replace(url, with: data, expectedSHA256: last) {
                case .replaced:
                    manifest.lastSyncedSHA256 = newSHA
                    report.written += 1
                case .replacedKeeping(let theirs):
                    // The person saved just as Milton's version went in: theirs is beside it.
                    manifest.lastSyncedSHA256 = newSHA
                    report.written += 1
                    report.displacedEdits.append(Self.relative(theirs, to: root))
                case .notReplaced(let milton):
                    // A save arrived where Milton's version would have gone: theirs stays.
                    report.conflicts.append(Self.relative(milton, to: root))
                }
            } else {
                // Edited by the person (or a file Milton never wrote): theirs stays as it is.
                let conflict = try writeConflict(data, beside: url)
                report.conflicts.append(Self.relative(conflict, to: root))
            }
        }
        return manifest
    }

    /// Writes the server's version beside the person's file, unless a conflict file beside it
    /// already holds exactly this text (a replayed item never piles up copies).
    private func writeConflict(_ data: Data, beside url: URL) throws -> URL {
        let stem = url.deletingPathExtension().lastPathComponent
        let dir = url.deletingLastPathComponent()
        let sha = FileDigest.sha256Hex(data)
        let siblings = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        for name in siblings.sorted() where name.hasPrefix("\(stem).conflict-") && name.hasSuffix(".md") {
            let candidate = dir.appendingPathComponent(name)
            if (try? FileDigest.sha256Hex(smallFile: candidate)) == sha { return candidate }
        }
        for candidate in conflictNames(beside: url) {
            do {
                try writeNew(data, to: candidate)
                return candidate
            } catch VoiceError.io(let m) where m == "exists" { continue }
        }
        throw VoiceError.io("no free conflict file name")
    }

    /// `<stem>.conflict-YYYYMMDD-HHmmss.md`, then `-2`, `-3`…, in the order to try them.
    private func conflictNames(beside url: URL) -> some Sequence<URL> {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = "yyyyMMdd-HHmmss"
        let dir = url.deletingLastPathComponent()
        let base = "\(url.deletingPathExtension().lastPathComponent).conflict-\(f.string(from: now()))"
        return (1...10_000).lazy.map { n in dir.appendingPathComponent(n == 1 ? "\(base).md" : "\(base)-\(n).md") }
    }

    /// Moves a file the person may have written (`from`) to a free conflict name beside `url`,
    /// never over another file. If none can be taken it stays where it is, and that is
    /// returned: it is never deleted.
    private func keepBeside(_ url: URL, from: URL) -> URL {
        for candidate in conflictNames(beside: url) {
            switch moveNoReplace(from, to: candidate) {
            case 0: return candidate
            case EEXIST: continue
            default: return from
            }
        }
        return from
    }

    /// `rename` that never replaces the destination (`RENAME_EXCL`, which `checkFolder`
    /// proved the volume honors). Returns 0 or the errno.
    func moveNoReplace(_ from: URL, to: URL) -> Int32 {
        moves.rename(from, to, UInt32(RENAME_EXCL))
    }

    /// Whether `root` can hold transcripts: its volume must swap two files atomically
    /// (`RENAME_SWAP`) and refuse a rename onto an existing name (`RENAME_EXCL`), which APFS
    /// and Mac OS Extended do. Every replace and every new file relies on both, so no write
    /// can overwrite a save of the person's. Probed with two empty temp files inside the
    /// folder rather than trusted from the volume's name; both are removed. Throws
    /// `VoiceError.transcriptsFolderUnsupported` when the volume cannot, or the error that
    /// stopped the probe. The app runs it before Settings takes a folder, and each sync
    /// engine before its first write.
    public static func checkFolder(_ root: URL, moves: FileMoves = .system) throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let probe = root.appendingPathComponent("milton-probe.md")
        let a = try writeTemp(Data(), beside: probe)
        defer { unlink(a.path) }
        let b = try writeTemp(Data(), beside: probe)
        defer { unlink(b.path) }
        let swap = moves.rename(a, b, UInt32(RENAME_SWAP))
        guard swap != ENOTSUP else { throw VoiceError.transcriptsFolderUnsupported }
        guard swap == 0 else { throw ioOrPOSIX("swap", code: swap) }
        // Onto a name that exists: a volume that honors the flag refuses with EEXIST; one that
        // replaced `b` ignored it.
        switch moves.rename(a, b, UInt32(RENAME_EXCL)) {
        case EEXIST: return
        case 0, ENOTSUP: throw VoiceError.transcriptsFolderUnsupported
        case let code: throw ioOrPOSIX("rename", code: code)
        }
    }

    enum Replace: Equatable {
        /// Milton's version is in place, and what it displaced was Milton's last version.
        case replaced
        /// Milton's version is in place; what it displaced was not Milton's last version (a
        /// save by the person) and is kept at this URL.
        case replacedKeeping(URL)
        /// A save by the person holds the file; Milton's version is at this URL beside it.
        case notReplaced(URL)
    }

    /// Replaces `url` (last seen holding `expectedSHA256`) with `data`, losing nothing the
    /// person saves meanwhile. No check before a rename can close the window in which an
    /// editor saves, so nothing is checked first: Milton's version is swapped into place
    /// atomically (`RENAME_SWAP`), and the file it displaced is settled after (`settle`):
    /// Milton's last version goes to `.trash`, never deleted, and anything else is the
    /// person's save, kept beside the transcript as a conflict file. If the person removed
    /// the file meanwhile, Milton's version goes in only if nothing has appeared there since
    /// (`RENAME_EXCL`); a save that did appear keeps the place, and Milton's goes beside it.
    private func replace(_ url: URL, with data: Data, expectedSHA256: String) throws -> Replace {
        let tmp = try Self.writeTemp(data, beside: url)
        var tmpHoldsOurs = true
        defer { if tmpHoldsOurs { removeTemp(tmp) } }
        let swapErrno = moves.rename(tmp, url, UInt32(RENAME_SWAP))
        if swapErrno != 0 { leftoversPossible = true }
        if swapErrno == 0 {
            tmpHoldsOurs = false // it holds what was at `url`
            return settle(tmp, of: url, lastSynced: expectedSHA256).map { .replacedKeeping($0) } ?? .replaced
        }
        // ENOENT: the person removed the file since it was read; nothing to displace.
        guard swapErrno == ENOENT else { throw Self.ioOrPOSIX("swap", code: swapErrno) }
        switch moveNoReplace(tmp, to: url) {
        case 0:
            tmpHoldsOurs = false
            return .replaced
        case EEXIST:
            // A save landed in the moment the place was empty: it stays; Milton's goes beside.
            let milton = keepBeside(url, from: tmp)
            guard milton != tmp else { throw VoiceError.io("no free conflict file name") } // retried later
            tmpHoldsOurs = false
            return .notReplaced(milton)
        case let code:
            throw Self.ioOrPOSIX("rename", code: code)
        }
    }

    private static func ioOrPOSIX(_ label: String, code: Int32) -> Error {
        if systemicErrnos.contains(code), let p = POSIXErrorCode(rawValue: code) { return POSIXError(p) }
        return VoiceError.io("\(label): \(String(cString: strerror(code)))")
    }

    /// Writes `data` to a new file at `url`, never replacing one already there (throws
    /// `.io("exists")`): a temp file beside it, synced, then renamed into place.
    /// An existing file is replaced only through `replace(_:with:expectedSHA256:)`.
    func writeNew(_ data: Data, to url: URL) throws {
        let tmp = try Self.writeTemp(data, beside: url)
        var ok = false
        defer { if !ok { removeTemp(tmp) } }
        switch moveNoReplace(tmp, to: url) {
        case 0: ok = true
        case EEXIST: throw VoiceError.io("exists")
        case let code: throw Self.ioOrPOSIX("rename", code: code)
        }
    }

    /// Removes a temp file of this engine's; one that will not go is a leftover for the next
    /// run's sweep.
    private func removeTemp(_ tmp: URL) {
        if unlink(tmp.path) != 0, errno != ENOENT { leftoversPossible = true }
    }

    /// A new hidden temp file beside `url` holding `data`, synced to disk.
    static func writeTemp(_ data: Data, beside url: URL) throws -> URL {
        let dir = url.deletingLastPathComponent()
        let tmp = dir.appendingPathComponent(".\(url.lastPathComponent).milton-\(UUID().uuidString.prefix(8)).tmp")
        let fd = open(tmp.path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o644)
        guard fd >= 0 else { throw ioOrPOSIX("temp file", code: errno) }
        var ok = false
        defer { if !ok { unlink(tmp.path) } }
        var writeErrno: Int32 = 0
        let written: Bool = data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            do { try Durable.writeFully(fd, base, raw.count); return true } catch { writeErrno = errno; return false }
        }
        // fsync, not F_FULLFSYNC: a transcript is a copy of Milton's, which a later sync can
        // write again, and a drive-cache flush per file (tens of milliseconds) is what made a
        // first sync of hundreds of transcripts crawl. Recordings and the journal keep
        // F_FULLFSYNC.
        let synced = written && fsync(fd) == 0
        if !synced && writeErrno == 0 { writeErrno = errno }
        close(fd)
        guard written, synced else { throw ioOrPOSIX("temp write failed", code: writeErrno) }
        ok = true
        return tmp
    }

    /// Settles a file taken out of the transcript at `url` (the old version a replace
    /// displaced, or one a crash left beside it): returns where the person's save in it is
    /// kept, or nil when it holds Milton's last version (`lastSynced`). It is never deleted:
    /// an editor that opened the transcript before the swap may still save into it through
    /// its open file, so a hash taken now proves nothing about later. It is moved to `.trash`
    /// first, under the transcript's name, and hashed there: Milton's last version stays in
    /// the trash (where a late save into it survives); anything else goes beside the
    /// transcript as a conflict file. If it cannot be moved to the trash it stays where it is,
    /// for a later run's sweep (`settleLeftovers`), unless it is plainly the person's.
    func settle(_ displaced: URL, of url: URL, lastSynced: String?) -> URL? {
        guard let trashed = try? moveToTrash(displaced, named: url.lastPathComponent) else {
            if let lastSynced, (try? FileDigest.sha256Hex(smallFile: displaced)) == lastSynced { return nil }
            return keepBeside(url, from: displaced)
        }
        if let lastSynced, (try? FileDigest.sha256Hex(smallFile: trashed)) == lastSynced { return nil }
        return keepBeside(url, from: trashed)
    }

    /// Files a crash (or a trash move that failed) left beside transcripts: Milton's temp
    /// files (`.<name>.milton-XXXXXXXX.tmp`), which after a swap hold the file it displaced.
    /// The file itself is the record, so nothing is journaled for it. Each is
    /// settled as a displaced file (`settle`): Milton's last synced version, or Milton's own
    /// new version that never reached its place (the transcript still holds the last synced
    /// version, or there is none and sync never wrote one), goes to `.trash`; anything else
    /// may be the person's save and is kept beside the transcript as a conflict file and
    /// reported. Runs at the start of a run that may find one (`leftoversPossible`), when this
    /// engine is writing nothing (one run at a time); a folder that cannot be listed, or a
    /// leftover whose manifest cannot be read, is skipped, never fails the run. Returns
    /// whether it looked everywhere: false after any of those, so a later run sweeps again.
    private func settleLeftovers(scope: RecoveryJournal.SyncScope, into report: inout Report) -> Bool {
        let fm = FileManager.default
        let unread = OSAllocatedUnfairLock(initialState: false)
        guard let walk = fm.enumerator(at: root, includingPropertiesForKeys: nil, options: [], errorHandler: { _, _ in
            unread.withLock { $0 = true }
            return true // go on with the rest
        }) else { return false }
        var complete = true
        let trash = root.appendingPathComponent(".trash").standardizedFileURL.path
        while let found = walk.nextObject() as? URL {
            let path = found.standardizedFileURL.path
            if path == trash { walk.skipDescendants(); continue }
            guard let name = Self.transcriptName(ofLeftover: found.lastPathComponent) else { continue }
            let url = found.deletingLastPathComponent().appendingPathComponent(name)
            // A journal that cannot be read says nothing about whose file it is: left for later.
            let manifest: RecoveryJournal.ManifestRow?
            do { manifest = try journal.manifest(relativePath: Self.relative(url, to: root), in: scope) } catch {
                complete = false
                continue
            }
            let last = manifest?.lastSyncedSHA256
            // Milton wrote it; it holds Milton's new version unless a swap put the old one in it.
            var miltons = false
            switch try? FileProbe.exists(url.path) {
            case false?: miltons = manifest == nil // never placed (a swap needs a file there)
            case true?: miltons = last != nil && (try? FileDigest.sha256Hex(smallFile: url)) == last // no swap happened
            case nil: break // cannot be looked at: kept as if it were the person's
            }
            if miltons, (try? moveToTrash(found, named: name)) != nil { continue }
            if let kept = settle(found, of: url, lastSynced: last) {
                report.displacedEdits.append(Self.relative(kept, to: root))
            }
        }
        return complete && !unread.withLock { $0 }
    }

    /// The transcript a leftover file belongs to, from its name: `.<name>.milton-<8>.tmp`;
    /// nil for any other file.
    static func transcriptName(ofLeftover file: String) -> String? {
        guard file.hasPrefix("."), let mark = file.range(of: ".milton-", options: .backwards) else { return nil }
        let tail = file[mark.upperBound...]
        guard tail.hasSuffix(".tmp") else { return nil }
        let tag = tail.dropLast(".tmp".count)
        guard tag.count == 8, tag.allSatisfy(\.isHexDigit) else { return nil }
        let name = file[file.index(after: file.startIndex)..<mark.lowerBound]
        return name.isEmpty ? nil : String(name)
    }

    static func relative(_ url: URL, to root: URL) -> String {
        let r = root.standardizedFileURL.path, p = url.standardizedFileURL.path
        return p.hasPrefix(r + "/") ? String(p.dropFirst(r.count + 1)) : p
    }

    // MARK: Tombstones

    /// Applies a deletion; returns the manifest to record, if sync ever wrote its file.
    /// `existing`: its manifest as `apply` read it.
    private func tombstone(_ item: SyncItem, _ existing: RecoveryJournal.ManifestRow?, into report: inout Report,
                           scope: RecoveryJournal.SyncScope) throws -> RecoveryJournal.ManifestRow? {
        // Audio the server never accepted is the only copy: never delete it. Upload it again
        // only if finalize was never asked; otherwise the person may have deleted it
        // elsewhere, so it waits for them as deleted_on_server.
        // The uploader may move the recording between the read and the write: each write
        // names the state it read, and a recording moved meanwhile is read again.
        for _ in 0..<3 {
            guard let rec = try journal.recording(serverID: item.id),
                  (RecordingState.holdingUnacceptedAudio + [.quotaPaused, .needsAttention]).contains(rec.state),
                  try Self.mayHoldAudio(journal, rec.id) else { break }
            do {
                // Only while it still has this id: one given a new id meanwhile (its upload
                // session expired) is a recording Milton has not deleted.
                try journal.transaction {
                    guard try journal.recording(rec.id)?.serverID == item.id else { throw VoiceError.stateChanged(rec.id) }
                    if rec.finalizeAttempted {
                        try journal.setState(rec.id, .deletedOnServer, from: [rec.state], error: "deleted on the server")
                        report.heldDeletedOnServer.append(rec.id)
                    } else if rec.state != .recording {
                        // Refused (`stateChanged`, read again) if finalize was asked meanwhile.
                        try journal.reassignForReupload(rec.id, expecting: item.id, reason: .staleUpload)
                        report.reuploads.append(rec.id)
                    }
                }
                break
            } catch VoiceError.stateChanged { continue }
        }
        guard var m = existing else { return nil }
        m.syncSeq = item.syncSeq
        let url = root.appendingPathComponent(m.relativePath)
        // Absent only when the system says so (`FileProbe`): a file that cannot be looked at
        // (its folder unreachable) throws, so the item is kept and tried again rather than
        // committed with an unedited transcript left out of the trash.
        if try FileProbe.exists(url.path) {
            if try FileDigest.sha256Hex(smallFile: url) == m.lastSyncedSHA256 {
                // Moved first and checked after, so a save between a check and the move is
                // never trashed as unedited: an edited file goes back (or, if a new one took
                // its place meanwhile, stays in .trash and is reported there).
                let moved = try moveToTrash(url)
                if (try? FileDigest.sha256Hex(smallFile: moved)) == m.lastSyncedSHA256 {
                    report.trashed.append(Self.relative(moved, to: root))
                    m.tombstonedLocalEdit = false
                } else {
                    let back = moveNoReplace(moved, to: url) == 0
                    m.tombstonedLocalEdit = true
                    report.keptLocalEdits.append(back ? m.relativePath : Self.relative(moved, to: root))
                }
            } else {
                m.tombstonedLocalEdit = true
                report.keptLocalEdits.append(m.relativePath)
            }
        }
        m.tombstoned = true
        return m
    }

    /// Whether this Mac may still hold the recording's audio: a folder or file that cannot be
    /// looked at may, so the audio is protected as if it were there (one unreadable folder
    /// never fails the transcript item either). A journal error still throws.
    static func mayHoldAudio(_ journal: RecoveryJournal, _ id: String) throws -> Bool {
        do { return !(try journal.localAudioFiles(id)).isEmpty } catch let e as VoiceError {
            if case .sqlite = e { throw e }
            return true
        } catch { return true }
    }

    /// Moves `url` into `.trash` under `name` (its own name by default), never over a file
    /// already there (`-2`, `-3`…).
    private func moveToTrash(_ url: URL, named name: String? = nil) throws -> URL {
        do {
            let trash = root.appendingPathComponent(".trash", isDirectory: true)
            try FileManager.default.createDirectory(at: trash, withIntermediateDirectories: true)
            let name = name ?? url.lastPathComponent
            let stem = (name as NSString).deletingPathExtension
            for n in 1...10_000 {
                let dest = trash.appendingPathComponent(n == 1 ? name : "\(stem)-\(n).md")
                let code = moveNoReplace(url, to: dest)
                if code == 0 { return dest }
                guard code == EEXIST else { throw Self.ioOrPOSIX("trash", code: code) }
            }
            throw VoiceError.io("no free trash name")
        } catch {
            leftoversPossible = true // what was to go may now be left beside a transcript
            throw error
        }
    }
}

/// How the sync engine renames files into and out of place: `renamex_np` with the flags given
/// (`RENAME_SWAP`, `RENAME_EXCL`, or 0), returning 0 or the errno. The app uses `system`; a
/// test passes one that does something first, as a person saving at that moment would.
public struct FileMoves: Sendable {
    public var rename: @Sendable (_ from: URL, _ to: URL, _ flags: UInt32) -> Int32
    public init(rename: @escaping @Sendable (_ from: URL, _ to: URL, _ flags: UInt32) -> Int32) { self.rename = rename }
    public static let system = FileMoves { from, to, flags in renamex_np(from.path, to.path, flags) == 0 ? 0 : errno }
}
