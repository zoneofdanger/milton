import Foundation
import os
import SQLite3

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public enum SQLValue: Sendable, Equatable {
    case int(Int64), real(Double), text(String), null
    public var int: Int64? { if case .int(let v) = self { v } else { nil } }
    public var text: String? { if case .text(let v) = self { v } else { nil } }
    public var real: Double? {
        switch self {
        case .real(let v): v
        case .int(let v): Double(v)
        default: nil
        }
    }
    public static func opt(_ s: String?) -> SQLValue { s.map { .text($0) } ?? .null }
    public static func opt(_ d: Double?) -> SQLValue { d.map { .real($0) } ?? .null }
}

/// Where a recording is in its life on this Mac. Audio is deleted only in `finalized`.
public enum RecordingState: String, Sendable, CaseIterable {
    case recording, sealed, encoded, uploading, uploaded, finalized
    case quotaPaused = "quota_paused"
    /// Removed by the person on this Mac: no further upload, sync never re-uploads it.
    case discarded
    /// The person discarded or deleted it, but some of its files could not be removed yet:
    /// never uploaded, shown to the person until every file is gone, and the deletion tried
    /// again on every pass.
    case discarding
    /// Crash recovery found a missing or changed segment, or fewer frames than the journal
    /// had made durable: the files are left exactly as found and nothing uploads or deletes
    /// them until the person chooses.
    case damaged
    /// A refusal retrying cannot fix (a 4xx, `failed`, a verification error): no automatic
    /// retry; the person can Retry, reveal the audio or discard it.
    case needsAttention = "needs_attention"
    /// Finalize had been asked and the server's copy is gone (deleted elsewhere, or a lost
    /// finalize answer followed by a delete): kept for the person to review, never re-uploaded
    /// on its own.
    case deletedOnServer = "deleted_on_server"
    /// States whose audio has not been accepted by finalize yet: the audio is the only copy.
    public static let holdingUnacceptedAudio: [RecordingState] = [.recording, .sealed, .encoded, .uploading, .uploaded]
    /// Waiting on the uploader (subject to backoff).
    public static let pendingUpload: [RecordingState] = [.sealed, .encoded, .uploading, .uploaded]
    /// Held on this Mac for the person to look at (the menu and library list them).
    public static let needingPerson: [RecordingState] = [.quotaPaused, .damaged, .needsAttention, .deletedOnServer]
}

/// Why a recording ended, was held damaged or was closed (`sealed_reason`): a closed set the
/// journal's schema checks, so code that branches on it never meets a value it does not know.
public enum SealedReason: String, Sendable, CaseIterable {
    // Sealed whole.
    case userStop = "user_stop", silenceAutoStop = "silence_auto_stop", fourHourCap = "four_hour_cap"
    case quit, willSleep = "will_sleep"
    /// Crash recovery sealed it (nothing was written, or Upload anyway found nothing lost), or
    /// held it damaged with audio missing or changed.
    case crashRecovery = "crash_recovery"
    /// The person's Upload anyway sealed a damaged recording: packaging never holds it again
    /// for a loss they accepted.
    case damageAccepted = "damage_accepted"
    // Held damaged.
    /// Capture failed mid-recording: "Recording stopped early".
    case captureFailed = "capture_failed"
    /// The sleep seal could not finish in time: "Cut short when the Mac slept".
    case sleepInterrupted = "sleep_interrupted"
    /// Never sealed (a crash or power cut) but nothing on disk was lost: "Cut short".
    case interrupted
    /// The seal itself failed: "Cut short when saving failed".
    case sealFailed = "seal_failed"
    /// Packaging found a segment missing or changed: "Audio missing or changed".
    case packaging
    // Closed.
    case discarded, deleted, startFailed = "start_failed", noAudio = "no_audio"

    /// The person asked for its files to go: their Discard, or Delete everywhere. Only these
    /// delete without proof (`RecoveryJournal.DeletionGround.personAsked`). Any other reason,
    /// or none, is a close no one asked for (packaging's no audio, a failed start): its files
    /// are deleted only once the folder proves it holds none (`DeletionGround.provedEmpty`).
    public var personAsked: Bool { self == .discarded || self == .deleted }
}

/// Why a held recording is held, where what Retry does or what the person is told depends on
/// it (`hold_reason`). Set and cleared by the same guarded transition that moves the
/// recording into or out of its held state; the schema allows each only in its own state,
/// so a recording that leaves that state can never keep it. `last_error` is only words for
/// the person, and no code compares it.
public enum HoldReason: String, Sendable, CaseIterable {
    /// `needs_attention`: Milton failed it and has retried it as many times as it allows, so
    /// Retry is Upload again, which sends this Mac's copy as a new recording.
    case retryLimit = "retry_limit"
    /// `deleted_on_server`: Milton no longer has its audio; this Mac's copy is intact.
    case audioGone = "audio_gone"
    /// `deleted_on_server`: its upload session went after finalize was asked.
    case uploadGone = "upload_gone"
    /// `deleted_on_server`: this Mac no longer has its audio either; only Discard is left.
    case noLocalAudio = "no_local_audio"

    /// The one state a recording held for this reason is in.
    public var state: RecordingState { self == .retryLimit ? .needsAttention : .deletedOnServer }
}

/// Where one segment file is (`segments.state`): a closed set the journal's schema checks,
/// so code that picks audio by it never meets a value it does not know.
public enum SegmentState: String, Sendable, CaseIterable {
    /// Being written, or left unsealed by a crash: only its durable frames are counted.
    case open
    /// Sealed by its writer, with its final frame count and SHA-256.
    case sealed
    /// An open segment the person's Upload anyway recovered, with its frames and SHA-256.
    case recovered

    /// Holds finished audio, with a final frame count and SHA-256 to check it against: the
    /// only segments packaging reads.
    public var holdsFinishedAudio: Bool {
        switch self {
        case .sealed, .recovered: true
        case .open: false
        }
    }
}

public enum CaptureMode: String, Sendable, Codable, CaseIterable {
    case dualTrack = "dual_track", micOnly = "mic_only"
    public var tracks: [String] { self == .dualTrack ? ["mic", "system"] : ["mic"] }
}

public enum AudioRetention: String, Sendable, Codable, CaseIterable {
    case keep, thirtyDays = "30d", deleteAfterSTT = "delete_after_stt"
}

/// One running copy of the app per user: an exclusive `flock` on `app.lock` in the journal's
/// folder, held for the life of the process (the kernel releases it on exit or crash), so a
/// second copy can never run crash recovery on the first copy's live recording.
public final class InstanceLock: @unchecked Sendable {
    private let fd: Int32
    /// The folder the lock (and the journal it guards) is in.
    public let directory: URL
    private init(fd: Int32, directory: URL) {
        self.fd = fd
        self.directory = directory
    }
    deinit { close(fd) }

    /// The lock, or nil when another copy holds it.
    public static func acquire(directory: URL) throws -> InstanceLock? {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(directory.appendingPathComponent("app.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw VoiceError.io("app.lock: \(String(cString: strerror(errno)))") }
        if flock(fd, LOCK_EX | LOCK_NB) != 0 {
            let e = errno
            close(fd)
            if e == EWOULDBLOCK { return nil }
            throw VoiceError.io("app.lock: \(String(cString: strerror(e)))")
        }
        return InstanceLock(fd: fd, directory: directory)
    }
}

/// Durable local journal: SQLite in WAL mode with synchronous=FULL and F_FULLFSYNC, in a
/// Time Machine-excluded directory. Every state change recovery depends on is committed here
/// before the action it describes counts as done. It holds no token or key: those live only
/// in the Keychain (AuthStore).
public final class RecoveryJournal: @unchecked Sendable {
    public let directory: URL
    public let url: URL
    private var db: OpaquePointer?
    private let lock = NSRecursiveLock()
    /// Recordings a `RecordingSession` of this process may still write to: from its creation
    /// until its seal (or its release). Crash recovery and packaging refuse them, so nothing
    /// patches, hashes or encodes a segment its writer still holds.
    private let beingWritten = OSAllocatedUnfairLock<Set<String>>(initialState: [])

    /// `~/Library/Application Support/MiltonVoice`.
    public static func defaultDirectory() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("MiltonVoice", isDirectory: true)
    }

    /// The app's journal, in the folder of the instance lock this copy holds: the app opens
    /// its journal only this way (`LocalStore.open`), so no copy without the lock ever reads
    /// or recovers it, and none is ever called from the main actor.
    convenience init(holding lock: InstanceLock) throws {
        try self.init(directory: lock.directory)
    }

    /// `journal.db` under `directory` (the app goes through `LocalStore.open`; tests and the
    /// crash writer pass a temp folder).
    /// A new file gets the whole schema at once. A file whose schema is not this build's
    /// (`schemaFingerprint`) is neither migrated nor deleted: opening it throws
    /// `VoiceError.journalFromAnotherBuild` and leaves it exactly as it was.
    public init(directory: URL) throws {
        self.directory = directory
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var dir = directory
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try dir.setResourceValues(rv)
        url = directory.appendingPathComponent("journal.db")
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else {
            let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "?"
            sqlite3_close_v2(db)
            db = nil
            throw VoiceError.sqlite("open journal: \(msg)")
        }
        sqlite3_busy_timeout(db, 5_000)
        do {
            // Checked before any pragma or write, so another build's file is never changed.
            try adoptSchema()
            try exec("PRAGMA journal_mode=WAL")
            try exec("PRAGMA synchronous=FULL")
            try exec("PRAGMA fullfsync=ON")
            try exec("PRAGMA checkpoint_fullfsync=ON")
            try exec("PRAGMA foreign_keys=ON")
        } catch {
            sqlite3_close_v2(db)
            db = nil
            throw error
        }
    }

    /// Identifies the schema: the SHA-256 of its text, kept in `meta` when the file is made.
    /// Any change to `schema` changes it, so no version number can be forgotten. Until launch
    /// there is no migration (the repository adds no backwards-compatibility shims).
    public static let schemaFingerprint = FileDigest.sha256Hex(Data(schema.utf8))

    /// Creates the schema in an empty file, in one transaction; otherwise only reads the
    /// file's fingerprint and refuses one from another build.
    private func adoptSchema() throws {
        func tables() throws -> Int64 { try query("SELECT COUNT(*) FROM sqlite_master").first?.first?.int ?? 0 }
        func verify() throws {
            let found = try? query("SELECT value FROM meta WHERE key='schema'").first?.first?.text
            guard found == Self.schemaFingerprint else { throw VoiceError.journalFromAnotherBuild(url.path) }
        }
        if try tables() > 0 { return try verify() }
        try transaction {
            // Another process may have made it since the count above.
            if try tables() > 0 { return try verify() }
            try exec(Self.schema)
            try setMeta("schema", Self.schemaFingerprint)
        }
    }

    /// The `sealed_reason`, `hold_reason` and segment `state` checks are written from
    /// `SealedReason`, `HoldReason` and `SegmentState` themselves, so the schema always allows
    /// exactly the values the code knows.
    static let schema = """
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE recordings(
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL UNIQUE,
      created_at REAL NOT NULL, updated_at REAL NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('recording','sealed','encoded','uploading','uploaded','finalized','quota_paused','discarded',
                                           'discarding','damaged','needs_attention','deleted_on_server')),
      capture_mode TEXT NOT NULL CHECK (capture_mode IN ('dual_track','mic_only')),
      recorded_at TEXT NOT NULL,
      title TEXT, space TEXT, audio_retention TEXT,
      trim_at REAL, sealed_reason TEXT CHECK (sealed_reason IN (\(SealedReason.allCases.map { "'\($0.rawValue)'" }.joined(separator: ",")))),
      last_error TEXT, server_status TEXT,
      account_key TEXT,
      finalize_attempted INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at REAL, resume_state TEXT,
      hold_reason TEXT,
      CHECK (hold_reason IS NULL OR \(HoldReason.allCases.map { "(hold_reason='\($0.rawValue)' AND state='\($0.state.rawValue)')" }
          .joined(separator: " OR "))));
    CREATE TABLE segments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recording_id TEXT NOT NULL REFERENCES recordings(id),
      track TEXT NOT NULL CHECK (track IN ('mic','system')), seq INTEGER NOT NULL,
      path TEXT NOT NULL, start_sample INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN (\(SegmentState.allCases.map { "'\($0.rawValue)'" }.joined(separator: ",")))),
      frames_durable INTEGER NOT NULL DEFAULT 0, frames_final INTEGER, sha256 TEXT,
      UNIQUE(recording_id, track, seq));
    CREATE TABLE anchors(
      recording_id TEXT NOT NULL REFERENCES recordings(id), track TEXT NOT NULL,
      sample_index INTEGER NOT NULL, host_time INTEGER NOT NULL);
    CREATE TABLE route_changes(
      recording_id TEXT NOT NULL REFERENCES recordings(id), host_time INTEGER NOT NULL,
      mic_sample INTEGER, system_sample INTEGER, kind TEXT NOT NULL, detail TEXT);
    CREATE TABLE uploads(
      recording_id TEXT NOT NULL REFERENCES recordings(id), track TEXT NOT NULL,
      flac_path TEXT NOT NULL, flac_bytes INTEGER NOT NULL, flac_sha256 TEXT NOT NULL, crc32c TEXT NOT NULL,
      upload_url TEXT, confirmed_offset INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK (state IN ('pending','in_progress','uploaded')),
      PRIMARY KEY(recording_id, track));
    CREATE TABLE sync_cursors(
      account TEXT NOT NULL, root TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account, root));
    CREATE TABLE sync_files(
      account TEXT NOT NULL, root TEXT NOT NULL,
      recording_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      last_synced_sha256 TEXT,
      sync_seq INTEGER NOT NULL,
      tombstoned INTEGER NOT NULL DEFAULT 0,
      tombstoned_local_edit INTEGER NOT NULL DEFAULT 0,
      updated_at REAL NOT NULL,
      PRIMARY KEY(account, root, recording_id),
      UNIQUE(account, root, relative_path));
    CREATE TABLE sync_failures(
      account TEXT NOT NULL, root TEXT NOT NULL, recording_id TEXT NOT NULL,
      sync_seq INTEGER NOT NULL, attempts INTEGER NOT NULL, last_error TEXT,
      PRIMARY KEY(account, root, recording_id));
    CREATE TABLE library_items(
      account TEXT NOT NULL, recording_id TEXT NOT NULL, sync_seq INTEGER NOT NULL, status TEXT,
      title TEXT, recorded_at TEXT, duration_ms INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account, recording_id));
    CREATE TABLE still_on_milton(
      server_id TEXT PRIMARY KEY, account TEXT NOT NULL, title TEXT, recorded_at TEXT,
      reason TEXT NOT NULL, tried_at REAL NOT NULL, local_id TEXT);
    CREATE INDEX library_items_newest ON library_items(account, deleted, recorded_at DESC, recording_id);
    CREATE INDEX library_items_by_seq ON library_items(account, sync_seq);
    CREATE INDEX anchors_by_track ON anchors(recording_id, track, sample_index);
    CREATE INDEX recordings_by_state ON recordings(state, created_at);
    CREATE INDEX route_changes_by_recording ON route_changes(recording_id);
    """

    deinit { sqlite3_close_v2(db) }

    // MARK: SQL

    public func exec(_ sql: String) throws {
        lock.lock(); defer { lock.unlock() }
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &err) != SQLITE_OK {
            let msg = err.map { String(cString: $0) } ?? "?"
            sqlite3_free(err)
            throw VoiceError.sqlite("\(msg) in \(sql.prefix(60))")
        }
    }

    @discardableResult
    public func run(_ sql: String, _ args: [SQLValue] = []) throws -> Int64 {
        lock.lock(); defer { lock.unlock() }
        let stmt = try prepare(sql, args)
        defer { sqlite3_finalize(stmt) }
        let rc = sqlite3_step(stmt)
        guard rc == SQLITE_DONE || rc == SQLITE_ROW else {
            throw VoiceError.sqlite("\(String(cString: sqlite3_errmsg(db))) in \(sql.prefix(60))")
        }
        return sqlite3_last_insert_rowid(db)
    }

    /// Runs one statement and returns how many rows it changed, read under the same lock.
    @discardableResult
    public func change(_ sql: String, _ args: [SQLValue] = []) throws -> Int {
        lock.lock(); defer { lock.unlock() }
        try run(sql, args)
        return Int(sqlite3_changes(db))
    }

    public func query(_ sql: String, _ args: [SQLValue] = []) throws -> [[SQLValue]] {
        lock.lock(); defer { lock.unlock() }
        let stmt = try prepare(sql, args)
        defer { sqlite3_finalize(stmt) }
        var rows: [[SQLValue]] = []
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_DONE { break }
            guard rc == SQLITE_ROW else { throw VoiceError.sqlite(String(cString: sqlite3_errmsg(db))) }
            var row: [SQLValue] = []
            for c in 0..<sqlite3_column_count(stmt) {
                switch sqlite3_column_type(stmt, c) {
                case SQLITE_INTEGER: row.append(.int(sqlite3_column_int64(stmt, c)))
                case SQLITE_FLOAT: row.append(.real(sqlite3_column_double(stmt, c)))
                case SQLITE_TEXT: row.append(.text(String(cString: sqlite3_column_text(stmt, c))))
                default: row.append(.null)
                }
            }
            rows.append(row)
        }
        return rows
    }

    /// Runs `body` in one transaction; inside another one (the lock is held), it joins it.
    public func transaction<T>(_ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
        if sqlite3_get_autocommit(db) == 0 { return try body() }
        try exec("BEGIN IMMEDIATE")
        do {
            let r = try body()
            try exec("COMMIT")
            return r
        } catch {
            try? exec("ROLLBACK")
            throw error
        }
    }

    private func prepare(_ sql: String, _ args: [SQLValue]) throws -> OpaquePointer? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw VoiceError.sqlite("\(String(cString: sqlite3_errmsg(db))) in \(sql.prefix(60))")
        }
        for (i, a) in args.enumerated() {
            let idx = Int32(i + 1)
            switch a {
            case .int(let v): sqlite3_bind_int64(stmt, idx, v)
            case .real(let v): sqlite3_bind_double(stmt, idx, v)
            case .text(let v): sqlite3_bind_text(stmt, idx, v, -1, SQLITE_TRANSIENT)
            case .null: sqlite3_bind_null(stmt, idx)
            }
        }
        return stmt
    }

    public func pragma(_ name: String) throws -> String {
        let v = try query("PRAGMA \(name)").first?.first
        return v?.text ?? v?.int.map(String.init) ?? "?"
    }

    /// Time Machine exclusion as the file system reports it.
    public func isExcludedFromBackup() throws -> Bool {
        try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup ?? false
    }

    // MARK: Writers in this process

    func beginWriting(_ id: String) { _ = beingWritten.withLock { $0.insert(id) } }
    func endWriting(_ id: String) { _ = beingWritten.withLock { $0.remove(id) } }

    /// Whether a writer in this process may still write to the recording.
    public func isBeingWritten(_ id: String) -> Bool { beingWritten.withLock { $0.contains(id) } }

    /// Throws `stillBeingSaved` while a writer in this process may still write to `id`.
    public func requireNoWriter(_ id: String) throws {
        if isBeingWritten(id) { throw VoiceError.stillBeingSaved(id) }
    }

    // MARK: Meta

    public func meta(_ key: String) throws -> String? {
        try query("SELECT value FROM meta WHERE key=?", [.text(key)]).first?.first?.text
    }

    public func setMeta(_ key: String, _ value: String) throws {
        try run("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [.text(key), .text(value)])
    }

    /// The account and transcripts folder one transcript sync state belongs to. Each pair keeps
    /// its own cursor, manifest and failures, so switching account or folder and back carries
    /// on where it was (a deletion made meanwhile still finds its file). "" is none.
    public struct SyncScope: Sendable, Equatable {
        public var account: String
        public var root: String
        public init(account: String, root: String) { self.account = account; self.root = root }
    }

    /// The active account's and folder's scope.
    public func activeSyncScope() throws -> SyncScope {
        SyncScope(account: try activeAccountKey() ?? "", root: try syncRoot() ?? "")
    }

    // Everything kept per account (the sync cursor, manifest and failures, the library cache)
    // is read and written for an account named by the caller, never "whichever is active
    // now": a caller that awaited something since it chose the account would otherwise read
    // or write another account's.

    /// The transcript sync cursor: the last `sync_seq` fully applied in `scope`.
    public func lastSyncSeq(in sc: SyncScope) throws -> Int64 {
        try query("SELECT last_seq FROM sync_cursors WHERE account=? AND root=?", [.text(sc.account), .text(sc.root)])
            .first?.first?.int ?? 0
    }

    public func setLastSyncSeq(_ v: Int64, in sc: SyncScope) throws {
        try run("""
          INSERT INTO sync_cursors(account, root, last_seq) VALUES(?, ?, ?)
          ON CONFLICT(account, root) DO UPDATE SET last_seq=excluded.last_seq
          """, [.text(sc.account), .text(sc.root), .int(v)])
    }

    /// The account the cached library and the sync state in use belong to.
    public func activeAccountKey() throws -> String? { try meta("active_account_key") }

    /// Makes `key` the active account. Nothing is cleared: each account keeps its own library,
    /// cursor and manifest, and recordings stay with the account that made them. Returns true
    /// on a switch. The account already active (every launch's and every check's bind) is
    /// found by a plain read and opens no write transaction; only a switch writes.
    @discardableResult
    public func activateAccount(_ key: String) throws -> Bool {
        if try activeAccountKey() == key { return false }
        return try transaction {
            guard try activeAccountKey() != key else { return false }
            try setMeta("active_account_key", key)
            return true
        }
    }

    /// The transcripts folder the sync state in use belongs to.
    public func syncRoot() throws -> String? { try meta("sync_root") }

    /// Makes `path` the transcripts folder. A folder never synced starts from the beginning,
    /// so every transcript is written into it. Returns true when it changed from another.
    @discardableResult
    public func activateSyncRoot(_ path: String) throws -> Bool {
        try transaction {
            let old = try meta("sync_root")
            guard old != path else { return false }
            try setMeta("sync_root", path)
            return old != nil
        }
    }

    /// Runs `body` inside a transaction only while `scope` is still the active one, returning
    /// false if the account or folder changed since the sync pass started.
    @discardableResult
    public func ifSyncScope(_ scope: SyncScope, _ body: () throws -> Void) throws -> Bool {
        try transaction {
            guard try activeSyncScope() == scope else { return false }
            try body()
            return true
        }
    }

    // MARK: Recordings

    public struct Recording: Sendable, Equatable {
        public var id: String
        public var serverID: String
        public var state: RecordingState
        public var captureMode: CaptureMode
        public var recordedAt: String
        public var title: String?
        public var space: String?
        public var audioRetention: AudioRetention?
        public var trimAt: Double?
        public var sealedReason: SealedReason?
        /// Words for the person; no decision reads it (`holdReason` does).
        public var lastError: String?
        public var serverStatus: String?
        public var createdAt: Double
        public var directory: URL
        public var accountKey: String?
        public var finalizeAttempted: Bool
        public var attempts: Int
        public var nextAttemptAt: Double?
        /// Where a recording held for attention stopped, and resumes on Retry.
        public var resumeState: RecordingState?
        /// Why it is held, where that decides what Retry does or says (`HoldReason`).
        public var holdReason: HoldReason?

        /// Whether Milton has, or may have, a copy of this recording's audio: what Discard,
        /// which removes only this Mac's files, can truthfully say about them.
        public enum MiltonCopy: Sendable, Equatable {
            /// The upload never completed: this Mac's audio is the only copy.
            case none
            /// Milton had it and deleted it, or no longer has its audio: this Mac's is the only copy.
            case gone
            /// Milton holds it (paused over quota, or failed there) or may (every byte was
            /// uploaded, or finalize was asked and its answer may have been lost).
            case mayHave
        }

        /// What the person's upload button on this recording does, by its state and why it is
        /// held: the one answer the held row, the library's detail and the uploader's Retry
        /// all read, so a button is shown only for an action that can succeed. Nil when none
        /// can: being recorded, accepted, being removed or closed, or held `no_local_audio`
        /// (neither Milton nor this Mac has its audio; only Discard is left).
        public var uploadAction: UploadAction? {
            switch state {
            case .sealed, .encoded, .uploading, .uploaded: .uploadNow
            case .quotaPaused: .retryPaused
            case .needsAttention where holdReason == .retryLimit: .uploadAgain
            case .needsAttention where serverStatus == "failed" && finalizeAttempted: .retryOnMilton
            case .needsAttention: .resume
            case .damaged: .uploadAnyway
            case .deletedOnServer: holdReason == .noLocalAudio ? nil : .uploadAgain
            case .recording, .finalized, .discarding, .discarded: nil
            }
        }

        public enum UploadAction: Sendable, Equatable {
            /// Waiting on the uploader: try now, with no wait.
            case uploadNow
            /// Paused over quota on Milton: ask finalize again.
            case retryPaused
            /// Failed on Milton: ask Milton to transcribe its copy again.
            case retryOnMilton
            /// Held after a refusal: go on from where it stopped.
            case resume
            /// Milton will not transcribe its copy, or has none: send this Mac's as a new recording.
            case uploadAgain
            /// Damaged: accept the loss and send what is there.
            case uploadAnyway

            public var label: String {
                switch self {
                case .uploadNow: "Upload now"
                case .uploadAgain: "Upload again"
                case .uploadAnyway: "Upload anyway"
                case .retryPaused, .retryOnMilton, .resume: "Retry"
                }
            }
        }

        public var miltonCopy: MiltonCopy {
            if state == .deletedOnServer { return .gone }
            if finalizeAttempted || state == .quotaPaused || serverStatus == "failed" { return .mayHave }
            if state == .uploading || state == .uploaded { return .mayHave }
            if state == .needsAttention, resumeState == .uploading || resumeState == .uploaded { return .mayHave }
            return .none
        }
    }

    static let recordingColumns = "id, server_id, state, capture_mode, recorded_at, title, space, audio_retention, trim_at, sealed_reason, last_error, server_status, created_at, account_key, finalize_attempted, attempts, next_attempt_at, resume_state, hold_reason"

    private func recording(_ r: [SQLValue]) -> Recording {
        Recording(id: r[0].text!, serverID: r[1].text!, state: RecordingState(rawValue: r[2].text!) ?? .sealed,
                  captureMode: CaptureMode(rawValue: r[3].text!) ?? .micOnly, recordedAt: r[4].text!,
                  title: r[5].text, space: r[6].text,
                  audioRetention: r[7].text.flatMap(AudioRetention.init(rawValue:)), trimAt: r[8].real,
                  sealedReason: r[9].text.flatMap(SealedReason.init(rawValue:)), lastError: r[10].text, serverStatus: r[11].text, createdAt: r[12].real ?? 0,
                  directory: recordingDirectory(r[0].text!), accountKey: r[13].text, finalizeAttempted: r[14].int == 1,
                  attempts: Int(r[15].int ?? 0), nextAttemptAt: r[16].real, resumeState: r[17].text.flatMap(RecordingState.init(rawValue:)),
                  holdReason: r[18].text.flatMap(HoldReason.init(rawValue:)))
    }

    public func recordingDirectory(_ id: String) -> URL {
        directory.appendingPathComponent("recordings/\(id)", isDirectory: true)
    }

    /// `accountKey` is the account signed in when recording started; nil (signed out) keeps
    /// it on this Mac until the person adds it to an account.
    public func insertRecording(id: String, captureMode: CaptureMode, recordedAt: Date,
                                title: String? = nil, space: String? = nil, retention: AudioRetention? = nil,
                                accountKey: String? = nil) throws {
        let now = Date().timeIntervalSince1970
        try run("""
          INSERT INTO recordings(id, server_id, created_at, updated_at, state, capture_mode, recorded_at, title, space, audio_retention, account_key)
          VALUES(?,?,?,?, 'recording', ?,?,?,?,?,?)
          """, [.text(id), .text(id), .real(now), .real(now), .text(captureMode.rawValue), .text(ISO8601.string(recordedAt)),
                .opt(title), .opt(space), .opt(retention?.rawValue), .opt(accountKey)])
    }

    public func recording(_ id: String) throws -> Recording? {
        try query("SELECT \(Self.recordingColumns) FROM recordings WHERE id=?", [.text(id)]).first.map(recording)
    }

    public func recording(serverID: String) throws -> Recording? {
        try query("SELECT \(Self.recordingColumns) FROM recordings WHERE server_id=?", [.text(serverID)]).first.map(recording)
    }

    public func recordings(in states: [RecordingState]) throws -> [Recording] {
        let qs = states.map { _ in "?" }.joined(separator: ",")
        return try query("SELECT \(Self.recordingColumns) FROM recordings WHERE state IN (\(qs)) ORDER BY created_at",
                         states.map { .text($0.rawValue) }).map(recording)
    }

    /// Recordings of one account in `states` (strictly `account_key = accountKey`), skipping
    /// those backing off until after `dueBy`.
    public func recordings(in states: [RecordingState], accountKey: String, dueBy: Double? = nil) throws -> [Recording] {
        let qs = states.map { _ in "?" }.joined(separator: ",")
        var args: [SQLValue] = states.map { .text($0.rawValue) } + [.text(accountKey)]
        var due = ""
        if let dueBy { due = " AND (next_attempt_at IS NULL OR next_attempt_at <= ?)"; args.append(.real(dueBy)) }
        return try query("SELECT \(Self.recordingColumns) FROM recordings WHERE state IN (\(qs)) AND account_key = ?\(due) ORDER BY created_at",
                         args).map(recording)
    }

    /// Gives the recordings `ids`, those of them still made while signed out, to `accountKey`.
    /// Only on the person's say-so (the app asks once per sign-in, and each held row offers it).
    public func claimUnowned(accountKey: String, only ids: [String]) throws {
        for id in ids {
            try run("UPDATE recordings SET account_key=? WHERE account_key IS NULL AND id=?", [.text(accountKey), .text(id)])
        }
    }

    /// Set just before `POST …/finalize`: from then on a missing server copy may have been
    /// accepted and deleted elsewhere, so it is never re-uploaded on its own. `serverID`: the
    /// id finalize is about to be asked for; if the recording has been given another since (a
    /// sync tombstone), nothing is set and this throws `stateChanged`.
    public func markFinalizeAttempted(_ id: String, serverID: String? = nil) throws {
        let n = try change("UPDATE recordings SET finalize_attempted=1, updated_at=? WHERE id=? AND server_id=COALESCE(?, server_id)",
                           [.real(Date().timeIntervalSince1970), .text(id), .opt(serverID)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// Undoes `markFinalizeAttempted` when Milton provably never took that finalize (it was
    /// never sent, or it was the first one asked and Milton answered that it has no such
    /// upload), only while the recording is still `uploaded` under `serverID`: a sync or
    /// Discard that moved it meanwhile keeps what it did.
    func clearFinalizeAttempted(_ id: String, serverID: String) throws {
        try run("UPDATE recordings SET finalize_attempted=0, updated_at=? WHERE id=? AND server_id=? AND state='uploaded'",
                [.real(Date().timeIntervalSince1970), .text(id), .text(serverID)])
    }

    /// Finalize accepted `serverID`'s audio: the recording becomes `finalized` (with Milton's
    /// status) in one guarded step, only while it is still `uploaded` or `quota_paused` under
    /// that id. This is the claim that entitles the caller to delete its local audio: a sync
    /// tombstone or a Discard that moved it first wins, and this throws `stateChanged` with
    /// nothing changed. Once it is `finalized`, neither can move it, and its audio rows stay
    /// until every file is gone (`finishAcceptedCleanup`).
    public func markAccepted(_ id: String, serverID: String, status: String) throws {
        let n = try change("""
          UPDATE recordings SET state='finalized', server_status=?, last_error=NULL, attempts=0, next_attempt_at=NULL, updated_at=?
          WHERE id=? AND server_id=? AND state IN ('uploaded','quota_paused')
          """, [.text(status), .real(Date().timeIntervalSince1970), .text(id), .text(serverID)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// Recordings Milton accepted whose local audio is not all removed yet: `finalized` with
    /// segment or upload rows left, which go only once every file is gone (`deleteLocalAudio`).
    public func recordingsAwaitingAudioRemoval() throws -> [Recording] {
        try query(Self.awaitingAudioRemovalSQL).map(recording)
    }

    /// Driven from the audio rows, which exist only while a recording's files are on this
    /// Mac, never from the `finalized` rows, which grow with every recording ever made and
    /// are read on every snapshot and upload pass. `CROSS JOIN` fixes that order: with
    /// `id IN (…)` SQLite's planner walks `recordings_by_state` instead (checked with
    /// `EXPLAIN QUERY PLAN` in UploadTests).
    static let awaitingAudioRemovalSQL = """
      SELECT \(recordingColumns)
      FROM (SELECT recording_id FROM segments UNION SELECT recording_id FROM uploads) AS audio
      CROSS JOIN recordings ON recordings.id = audio.recording_id
      WHERE recordings.state='finalized'
      ORDER BY recordings.created_at
      """

    /// Removes the local audio of a recording Milton accepted (`markAccepted`) that is still
    /// on this Mac. Returns false, touching nothing, unless the recording is `finalized` with
    /// audio rows left. A file that will not go throws, with why kept on the recording.
    @discardableResult
    public func finishAcceptedCleanup(_ id: String) throws -> Bool {
        guard try recordingsAwaitingAudioRemoval(only: id) else { return false }
        do { try deleteLocalAudio(id, .miltonAccepted) } catch {
            try? setError(id, "\(Self.acceptedAudioLeft): \(error.localizedDescription)", whileIn: [.finalized])
            throw error
        }
        try? setError(id, nil)
        return true
    }

    /// What a finalized recording whose audio could not all be removed says.
    public static let acceptedAudioLeft = "On Milton, but this Mac's copy of its audio could not be removed yet"

    private func recordingsAwaitingAudioRemoval(only id: String) throws -> Bool {
        try query("""
          SELECT 1 FROM recordings WHERE id=? AND state='finalized'
            AND (EXISTS (SELECT 1 FROM segments s WHERE s.recording_id=recordings.id)
                 OR EXISTS (SELECT 1 FROM uploads u WHERE u.recording_id=recordings.id))
          """, [.text(id)]).isEmpty == false
    }

    /// A transient failure: try again after an exponential wait (1 min doubling, at most 1 h).
    public func backOff(_ id: String, error: String, now: Double = Date().timeIntervalSince1970) throws {
        let attempts = Int(try query("SELECT attempts FROM recordings WHERE id=?", [.text(id)]).first?.first?.int ?? 0) + 1
        let wait = min(60 * pow(2, Double(min(attempts - 1, 10))), 3600)
        try run("UPDATE recordings SET attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE id=?",
                [.int(Int64(attempts)), .real(now + wait), .text(error), .real(now), .text(id)])
    }

    /// A refusal retrying cannot fix: held for the person, remembering where to resume.
    /// `serverStatus` is what Milton holds it as, when that decides what Retry does (`failed`).
    /// Throws `stateChanged` unless the recording was still on its way to the server.
    public func holdForAttention(_ id: String, error: String, serverStatus: String? = nil) throws {
        let n = try change("""
          UPDATE recordings SET resume_state=CASE WHEN state='quota_paused' THEN 'uploaded' ELSE state END,
            state='needs_attention', last_error=?, server_status=?, updated_at=?
          WHERE id=? AND state IN ('sealed','encoded','uploading','uploaded','quota_paused')
          """, [.text(error), .opt(serverStatus), .real(Date().timeIntervalSince1970), .text(id)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// The person's Retry on a held recording: back where it stopped, with no wait.
    public func resumeFromAttention(_ id: String) throws {
        let n = try change("""
          UPDATE recordings SET state=COALESCE(resume_state, 'sealed'), resume_state=NULL, attempts=0, next_attempt_at=NULL,
            last_error=NULL, hold_reason=NULL, updated_at=? WHERE id=? AND state='needs_attention'
          """, [.real(Date().timeIntervalSince1970), .text(id)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// Clears the backoff after progress.
    public func clearBackoff(_ id: String) throws {
        try run("UPDATE recordings SET attempts=0, next_attempt_at=NULL WHERE id=?", [.text(id)])
    }

    /// The FLAC on disk no longer matches what was encoded but the segments are intact: drop
    /// its upload rows and encode again, under a fresh server id. The changed file stays
    /// (packaging writes beside it), and goes with the folder once Milton accepts the new one
    /// or the person discards the recording.
    public func resetForReencode(_ id: String) throws {
        try transaction {
            let n = try change("""
              UPDATE recordings SET server_id=?, state='sealed',
                finalize_attempted=0, server_status=NULL, last_error=NULL, updated_at=?
              WHERE id=? AND state IN ('encoded','uploading','uploaded')
              """, [.text(UUID().uuidString.lowercased()), .real(Date().timeIntervalSince1970), .text(id)])
            guard n == 1 else { throw VoiceError.stateChanged(id) }
            try run("DELETE FROM uploads WHERE recording_id=?", [.text(id)])
        }
    }

    /// Moves `id` to `state`, only from one of the states in `from`. Every state change names
    /// what it expects, so one made after an `await` never overwrites what Discard, Delete or
    /// another step did meanwhile: if the recording is in none of them, nothing changes and
    /// this throws `VoiceError.stateChanged`. `hold`: why it is held in `state`, set in this
    /// same step; every move without one clears it.
    public func setState(_ id: String, _ state: RecordingState, from: [RecordingState], reason: SealedReason? = nil,
                         error: String? = nil, serverStatus: String? = nil, hold: HoldReason? = nil) throws {
        let n = try change("""
          UPDATE recordings SET state=?, sealed_reason=COALESCE(?, sealed_reason), last_error=?,
            server_status=COALESCE(?, server_status), hold_reason=?, updated_at=? WHERE id=? AND state IN (\(Self.placeholders(from.count)))
          """, [.text(state.rawValue), .opt(reason?.rawValue), .opt(error), .opt(serverStatus), .opt(hold?.rawValue),
                .real(Date().timeIntervalSince1970), .text(id)] + from.map { .text($0.rawValue) })
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    static func placeholders(_ n: Int) -> String { Array(repeating: "?", count: n).joined(separator: ",") }

    /// The states the person can discard a recording from: anything whose audio is still on
    /// this Mac, including one whose earlier discard is still pending. A crash-left
    /// `recording` row counts too (a start that failed is discarded).
    public static let discardable: [RecordingState] = [.recording, .sealed, .encoded, .uploading, .uploaded, .quotaPaused,
                                                       .damaged, .needsAttention, .deletedOnServer, .discarding]

    /// The person's Discard, or Delete everywhere; or, with a reason that is not
    /// `personAsked`, a close no one asked for, whose files go only once its folder proves it holds no audio
    /// (`finishDiscard`; otherwise it is held damaged). The intent is journaled first
    /// (`discarding`), so any step of an upload still finishing finds it changed and stops,
    /// and a crash or a file that will not go leaves it listed and retried rather than
    /// forgotten. Then every local file is deleted, and only then is it `discarded`. A file
    /// that cannot be removed throws, with the reason kept on the recording. Returns false
    /// when there was nothing to discard (already finalized or discarded). `reason` nil
    /// keeps the one recorded when it was first discarded. A recording this process is still
    /// writing or sealing is refused (`stillBeingSaved`): its files are never deleted under
    /// its writer.
    @discardableResult
    public func discard(_ id: String, reason: SealedReason?) throws -> Bool {
        try requireNoWriter(id)
        do { try setState(id, .discarding, from: Self.discardable, reason: reason) } catch VoiceError.stateChanged { return false }
        try finishDiscard(id)
        return true
    }

    /// Deletes the files of a recording marked `discarding`, then marks it `discarded`. Only
    /// the person's Discard and Delete everywhere (`SealedReason.personAsked`) need no proof.
    /// Any other close (packaging's no audio, a failed start, or one with no reason at all)
    /// is deleted only once its folder proves it holds no audio; otherwise it is held damaged,
    /// files untouched, and this throws `keptHoldingAudio`, so the caller's mistake is seen.
    func finishDiscard(_ id: String) throws {
        let asked = try recording(id)?.sealedReason?.personAsked ?? false
        do { try deleteLocalAudio(id, asked ? .personAsked : .provedEmpty) } catch VoiceError.keptHoldingAudio(let file) {
            let refused = VoiceError.keptHoldingAudio(file)
            let held: SealedReason = try recording(id)?.sealedReason == .startFailed ? .captureFailed : .packaging
            try setState(id, .damaged, from: [.discarding], reason: held, error: refused.description)
            throw refused
        } catch {
            try? setError(id, "\(error.localizedDescription)")
            throw error
        }
        try setState(id, .discarded, from: [.discarding])
    }

    /// Delete everywhere's first step for a recording this Mac holds, in one transaction: it
    /// reads the recording (its server id as of now), `note` journals the intent for that id
    /// (and may refuse, by throwing), and the recording is marked `discarding` when it can be
    /// discarded. Once this commits its server id can no longer change: a new id is given
    /// only to a recording still owing an upload (`reassignForReupload`, `resetForReencode`),
    /// never to one `discarding`, `discarded` or `finalized`. So the id returned is the one to
    /// delete on Milton, whatever ids the recording had before. Refuses one being written
    /// (`stillBeingSaved`) and one not in the journal. `marked` false: nothing to discard here
    /// (finalized or already discarded); then nothing was changed but the note.
    public func beginDeletion(_ id: String, reason: SealedReason, note: (Recording) throws -> Void) throws -> (recording: Recording, marked: Bool) {
        try requireNoWriter(id)
        return try transaction {
            guard let rec = try recording(id) else { throw VoiceError.io("the recording is no longer on this Mac") }
            try note(rec)
            guard Self.discardable.contains(rec.state) else { return (rec, false) }
            try setState(id, .discarding, from: [rec.state], reason: reason)
            return (rec, true)
        }
    }

    public func setError(_ id: String, _ error: String?) throws {
        try run("UPDATE recordings SET last_error=?, updated_at=? WHERE id=?", [.opt(error), .real(Date().timeIntervalSince1970), .text(id)])
    }

    /// Sets the error only while the recording is still in one of `states`; throws
    /// `stateChanged` if it moved meanwhile.
    public func setError(_ id: String, _ error: String, whileIn states: [RecordingState]) throws {
        let n = try change("UPDATE recordings SET last_error=?, updated_at=? WHERE id=? AND state IN (\(Self.placeholders(states.count)))",
                           [.text(error), .real(Date().timeIntervalSince1970), .text(id)] + states.map { .text($0.rawValue) })
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    public func setTrim(_ id: String, at seconds: Double) throws {
        try run("UPDATE recordings SET trim_at=? WHERE id=?", [.real(seconds), .text(id)])
    }

    /// Why a recording is given a new server id and uploaded again: each names the states it
    /// may be in. Only the person's `uploadAgain` may take one out of `deleted_on_server`, and
    /// an automatic one never re-uploads a recording whose finalize was asked (Milton may have
    /// accepted it and the person deleted it since).
    public enum ReuploadReason: Sendable, Equatable {
        /// Its upload session expired or the server reaped the upload (a 404, 410 or 499
        /// from Cloud Storage, or the first finalize answering 404).
        case sessionGone
        /// Registering it answered `recording_exists` (a re-encode changed its tracks).
        case idTaken
        /// A sync tombstone for an upload finalize never reached (the server reaped it).
        case staleUpload
        /// The person's Upload again: Milton no longer has it (`deleted_on_server`), or will
        /// never transcribe it (`needs_attention` after Milton's retry limit).
        case uploadAgain

        var states: [RecordingState] {
            switch self {
            case .sessionGone: [.uploading, .uploaded]
            case .idTaken: [.encoded]
            case .staleUpload: [.sealed, .encoded, .uploading, .uploaded, .quotaPaused, .needsAttention]
            case .uploadAgain: [.deletedOnServer, .needsAttention]
            }
        }
        var automatic: Bool { self != .uploadAgain }
    }

    /// Gives a recording a new server id and starts its upload again from the FLAC on disk,
    /// in one guarded step: only while it still has `serverID` and is in one of the states
    /// `reason` allows (an automatic reason also only while finalize was never asked);
    /// otherwise nothing changes and this throws `stateChanged`, so a sync tombstone, Discard
    /// or Delete made meanwhile stands. Its local audio is never touched. Returns the new id.
    @discardableResult
    public func reassignForReupload(_ id: String, expecting serverID: String, reason: ReuploadReason,
                                    resetBackoff: Bool = true) throws -> String {
        let newID = UUID().uuidString.lowercased()
        let states = reason.states
        try transaction {
            let backoffClause = resetBackoff ? "attempts=0, next_attempt_at=NULL," : ""
            let n = try change("""
              UPDATE recordings SET server_id=?,
                state = CASE WHEN state IN ('uploading','uploaded','quota_paused','deleted_on_server') THEN 'encoded'
                             WHEN state='needs_attention' AND resume_state IN ('uploading','uploaded') THEN 'encoded'
                             WHEN state='needs_attention' THEN COALESCE(resume_state, 'sealed') ELSE state END,
                finalize_attempted=0, \(backoffClause) resume_state=NULL,
                server_status=NULL, last_error=NULL, hold_reason=NULL, updated_at=?
              WHERE id=? AND server_id=? AND state IN (\(Self.placeholders(states.count)))\(reason.automatic ? " AND finalize_attempted=0" : "")
              """, [.text(newID), .real(Date().timeIntervalSince1970), .text(id), .text(serverID)] + states.map { .text($0.rawValue) })
            guard n == 1 else { throw VoiceError.stateChanged(id) }
            try run("UPDATE uploads SET upload_url=NULL, confirmed_offset=0, state='pending' WHERE recording_id=?", [.text(id)])
        }
        return newID
    }

    /// An upload session gone (`sessionGone`) for a recording whose finalize was asked before:
    /// Milton may have had it and the person deleted it there, so it is never uploaded again
    /// on its own. Held as `deleted_on_server` for `uploadGone` (Upload again is the person's), only while it
    /// is still uploading under `serverID`; `stateChanged` otherwise.
    public func holdUploadGone(_ id: String, expecting serverID: String) throws {
        let n = try change("""
          UPDATE recordings SET state='deleted_on_server', hold_reason='\(HoldReason.uploadGone.rawValue)', last_error=NULL, updated_at=?
          WHERE id=? AND server_id=? AND state IN ('uploading','uploaded') AND finalize_attempted=1
          """, [.real(Date().timeIntervalSince1970), .text(id), .text(serverID)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// A recording Milton will not transcribe (its audio gone there, or retried as often as
    /// it allows) whose audio on this Mac is no longer what was recorded: held as `damaged`,
    /// files as found, under a new server id (Upload anyway sends what is there as a new
    /// recording; Milton's copy keeps the old id). Only while it is still `needs_attention`
    /// under `serverID`; `stateChanged` otherwise.
    public func holdDamagedForReupload(_ id: String, expecting serverID: String, error: String) throws {
        let n = try change("""
          UPDATE recordings SET state='damaged', sealed_reason='\(SealedReason.packaging.rawValue)', server_id=?, finalize_attempted=0,
            server_status=NULL, resume_state=NULL, hold_reason=NULL, last_error=?, attempts=0, next_attempt_at=NULL, updated_at=?
          WHERE id=? AND server_id=? AND state='needs_attention'
          """, [.text(UUID().uuidString.lowercased()), .text(error), .real(Date().timeIntervalSince1970), .text(id), .text(serverID)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// A capture that ended badly (its writer's `fail`, or a failed capture crash recovery is
    /// told of): held damaged for `reason`, with `error` when given, only while it is still
    /// `recording` or `sealed`. False when it had moved on; then nothing changed.
    @discardableResult
    public func markDamaged(_ id: String, reason: SealedReason, error: String? = nil) throws -> Bool {
        try change("""
          UPDATE recordings SET state='damaged', sealed_reason=?, last_error=COALESCE(?, last_error), updated_at=?
          WHERE id=? AND state IN ('recording','sealed')
          """, [.text(reason.rawValue), .opt(error), .real(Date().timeIntervalSince1970), .text(id)]) == 1
    }

    // MARK: Segments, anchors, route changes

    public struct SegmentRow: Sendable {
        public var id: Int64, track: String, seq: Int64, path: String, startSample: Int64, state: SegmentState
        public var framesDurable: Int64, framesFinal: Int64?, sha256: String?
    }

    /// A row whose state is not a `SegmentState` (the schema allows none) throws rather than
    /// being read as some state, so no segment is ever picked or left out by a guess.
    public func segments(_ recordingID: String) throws -> [SegmentRow] {
        try query("SELECT id, track, seq, path, start_sample, state, frames_durable, frames_final, sha256 FROM segments WHERE recording_id=? ORDER BY track, seq",
                  [.text(recordingID)]).map {
            guard let state = $0[5].text.flatMap(SegmentState.init(rawValue:)) else {
                throw VoiceError.sqlite("segment \($0[0].int ?? -1) has a state this build does not know")
            }
            return SegmentRow(id: $0[0].int!, track: $0[1].text!, seq: $0[2].int!, path: $0[3].text!, startSample: $0[4].int!,
                              state: state, framesDurable: $0[6].int!, framesFinal: $0[7].int, sha256: $0[8].text)
        }
    }

    public func anchors(_ recordingID: String, track: String) throws -> [ClockAnchor] {
        try query("SELECT sample_index, host_time FROM anchors WHERE recording_id=? AND track=? ORDER BY sample_index",
                  [.text(recordingID), .text(track)]).map {
            ClockAnchor(sampleIndex: $0[0].int!, hostSeconds: HostClock.seconds(UInt64(bitPattern: $0[1].int!)))
        }
    }

    /// Sample indexes on `track` where the route changed (a clock discontinuity).
    public func discontinuities(_ recordingID: String, track: String) throws -> [Int64] {
        let col = track == "mic" ? "mic_sample" : "system_sample"
        return try query("SELECT \(col) FROM route_changes WHERE recording_id=? AND \(col) IS NOT NULL ORDER BY \(col)",
                         [.text(recordingID)]).compactMap { $0.first?.int }
    }

    // MARK: Uploads

    public struct UploadRow: Sendable, Equatable {
        public var track: String, flacPath: String, flacBytes: Int64, sha256: String, crc32c: String
        public var uploadURL: String?, confirmedOffset: Int64, state: String
    }

    public func uploads(_ recordingID: String) throws -> [UploadRow] {
        try query("SELECT track, flac_path, flac_bytes, flac_sha256, crc32c, upload_url, confirmed_offset, state FROM uploads WHERE recording_id=? ORDER BY track",
                  [.text(recordingID)]).map {
            UploadRow(track: $0[0].text!, flacPath: $0[1].text!, flacBytes: $0[2].int!, sha256: $0[3].text!, crc32c: $0[4].text!,
                      uploadURL: $0[5].text, confirmedOffset: $0[6].int!, state: $0[7].text!)
        }
    }

    /// Upload sessions from `POST /v1/recordings`: each track's row starts uploading and the
    /// recording moves from `encoded` to `uploading`, together or not at all. `serverID`: the
    /// id the sessions were opened for; a recording given another id since (a sync tombstone)
    /// takes none of them, and this throws `stateChanged`.
    public func startUpload(_ id: String, serverID: String, sessions: [(track: String, url: String)]) throws {
        try transaction {
            guard try recording(id)?.serverID == serverID else { throw VoiceError.stateChanged(id) }
            for s in sessions {
                try run("UPDATE uploads SET upload_url=?, confirmed_offset=0, state='in_progress' WHERE recording_id=? AND track=?",
                        [.text(s.url), .text(id), .text(s.track)])
            }
            try setState(id, .uploading, from: [.encoded])
        }
    }

    /// Cloud Storage confirmed `offset` bytes of a track (`done`: the whole file). Kept only
    /// while the recording is still uploading; otherwise throws `stateChanged`.
    public func confirmUpload(_ id: String, track: String, offset: Int64, done: Bool = false) throws {
        let n = try change("""
          UPDATE uploads SET confirmed_offset=?, state=? WHERE recording_id=? AND track=? AND state='in_progress'
            AND (SELECT state FROM recordings WHERE id=?)='uploading'
          """, [.int(offset), .text(done ? "uploaded" : "in_progress"), .text(id), .text(track), .text(id)])
        guard n == 1 else { throw VoiceError.stateChanged(id) }
    }

    /// Finalize said the upload is incomplete: back to `uploading`, each track probed again.
    public func reopenUpload(_ id: String, error: String) throws {
        try transaction {
            try setState(id, .uploading, from: [.uploaded], error: error)
            try run("UPDATE uploads SET state='in_progress' WHERE recording_id=? AND state='uploaded'", [.text(id)])
        }
    }

    /// Every local audio file a recording owns that is still on disk: its journaled segments
    /// and FLACs, and anything else in its own folder (such as a FLAC an interrupted encode
    /// left behind). A file or folder counts as gone only when the system says there is no
    /// such file (`FileProbe`); one that cannot be looked at, or a folder that cannot be
    /// listed, throws, so "could not find out" never reads as "nothing left".
    public func localAudioFiles(_ id: String) throws -> [String] {
        var paths = try segments(id).map(\.path) + uploads(id).map(\.flacPath)
        let dir = recordingDirectory(id)
        if try FileProbe.exists(dir.path) {
            for name in try FileManager.default.contentsOfDirectory(atPath: dir.path) {
                let path = dir.appendingPathComponent(name).path
                if !paths.contains(path) { paths.append(path) }
            }
        }
        var seen = Set<String>()
        return try paths.filter { try FileProbe.exists($0) && seen.insert($0).inserted }
    }

    /// What entitles a deletion of a recording's audio: each names what it relies on, and
    /// `deleteLocalAudio` checks it before touching a file.
    public enum DeletionGround: Sendable {
        /// The person's Discard or Delete everywhere: the recording is `discarding`.
        case personAsked
        /// Milton accepted the audio (`markAccepted`): the recording is `finalized`.
        case miltonAccepted
        /// No one asked: the recording is `discarding`, and its folder must prove it holds no
        /// audio (`fileThatMayHoldAudio`), or nothing is deleted.
        case provedEmpty
    }

    /// The first of a recording's files that may hold audio, looking at the disk itself, never
    /// at what the journal counted; nil when each is provably absent or a regular `.caf` file
    /// no longer than its 68-byte header (`CAFSegmentWriter.headerBytes`: the writer puts no
    /// sample before byte 68). A FLAC of any size, any other file, and anything that cannot be
    /// looked at may hold audio. A folder that cannot be listed may too.
    public func fileThatMayHoldAudio(_ id: String) throws -> String? {
        let paths: [String]
        do { paths = try localAudioFiles(id) } catch VoiceError.sqlite(let why) { throw VoiceError.sqlite(why) } catch {
            return "its folder (which cannot be listed: \(LocalStore.describe(error)))"
        }
        for path in paths {
            let name = (path as NSString).lastPathComponent
            let found: stat?
            do { found = try FileProbe.status(path) } catch { return "\(name) (which cannot be looked at)" }
            guard let st = found else { continue }
            let headerOnly = path.hasSuffix(".caf") && st.st_mode & S_IFMT == S_IFREG && Int64(st.st_size) <= CAFSegmentWriter.headerBytes
            if !headerOnly { return name }
        }
        return nil
    }

    /// Deletes a recording's audio (segments, FLACs and its whole folder, so nothing an
    /// interrupted step wrote stays behind), only on `ground`, checked first: the journal's
    /// state for the person's ask or Milton's acceptance (`stateChanged` otherwise), and the
    /// folder itself for a close no one asked for (`keptHoldingAudio`, with nothing deleted).
    /// Only once every file is gone, and in one transaction, its segment, anchor,
    /// route-change and upload rows are deleted: nothing reads them without the audio, kept
    /// they would grow the journal by every recording ever made (an hour adds 360 anchors per
    /// track), and an upload row holds its session URL, which is the capability to write to it.
    public func deleteLocalAudio(_ id: String, _ ground: DeletionGround) throws {
        let state = try recording(id)?.state
        switch ground {
        case .personAsked: guard state == .discarding else { throw VoiceError.stateChanged(id) }
        case .miltonAccepted: guard state == .finalized else { throw VoiceError.stateChanged(id) }
        case .provedEmpty:
            guard state == .discarding else { throw VoiceError.stateChanged(id) }
            if let file = try fileThatMayHoldAudio(id) { throw VoiceError.keptHoldingAudio(file) }
        }
        for path in try localAudioFiles(id) { try FileManager.default.removeItem(atPath: path) }
        let dir = recordingDirectory(id)
        if try FileProbe.exists(dir.path) { try FileManager.default.removeItem(at: dir) }
        try transaction {
            for table in ["segments", "anchors", "route_changes", "uploads"] {
                try run("DELETE FROM \(table) WHERE recording_id=?", [.text(id)])
            }
        }
    }

    // MARK: Sync manifest (per scope)

    public struct ManifestRow: Sendable, Equatable {
        public var recordingID: String
        public var relativePath: String
        public var lastSyncedSHA256: String?
        public var syncSeq: Int64
        public var tombstoned: Bool
        public var tombstonedLocalEdit: Bool
    }

    /// What sync last wrote for `recordingID` in `scope`.
    public func manifest(_ recordingID: String, in sc: SyncScope) throws -> ManifestRow? {
        try query("""
          SELECT recording_id, relative_path, last_synced_sha256, sync_seq, tombstoned, tombstoned_local_edit FROM sync_files
          WHERE account=? AND root=? AND recording_id=?
          """, [.text(sc.account), .text(sc.root), .text(recordingID)]).first.map {
            ManifestRow(recordingID: $0[0].text!, relativePath: $0[1].text!, lastSyncedSHA256: $0[2].text, syncSeq: $0[3].int!,
                        tombstoned: $0[4].int == 1, tombstonedLocalEdit: $0[5].int == 1)
        }
    }

    /// What sync last wrote at `relativePath` in `scope` (each path names one recording).
    public func manifest(relativePath: String, in sc: SyncScope) throws -> ManifestRow? {
        try query("""
          SELECT recording_id, relative_path, last_synced_sha256, sync_seq, tombstoned, tombstoned_local_edit FROM sync_files
          WHERE account=? AND root=? AND relative_path=?
          """, [.text(sc.account), .text(sc.root), .text(relativePath)]).first.map {
            ManifestRow(recordingID: $0[0].text!, relativePath: $0[1].text!, lastSyncedSHA256: $0[2].text, syncSeq: $0[3].int!,
                        tombstoned: $0[4].int == 1, tombstonedLocalEdit: $0[5].int == 1)
        }
    }

    public func upsertManifest(_ m: ManifestRow, in sc: SyncScope) throws {
        try run("""
          INSERT INTO sync_files(account, root, recording_id, relative_path, last_synced_sha256, sync_seq, tombstoned,
                                 tombstoned_local_edit, updated_at)
          VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(account, root, recording_id) DO UPDATE SET relative_path=excluded.relative_path,
            last_synced_sha256=excluded.last_synced_sha256, sync_seq=excluded.sync_seq, tombstoned=excluded.tombstoned,
            tombstoned_local_edit=excluded.tombstoned_local_edit, updated_at=excluded.updated_at
          """, [.text(sc.account), .text(sc.root), .text(m.recordingID), .text(m.relativePath), .opt(m.lastSyncedSHA256),
                .int(m.syncSeq), .int(m.tombstoned ? 1 : 0), .int(m.tombstonedLocalEdit ? 1 : 0), .real(Date().timeIntervalSince1970)])
    }

    // MARK: Deletions Milton has not confirmed

    /// A recording the person chose to delete everywhere that Milton has not confirmed
    /// deleting: the request is in flight or the app ended before its answer, it failed, or
    /// an account change stopped it. A row of its own (`still_on_milton`), not part of the
    /// recording or library row the person pressed Delete in, which the deletion itself can
    /// remove (this Mac's copy is discarded before Milton is asked). Written before anything
    /// is deleted, and listed for `account` until a Delete everywhere of it succeeds, a sync
    /// shows it deleted on Milton, or the person dismisses it (`LocalStore.deleteEverywhere`).
    public struct StillOnMilton: Sendable, Equatable, Identifiable {
        public var serverID: String
        /// The account the deletion was made for, and is retried as.
        public var account: String
        public var title: String?
        public var recordedAt: String?
        /// Why Milton has not deleted it, in words (`LocalStore.deletionUnconfirmed` until it
        /// answers).
        public var reason: String
        /// When it was last tried (seconds since 1970): orders the list.
        public var triedAt: Double
        /// The local recording it was chosen on, when this Mac held one: a held row finds its
        /// entry by it, whatever server id the recording had when the row was drawn.
        public var localID: String?
        public var id: String { serverID }
    }

    /// Writes the note for its server id, replacing any earlier one.
    public func noteStillOnMilton(_ e: StillOnMilton) throws {
        try run("INSERT OR REPLACE INTO still_on_milton(server_id, account, title, recorded_at, reason, tried_at, local_id) VALUES(?,?,?,?,?,?,?)",
                [.text(e.serverID), .text(e.account), .opt(e.title), .opt(e.recordedAt), .text(e.reason), .real(e.triedAt), .opt(e.localID)])
    }

    /// `account`'s notes, oldest try first.
    public func stillOnMilton(account: String) throws -> [StillOnMilton] {
        try query("""
          SELECT server_id, account, title, recorded_at, reason, tried_at, local_id FROM still_on_milton
          WHERE account=? ORDER BY tried_at, server_id
          """, [.text(account)]).map {
            StillOnMilton(serverID: $0[0].text!, account: $0[1].text!, title: $0[2].text, recordedAt: $0[3].text,
                          reason: $0[4].text!, triedAt: $0[5].real!, localID: $0[6].text)
        }
    }

    public func clearStillOnMilton(_ serverID: String) throws {
        try run("DELETE FROM still_on_milton WHERE server_id=?", [.text(serverID)])
    }

    // MARK: Library cache (what sync last said about each recording, per account)

    public struct LibraryRow: Sendable, Equatable, Identifiable {
        public var id: String
        public var syncSeq: Int64
        public var status: String?
        public var title: String?
        public var recordedAt: String?
        public var durationMs: Int64?
        public var deleted: Bool
    }

    public func upsertLibrary(_ r: LibraryRow, account a: String) throws {
        try run("""
          INSERT INTO library_items(account, recording_id, sync_seq, status, title, recorded_at, duration_ms, deleted)
          VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(account, recording_id) DO UPDATE SET sync_seq=excluded.sync_seq, status=excluded.status, title=excluded.title,
            recorded_at=COALESCE(excluded.recorded_at, recorded_at), duration_ms=excluded.duration_ms, deleted=excluded.deleted
          """, [.text(a), .text(r.id), .int(r.syncSeq), .opt(r.status), .opt(r.title), .opt(r.recordedAt),
                r.durationMs.map { .int($0) } ?? .null, .int(r.deleted ? 1 : 0)])
    }

    /// `account`'s library row for `id`, deleted or not; nil if it has none.
    public func libraryRow(_ id: String, account: String) throws -> LibraryRow? {
        try query("SELECT recording_id, sync_seq, status, title, recorded_at, duration_ms, deleted FROM library_items WHERE account=? AND recording_id=?",
                  [.text(account), .text(id)]).first.map {
            LibraryRow(id: $0[0].text!, syncSeq: $0[1].int!, status: $0[2].text, title: $0[3].text, recordedAt: $0[4].text,
                       durationMs: $0[5].int, deleted: $0[6].int == 1)
        }
    }

    public func librarySyncSeq(_ id: String, account a: String) throws -> Int64? {
        try query("SELECT sync_seq FROM library_items WHERE account=? AND recording_id=?", [.text(a), .text(id)]).first?.first?.int
    }

    /// The newest version (`sync_seq`) among `account`'s library rows, 0 for none. Sync is the
    /// only writer of these rows, and every row it changes takes a newer `sync_seq` than any
    /// applied before, so this rises whenever any row of the library changes.
    public func libraryNewestSyncSeq(account a: String) throws -> Int64 {
        try query("SELECT COALESCE(MAX(sync_seq), 0) FROM library_items WHERE account=?", [.text(a)]).first?.first?.int ?? 0
    }

    /// `account`'s library, newest first: every recording unless `limit` asks for a page
    /// (from `offset`), narrowed to titles containing `titleContains` (ignoring ASCII case)
    /// and to `statuses`. There is no built-in cap: the library window pages through.
    public func library(account: String, includeDeleted: Bool = false, titleContains: String? = nil, statuses: [String]? = nil,
                        limit: Int? = nil, offset: Int = 0) throws -> [LibraryRow] {
        let (filter, args) = libraryFilter(account: account, includeDeleted: includeDeleted, titleContains: titleContains, statuses: statuses)
        return try query(Self.librarySQL(filter), args + [.int(Int64(limit ?? -1)), .int(Int64(offset))]).map {
            LibraryRow(id: $0[0].text!, syncSeq: $0[1].int!, status: $0[2].text, title: $0[3].text, recordedAt: $0[4].text,
                       durationMs: $0[5].int, deleted: $0[6].int == 1)
        }
    }

    /// Listed newest first straight from `library_items_newest`, with no sort of its own.
    static func librarySQL(_ filter: String) -> String {
        """
        SELECT recording_id, sync_seq, status, title, recorded_at, duration_ms, deleted FROM library_items
        WHERE \(filter) ORDER BY recorded_at DESC, recording_id LIMIT ? OFFSET ?
        """
    }

    /// Runs `body`'s statements, each committed atomically but without a disk barrier of its
    /// own (`synchronous=NORMAL`, which in WAL mode skips the sync on commit): they become
    /// durable at the next full commit, which syncs the log through them. Only for
    /// bookkeeping a replay rebuilds (a sync page) or a probe re-asks (upload progress), and
    /// never around file I/O: the lock is held throughout, so every other commit keeps
    /// `synchronous=FULL`. Inside an open
    /// transaction it simply joins it, as SQLite does not change the level there.
    public func withoutCommitBarrier<T>(_ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
        guard sqlite3_get_autocommit(db) != 0 else { return try body() }
        try exec("PRAGMA synchronous=NORMAL")
        let result: T
        do { result = try body() } catch {
            try exec("PRAGMA synchronous=FULL")
            throw error
        }
        try exec("PRAGMA synchronous=FULL")
        return result
    }

    /// How many recordings `library` would list with the same filters and no limit.
    public func libraryCount(account: String, includeDeleted: Bool = false, titleContains: String? = nil, statuses: [String]? = nil) throws -> Int {
        let (filter, args) = libraryFilter(account: account, includeDeleted: includeDeleted, titleContains: titleContains, statuses: statuses)
        return Int(try query("SELECT COUNT(*) FROM library_items WHERE \(filter)", args).first?.first?.int ?? 0)
    }

    func libraryFilter(account: String, includeDeleted: Bool, titleContains: String?, statuses: [String]?) -> (String, [SQLValue]) {
        var clauses = ["account=?"]
        var args: [SQLValue] = [.text(account)]
        if !includeDeleted { clauses.append("deleted=0") }
        if let t = titleContains, !t.isEmpty {
            let escaped = t.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "%", with: "\\%")
                .replacingOccurrences(of: "_", with: "\\_")
            clauses.append("title LIKE ? ESCAPE '\\'")
            args.append(.text("%\(escaped)%"))
        }
        if let statuses {
            clauses.append(statuses.isEmpty ? "0" : "status IN (\(statuses.map { _ in "?" }.joined(separator: ",")))")
            args += statuses.map { .text($0) }
        }
        return (clauses.joined(separator: " AND "), args)
    }

    // MARK: Sync failures (per scope)

    /// Counts one more failed attempt at `recordingID`'s item `syncSeq` in `scope` (a newer
    /// item for the same recording starts the count over) and returns the count.
    @discardableResult
    public func noteSyncFailure(_ recordingID: String, syncSeq: Int64, error: String, in scope: SyncScope) throws -> Int {
        try transaction {
            let prior = try query("SELECT sync_seq, attempts FROM sync_failures WHERE account=? AND root=? AND recording_id=?",
                                  [.text(scope.account), .text(scope.root), .text(recordingID)]).first
            let attempts = (prior?[0].int == syncSeq ? Int(prior?[1].int ?? 0) : 0) + 1
            try run("""
              INSERT INTO sync_failures(account, root, recording_id, sync_seq, attempts, last_error) VALUES(?,?,?,?,?,?)
              ON CONFLICT(account, root, recording_id) DO UPDATE SET sync_seq=excluded.sync_seq, attempts=excluded.attempts,
                last_error=excluded.last_error
              """, [.text(scope.account), .text(scope.root), .text(recordingID), .int(syncSeq), .int(Int64(attempts)), .text(error)])
            return attempts
        }
    }

    /// Items that failed at least `minAttempts` times in `scope` (parked): recording id to the
    /// `sync_seq` of the item that failed.
    public func parkedSyncItems(minAttempts: Int, in scope: SyncScope) throws -> [String: Int64] {
        var out: [String: Int64] = [:]
        for row in try query("SELECT recording_id, sync_seq FROM sync_failures WHERE account=? AND root=? AND attempts >= ?",
                             [.text(scope.account), .text(scope.root), .int(Int64(minAttempts))]) {
            out[row[0].text!] = row[1].int!
        }
        return out
    }

    /// Forgets `recordingID`'s failures in `scope` once an item for it applied.
    public func clearSyncFailure(_ recordingID: String, in scope: SyncScope) throws {
        try run("DELETE FROM sync_failures WHERE account=? AND root=? AND recording_id=?",
                [.text(scope.account), .text(scope.root), .text(recordingID)])
    }
}
