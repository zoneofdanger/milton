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
///
/// The actor runs on a serial queue of its own, so its journal calls never hold one of Swift's
/// shared threads; packaging, crash recovery and file digests run on `FileWork`, so the actor
/// stays free while they do, and a Discard cancels them between pieces.
public actor UploadManager {
    /// 8 MiB: a multiple of Cloud Storage's 256 KiB chunk unit.
    public static let chunkSize = 8 * 1024 * 1024

    public enum Outcome: Equatable, Sendable {
        case finalizedAndDeleted(status: String)
        /// Milton accepted it (`finalized`), but some of this Mac's copy could not be removed
        /// yet (why): every pass tries again (`finishPendingDiscards`).
        case finalizedKeepingLocal(status: String, why: String)
        case preserved(String)
    }

    private let journal: RecoveryJournal
    private let queue: DispatchSerialQueue
    public nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    private let api: VoiceAPIClient
    private let storage: HTTPTransport
    private let allowLoopbackUploads: Bool
    public var chunkSize = UploadManager.chunkSize
    public var maxNetworkRetries = 5
    /// 308 answers in a row that move the offset no further before the upload stops.
    public var maxStalledResponses = 3
    private let pause: @Sendable (Int) async -> Void
    private let now: @Sendable () -> Double
    /// The one drive of each recording in flight. Discard cancels it and waits for it, so
    /// nothing a finishing upload does can follow the person's Discard.
    private var running: [String: Task<Outcome, Never>] = [:]
    public private(set) var resumes = 0

    /// `storage` sends the Cloud Storage PUTs (no Authorization: the session URL is the
    /// capability); `pause` waits between retries (tests pass a no-op).
    /// `allowLoopbackUploads` lets a local mock's `http://127.0.0.1` session URLs through;
    /// the app never sets it.
    public init(journal: RecoveryJournal, api: VoiceAPIClient, storage: HTTPTransport, allowLoopbackUploads: Bool = false,
                pause: @escaping @Sendable (Int) async -> Void = { n in try? await Task.sleep(nanoseconds: UInt64(min(n, 6)) * 500_000_000) },
                now: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 },
                queue: DispatchSerialQueue = DispatchSerialQueue(label: "com.meetmilton.voice.uploads")) {
        self.journal = journal
        self.queue = queue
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
    /// oldest first. Recordings made while signed out wait until the person adds them to an
    /// account, and another account's are never touched. Paused and held ones wait for Retry.
    /// Throws if the journal cannot list them, so nothing reads as up to date that was never
    /// looked at.
    @discardableResult
    public func processPending(accountKey: String) async throws -> [String: Outcome] {
        guard await api.isActiveAccount(accountKey) else { return [:] }
        var out: [String: Outcome] = [:]
        let pending = try journal.recordings(in: RecordingState.pendingUpload, accountKey: accountKey, dueBy: now())
        for r in pending {
            guard await api.isActiveAccount(accountKey) else { break }
            out[r.id] = await process(r.id, expectedAccountKey: accountKey, ask: .upload)
        }
        return out
    }

    /// The person's Retry on a recording held for them (paused over quota, needing
    /// attention, damaged, or deleted on the server), if it belongs to `accountKey`.
    public func retry(_ id: String, accountKey: String) async -> Outcome {
        guard await api.isActiveAccount(accountKey) else { return .preserved("account changed") }
        // A journal that cannot be read is said as such, never as a recording that is gone.
        let found: RecoveryJournal.Recording?
        do { found = try journal.recording(id) } catch { return .preserved(Self.describe(error)) }
        guard let rec = found else { return .preserved("unknown recording") }
        guard rec.accountKey != nil else { return .preserved("recorded while signed out") }
        guard rec.accountKey == accountKey else { return .preserved("belongs to another account") }
        guard running[id] == nil else { return .preserved("already uploading") }
        do {
            switch rec.state {
            case .quotaPaused: return await process(id, expectedAccountKey: accountKey, ask: .finalizePaused)
            case .needsAttention where rec.serverStatus == "failed" && rec.lastError == Self.retryLimitReason:
                // Milton will never transcribe its copy: Upload again sends this Mac's as a new recording.
                try journal.reassignForReupload(id, expecting: rec.serverID, reason: .uploadAgain)
            case .needsAttention where rec.serverStatus == "failed" && rec.finalizeAttempted:
                // Milton holds it as failed: finalize would only answer `failed` again.
                return await process(id, expectedAccountKey: accountKey, ask: .retryOnServer)
            case .needsAttention: try journal.resumeFromAttention(id)
            case .deletedOnServer: try journal.reassignForReupload(id, expecting: rec.serverID, reason: .uploadAgain)
            case .damaged:
                let journal = journal
                _ = try await FileWork.run { cancel in try CrashRecovery.recover(journal, id, acceptDamage: true, cancel: cancel) }
            default: try journal.clearBackoff(id)
            }
        } catch is CancellationError {
            return .preserved("cancelled")
        } catch { return .preserved(Self.describe(error)) }
        return await process(id, expectedAccountKey: accountKey, ask: .upload)
    }

    /// The person's Discard, or Delete everywhere: an upload of the recording in flight is
    /// cancelled and waited for, then the recording is marked discarded and its local files
    /// deleted (`RecoveryJournal.discard`). A recording Milton accepted whose local audio is
    /// not all removed yet has the rest removed (`finishAcceptedCleanup`). Returns false when
    /// there was nothing to discard.
    @discardableResult
    public func discard(_ id: String, reason: String?) async throws -> Bool {
        await stopDrive(id)
        if try journal.finishAcceptedCleanup(id) { return true }
        return try journal.discard(id, reason: reason)
    }

    /// Cancels the drive of `id` in flight and waits for it, and for any started while this
    /// waited (a Retry let in by the wait): on return none is running, and none can start
    /// before the caller's next suspension.
    private func stopDrive(_ id: String) async {
        while let task = running[id] {
            task.cancel()
            _ = await task.value
            if running[id] == task { running[id] = nil } // finished: its own clean-up may not have run yet
        }
    }

    /// What Delete everywhere's local half came to (`discardForDeletion`).
    public struct DeletionStart: Sendable {
        /// The recording as read when its deletion was noted: its `serverID` is the one to
        /// delete on Milton.
        public var recording: RecoveryJournal.Recording
        /// This Mac's copy was discarded (false: there was none to discard).
        public var removed: Bool
        /// Why some of its files could not be removed yet; it stays `discarding`, retried.
        public var leftHere: String?
    }

    /// Delete everywhere's local half, for a recording this Mac holds, addressed by its local
    /// id: an upload of it in flight is cancelled and waited for; then, with no suspension in
    /// between (so no upload of it can start, and none can give it a new server id),
    /// `RecoveryJournal.beginDeletion` reads its server id as it is now, `note` journals the
    /// intent for that id, and it is marked `discarding`; then its files are deleted. A sync
    /// tombstone, which runs elsewhere, cannot reassign it either once it is `discarding`.
    /// Throws, with nothing deleted, if it is being written, the journal cannot be read or
    /// `note` refuses.
    public func discardForDeletion(_ id: String, note: @Sendable (RecoveryJournal.Recording) throws -> Void) async throws -> DeletionStart {
        await stopDrive(id)
        let begun = try journal.beginDeletion(id, reason: "deleted", note: note)
        var leftHere: String?
        var removed = false
        if begun.marked {
            do { try journal.finishDiscard(id); removed = true } catch { leftHere = LocalStore.describe(error) }
        } else if begun.recording.state == .finalized {
            // Milton accepted it and some of this Mac's copy is still being removed: removed now.
            do { removed = try journal.finishAcceptedCleanup(id) } catch { leftHere = LocalStore.describe(error) }
        }
        return DeletionStart(recording: begun.recording, removed: removed, leftHere: leftHere)
    }

    /// Tries again to delete the files of every recording whose discard could not finish
    /// (`discarding`), and of every one Milton accepted whose audio could not all be removed
    /// (`finalized` with audio left). Returns those that still could not be removed, with why;
    /// throws if the journal cannot list them.
    public func finishPendingDiscards() async throws -> [String: String] {
        var failed: [String: String] = [:]
        for r in try journal.recordings(in: [.discarding]) + journal.recordingsAwaitingAudioRemoval() {
            do { try await discard(r.id, reason: nil) } catch { failed[r.id] = error.localizedDescription }
        }
        return failed
    }

    /// What the person's Retry asks of a drive beyond the upload itself.
    enum Ask: Sendable {
        case upload
        /// Paused over quota: ask finalize again.
        case finalizePaused
        /// Finalize answered `failed`: ask Milton to transcribe its copy again
        /// (`POST /v1/recordings/:id/retry`).
        case retryOnServer
    }

    /// Drives one recording as far as it can go now, pinned to its owning account throughout
    /// so an account switch mid-upload never sends one person's audio to another's account.
    /// One drive per recording runs at a time. `accountKey`: the account it uploads to, as
    /// the upload pass and Retry pass it; a recording of another account, or made while
    /// signed out, is left as it is.
    public func process(_ id: String, accountKey expectedAccountKey: String) async -> Outcome {
        await process(id, expectedAccountKey: expectedAccountKey, ask: .upload)
    }

    private func process(_ id: String, expectedAccountKey: String, ask: Ask) async -> Outcome {
        guard running[id] == nil else { return .preserved("already uploading") }
        let task = Task { await self.drive(id, expectedAccountKey: expectedAccountKey, ask: ask) }
        running[id] = task
        let outcome = await task.value
        if running[id] == task { running[id] = nil } // a Discard may have cleared it and a new drive begun
        return outcome
    }

    private func drive(_ id: String, expectedAccountKey: String, ask: Ask) async -> Outcome {
        var ask = ask
        var reassigned = false
        var reencoded = false
        /// The FLACs this drive encoded, with the digests encoding proved: uploading them in the
        /// same drive reads no file twice. A later drive (or a relaunch) hashes them from disk.
        var encoded: [String: Packager.TrackResult] = [:]
        /// Whether this drive opened the upload sessions: only then is nothing on them yet.
        var opened = false
        let journal = journal
        for _ in 0..<10 {
            // Discard cancelled this drive: whatever it was doing, it stops here.
            if Task.isCancelled { return .preserved("cancelled") }
            let found: RecoveryJournal.Recording?
            do { found = try journal.recording(id) } catch { return .preserved(Self.describe(error)) }
            guard let rec = found else { return .preserved("unknown recording") }
            let owner = expectedAccountKey
            guard rec.accountKey == owner else {
                return .preserved(rec.accountKey == nil ? "recorded while signed out" : "belongs to another account")
            }
            do {
                if !(await api.isActiveAccount(owner)) { throw VoiceError.accountChanged }
                switch rec.state {
                case .sealed:
                    let results = try await FileWork.run { cancel in try Packager.encode(journal, id, cancel: cancel) }
                    encoded = Dictionary(results.map { ($0.track, $0) }, uniquingKeysWith: { $1 })
                case .encoded:
                    try await register(rec, accountKey: owner)
                    opened = true
                case .uploading:
                    for row in try journal.uploads(id) where row.state != "uploaded" {
                        try await upload(rec, row, accountKey: owner, encoded: encoded[row.track], resumed: !opened)
                        if Task.isCancelled { return .preserved("cancelled") }
                    }
                    try journal.setState(id, .uploaded, from: [.uploading])
                case .uploaded:
                    return try await finalize(rec, accountKey: owner)
                case .quotaPaused:
                    guard ask == .finalizePaused else { return .preserved("quota_paused") }
                    return try await finalize(rec, accountKey: owner)
                case .needsAttention where ask == .retryOnServer:
                    ask = .upload // once: then finalize confirms what Milton holds
                    if let held = try await retryOnServer(rec, accountKey: owner) { return held }
                case .finalized:
                    // Accepted before; any of its audio still here goes now.
                    do { try journal.finishAcceptedCleanup(id) } catch {
                        return .finalizedKeepingLocal(status: rec.serverStatus ?? "", why: error.localizedDescription)
                    }
                    return .finalizedAndDeleted(status: rec.serverStatus ?? "")
                case .recording, .discarded, .discarding, .damaged, .needsAttention, .deletedOnServer:
                    return .preserved(rec.state.rawValue)
                }
            } catch VoiceError.accountChanged {
                return .preserved("account changed")
            } catch VoiceError.stateChanged {
                // Discard, Delete or a sync moved it meanwhile: that change stands.
                return .preserved("changed meanwhile")
            } catch let e as VoiceError where e.isSignIn {
                // Signed out (refused or expired): the recording waits as it is, with no backoff,
                // for the next sign-in to that account.
                return .preserved(e.description)
            } catch is SessionGone {
                // The upload session expired or the server reaped an upload never finalized:
                // start over under a new recording id from the FLAC on disk, keeping the audio,
                // only while it is still uploading under the id this step used. One whose
                // finalize was asked before is held for the person instead (Milton may have had
                // it and the person deleted it there); one a sync, Discard or Delete moved
                // meanwhile stays as they left it. At most once per pass, backing off if it
                // fails again so a broken server never loops.
                do {
                    try journal.reassignForReupload(id, expecting: rec.serverID, reason: .sessionGone, resetBackoff: false)
                } catch VoiceError.stateChanged {
                    if (try? journal.holdUploadGone(id, expecting: rec.serverID, reason: Self.uploadGoneReason)) != nil {
                        return .preserved(RecordingState.deletedOnServer.rawValue)
                    }
                    return .preserved("changed meanwhile")
                } catch { return .preserved("reassign failed") }
                if reassigned {
                    try? journal.backOff(id, error: "upload session expired", now: now())
                    return .preserved("reupload")
                }
                reassigned = true
            } catch is FLACChanged {
                // The FLAC is not what was encoded. With intact segments, encode it again;
                // otherwise hold it for the person rather than retry forever.
                let why = "verification: local FLAC changed since encode"
                if !reencoded {
                    let intact: Bool
                    do { intact = try await FileWork.run { cancel in try Self.segmentsIntact(journal, id, cancel: cancel) } } catch {
                        // A Discard stopped the check, or the journal or a segment could not be
                        // read: not "changed", so nothing is held or encoded again; the
                        // recording stays as it is and is tried again after a wait.
                        if Task.isCancelled { return .preserved("cancelled") }
                        try? journal.backOff(id, error: Self.describe(error), now: now())
                        return .preserved(Self.describe(error))
                    }
                    if intact {
                        guard (try? journal.resetForReencode(id)) != nil else { return .preserved(why) }
                        reencoded = true
                        continue
                    }
                }
                try? journal.holdForAttention(id, error: why)
                return .preserved(why)
            } catch let e as VoiceAPIError where e.status == 409 && e.code == "recording_exists" {
                // The id is taken with other tracks (a re-encode changed them): a new id, only
                // while it is still waiting to register under the one refused.
                do {
                    try journal.reassignForReupload(id, expecting: rec.serverID, reason: .idTaken, resetBackoff: false)
                } catch VoiceError.stateChanged { return .preserved("changed meanwhile") } catch { return .preserved("reassign failed") }
                if reassigned {
                    try? journal.backOff(id, error: "recording_exists", now: now())
                    return .preserved("reupload")
                }
                reassigned = true
            } catch {
                if Task.isCancelled { return .preserved("cancelled") }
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
            && !VoiceAPIClient.refusesCredential(e)
        case let e as StorageStatus: (400..<500).contains(e.status) && ![401, 408, 429].contains(e.status)
        case VoiceError.verification: true
        default: false
        }
    }

    /// Every sealed or recovered segment is on disk with the SHA-256 the journal holds. A
    /// segment provably missing, or read and changed, is false; a cancelled check throws
    /// `CancellationError`, and a journal or a segment that cannot be read throws its error,
    /// so none of them is mistaken for changed audio.
    static func segmentsIntact(_ journal: RecoveryJournal, _ id: String, cancel: Cancellation) throws -> Bool {
        let segs = try journal.segments(id).filter { $0.state == "sealed" || $0.state == "recovered" }
        guard !segs.isEmpty else { return false }
        for s in segs {
            try cancel.check()
            guard let sha = try digest(s.path, cancel: cancel)?.sha256, sha == s.sha256 else { return false }
        }
        return true
    }

    /// A file's digests, or nil when it is provably missing (`FileProbe`). One that cannot be
    /// looked at or read throws, as cancellation does, so "could not find out" is never
    /// taken for missing or changed audio.
    private static func digest(_ path: String, cancel: Cancellation) throws -> (sha256: String, crc32c: String, bytes: Int64)? {
        guard try FileProbe.exists(path) else { return nil }
        return try FileDigest.fileDigests(URL(fileURLWithPath: path), cancel: cancel)
    }

    // MARK: Steps

    private func register(_ rec: RecoveryJournal.Recording, accountKey: String) async throws {
        let rows = try journal.uploads(rec.id)
        guard !rows.isEmpty else { throw VoiceError.verification("nothing to upload") }
        let mode = try journal.recording(rec.id)?.captureMode ?? rec.captureMode
        let request = CreateRecordingRequest(
            recordingId: rec.serverID, captureMode: mode.rawValue, recordedAt: rec.recordedAt, title: rec.title,
            space: rec.space, audioRetention: rec.audioRetention?.rawValue,
            tracks: rows.map { TrackDeclaration(role: $0.track, bytes: $0.flacBytes, crc32c: $0.crc32c) })
        let response = try await api.createRecording(request, account: accountKey)
        var sessions: [(track: String, url: String)] = []
        for row in rows {
            guard let s = response.uploadSessions.first(where: { $0.role == row.track }), s.bytes == row.flacBytes,
                  let url = URL(string: s.uploadUrl), VoiceEndpoints.isAllowedUploadURL(url, allowLoopback: allowLoopbackUploads)
            else { throw VoiceError.verification("upload session for \(row.track) missing, mismatched or not Cloud Storage") }
            sessions.append((row.track, s.uploadUrl))
        }
        try journal.startUpload(rec.id, serverID: rec.serverID, sessions: sessions)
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

    /// Progress within a track, after each chunk: committed without a disk barrier of its own,
    /// since it is only a hint. A resumed session is asked what it holds before anything is
    /// sent (`upload`), so an offset a power cut rolls back costs nothing; the commit's check
    /// that the recording is still uploading (a Discard meanwhile) is unchanged. What decides
    /// the next step (the session opened, a track finished, the recording uploaded) keeps
    /// its full sync.
    private func setOffset(_ id: String, _ track: String, _ offset: Int64) throws {
        let journal = journal
        try journal.withoutCommitBarrier { try journal.confirmUpload(id, track: track, offset: offset) }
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

    /// `encoded`: what this drive's own encode proved of the file, if it made it. `resumed`:
    /// the session was opened before this drive, so it may hold bytes the journal never
    /// recorded (a crash or power cut after Cloud Storage took a chunk, before its offset
    /// was committed): it is asked what it holds before anything is sent, whatever offset
    /// the journal has, so no byte is sent twice and none skipped.
    private func upload(_ rec: RecoveryJournal.Recording, _ row: RecoveryJournal.UploadRow, accountKey: String,
                        encoded: Packager.TrackResult?, resumed: Bool) async throws {
        _ = try pinned(row.uploadURL)
        // The file must be the one encoded: same size and SHA-256. Just encoded in this drive,
        // its digests are known and only its size is checked; otherwise it is hashed again.
        // Missing only when the system says so (`FileProbe`); one that cannot be looked at
        // throws, and the upload waits and tries again rather than encode it again.
        guard try FileProbe.exists(row.flacPath) else { throw FLACChanged() }
        guard let size = try FileManager.default.attributesOfItem(atPath: row.flacPath)[.size] as? Int64 else { throw FLACChanged() }
        if let encoded, encoded.bytes == row.flacBytes, encoded.sha256 == row.sha256 {
            guard size == row.flacBytes else { throw FLACChanged() }
        } else {
            let path = row.flacPath
            let d = try await FileWork.run { cancel in try FileDigest.fileDigests(URL(fileURLWithPath: path), cancel: cancel) }
            guard d.bytes == row.flacBytes, d.sha256 == row.sha256 else { throw FLACChanged() }
        }
        let total = row.flacBytes
        // A session this drive opened holds nothing yet; any other starts where it says.
        var offset: Int64 = 0
        if resumed {
            if !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
            guard let next = try await probe(row.uploadURL, total: total) else { return try finish(rec.id, row.track, total) }
            offset = next
            try setOffset(rec.id, row.track, offset)
        }
        var failures = 0
        var stalls = 0
        while offset < total {
            try Task.checkCancellation()
            if !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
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
            } catch let e as URLError where e.code == .cancelled || Task.isCancelled {
                // Discard or Delete everywhere cancelled this drive mid-PUT (URLSession answers
                // `.cancelled`): not a network failure, so no retry, pause or status probe.
                throw CancellationError()
            } catch let e as URLError {
                failures += 1
                guard failures <= maxNetworkRetries else { throw e }
                resumes += 1
                await pause(failures)
                try Task.checkCancellation() // cancelled during the pause: no probe
                if !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
                guard let next = try await probe(row.uploadURL, total: total) else { offset = total; break }
                offset = next
                try setOffset(rec.id, row.track, offset)
            }
        }
        try finish(rec.id, row.track, total)
    }

    private func finish(_ id: String, _ track: String, _ total: Int64) throws {
        try journal.confirmUpload(id, track: track, offset: total, done: true)
    }

    private func finalize(_ rec: RecoveryJournal.Recording, accountKey: String) async throws -> Outcome {
        if !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
        // Asked before: a missing server copy may have been accepted and deleted since.
        let askedBefore = rec.finalizeAttempted
        try journal.markFinalizeAttempted(rec.id, serverID: rec.serverID)
        let response: FinalizeResponse
        do {
            response = try await api.finalize(rec.serverID, account: accountKey)
        } catch VoiceError.accountChanged {
            if !askedBefore { try? journal.clearFinalizeAttempted(rec.id, serverID: rec.serverID) }
            throw VoiceError.accountChanged
        } catch let e as VoiceError {
            if e.isSignIn, !askedBefore { try? journal.clearFinalizeAttempted(rec.id, serverID: rec.serverID) }
            throw e
        } catch let e as VoiceAPIError {
            switch (e.status, e.code) {
            case (409, "upload_incomplete"):
                // Probe again next time: the session knows what it holds.
                try journal.reopenUpload(rec.id, error: e.code)
                try journal.backOff(rec.id, error: e.code, now: now())
                return .preserved(Self.describe(e))
            case (404, _) where askedBefore:
                // Never re-uploaded on its own: the person may have deleted it elsewhere. If
                // this Mac holds none of its audio any more (an accepted finalize's cleanup
                // that a crash cut off before the recording was marked finalized, then a
                // deletion on Milton), it says so rather than claim the audio is still here.
                let none = (try? journal.localAudioFiles(rec.id))?.isEmpty == true
                try journal.setState(rec.id, .deletedOnServer, from: [.uploaded, .quotaPaused],
                                     error: none ? Self.noLocalAudioReason : "deleted on the server")
                return .preserved(RecordingState.deletedOnServer.rawValue)
            case (404, _):
                // A stale upload the server reaped before finalize ever reached it: this first
                // finalize was answered, so Milton never took one, and the upload may start
                // over (`SessionGone`).
                try? journal.clearFinalizeAttempted(rec.id, serverID: rec.serverID)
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
            // Accepted for `rec.serverID`: proof for this recording only while it still has that
            // id. The claim is journaled first, in one guarded step (`markAccepted`): a sync
            // tombstone (on another actor) or Discard that moved it before then keeps its
            // audio, and once it is `finalized` neither can move it. Only then are its files
            // deleted. If they cannot all go, it stays `finalized` with its audio rows and says
            // so, and every pass removes the rest (`finishPendingDiscards`).
            try journal.markAccepted(rec.id, serverID: rec.serverID, status: response.status)
            do { try journal.deleteLocalAudio(rec.id) } catch {
                try? journal.setError(rec.id, "\(RecoveryJournal.acceptedAudioLeft): \(error.localizedDescription)", whileIn: [.finalized])
                return .finalizedKeepingLocal(status: response.status, why: error.localizedDescription)
            }
            return .finalizedAndDeleted(status: response.status)
        }
        if response.status == "quota_paused" {
            try journal.setState(rec.id, .quotaPaused, from: [.uploaded, .quotaPaused], serverStatus: response.status)
            return .preserved("quota_paused")
        }
        if response.status == "failed" {
            // Retry then asks Milton to transcribe its copy again (`retryOnServer`).
            try journal.holdForAttention(rec.id, error: "transcription failed on Milton", serverStatus: "failed")
            return .preserved("failed")
        }
        try journal.holdForAttention(rec.id, error: "finalize status \(response.status)")
        return .preserved("finalize status \(response.status)")
    }

    /// Why a recording is held as deleted on the server when this Mac no longer has its audio
    /// either: nothing can be uploaded again, and Discard closes it.
    public static let noLocalAudioReason = "deleted on Milton, and this Mac no longer has its audio"

    /// Why a recording waits as deleted on the server when Milton no longer has its audio
    /// but this Mac's copy is intact: Upload again sends it as a new recording.
    public static let audioGoneReason = "Milton no longer has its audio"

    /// Why a recording whose finalize was asked waits as deleted on the server when its upload
    /// session is gone: Milton may have had it and the person deleted it there, so it is never
    /// uploaded again on its own. Upload again sends this Mac's copy as a new recording.
    public static let uploadGoneReason = "Milton no longer has its upload"

    /// Why a recording Milton failed is held when Milton has retried it as many times as it
    /// allows (a fixed count per recording, so waiting never helps) and this Mac's copy is
    /// intact: Upload again sends it as a new recording.
    public static let retryLimitReason = "Milton has retried it as many times as it allows"

    /// What this Mac's audio is said to be when it no longer matches what was recorded.
    static let localCopyChanged = "this Mac's copy of its audio has changed since it was recorded"

    /// The person's Retry on a recording finalize answered `failed`. Milton transcribing it
    /// again (or no longer holding it as failed) returns nil, and the drive asks finalize,
    /// which deletes this Mac's copy only once it answers that Milton holds the audio.
    /// Otherwise the outcome to show: still paused, or Milton will never transcribe it (its
    /// audio gone there, or retried as often as it allows). Then this Mac's copy is offered:
    /// intact, as Upload again; changed, held damaged (`holdDamagedForReupload`) for Upload
    /// anyway, Reveal Audio or Discard, since checking it again could never pass.
    private func retryOnServer(_ rec: RecoveryJournal.Recording, accountKey: String) async throws -> Outcome? {
        if !(await api.isActiveAccount(accountKey)) { throw VoiceError.accountChanged }
        let outcome = await api.retryRecording(rec.serverID, account: accountKey)
        switch outcome {
        case .underWay, .notRetryable:
            try journal.setState(rec.id, .uploaded, from: [.needsAttention])
            return nil
        case .stillQuotaPaused:
            try journal.setState(rec.id, .quotaPaused, from: [.needsAttention], serverStatus: "quota_paused")
            return .preserved("quota_paused")
        case .audioGone, .retryLimit:
            let journal = journal, id = rec.id
            let gone = outcome == .audioGone
            // A Discard cancelling this check, or a journal that cannot be read, throws: the
            // drive stops as it is rather than call this Mac's audio changed.
            guard try await FileWork.run({ cancel in try Self.localAudioIntact(journal, id, cancel: cancel) }) else {
                let why = (gone ? Self.audioGoneReason : Self.retryLimitReason) + ", and " + Self.localCopyChanged
                try journal.holdDamagedForReupload(rec.id, expecting: rec.serverID, error: why)
                return .preserved(gone ? "audio_gone_damaged" : "retry_limit_damaged")
            }
            if gone {
                try journal.setState(rec.id, .deletedOnServer, from: [.needsAttention], error: Self.audioGoneReason)
                return .preserved("audio_gone")
            }
            try journal.setError(rec.id, Self.retryLimitReason, whileIn: [.needsAttention])
            return .preserved("retry_limit")
        case .failed(let why):
            return .preserved(why)
        }
    }

    /// This Mac still holds the audio it would upload: every FLAC with its journaled size
    /// and SHA-256, or else every segment intact (it is encoded again from them).
    /// As `segmentsIntact`, cancellation, journal errors and files that cannot be read throw.
    static func localAudioIntact(_ journal: RecoveryJournal, _ id: String, cancel: Cancellation) throws -> Bool {
        let rows = try journal.uploads(id)
        var flacs = !rows.isEmpty
        for r in rows where flacs {
            try cancel.check()
            flacs = try digest(r.flacPath, cancel: cancel).map { $0.bytes == r.flacBytes && $0.sha256 == r.sha256 } == true
        }
        return try flacs || segmentsIntact(journal, id, cancel: cancel)
    }
}
