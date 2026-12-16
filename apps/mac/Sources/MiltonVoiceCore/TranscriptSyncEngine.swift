import CryptoKit
import Darwin
import Foundation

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
///   stays and the manifest flags `tombstoned_local_edit`. If the journal still holds audio
///   the server never accepted under that id (the Mac was offline over a day and the server
///   reaped the stale upload), that audio is never deleted: it is set to upload again under
///   a new recording id.
public actor TranscriptSyncEngine {
    public struct Report: Sendable, Equatable {
        public var written = 0
        public var unchanged = 0
        public var conflicts: [String] = []
        public var trashed: [String] = []
        public var keptLocalEdits: [String] = []
        public var reuploads: [String] = []
        public var pages = 0
        public init() {}
    }

    private let journal: RecoveryJournal
    private let api: VoiceAPIClient?
    public let root: URL
    private let timeZone: TimeZone
    private let now: @Sendable () -> Date

    public static func defaultRoot() -> URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Transcripts", isDirectory: true)
    }

    public init(journal: RecoveryJournal, api: VoiceAPIClient?, root: URL = TranscriptSyncEngine.defaultRoot(),
                timeZone: TimeZone = .current, now: @escaping @Sendable () -> Date = { Date() }) {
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

    /// Pages through every change since the saved cursor. The cursor advances only after a
    /// page is fully applied; applying an item twice changes nothing.
    @discardableResult
    public func syncNow(pageSize: Int = 50) async throws -> Report {
        guard let api else { throw VoiceError.auth("not signed in") }
        var report = Report()
        var cursor = try journal.lastSyncSeq()
        while true {
            let page = try await api.sync(afterSeq: cursor, limit: pageSize)
            report.pages += 1
            for item in page.items { try apply(item, into: &report) }
            if page.nextSeq > cursor { cursor = page.nextSeq; try journal.setLastSyncSeq(cursor) }
            if !page.hasMore || page.items.isEmpty { break }
        }
        return report
    }

    /// Applies one change (public so tests and recovery can drive it without the network).
    public func apply(_ item: SyncItem) throws -> Report {
        var r = Report()
        try apply(item, into: &r)
        return r
    }

    private func apply(_ item: SyncItem, into report: inout Report) throws {
        try journal.upsertLibrary(.init(id: item.id, syncSeq: item.syncSeq, status: item.deleted ? "deleted" : item.status,
                                        title: item.title, recordedAt: item.recordedAt, durationMs: item.durationMs, deleted: item.deleted))
        if item.deleted { return try tombstone(item, into: &report) }
        guard let markdown = item.markdown else { return }
        try write(markdown, item, into: &report)
    }

    // MARK: Writes

    private func write(_ markdown: String, _ item: SyncItem, into report: inout Report) throws {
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
                try Self.atomicWrite(data, to: url, exclusive: false, expectedSHA256: last)
                manifest.lastSyncedSHA256 = newSHA
                report.written += 1
            } else {
                // Edited by the person (or a file Milton never wrote): theirs stays as it is.
                let conflict = try writeConflict(data, beside: url)
                report.conflicts.append(Self.relative(conflict, to: root))
            }
        }
        try journal.upsertManifest(manifest)
    }

    private func writeConflict(_ data: Data, beside url: URL) throws -> URL {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = "yyyyMMdd-HHmmss"
        let stem = url.deletingPathExtension().lastPathComponent
        let dir = url.deletingLastPathComponent()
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

    /// Writes `data` beside `url` and renames it into place. `exclusive` refuses to replace an
    /// existing file (throws `.io("exists")`); otherwise the file is replaced only if its
    /// SHA-256 is still `expectedSHA256` just before the rename.
    static func atomicWrite(_ data: Data, to url: URL, exclusive: Bool, expectedSHA256: String? = nil) throws {
        let dir = url.deletingLastPathComponent()
        let tmp = dir.appendingPathComponent(".\(url.lastPathComponent).milton-\(UUID().uuidString.prefix(8)).tmp")
        let fd = open(tmp.path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o644)
        guard fd >= 0 else { throw VoiceError.io("temp file: \(String(cString: strerror(errno)))") }
        var ok = false
        defer { if !ok { unlink(tmp.path) } }
        let written = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        let synced = fsync(fd) == 0
        close(fd)
        guard written == data.count, synced else { throw VoiceError.io("temp write failed") }
        if exclusive {
            if renamex_np(tmp.path, url.path, UInt32(RENAME_EXCL)) != 0 {
                if errno == EEXIST { throw VoiceError.io("exists") }
                throw VoiceError.io("rename: \(String(cString: strerror(errno)))")
            }
        } else {
            if let expectedSHA256, try FileDigest.sha256Hex(url) != expectedSHA256 { throw VoiceError.io("changed during sync") }
            guard rename(tmp.path, url.path) == 0 else { throw VoiceError.io("rename: \(String(cString: strerror(errno)))") }
        }
        ok = true
    }

    static func relative(_ url: URL, to root: URL) -> String {
        let r = root.standardizedFileURL.path, p = url.standardizedFileURL.path
        return p.hasPrefix(r + "/") ? String(p.dropFirst(r.count + 1)) : p
    }

    // MARK: Tombstones

    private func tombstone(_ item: SyncItem, into report: inout Report) throws {
        // Audio the server never accepted is the only copy: upload it again, never delete it.
        if let rec = try journal.recording(serverID: item.id), RecordingState.holdingUnacceptedAudio.contains(rec.state),
           !(try journal.localAudioFiles(rec.id)).isEmpty {
            try journal.reassignForReupload(rec.id)
            report.reuploads.append(rec.id)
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
        try journal.upsertManifest(m)
    }

    private func moveToTrash(_ url: URL) throws -> URL {
        let trash = root.appendingPathComponent(".trash", isDirectory: true)
        try FileManager.default.createDirectory(at: trash, withIntermediateDirectories: true)
        let stem = url.deletingPathExtension().lastPathComponent
        for n in 1...10_000 {
            let dest = trash.appendingPathComponent(n == 1 ? url.lastPathComponent : "\(stem)-\(n).md")
            if renamex_np(url.path, dest.path, UInt32(RENAME_EXCL)) == 0 { return dest }
            guard errno == EEXIST else { throw VoiceError.io("trash: \(String(cString: strerror(errno)))") }
        }
        throw VoiceError.io("no free trash name")
    }
}
