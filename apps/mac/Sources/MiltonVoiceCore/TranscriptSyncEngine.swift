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
/// - Writes are atomic: a temp file in the same folder, then `rename()`.
/// - A file is replaced only when its SHA-256 on disk is what Milton last wrote there. If the
///   person edited it, their file is left untouched and the server's version goes to
///   `<stem>.conflict-YYYYMMDD-HHmmss.md` (with `-2`, `-3`… so no earlier conflict file is
///   ever overwritten).
/// - A deletion (tombstone): an unmodified file moves to `~/Transcripts/.trash/`; an edited one
///   stays and the manifest flags `tombstoned_local_edit`. Local audio the server never
///   accepted under that id is never deleted: if finalize was never asked (the Mac was offline
///   over a day and the server reaped the stale upload) it uploads again under a new id;
///   if finalize was asked it is kept as `deleted_on_server` for the person to review.
/// - Concurrent `syncNow()` calls share one run, so pages never interleave; an item older
///   than what was applied for its recording, or with a malformed id, is skipped; one item
///   that keeps failing is retried a few times and then skipped, so it never wedges the rest.
/// - The cursor and manifest belong to the transcripts folder: a new folder starts over.
public actor TranscriptSyncEngine {
    public struct Report: Sendable, Equatable {
        public var written = 0
        public var unchanged = 0
        public var conflicts: [String] = []
        public var trashed: [String] = []
        public var keptLocalEdits: [String] = []
        public var reuploads: [String] = []
        public var heldDeletedOnServer: [String] = []
        public var skipped: [String] = []
        public var failed: [String] = []
        public var pages = 0
        public init() {}
    }

    private let journal: RecoveryJournal
    private let api: VoiceAPIClient?
    public let root: URL
    private let timeZone: TimeZone
    private let activateRootOnStart: Bool
    private let now: @Sendable () -> Date
    private var running: Task<Report, Error>?
    private let invalidated = OSAllocatedUnfairLock(initialState: false)
    /// Tests only: runs just before the last check of an update in place.
    private var beforeReplace: (@Sendable (URL) -> Void)?

    func setBeforeReplaceForTesting(_ f: (@Sendable (URL) -> Void)?) { beforeReplace = f }
    /// Attempts at one item before it is skipped.
    public static let maxItemAttempts = 5

    public static func defaultRoot() -> URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Transcripts", isDirectory: true)
    }

    public init(journal: RecoveryJournal, api: VoiceAPIClient?, root: URL = TranscriptSyncEngine.defaultRoot(),
                timeZone: TimeZone = .current, activateRootOnStart: Bool = true,
                now: @escaping @Sendable () -> Date = { Date() }) {
        self.journal = journal
        self.api = api
        self.root = root
        self.timeZone = timeZone
        self.activateRootOnStart = activateRootOnStart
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

    /// Cancels an in-flight sync pass (used on account switch or folder change).
    public func cancel() {
        running?.cancel()
        running = nil
    }

    /// Pages through every change since the saved cursor. The saved cursor advances only past
    /// items fully applied (or given up on); applying an item twice changes nothing. A call
    /// made while a sync runs joins it.
    @discardableResult
    public func syncNow(pageSize: Int = 50) async throws -> Report {
        if let running, !running.isCancelled {
            do { return try await running.value } catch is CancellationError where isInvalidated || running.isCancelled { return Report() }
        }
        let task = Task { try await self.run(pageSize: pageSize) }
        running = task
        defer { if running == task { running = nil } }
        do {
            return try await task.value
        } catch is CancellationError where isInvalidated || task.isCancelled {
            return Report()
        }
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

    private func run(pageSize: Int) async throws -> Report {
        guard let api else { throw VoiceError.auth("not signed in") }
        guard !isInvalidated, !Task.isCancelled else { return Report() }
        let syncRoot = root.standardizedFileURL.path
        // Verify the transcripts folder is writable before touching the cursor or fetching.
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        guard FileManager.default.isWritableFile(atPath: root.path) else {
            throw VoiceError.io("Transcripts folder is not writable")
        }
        guard !isInvalidated, !Task.isCancelled else { return Report() }
        if activateRootOnStart { try journal.activateSyncRoot(syncRoot) }
        let activeAccount = try journal.activeAccountKey()
        let context = (account: activeAccount, root: syncRoot)
        func stillValid() throws -> Bool {
            guard !isInvalidated, !Task.isCancelled else { return false }
            return try journal.activeAccountKey() == activeAccount && journal.syncRoot() == syncRoot
        }
        var report = Report()
        var cursor = try journal.lastSyncSeq()
        var failures = try loadFailures()
        while true {
            guard try stillValid() else { return report }
            let page: SyncPage
            do {
                page = try await api.sync(afterSeq: cursor, limit: pageSize, accountKey: activeAccount)
            } catch VoiceError.accountChanged {
                return report
            } catch is CancellationError {
                return report
            } catch let e as URLError where e.code == .cancelled && (isInvalidated || Task.isCancelled) {
                return report
            }
            guard try stillValid() else { return report }
            report.pages += 1
            // Held back to just before the first item that failed and may still succeed.
            var hold: Int64?
            var systemic: Error?
            for item in page.items {
                guard try stillValid() else { return report }
                let key = "\(item.id)@\(item.syncSeq)"
                do {
                    try apply(item, into: &report, context: context)
                    failures[key] = nil
                } catch VoiceError.accountChanged {
                    return report
                } catch {
                    if isSystemicStorageError(error) {
                        // Never skip transcripts because the folder is unwritable or unmounted.
                        report.failed.append(item.id)
                        hold = min(hold ?? .max, item.syncSeq - 1)
                        systemic = error
                        break
                    }
                    let n = (failures[key] ?? 0) + 1
                    if n >= Self.maxItemAttempts {
                        failures[key] = nil
                        report.skipped.append(item.id)
                    } else {
                        failures[key] = n
                        report.failed.append(item.id)
                        hold = min(hold ?? .max, item.syncSeq - 1)
                    }
                }
            }
            guard try stillValid() else { return report }
            let committed = try journal.ifSyncContext(account: activeAccount, root: syncRoot) {
                let saved = try journal.lastSyncSeq()
                let target = min(page.nextSeq, hold ?? .max)
                if target > saved { try journal.setLastSyncSeq(target) }
                if hold != nil { try saveFailures(failures) }
            }
            guard committed else { return report }
            if let systemic { throw systemic }
            if page.nextSeq > cursor { cursor = page.nextSeq } else { break }
            if !page.hasMore || page.items.isEmpty || hold != nil { break }
        }
        guard try stillValid() else { return report }
        try journal.ifSyncContext(account: activeAccount, root: syncRoot) {
            try saveFailures(failures)
        }
        return report
    }

    private func loadFailures() throws -> [String: Int] {
        guard let s = try journal.meta("sync_failures"), let d = s.data(using: .utf8) else { return [:] }
        return (try? JSONDecoder().decode([String: Int].self, from: d)) ?? [:]
    }

    private func saveFailures(_ f: [String: Int]) throws {
        try journal.setMeta("sync_failures", String(decoding: try JSONEncoder().encode(f), as: UTF8.self))
    }

    /// Applies one change (public so tests and recovery can drive it without the network).
    public func apply(_ item: SyncItem) throws -> Report {
        var r = Report()
        try apply(item, into: &r, context: nil)
        return r
    }

    private func apply(_ item: SyncItem, into report: inout Report,
                       context: (account: String?, root: String)?) throws {
        // The id names a file path and a journal row: only a lowercase UUID is accepted.
        guard VoiceAPIClient.isRecordingID(item.id) else { report.skipped.append(item.id); return }
        // Never go back: an item no newer than what was applied for this recording is stale.
        if let m = try journal.manifest(item.id), item.syncSeq <= m.syncSeq { report.unchanged += 1; return }
        let row = RecoveryJournal.LibraryRow(id: item.id, syncSeq: item.syncSeq, status: item.deleted ? "deleted" : item.status,
                                             title: item.title, recordedAt: item.recordedAt, durationMs: item.durationMs, deleted: item.deleted)
        if let context {
            guard !isInvalidated, !Task.isCancelled else { throw VoiceError.accountChanged }
            let ok = try journal.ifSyncContext(account: context.account, root: context.root) {
                if item.syncSeq > (try journal.librarySyncSeq(item.id) ?? 0) { try journal.upsertLibrary(row) }
            }
            guard ok else { throw VoiceError.accountChanged }
        } else if item.syncSeq > (try journal.librarySyncSeq(item.id) ?? 0) {
            try journal.upsertLibrary(row)
        }
        if item.deleted { return try tombstone(item, into: &report, context: context) }
        guard let markdown = item.markdown else { return }
        try write(markdown, item, into: &report, context: context)
    }

    // MARK: Writes

    private func write(_ markdown: String, _ item: SyncItem, into report: inout Report,
                       context: (account: String?, root: String)?) throws {
        let existing = try journal.manifest(item.id)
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
        if !fm.fileExists(atPath: url.path) {
            // Unchanged on the server and removed by the person: leave it removed.
            if existing?.lastSyncedSHA256 == newSHA {
                report.unchanged += 1
            } else {
                try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Self.atomicWrite(data, to: url, exclusive: true)
                manifest.lastSyncedSHA256 = newSHA
                report.written += 1
            }
        } else {
            let disk = try FileDigest.sha256Hex(url)
            if disk == newSHA {
                manifest.lastSyncedSHA256 = newSHA
                report.unchanged += 1
            } else if let last = existing?.lastSyncedSHA256, disk == last {
                do {
                    try Self.atomicWrite(data, to: url, exclusive: false, expectedSHA256: last, beforeCheck: beforeReplace)
                    manifest.lastSyncedSHA256 = newSHA
                    report.written += 1
                } catch VoiceError.io(let m) where m == "changed during sync" {
                    // The person saved the file just now: theirs stays, Milton's goes beside it.
                    let conflict = try writeConflict(data, beside: url)
                    report.conflicts.append(Self.relative(conflict, to: root))
                }
            } else {
                // Edited by the person (or a file Milton never wrote): theirs stays as it is.
                let conflict = try writeConflict(data, beside: url)
                report.conflicts.append(Self.relative(conflict, to: root))
            }
        }
        if let context {
            let ok = try journal.ifSyncContext(account: context.account, root: context.root) {
                try journal.upsertManifest(manifest)
            }
            guard ok else { throw VoiceError.accountChanged }
        } else {
            try journal.upsertManifest(manifest)
        }
    }

    /// Writes the server's version beside the person's file, unless a conflict file beside it
    /// already holds exactly this text (a replayed item never piles up copies).
    private func writeConflict(_ data: Data, beside url: URL) throws -> URL {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = "yyyyMMdd-HHmmss"
        let stem = url.deletingPathExtension().lastPathComponent
        let dir = url.deletingLastPathComponent()
        let sha = FileDigest.sha256Hex(data)
        let siblings = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        for name in siblings.sorted() where name.hasPrefix("\(stem).conflict-") && name.hasSuffix(".md") {
            let candidate = dir.appendingPathComponent(name)
            if (try? FileDigest.sha256Hex(candidate)) == sha { return candidate }
        }
        let base = "\(stem).conflict-\(f.string(from: now()))"
        for n in 1...10_000 {
            let candidate = dir.appendingPathComponent(n == 1 ? "\(base).md" : "\(base)-\(n).md")
            do {
                try Self.atomicWrite(data, to: candidate, exclusive: true)
                return candidate
            } catch VoiceError.io(let m) where m == "exists" { continue }
        }
        throw VoiceError.io("no free conflict file name")
    }

    private static func ioOrPOSIX(_ label: String, code: Int32) -> Error {
        if systemicErrnos.contains(code), let p = POSIXErrorCode(rawValue: code) { return POSIXError(p) }
        return VoiceError.io("\(label): \(String(cString: strerror(code)))")
    }

    /// Writes `data` beside `url` and renames it into place. `exclusive` refuses to replace an
    /// existing file (throws `.io("exists")`); otherwise the file is replaced only if its
    /// SHA-256 is still `expectedSHA256` just before the rename.
    static func atomicWrite(_ data: Data, to url: URL, exclusive: Bool, expectedSHA256: String? = nil,
                            beforeCheck: (@Sendable (URL) -> Void)? = nil) throws {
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
        let synced = written && (fcntl(fd, F_FULLFSYNC) == 0 || fsync(fd) == 0)
        if !synced && writeErrno == 0 { writeErrno = errno }
        close(fd)
        guard written, synced else { throw ioOrPOSIX("temp write failed", code: writeErrno) }
        if exclusive {
            if renamex_np(tmp.path, url.path, UInt32(RENAME_EXCL)) != 0 {
                let code = errno
                if code == EEXIST { throw VoiceError.io("exists") }
                throw ioOrPOSIX("rename", code: code)
            }
        } else {
            beforeCheck?(url)
            if let expectedSHA256, try FileDigest.sha256Hex(url) != expectedSHA256 { throw VoiceError.io("changed during sync") }
            guard rename(tmp.path, url.path) == 0 else { throw ioOrPOSIX("rename", code: errno) }
        }
        ok = true
    }

    static func relative(_ url: URL, to root: URL) -> String {
        let r = root.standardizedFileURL.path, p = url.standardizedFileURL.path
        return p.hasPrefix(r + "/") ? String(p.dropFirst(r.count + 1)) : p
    }

    // MARK: Tombstones

    private func tombstone(_ item: SyncItem, into report: inout Report,
                           context: (account: String?, root: String)?) throws {
        // Audio the server never accepted is the only copy: never delete it. Upload it again
        // only if finalize was never asked; otherwise the person may have deleted it
        // elsewhere, so it waits for them as deleted_on_server.
        if let rec = try journal.recording(serverID: item.id),
           (RecordingState.holdingUnacceptedAudio + [.quotaPaused, .needsAttention]).contains(rec.state),
           !(try journal.localAudioFiles(rec.id)).isEmpty {
            if rec.finalizeAttempted {
                try journal.setState(rec.id, .deletedOnServer, error: "deleted on the server")
                report.heldDeletedOnServer.append(rec.id)
            } else if rec.state != .recording {
                try journal.reassignForReupload(rec.id)
                report.reuploads.append(rec.id)
            }
        }
        guard var m = try journal.manifest(item.id) else { return }
        m.syncSeq = item.syncSeq
        let url = root.appendingPathComponent(m.relativePath)
        if FileManager.default.fileExists(atPath: url.path) {
            if try FileDigest.sha256Hex(url) == m.lastSyncedSHA256 {
                let moved = try moveToTrash(url)
                report.trashed.append(Self.relative(moved, to: root))
                m.tombstonedLocalEdit = false
            } else {
                m.tombstonedLocalEdit = true
                report.keptLocalEdits.append(m.relativePath)
            }
        }
        m.tombstoned = true
        if let context {
            let ok = try journal.ifSyncContext(account: context.account, root: context.root) {
                try journal.upsertManifest(m)
            }
            guard ok else { throw VoiceError.accountChanged }
        } else {
            try journal.upsertManifest(m)
        }
    }

    private func moveToTrash(_ url: URL) throws -> URL {
        let trash = root.appendingPathComponent(".trash", isDirectory: true)
        try FileManager.default.createDirectory(at: trash, withIntermediateDirectories: true)
        let stem = url.deletingPathExtension().lastPathComponent
        for n in 1...10_000 {
            let dest = trash.appendingPathComponent(n == 1 ? url.lastPathComponent : "\(stem)-\(n).md")
            if renamex_np(url.path, dest.path, UInt32(RENAME_EXCL)) == 0 { return dest }
            let code = errno
            guard code == EEXIST else { throw Self.ioOrPOSIX("trash", code: code) }
        }
        throw VoiceError.io("no free trash name")
    }
}
