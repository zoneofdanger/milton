import Foundation

/// Moves each journaled recording from sealed audio to an accepted upload:
/// sealed -> (trim, FLAC encode) encoded -> (POST /v1/recordings) uploading ->
/// (resumable PUTs) uploaded -> (POST …/finalize) finalized.
///
/// Local audio is deleted only when finalize answers 200 with a status that means the server
/// holds the audio (`transcribing`, `transcript_ready`, `summarizing`, `ready`). A 5xx, a
/// network error, a 4xx refusal (`invalid_flac`, a CRC mismatch) and `200 quota_paused` all
/// keep it. Every step is journaled first, so a crash, sleep or relaunch resumes where it
/// stopped.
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
    public var chunkSize = UploadManager.chunkSize
    public var maxNetworkRetries = 5
    private let pause: @Sendable (Int) async -> Void
    private var inFlight: Set<String> = []
    public private(set) var resumes = 0

    /// `storage` sends the Cloud Storage PUTs (no Authorization: the session URL is the
    /// capability); `pause` waits between retries (tests pass a no-op).
    public init(journal: RecoveryJournal, api: VoiceAPIClient, storage: HTTPTransport,
                pause: @escaping @Sendable (Int) async -> Void = { n in try? await Task.sleep(nanoseconds: UInt64(min(n, 6)) * 500_000_000) }) {
        self.journal = journal
        self.api = api
        self.storage = storage
        self.pause = pause
    }

    public func setChunkSize(_ n: Int) { chunkSize = n }

    struct SessionGone: Error {}

    /// Every recording that still owes an upload, oldest first. Paused ones wait for Retry.
    @discardableResult
    public func processPending() async -> [String: Outcome] {
        var out: [String: Outcome] = [:]
        let pending = (try? journal.recordings(in: [.sealed, .encoded, .uploading, .uploaded])) ?? []
        for r in pending { out[r.id] = await process(r.id) }
        return out
    }

    /// Drives one recording as far as it can go now.
    public func process(_ id: String) async -> Outcome {
        guard !inFlight.contains(id) else { return .preserved("already uploading") }
        inFlight.insert(id)
        defer { inFlight.remove(id) }
        var reassigned = false
        for _ in 0..<8 {
            guard let rec = try? journal.recording(id) else { return .preserved("unknown recording") }
            do {
                switch rec.state {
                case .sealed:
                    try Packager.encode(journal, id)
                case .encoded:
                    try await register(rec)
                case .uploading:
                    for row in try journal.uploads(id) where row.state != "uploaded" { try await upload(rec, row) }
                    try journal.setState(id, .uploaded)
                case .uploaded:
                    return try await finalize(rec)
                case .quotaPaused:
                    return .preserved("quota_paused")
                case .finalized:
                    return .finalizedAndDeleted(status: rec.serverStatus ?? "")
                case .recording, .discarded:
                    return .preserved(rec.state.rawValue)
                }
            } catch is SessionGone {
                // The upload session expired or the server reaped the stale upload: start over
                // under a new recording id from the FLAC on disk, keeping the audio.
                // At most once per pass, so a server that keeps refusing never loops.
                guard (try? journal.reassignForReupload(id)) != nil else { return .preserved("reassign failed") }
                if reassigned { return .preserved("reupload") }
                reassigned = true
            } catch let e as VoiceAPIError where e.status == 409 && e.code == "recording_exists" {
                // The id is taken with other tracks (a re-encode changed them): a new id.
                guard (try? journal.reassignForReupload(id)) != nil else { return .preserved("reassign failed") }
                if reassigned { return .preserved("reupload") }
                reassigned = true
            } catch {
                try? journal.setError(id, Self.describe(error))
                return .preserved(Self.describe(error))
            }
        }
        return .preserved("too many steps")
    }

    /// Asks finalize again for a recording paused over quota (the menu's Retry).
    public func retryQuotaPaused(_ id: String) async -> Outcome {
        guard let rec = try? journal.recording(id), rec.state == .quotaPaused else { return .preserved("not paused") }
        do { return try await finalize(rec) } catch {
            try? journal.setError(id, Self.describe(error))
            return .preserved(Self.describe(error))
        }
    }

    static func describe(_ e: Error) -> String {
        switch e {
        case let e as VoiceAPIError: e.track.map { "\(e.code) (\($0))" } ?? e.code
        case let e as URLError: "network \(e.code.rawValue)"
        default: String(describing: e)
        }
    }

    // MARK: Steps

    private func register(_ rec: RecoveryJournal.Recording) async throws {
        let rows = try journal.uploads(rec.id).filter { $0.state != "deleted" }
        guard !rows.isEmpty else { throw VoiceError.verification("nothing to upload") }
        let mode = try journal.recording(rec.id)?.captureMode ?? rec.captureMode
        let anchors = try journal.anchors(rec.id, track: "mic")
        let timeAnchors = TimeAnchor.from(anchors: anchors, startHostSeconds: rec.startHostSeconds,
                                          startWall: ISO8601.date(rec.recordedAt) ?? Date())
        let request = CreateRecordingRequest(
            recordingId: rec.serverID, captureMode: mode.rawValue, recordedAt: rec.recordedAt, title: rec.title,
            space: rec.space, audioRetention: rec.audioRetention?.rawValue, timeAnchors: timeAnchors.isEmpty ? nil : timeAnchors,
            tracks: rows.map { TrackDeclaration(role: $0.track, bytes: $0.flacBytes, crc32c: $0.crc32c) })
        let response = try await api.createRecording(request)
        try journal.transaction {
            for row in rows {
                guard let s = response.uploadSessions.first(where: { $0.role == row.track }), s.bytes == row.flacBytes,
                      URL(string: s.uploadUrl)?.scheme == "https"
                else { throw VoiceError.verification("upload session for \(row.track) missing or mismatched") }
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

    /// `PUT <session>` with `Content-Range: bytes */N`: the next offset, or nil when complete.
    private func probe(_ url: URL, total: Int64) async throws -> Int64? {
        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.setValue("bytes */\(total)", forHTTPHeaderField: "Content-Range")
        req.httpBody = Data()
        let (_, h) = try await storage.send(req)
        switch h.statusCode {
        case 200, 201: return nil
        case 308: return (Self.rangeEnd(h) ?? -1) + 1
        case 404, 410: throw SessionGone()
        default: throw VoiceError.http("upload status \(h.statusCode)")
        }
    }

    private func upload(_ rec: RecoveryJournal.Recording, _ row: RecoveryJournal.UploadRow) async throws {
        guard let s = row.uploadURL, let url = URL(string: s) else { throw SessionGone() }
        // The file must be the one encoded: same size and SHA-256.
        let d = try FileDigest.fileDigests(URL(fileURLWithPath: row.flacPath))
        guard d.bytes == row.flacBytes, d.sha256 == row.sha256 else { throw VoiceError.verification("local FLAC changed since encode") }
        let total = row.flacBytes
        var offset = row.confirmedOffset
        if offset > 0 {
            guard let next = try await probe(url, total: total) else { return try finish(rec.id, row.track, total) }
            offset = next
            try setOffset(rec.id, row.track, offset)
        }
        var failures = 0
        while offset < total {
            let end = min(offset + Int64(chunkSize), total)
            let isFinal = end == total
            var req = URLRequest(url: url)
            req.httpMethod = "PUT"
            req.setValue("bytes \(offset)-\(end - 1)/\(isFinal ? String(total) : "*")", forHTTPHeaderField: "Content-Range")
            if isFinal { req.setValue("crc32c=\(row.crc32c)", forHTTPHeaderField: "x-goog-hash") }
            req.httpBody = try readRange(row.flacPath, offset..<end)
            do {
                let (body, h) = try await storage.send(req)
                switch h.statusCode {
                case 308:
                    offset = (Self.rangeEnd(h) ?? -1) + 1
                case 200, 201:
                    // Cloud Storage answers the object: its size and CRC32C must be ours.
                    if let o = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
                        if let c = o["crc32c"] as? String, c != row.crc32c { throw VoiceError.verification("crc32c mismatch") }
                        if let sz = o["size"] as? String, sz != String(total) { throw VoiceError.verification("size mismatch") }
                    }
                    offset = total
                case 404, 410:
                    throw SessionGone()
                default:
                    throw VoiceError.http("chunk PUT \(h.statusCode)")
                }
                try setOffset(rec.id, row.track, offset)
            } catch let e as URLError {
                failures += 1
                guard failures <= maxNetworkRetries else { throw e }
                resumes += 1
                await pause(failures)
                guard let next = try await probe(url, total: total) else { offset = total; break }
                offset = next
                try setOffset(rec.id, row.track, offset)
            }
        }
        try finish(rec.id, row.track, total)
    }

    private func finish(_ id: String, _ track: String, _ total: Int64) throws {
        try journal.run("UPDATE uploads SET state='uploaded', confirmed_offset=? WHERE recording_id=? AND track=?", [.int(total), .text(id), .text(track)])
    }

    private func finalize(_ rec: RecoveryJournal.Recording) async throws -> Outcome {
        let response: FinalizeResponse
        do {
            response = try await api.finalize(rec.serverID)
        } catch let e as VoiceAPIError {
            switch (e.status, e.code) {
            case (409, "upload_incomplete"):
                // Probe again next time: the session knows what it holds.
                try journal.setState(rec.id, .uploading, error: e.code)
                try journal.run("UPDATE uploads SET state='in_progress' WHERE recording_id=? AND state='uploaded'", [.text(rec.id)])
            case (404, "not_found"):
                // Gone on the server (a reaped stale upload): upload again under a new id.
                throw SessionGone()
            default:
                try journal.setError(rec.id, Self.describe(e))
            }
            return .preserved(Self.describe(e))
        }
        if response.audioAccepted {
            try journal.deleteLocalAudio(rec.id)
            try journal.setState(rec.id, .finalized, serverStatus: response.status)
            return .finalizedAndDeleted(status: response.status)
        }
        if response.status == "quota_paused" {
            try journal.setState(rec.id, .quotaPaused, serverStatus: response.status)
            return .preserved("quota_paused")
        }
        try journal.setError(rec.id, "finalize status \(response.status)")
        return .preserved("finalize status \(response.status)")
    }
}
