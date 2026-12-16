import Foundation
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
    /// States whose audio has not been accepted by finalize yet: the audio is the only copy.
    public static let holdingUnacceptedAudio: [RecordingState] = [.recording, .sealed, .encoded, .uploading, .uploaded]
}

public enum CaptureMode: String, Sendable, Codable, CaseIterable {
    case dualTrack = "dual_track", micOnly = "mic_only"
    public var tracks: [String] { self == .dualTrack ? ["mic", "system"] : ["mic"] }
}

public enum AudioRetention: String, Sendable, Codable, CaseIterable {
    case keep, thirtyDays = "30d", deleteAfterSTT = "delete_after_stt"
}

/// Durable local journal: SQLite in WAL mode with synchronous=FULL and F_FULLFSYNC, in a
/// Time Machine-excluded directory. Every state change recovery depends on is committed here
/// before the action it describes counts as done. It holds no token or key: those live only
/// in the Keychain (AuthStore).
public final class RecoveryJournal: @unchecked Sendable {
    public static let schemaVersion = 1
    public let directory: URL
    public let url: URL
    private var db: OpaquePointer?
    private let lock = NSRecursiveLock()

    /// `~/Library/Application Support/MiltonVoice`.
    public static func defaultDirectory() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("MiltonVoice", isDirectory: true)
    }

    /// `journal.db` under `directory` (the app passes `defaultDirectory()`, tests a temp one).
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
            throw VoiceError.sqlite("open journal: \(msg)")
        }
        sqlite3_busy_timeout(db, 5_000)
        try exec("PRAGMA journal_mode=WAL")
        try exec("PRAGMA synchronous=FULL")
        try exec("PRAGMA fullfsync=ON")
        try exec("PRAGMA checkpoint_fullfsync=ON")
        try exec("PRAGMA foreign_keys=ON")
        try exec(Self.schema)
        try run("INSERT OR IGNORE INTO meta(key, value) VALUES('schema_version', ?)", [.text(String(Self.schemaVersion))])
    }

    static let schema = """
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS recordings(
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL UNIQUE,
      created_at REAL NOT NULL, updated_at REAL NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('recording','sealed','encoded','uploading','uploaded','finalized','quota_paused','discarded')),
      capture_mode TEXT NOT NULL CHECK (capture_mode IN ('dual_track','mic_only')),
      recorded_at TEXT NOT NULL, start_host_seconds REAL NOT NULL,
      title TEXT, space TEXT, audio_retention TEXT,
      trim_at REAL, sealed_reason TEXT, last_error TEXT, server_status TEXT,
      previous_server_ids TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS segments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recording_id TEXT NOT NULL REFERENCES recordings(id),
      track TEXT NOT NULL CHECK (track IN ('mic','system')), seq INTEGER NOT NULL,
      path TEXT NOT NULL, start_sample INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open','sealed','recovered','deleted')),
      frames_durable INTEGER NOT NULL DEFAULT 0, frames_final INTEGER, sha256 TEXT,
      UNIQUE(recording_id, track, seq));
    CREATE TABLE IF NOT EXISTS anchors(
      recording_id TEXT NOT NULL REFERENCES recordings(id), track TEXT NOT NULL,
      sample_index INTEGER NOT NULL, host_time INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS route_changes(
      recording_id TEXT NOT NULL REFERENCES recordings(id), host_time INTEGER NOT NULL,
      mic_sample INTEGER, system_sample INTEGER, kind TEXT NOT NULL, detail TEXT);
    CREATE TABLE IF NOT EXISTS uploads(
      recording_id TEXT NOT NULL REFERENCES recordings(id), track TEXT NOT NULL,
      flac_path TEXT NOT NULL, flac_bytes INTEGER NOT NULL, flac_sha256 TEXT NOT NULL, crc32c TEXT NOT NULL,
      upload_url TEXT, confirmed_offset INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK (state IN ('pending','in_progress','uploaded','deleted')),
      PRIMARY KEY(recording_id, track));
    CREATE TABLE IF NOT EXISTS sync_manifest(
      recording_id TEXT PRIMARY KEY,
      relative_path TEXT NOT NULL UNIQUE,
      last_synced_sha256 TEXT,
      sync_seq INTEGER NOT NULL,
      tombstoned INTEGER NOT NULL DEFAULT 0,
      tombstoned_local_edit INTEGER NOT NULL DEFAULT 0,
      updated_at REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS library(
      recording_id TEXT PRIMARY KEY, sync_seq INTEGER NOT NULL, status TEXT,
      title TEXT, recorded_at TEXT, duration_ms INTEGER, deleted INTEGER NOT NULL DEFAULT 0);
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

    /// Rows changed by the last statement on this connection.
    public var changes: Int { lock.lock(); defer { lock.unlock() }; return Int(sqlite3_changes(db)) }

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

    public func transaction<T>(_ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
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

    // MARK: Meta

    public func meta(_ key: String) throws -> String? {
        try query("SELECT value FROM meta WHERE key=?", [.text(key)]).first?.first?.text
    }

    public func setMeta(_ key: String, _ value: String) throws {
        try run("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [.text(key), .text(value)])
    }

    /// The transcript sync cursor: the last `sync_seq` fully applied.
    public func lastSyncSeq() throws -> Int64 { Int64(try meta("last_sync_seq") ?? "0") ?? 0 }
    public func setLastSyncSeq(_ v: Int64) throws { try setMeta("last_sync_seq", String(v)) }

    // MARK: Recordings

    public struct Recording: Sendable, Equatable {
        public var id: String
        public var serverID: String
        public var state: RecordingState
        public var captureMode: CaptureMode
        public var recordedAt: String
        public var startHostSeconds: Double
        public var title: String?
        public var space: String?
        public var audioRetention: AudioRetention?
        public var trimAt: Double?
        public var sealedReason: String?
        public var lastError: String?
        public var serverStatus: String?
        public var createdAt: Double
        public var directory: URL
    }

    static let recordingColumns = "id, server_id, state, capture_mode, recorded_at, start_host_seconds, title, space, audio_retention, trim_at, sealed_reason, last_error, server_status, created_at"

    private func recording(_ r: [SQLValue]) -> Recording {
        Recording(id: r[0].text!, serverID: r[1].text!, state: RecordingState(rawValue: r[2].text!) ?? .sealed,
                  captureMode: CaptureMode(rawValue: r[3].text!) ?? .micOnly, recordedAt: r[4].text!,
                  startHostSeconds: r[5].real ?? 0, title: r[6].text, space: r[7].text,
                  audioRetention: r[8].text.flatMap(AudioRetention.init(rawValue:)), trimAt: r[9].real,
                  sealedReason: r[10].text, lastError: r[11].text, serverStatus: r[12].text, createdAt: r[13].real ?? 0,
                  directory: recordingDirectory(r[0].text!))
    }

    public func recordingDirectory(_ id: String) -> URL {
        directory.appendingPathComponent("recordings/\(id)", isDirectory: true)
    }

    public func insertRecording(id: String, captureMode: CaptureMode, recordedAt: Date, startHostSeconds: Double,
                                title: String? = nil, space: String? = nil, retention: AudioRetention? = nil) throws {
        let now = Date().timeIntervalSince1970
        try run("""
          INSERT INTO recordings(id, server_id, created_at, updated_at, state, capture_mode, recorded_at, start_host_seconds, title, space, audio_retention)
          VALUES(?,?,?,?, 'recording', ?,?,?,?,?,?)
          """, [.text(id), .text(id), .real(now), .real(now), .text(captureMode.rawValue), .text(ISO8601.string(recordedAt)),
                .real(startHostSeconds), .opt(title), .opt(space), .opt(retention?.rawValue)])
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

    public func setState(_ id: String, _ state: RecordingState, reason: String? = nil, error: String? = nil,
                         serverStatus: String? = nil) throws {
        try run("""
          UPDATE recordings SET state=?, sealed_reason=COALESCE(?, sealed_reason), last_error=?,
            server_status=COALESCE(?, server_status), updated_at=? WHERE id=?
          """, [.text(state.rawValue), .opt(reason), .opt(error), .opt(serverStatus), .real(Date().timeIntervalSince1970), .text(id)])
    }

    public func setError(_ id: String, _ error: String?) throws {
        try run("UPDATE recordings SET last_error=?, updated_at=? WHERE id=?", [.opt(error), .real(Date().timeIntervalSince1970), .text(id)])
    }

    public func setTrim(_ id: String, at seconds: Double) throws {
        try run("UPDATE recordings SET trim_at=? WHERE id=?", [.real(seconds), .text(id)])
    }

    /// Gives a recording whose server copy is gone (a stale upload the server reaped, or an
    /// upload session that expired) a new server id, and starts its upload again from the
    /// FLAC on disk. Its local audio is never touched. Returns the new id.
    @discardableResult
    public func reassignForReupload(_ id: String) throws -> String {
        let newID = UUID().uuidString.lowercased()
        try transaction {
            try run("""
              UPDATE recordings SET previous_server_ids = previous_server_ids || server_id || ' ', server_id=?,
                state = CASE WHEN state IN ('uploading','uploaded') THEN 'encoded' ELSE state END,
                server_status=NULL, last_error=NULL, updated_at=? WHERE id=?
              """, [.text(newID), .real(Date().timeIntervalSince1970), .text(id)])
            try run("UPDATE uploads SET upload_url=NULL, confirmed_offset=0, state='pending' WHERE recording_id=? AND state<>'deleted'", [.text(id)])
        }
        return newID
    }

    // MARK: Segments, anchors, route changes

    public struct SegmentRow: Sendable {
        public var id: Int64, track: String, seq: Int64, path: String, startSample: Int64, state: String
        public var framesDurable: Int64, framesFinal: Int64?, sha256: String?
    }

    public func segments(_ recordingID: String) throws -> [SegmentRow] {
        try query("SELECT id, track, seq, path, start_sample, state, frames_durable, frames_final, sha256 FROM segments WHERE recording_id=? ORDER BY track, seq",
                  [.text(recordingID)]).map {
            SegmentRow(id: $0[0].int!, track: $0[1].text!, seq: $0[2].int!, path: $0[3].text!, startSample: $0[4].int!,
                       state: $0[5].text!, framesDurable: $0[6].int!, framesFinal: $0[7].int, sha256: $0[8].text)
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

    /// Every local audio file a recording owns that is still on disk.
    public func localAudioFiles(_ id: String) throws -> [String] {
        let paths = try segments(id).map(\.path) + uploads(id).map(\.flacPath)
        return paths.filter { FileManager.default.fileExists(atPath: $0) }
    }

    /// Deletes a recording's audio (segments and FLAC) and marks it so in the journal.
    public func deleteLocalAudio(_ id: String) throws {
        for path in try localAudioFiles(id) { try FileManager.default.removeItem(atPath: path) }
        try transaction {
            try run("UPDATE segments SET state='deleted' WHERE recording_id=?", [.text(id)])
            try run("UPDATE uploads SET state='deleted' WHERE recording_id=?", [.text(id)])
        }
    }

    // MARK: Sync manifest

    public struct ManifestRow: Sendable, Equatable {
        public var recordingID: String
        public var relativePath: String
        public var lastSyncedSHA256: String?
        public var syncSeq: Int64
        public var tombstoned: Bool
        public var tombstonedLocalEdit: Bool
    }

    public func manifest(_ recordingID: String) throws -> ManifestRow? {
        try query("SELECT recording_id, relative_path, last_synced_sha256, sync_seq, tombstoned, tombstoned_local_edit FROM sync_manifest WHERE recording_id=?",
                  [.text(recordingID)]).first.map {
            ManifestRow(recordingID: $0[0].text!, relativePath: $0[1].text!, lastSyncedSHA256: $0[2].text, syncSeq: $0[3].int!,
                        tombstoned: $0[4].int == 1, tombstonedLocalEdit: $0[5].int == 1)
        }
    }

    public func upsertManifest(_ m: ManifestRow) throws {
        try run("""
          INSERT INTO sync_manifest(recording_id, relative_path, last_synced_sha256, sync_seq, tombstoned, tombstoned_local_edit, updated_at)
          VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(recording_id) DO UPDATE SET relative_path=excluded.relative_path, last_synced_sha256=excluded.last_synced_sha256,
            sync_seq=excluded.sync_seq, tombstoned=excluded.tombstoned, tombstoned_local_edit=excluded.tombstoned_local_edit, updated_at=excluded.updated_at
          """, [.text(m.recordingID), .text(m.relativePath), .opt(m.lastSyncedSHA256), .int(m.syncSeq),
                .int(m.tombstoned ? 1 : 0), .int(m.tombstonedLocalEdit ? 1 : 0), .real(Date().timeIntervalSince1970)])
    }

    // MARK: Library cache (what sync last said about each recording)

    public struct LibraryRow: Sendable, Equatable, Identifiable {
        public var id: String
        public var syncSeq: Int64
        public var status: String?
        public var title: String?
        public var recordedAt: String?
        public var durationMs: Int64?
        public var deleted: Bool
    }

    public func upsertLibrary(_ r: LibraryRow) throws {
        try run("""
          INSERT INTO library(recording_id, sync_seq, status, title, recorded_at, duration_ms, deleted) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(recording_id) DO UPDATE SET sync_seq=excluded.sync_seq, status=excluded.status, title=excluded.title,
            recorded_at=COALESCE(excluded.recorded_at, recorded_at), duration_ms=excluded.duration_ms, deleted=excluded.deleted
          """, [.text(r.id), .int(r.syncSeq), .opt(r.status), .opt(r.title), .opt(r.recordedAt),
                r.durationMs.map { .int($0) } ?? .null, .int(r.deleted ? 1 : 0)])
    }

    public func library(includeDeleted: Bool = false, limit: Int = 500) throws -> [LibraryRow] {
        try query("SELECT recording_id, sync_seq, status, title, recorded_at, duration_ms, deleted FROM library \(includeDeleted ? "" : "WHERE deleted=0") ORDER BY recorded_at DESC LIMIT ?",
                  [.int(Int64(limit))]).map {
            LibraryRow(id: $0[0].text!, syncSeq: $0[1].int!, status: $0[2].text, title: $0[3].text, recordedAt: $0[4].text,
                       durationMs: $0[5].int, deleted: $0[6].int == 1)
        }
    }
}
