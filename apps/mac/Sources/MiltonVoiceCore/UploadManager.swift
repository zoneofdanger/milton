import Foundation

/// Moves each journaled recording from sealed audio to an accepted upload:
/// sealed -> (trim, FLAC encode) encoded -> (POST /v1/recordings) uploading ->
/// (resumable PUTs) uploaded -> (POST …/finalize) finalized.
///
/// Local audio is deleted only when finalize answers 200, for this recording's id, with a
/// status that means the server holds the audio (`FinalizeResponse.accepted`). Everything
/// else keeps it. A transient failure (network, 5xx, 429) waits with exponential backoff; a
/// refusal retrying cannot fix (another 4xx, `failed`, a verification error) is held as
/// `needs_attention` for the person. Every step is journaled first, so a crash, sleep or
/// relaunch resumes where it stopped. Only recordings of the signed-in account upload.
public actor UploadManager {
    /// 8 MiB: a multiple of Cloud Storage's 256 KiB chunk unit.
    public static let chunkSize = 8 * 1024 * 1024

    public enum Outcome: Equatable, Sendable {
        case finalizedAndDeleted(status: String)
        case preserved(String)
    }

    private let journal: RecoveryJournal
    private let api: VoiceAPIClient
    private let storage: HTTPTransport
    private let allowLoopbackUploads: Bool
    public var chunkSize = UploadManager.chunkSize
    public var maxNetworkRetries = 5
    /// 308 answers in a row that move the offset no further before the upload stops.
    public var maxStalledResponses = 3
    private let pause: @Sendable (Int) async -> Void
    private let now: @Sendable () -> Double
    private var inFlight: Set<String> = []
    public private(set) var resumes = 0

    /// `storage` sends the Cloud Storage PUTs (no Authorization: the session URL is the
    /// capability); `pause` waits between retries (tests pass a no-op).
    /// `allowLoopbackUploads` lets a local mock's `http://127.0.0.1` session URLs through;
    /// the app never sets it.
    public init(journal: RecoveryJournal, api: VoiceAPIClient, storage: HTTPTransport, allowLoopbackUploads: Bool = false,
                pause: @escaping @Sendable (Int) async -> Void = { n in try? await Task.sleep(nanoseconds: UInt64(min(n, 6)) * 500_000_000) },
                now: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 }) {
        self.journal = journal
        self.api = api
        self.storage = storage
        self.allowLoopbackUploads = allowLoopbackUploads
        self.pause = pause
        self.now = now
    }

    public func setChunkSize(_ n: Int) { chunkSize = n }

    struct SessionGone: Error {}
    struct FLACChanged: Error {}

    /// A Cloud Storage answer the upload cannot go on from.
    struct StorageStatus: Error, CustomStringConvertible {
        var status: Int
        var what: String
        var description: String { "http: \(what) \(status)" }
    }

    /// Every recording of `accountKey` that still owes an upload and is not backing off,
    /// oldest first. Recordings made while signed out are claimed by this account first;
    /// another account's recordings are never touched. Paused and held ones wait for Retry.
    @discardableResult
    public func processPending(accountKey: String) async -> [String: Outcome] {
        guard await api.isActiveAccount(accountKey) else { return [:] }
        try? journal.claimUnowned(accountKey: accountKey)
        var out: [String: Outcome] = [:]
        let pending = (try? journal.recordings(in: RecordingState.pendingUpload, accountKey: accountKey, dueBy: now())) ?? []
        for r in pending {
            guard await api.isActiveAccount(accountKey) else { break }
            out[r.id] = await process(r.id, expectedAccountKey: accountKey)
        }
        return out
    }

    /// The person's Retry on a recording held for them (paused over quota, needing
    /// attention, damaged, or deleted on the server), if it belongs to `accountKey`.
    public func retry(_ id: String, accountKey: String) async -> Outcome {
        guard await api.isActiveAccount(accountKey) else { return .preserved("account changed") }
        guard let rec = try? journal.recording(id) else { return .preserved("unknown recording") }
        guard rec.accountKey == nil || rec.accountKey == accountKey else { return .preserved("belongs to another account") }
        do {
            if rec.accountKey == nil { try journal.claimUnowned(accountKey: accountKey) }
            switch rec.state {
            case .quotaPaused:
                do { return try await finalize(rec, accountKey: accountKey) } catch VoiceError.accountChanged {
                    return .preserved("account changed")
                } catch {
                    try? journal.setError(id, Self.describe(error))
                    return .preserved(Self.describe(error))
                }
            case .needsAttention: try journal.resumeFromAttention(id)
            case .deletedOnServer: try journal.reassignForReupload(id)
            case .damaged: _ = try CrashRecovery.recover(journal, id, acceptDamage: true)
            default: try journal.clearBackoff(id)
            }
        } catch { return .preserved(Self.describe(error)) }
        return await process(id, expectedAccountKey: accountKey)
    }

    /// Drives one recording as far as it can go now, pinned to its owning account throughout
    /// so an account switch mid-upload never sends one person's audio to another's account.
    public func process(_ id: String, expectedAccountKey: String? = nil) async -> Outcome {
        guard !inFlight.contains(id) else { return .preserved("already uploading") }
        inFlight.insert(id)
        defer { inFlight.remove(id) }
        var reassigned = false
        var reencoded = false
        for _ in 0..<10 {
            guard let rec = try? journal.recording(id) else { return .preserved("unknown recording") }
            let owner = expectedAccountKey ?? rec.accountKey
            if let expectedAccountKey, let recOwner = rec.accountKey, recOwner != expectedAccountKey {
                return .preserved("belongs to another account")
            }
            do {
                if let owner, !(await api.isActiveAccount(owner)) { throw VoiceError.accountChanged }
                switch rec.state {
                case .sealed:
                    try Packager.encode(journal, id)
                case .encoded:
                    try await register(rec, accountKey: owner)
                case .uploading:
                    for row in try journal.uploads(id) where row.state != "uploaded" {
                        try await upload(rec, row, accountKey: owner)
                    }
                    try journal.setState(id, .uploaded)
                case .uploaded:
                    return try await finalize(rec, accountKey: owner)
                case .quotaPaused:
                    return .preserved("quota_paused")
                case .finalized:
                    return .finalizedAndDeleted(status: rec.serverStatus ?? "")
                case .recording, .discarded, .damaged, .needsAttention, .deletedOnServer:
                    return .preserved(rec.state.rawValue)
                }
            } catch VoiceError.accountChanged {
                return .preserved("account changed")
            } catch is SessionGone {
                // The upload session expired or the server reaped an upload never finalized:
                // start over under a new recording id from the FLAC on disk, keeping the audio.
                // At most once per pass, backing off if it fails again so a broken server never loops.
                guard (try? journal.reassignForReupload(id, resetBackoff: false)) != nil else { return .preserved("reassign failed") }
                if reassigned {
                    try? journal.backOff(id, error: "upload session expired", now: now())
                    return .preserved("reupload")
                }
                reassigned = true
            } catch is FLACChanged {
                // The FLAC is not what was encoded. With intact segments, encode it again;
                // otherwise hold it for the person rather than retry forever.
                let why = "verification: local FLAC changed since encode"
                if !reencoded, Self.segmentsIntact(journal, id) {
                    guard (try? journal.resetForReencode(id)) != nil else { return .preserved(why) }
                    reencoded = true
                    continue
                }
                try? journal.holdForAttention(id, error: why)
                return .preserved(why)
            } catch let e as VoiceAPIError where e.status == 409 && e.code == "recording_exists" {
                // The id is taken with other tracks (a re-encode changed them): a new id.
                guard (try? journal.reassignForReupload(id, resetBackoff: false)) != nil else { return .preserved("reassign failed") }
                if reassigned {
                    try? journal.backOff(id, error: "recording_exists", now: now())
                    return .preserved("reupload")
                }
                reassigned = true
            } catch {
                let why = Self.describe(error)
                if Self.isPermanent(error) { try? journal.holdForAttention(id, error: why) } else { try? journal.backOff(id, error: why, now: now()) }
                return .preserved(why)
            }
        }
        return .preserved("too many steps")
    }

    static func describe(_ e: Error) -> String {
        switch e {
        case let e as VoiceAPIError: e.track.map { "\(e.code) (\($0))" } ?? e.code
        case let e as URLError: "network \(e.code.rawValue)"
        default: String(describing: e)
        }
    }

    /// Refusals retrying cannot fix: a 4xx other than auth, timeout, conflict and rate
    /// limits, and every failed local verification.
    static func isPermanent(_ e: Error) -> Bool {
        switch e {
        case let e as VoiceAPIError: (400..<500).contains(e.status) && ![401, 408, 409, 425, 429].contains(e.status)
        case let e as StorageStatus: (400..<500).contains(e.status) && ![401, 408, 429].contains(e.status)
        case VoiceError.verification: true
        default: false
        }
    }

    /// Every sealed or recovered segment is on disk with the SHA-256 the journal holds.
    static func segmentsIntact(_ journal: RecoveryJournal, _ id: String) -> Bool {
        guard let segs = try? journal.segments(id).filter({ $0.state == "sealed" || $0.state == "recovered" }), !segs.isEmpty else { return false }
        return segs.allSatisfy { s in
            FileManager.default.fileExists(atPath: s.path) && (try? FileDigest.sha256Hex(URL(fileURLWithPath: s.path))) == s.sha256
        }
    }

    // MARK: Steps

    private func register(_ rec: RecoveryJournal.Recording, accountKey: String?) async throws {
        let rows = try journal.uploads(rec.id).filter { $0.state != "deleted" }
        guard !rows.isEmpty else { throw VoiceError.verification("nothing to upload") }
        let mode = try journal.recording(rec.id)?.captureMode ?? rec.captureMode
        let anchors = try journal.anchors(rec.id, track: "mic")
        let timeAnchors = TimeAnchor.from(anchors: anchors, startHostSeconds: rec.startHostSeconds,
                                          startWall: ISO8601.date(rec.recordedAt) ?? Date())
        let keep = TimeAnchor.mustKeep(anchors, discontinuities: try journal.discontinuities(rec.id, track: "mic"))
        let request = try CreateRecordingRequest(
            recordingId: rec.serverID, captureMode: mode.rawValue, recordedAt: rec.recordedAt, title: rec.title,
            space: rec.space, audioRetention: rec.audioRetention?.rawValue,
            tracks: rows.map { TrackDeclaration(role: $0.track, bytes: $0.flacBytes, crc32c: $0.crc32c) })
            .fitted(timeAnchors: timeAnchors, keep: keep)
        let response = try await api.createRecording(request, accountKey: accountKey)
        try journal.transaction {
            for row in rows {
                guard let s = response.uploadSessions.first(where: { $0.role == row.track }), s.bytes == row.flacBytes,
                      let url = URL(string: s.uploadUrl), VoiceEndpoints.isAllowedUploadURL(url, allowLoopback: allowLoopbackUploads)
                else { throw VoiceError.verification("upload session for \(row.track) missing, mismatched or not Cloud Storage") }
                try journal.run("UPDATE uploads SET upload_url=?, confirmed_offset=0, state='in_progress' WHERE recording_id=? AND track=?",
                                [.text(s.uploadUrl), .text(rec.id), .text(row.track)])
            }
            try journal.setState(rec.id, .uploading)
        }
    }

    private func readRange(_ path: String, _ range: Range<Int64>) throws -> Data {
        let fh = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
        defer { try? fh.close() }
        try fh.seek(toOffset: UInt64(range.lowerBound))
        return try fh.read(upToCount: Int(range.count)) ?? Data()
    }

    private static func rangeEnd(_ h: HTTPURLResponse) -> Int64? {
        guard let r = h.value(forHTTPHeaderField: "Range"), let dash = r.lastIndex(of: "-") else { return nil }
        return Int64(r[r.index(after: dash)...])
    }

    private func setOffset(_ id: String, _ track: String, _ offset: Int64) throws {
        try journal.run("UPDATE uploads SET confirmed_offset=? WHERE recording_id=? AND track=?", [.int(offset), .text(id), .text(track)])
    }

    /// The session URL, checked again before every request: a journaled URL is trusted no
    /// more than the voice API's answer was.
    private func pinned(_ s: String?) throws -> URL {
        guard let s, let url = URL(string: s) else { throw SessionGone() }
        guard VoiceEndpoints.isAllowedUploadURL(url, allowLoopback: allowLoopbackUploads) else {
            throw VoiceError.verification("upload session URL is not Cloud Storage")
        }
        return url
    }

    /// `PUT <session>` with `Content-Range: bytes */N`: the next offset, or nil when complete.
    private func probe(_ session: String?, total: Int64) async throws -> Int64? {
        var req = URLRequest(url: try pinned(session))
        req.httpMethod = "PUT"
        req.setValue("bytes */\(total)", forHTTPHeaderField: "Content-Range")
        req.httpBody = Data()
        let (_, h) = try await storage.send(req)
        switch h.statusCode {
        case 200, 201: return nil
        case 308: return (Self.rangeEnd(h) ?? -1) + 1
        case 404, 410, 499: throw SessionGone()
        default: throw StorageStatus(status: h.statusCode, what: "upload status")
        }
    }

    private func upload(_ rec: RecoveryJournal.Recording, _ row: RecoveryJournal.UploadRow, accountKey: String?) async throws {
        _ = try pinned(row.uploadURL)
        // The file must be the one encoded: same size and SHA-256.
        guard FileManager.default.fileExists(atPath: row.flacPath) else { throw FLACChanged() }
        let d = try FileDigest.fileDigests(URL(fileURLWithPath: row.flacPath))
        guard d.bytes == row.flacBytes, d.sha256 == row.sha256 else { throw FLACChanged() }
        let total = row.flacBytes
        var offset = row.confirmedOffset
        if offset > 0 {
            if let accountKey, !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
            guard let next = try await probe(row.uploadURL, total: total) else { return try finish(rec.id, row.track, total) }
            offset = next
            try setOffset(rec.id, row.track, offset)
        }
        var failures = 0
        var stalls = 0
        while offset < total {
            if let accountKey, !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
            let end = min(offset + Int64(chunkSize), total)
            let isFinal = end == total
            var req = URLRequest(url: try pinned(row.uploadURL))
            req.httpMethod = "PUT"
            req.setValue("bytes \(offset)-\(end - 1)/\(isFinal ? String(total) : "*")", forHTTPHeaderField: "Content-Range")
            if isFinal { req.setValue("crc32c=\(row.crc32c)", forHTTPHeaderField: "x-goog-hash") }
            req.httpBody = try readRange(row.flacPath, offset..<end)
            do {
                let (body, h) = try await storage.send(req)
                switch h.statusCode {
                case 308:
                    let next = (Self.rangeEnd(h) ?? -1) + 1
                    if next <= offset {
                        stalls += 1
                        guard stalls <= maxStalledResponses else { throw VoiceError.http("upload made no progress") }
                    } else { stalls = 0 }
                    offset = next
                case 200, 201:
                    // Cloud Storage answers the object: its size and CRC32C must be ours.
                    if let o = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
                        if let c = o["crc32c"] as? String, c != row.crc32c { throw VoiceError.verification("crc32c mismatch") }
                        if let sz = o["size"] as? String, sz != String(total) { throw VoiceError.verification("size mismatch") }
                    }
                    offset = total
                case 404, 410, 499:
                    throw SessionGone()
                default:
                    throw StorageStatus(status: h.statusCode, what: "chunk PUT")
                }
                try setOffset(rec.id, row.track, offset)
            } catch let e as URLError {
                failures += 1
                guard failures <= maxNetworkRetries else { throw e }
                resumes += 1
                await pause(failures)
                if let accountKey, !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
                guard let next = try await probe(row.uploadURL, total: total) else { offset = total; break }
                offset = next
                try setOffset(rec.id, row.track, offset)
            }
        }
        try finish(rec.id, row.track, total)
    }

    private func finish(_ id: String, _ track: String, _ total: Int64) throws {
        try journal.run("UPDATE uploads SET state='uploaded', confirmed_offset=? WHERE recording_id=? AND track=?", [.int(total), .text(id), .text(track)])
    }

    private func finalize(_ rec: RecoveryJournal.Recording, accountKey: String?) async throws -> Outcome {
        if let accountKey, !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
        // Asked before: a missing server copy may have been accepted and deleted since.
        let askedBefore = rec.finalizeAttempted
        try journal.markFinalizeAttempted(rec.id)
        let response: FinalizeResponse
        do {
            response = try await api.finalize(rec.serverID, accountKey: accountKey)
        } catch VoiceError.accountChanged {
            if !askedBefore { _ = try? journal.run("UPDATE recordings SET finalize_attempted=0 WHERE id=?", [.text(rec.id)]) }
            throw VoiceError.accountChanged
        } catch let e as VoiceError {
            if case .auth = e, !askedBefore { _ = try? journal.run("UPDATE recordings SET finalize_attempted=0 WHERE id=?", [.text(rec.id)]) }
            throw e
        } catch let e as VoiceAPIError {
            switch (e.status, e.code) {
            case (409, "upload_incomplete"):
                // Probe again next time: the session knows what it holds.
                try journal.setState(rec.id, .uploading, error: e.code)
                try journal.run("UPDATE uploads SET state='in_progress' WHERE recording_id=? AND state='uploaded'", [.text(rec.id)])
                try journal.backOff(rec.id, error: e.code, now: now())
                return .preserved(Self.describe(e))
            case (404, _) where askedBefore:
                // Never re-uploaded on its own: the person may have deleted it elsewhere.
                try journal.setState(rec.id, .deletedOnServer, error: "deleted on the server")
                return .preserved(RecordingState.deletedOnServer.rawValue)
            case (404, _):
                // A stale upload the server reaped before finalize ever reached it.
                throw SessionGone()
            default:
                throw e
            }
        }
        guard response.recordingId == rec.serverID else {
            try journal.holdForAttention(rec.id, error: "finalize answered for another recording")
            return .preserved("finalize answered for another recording")
        }
        if response.audioAccepted {
            try journal.deleteLocalAudio(rec.id)
            try journal.setState(rec.id, .finalized, serverStatus: response.status)
            try journal.clearBackoff(rec.id)
            return .finalizedAndDeleted(status: response.status)
        }
        if response.status == "quota_paused" {
            try journal.setState(rec.id, .quotaPaused, serverStatus: response.status)
            return .preserved("quota_paused")
        }
        try journal.holdForAttention(rec.id, error: "finalize status \(response.status)")
        return .preserved("finalize status \(response.status)")
    }
}
