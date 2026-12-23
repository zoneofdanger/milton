import Foundation
import XCTest
@testable import MiltonVoiceCore
import MiltonVoiceTestSupport

/// A fresh temporary directory per test, removed afterwards.
class TempDirTestCase: XCTestCase {
    var tmp: URL!
    override func setUpWithError() throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("milton-voice-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }
    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: tmp) }
}

/// Whole-buffer FLAC conveniences: the app streams (`FLACCodec.Encoder`,
/// `forEachDecodedChunk`) and never holds a track in memory.
extension FLACCodec {
    static func encode(_ samples: [Int16], to url: URL) throws {
        let e = try Encoder(url: url)
        try e.write(samples)
        e.finish()
    }

    static func decode(_ url: URL) throws -> [Int16] {
        var all: [Int16] = []
        try forEachDecodedChunk(url) { all += $0 }
        return all
    }
}

/// A whole segment's samples at once: the app reads segments only through packaging's
/// streaming `TrackReader`.
extension CAFSegment {
    static func readSamples(_ url: URL) throws -> [Int16] {
        PCM.samples(fromLittleEndian: Data(try Data(contentsOf: url).dropFirst(Int(CAFSegmentWriter.headerBytes))))
    }
}

/// The journal's per-account reads and writes for the active account and folder, as the
/// tests set them up. The app always names the account (see `RecoveryJournal.lastSyncSeq`).
extension RecoveryJournal {
    /// How SQLite runs `library` with these filters, one line per step.
    func libraryQueryPlan(titleContains: String? = nil, statuses: [String]? = nil) throws -> [String] {
        let (filter, args) = libraryFilter(account: try activeSyncScope().account, includeDeleted: false,
                                           titleContains: titleContains, statuses: statuses)
        return try query("EXPLAIN QUERY PLAN " + Self.librarySQL(filter), args + [.int(200), .int(0)]).compactMap { $0[3].text }
    }
    func lastSyncSeq() throws -> Int64 { try lastSyncSeq(in: activeSyncScope()) }
    func setLastSyncSeq(_ v: Int64) throws { try setLastSyncSeq(v, in: activeSyncScope()) }
    func manifest(_ id: String) throws -> ManifestRow? { try manifest(id, in: activeSyncScope()) }
    func upsertManifest(_ m: ManifestRow) throws { try upsertManifest(m, in: activeSyncScope()) }
    func upsertLibrary(_ r: LibraryRow) throws { try upsertLibrary(r, account: activeSyncScope().account) }
    func library(titleContains: String? = nil, statuses: [String]? = nil, limit: Int? = nil, offset: Int = 0) throws -> [LibraryRow] {
        try library(account: activeSyncScope().account, titleContains: titleContains, statuses: statuses, limit: limit, offset: offset)
    }
    func libraryCount(titleContains: String? = nil, statuses: [String]? = nil) throws -> Int {
        try libraryCount(account: activeSyncScope().account, titleContains: titleContains, statuses: statuses)
    }
    /// A clock anchor written straight into the journal, for a recording the test has
    /// already sealed (a live session journals its own at each checkpoint).
    func insertAnchor(_ id: String, track: String, sampleIndex: Int64, hostTime: UInt64) throws {
        try run("INSERT INTO anchors(recording_id, track, sample_index, host_time) VALUES(?,?,?,?)",
                [.text(id), .text(track), .int(sampleIndex), .int(Int64(bitPattern: hostTime))])
    }
}

/// For tests of the refresh itself: a request made for whatever credential is signed in now.
extension AuthStore {
    func bearer() async throws -> String { try await bearer(for: .credential(generation: authGeneration)) }
    func refreshAfterUnauthorized(rejected: String) async throws -> String? {
        try await refreshAfterUnauthorized(rejected: rejected, for: .credential(generation: authGeneration))
    }
}

/// A fixed bearer, for tests that are not about auth: with `accountKey` set, only requests
/// made for that account get it; without, requests for any account do.
struct StaticAuth: AuthProviding {
    var token = "at-fictional-test"
    var accountKey: String?
    func activeAccountKey() async -> String? { accountKey ?? "key:a" }
    func bearer(for owner: RequestOwner) async throws -> String {
        if let accountKey, case .account(let expected) = owner, expected != accountKey { throw VoiceError.accountChanged }
        return token
    }
    func refreshAfterUnauthorized(rejected: String, for owner: RequestOwner) async throws -> String? { nil }
    func credentialRejected(bearer: String) async -> Bool { false }
}

func http(_ url: URL?, _ status: Int, _ headers: [String: String] = [:]) -> HTTPURLResponse {
    HTTPURLResponse(url: url ?? URL(string: "https://voice.test")!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
}

func json(_ o: Any) -> Data { try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) }

/// Answers scripted responses in order and keeps every request, for exact wire checks.
final class ScriptedTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var script: [(Int, [String: String], Data)]
    private(set) var requests: [URLRequest] = []
    init(_ script: [(Int, [String: String], Data)]) { self.script = script }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try lock.withLock { try next(request) } }
    private func next(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !script.isEmpty else { throw URLError(.cannotConnectToHost) }
        let (s, h, d) = script.removeFirst()
        return (d, http(request.url, s, h))
    }
    var bodies: [[String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return requests.map { ($0.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:] }
    }
}

/// Answers each request with `body`, which may await or throw.
final class OnRequest: HTTPTransport, @unchecked Sendable {
    let body: @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)
    init(_ body: @escaping @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)) { self.body = body }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await body(request) }
}

/// Milton's `GET /v1/sync` for tests: each request answers the next item queued with
/// `serve` (or nothing new), as one page whose next cursor is the newest seen.
final class SyncFeed: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var queued: [SyncItem] = []
    func serve(_ item: SyncItem) { lock.withLock { queued.append(item) } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let after = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?
            .first { $0.name == "after_seq" }?.value.flatMap { Int64($0) } ?? 0
        let items: [SyncItem] = lock.withLock { defer { queued.removeAll() }; return queued }
        var page: [[String: Any]] = []
        for i in items {
            var o: [String: Any] = ["id": i.id, "sync_seq": i.syncSeq, "deleted": i.deleted]
            o["status"] = i.status
            o["title"] = i.title
            o["recorded_at"] = i.recordedAt
            o["duration_ms"] = i.durationMs
            o["markdown"] = i.markdown
            page.append(o)
        }
        let next = max(after, items.map(\.syncSeq).max() ?? after)
        return (json(["items": page, "next_seq": next, "has_more": false]), http(request.url, 200))
    }
}

/// In-process stand-in for the voice API and Cloud Storage's resumable upload protocol,
/// checking what finalize checks (object present, size, CRC32C, 16 kHz mono 16-bit FLAC).
/// No sockets: `swift test` never reaches a real server.
final class FakeVoiceBackend: HTTPTransport, @unchecked Sendable {
    enum FinalizeMode { case status(String), error(Int, String, [String: String]) }

    struct Session { var object: String; var total: Int64; var crc32c: String?; var data = Data(); var finished = false }

    private let lock = NSLock()
    private(set) var sessions: [String: Session] = [:]
    private(set) var objects: [String: Data] = [:]
    private(set) var created: [[String: Any]] = []
    private(set) var log: [String] = []
    /// The bearer of every `DELETE /v1/recordings/:id`, in order.
    private(set) var deletesBy: [String] = []
    private(set) var requestCount = 0
    private(set) var chunkPuts = 0
    private(set) var statusProbes = 0
    private(set) var injectedDisconnects = 0
    var finalizeMode: FinalizeMode = .status("transcribing")
    /// How `POST /v1/recordings/:id/retry` answers: a status and its body.
    var retryAnswer: (Int, [String: String]) = (404, ["error": "not_found"])
    /// The account `GET /v1/settings` names.
    var settingsAccountID = "6f1d2c3b-4a5e-4f60-8172-839405162738"
    /// Per bearer, the account `GET /v1/settings` names instead.
    var settingsByBearer: [String: String] = [:]
    /// Bearers whose `GET /v1/settings` answer names no account.
    var bearersWithoutAccount: Set<String> = []
    /// Bearers every voice API route refuses, with the status: 401 `invalid_token` (revoked,
    /// or not a voice credential) or 403 `insufficient_scope`.
    var refusedBearers: [String: Int] = [:]
    /// Runs while a `GET /v1/settings` is in flight, before it is answered.
    var whileSettingsInFlight: (@Sendable () async -> Void)?
    /// Runs while a chunk PUT is in flight, before Cloud Storage answers it.
    var whileChunkPutInFlight: (@Sendable () async -> Void)?
    /// Cut the Nth chunk PUT (1-based) after this many bytes; the server keeps whole 256 KiB units.
    var disconnectOnChunkPut: Int?
    var disconnectAfterBytes = 3 * 1024 * 1024 + 1000
    var createError: (Int, String)?
    /// Hands out session URLs on this prefix instead of Cloud Storage's.
    var uploadURLPrefix = FakeVoiceBackend.storagePrefix
    /// Finalize answers for this id instead of the one asked.
    var finalizeAnswersFor: String?
    /// The next chunk PUTs answer this status (e.g. 499) instead of storing anything.
    var chunkStatuses: [Int] = []
    /// Every chunk PUT answers 308 with no progress.
    var stallChunks = false

    static let storagePrefix = "https://storage.googleapis.com/upload/storage/v1/b/milton-voice-test/o?uploadType=resumable"

    private func note(_ s: String) { log.append(s) }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if request.url?.path == "/v1/settings", let hook = lock.withLock({ whileSettingsInFlight }) { await hook() }
        if request.url?.host == "storage.googleapis.com", request.httpBody?.isEmpty == false,
           let hook = lock.withLock({ whileChunkPutInFlight }) { await hook() }
        return try lock.withLock { try handle(request) }
    }
    private func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        requestCount += 1
        let url = request.url!
        let method = request.httpMethod ?? "GET"
        if url.host == "storage.googleapis.com" { return try storage(request, url, method) }
        guard request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer ") == true else {
            return (json(["error": "invalid_token", "message": "Sign in to Milton again."]), http(url, 401))
        }
        let path = url.path
        let bearer = String(request.value(forHTTPHeaderField: "Authorization")!.dropFirst(7))
        if let status = refusedBearers[bearer] {
            let code = status == 403 ? "insufficient_scope" : "invalid_token"
            return (json(["error": code, "message": "Sign in to Milton again."]), http(url, status))
        }
        if method == "GET", path == "/v1/settings" {
            // Shaped as server/src/voice/store.ts answers it, with `account_id`.
            var body: [String: Any] = ["default_audio_retention": "keep", "mcp_transcripts_enabled": true,
                                       "quota": ["allowed_seconds": 18_000, "used_seconds": 600, "reserved_seconds": 0,
                                                 "remaining_seconds": 17_400, "period_key": "early:2026-12"]]
            if !bearersWithoutAccount.contains(bearer) { body["account_id"] = settingsByBearer[bearer] ?? settingsAccountID }
            return (json(body), http(url, 200))
        }
        if method == "POST", path == "/v1/recordings" {
            let body = (try JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as! [String: Any]
            created.append(body)
            if let (s, code) = createError { return (json(["error": code, "message": "refused"]), http(url, s)) }
            let id = body["recording_id"] as! String
            let tracks = body["tracks"] as! [[String: Any]]
            var out: [[String: Any]] = []
            for t in tracks {
                let role = t["role"] as! String, bytes = (t["bytes"] as! NSNumber).int64Value
                let sid = "\(id)-\(role)"
                if sessions[sid] == nil { sessions[sid] = Session(object: "staging/\(id)/\(role).flac", total: bytes, crc32c: t["crc32c"] as? String) }
                out.append(["role": role, "upload_url": "\(uploadURLPrefix)&upload_id=\(sid)", "bytes": bytes])
            }
            note("create \(id) -> 201")
            return (json(["recording_id": id, "upload_sessions": out, "remaining_seconds": 3600]), http(url, 201))
        }
        if method == "POST", path.hasPrefix("/v1/recordings/"), path.hasSuffix("/retry") {
            let (status, body) = retryAnswer
            note("retry -> \(status) \(body["status"] ?? body["error"] ?? "")")
            return (json(body), http(url, status))
        }
        if method == "POST", path.hasPrefix("/v1/recordings/"), path.hasSuffix("/finalize") {
            let id = String(path.dropFirst("/v1/recordings/".count).dropLast("/finalize".count))
            if case .error(let s, let code, let extra) = finalizeMode {
                note("finalize -> \(s) \(code)")
                var b: [String: Any] = ["error": code, "message": "refused"]
                for (k, v) in extra { b[k] = v }
                return (json(b), http(url, s))
            }
            for (_, s) in sessions where s.object.hasPrefix("staging/\(id)/") {
                guard let data = objects[s.object] else {
                    note("finalize -> 409 upload_incomplete")
                    return (json(["error": "upload_incomplete", "message": "The upload is not complete."]), http(url, 409))
                }
                guard let si = FLACCodec.parseStreamInfo(data), si.isVoiceFormat else {
                    note("finalize -> 422 invalid_flac")
                    return (json(["error": "invalid_flac", "message": "The upload is not 16 kHz mono 16-bit FLAC.", "track": "mic", "reason": "not_flac"]), http(url, 422))
                }
            }
            guard case .status(let status) = finalizeMode else { fatalError() }
            note("finalize -> 200 \(status)")
            return (json(["recording_id": finalizeAnswersFor ?? id, "status": status, "remaining_seconds": 3000]), http(url, 200))
        }
        if method == "DELETE", path.hasPrefix("/v1/recordings/") { deletesBy.append(bearer) } // a recording this bearer's account lacks
        return (json(["error": "not_found", "message": "Not found."]), http(url, 404))
    }

    private func range(_ v: String?) -> (first: Int64?, last: Int64?, total: Int64?)? {
        guard let v, v.hasPrefix("bytes ") else { return nil }
        let halves = v.dropFirst(6).split(separator: "/", maxSplits: 1)
        guard halves.count == 2 else { return nil }
        let total = Int64(halves[1])
        if halves[0] == "*" { return (nil, nil, total) }
        let fl = halves[0].split(separator: "-")
        return (Int64(fl[0]), Int64(fl[1]), total)
    }

    private func storage(_ request: URLRequest, _ url: URL, _ method: String) throws -> (Data, HTTPURLResponse) {
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"), "never send the bearer to Cloud Storage")
        guard method == "PUT", let sid = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "upload_id" })?.value,
              var s = sessions[sid] else { return (Data(), http(url, 404)) }
        let body = request.httpBody ?? Data()
        let cr = range(request.value(forHTTPHeaderField: "Content-Range"))
        let have = s.data.isEmpty ? [:] : ["Range": "bytes=0-\(s.data.count - 1)"]
        if body.isEmpty {
            statusProbes += 1
            note("probe -> \(s.finished ? 200 : 308)")
            return s.finished ? (objectJSON(s), http(url, 200)) : (Data(), http(url, 308, have))
        }
        chunkPuts += 1
        if !chunkStatuses.isEmpty {
            let status = chunkStatuses.removeFirst()
            note("PUT -> \(status)")
            return (Data(), http(url, status))
        }
        if stallChunks {
            note("PUT -> 308 stalled")
            return (Data(), http(url, 308, have))
        }
        guard let first = cr?.first, let last = cr?.last, last - first + 1 == Int64(body.count), first <= Int64(s.data.count) else {
            return (Data(), http(url, 400))
        }
        if let n = disconnectOnChunkPut, chunkPuts == n {
            let keep = (min(disconnectAfterBytes, body.count - 1) / (256 * 1024)) * (256 * 1024)
            if first == Int64(s.data.count) { s.data.append(body.prefix(keep)) }
            sessions[sid] = s
            injectedDisconnects += 1
            note("PUT \(first)-\(last) -> DISCONNECT")
            throw URLError(.networkConnectionLost)
        }
        s.data.append(body.dropFirst(Int(Int64(s.data.count) - first)))
        // A chunk that leaves the object short of its declared size is not the last one,
        // whether it states the total or `*`.
        if cr?.total == nil || Int64(s.data.count) < s.total {
            guard body.count % (256 * 1024) == 0 else { return (Data(), http(url, 400)) }
            sessions[sid] = s
            note("PUT \(first)-\(last) -> 308")
            return (Data(), http(url, 308, ["Range": "bytes=0-\(s.data.count - 1)"]))
        }
        guard Int64(s.data.count) == s.total else { sessions[sid] = s; return (Data(), http(url, 400)) }
        let actual = CRC32C.base64(CRC32C.checksum(s.data))
        let sent = request.value(forHTTPHeaderField: "x-goog-hash")
        if sent != "crc32c=\(actual)" || (s.crc32c != nil && s.crc32c != actual) {
            sessions[sid] = nil
            note("PUT final -> 400 crc32c mismatch")
            return (Data(), http(url, 400))
        }
        s.finished = true
        sessions[sid] = s
        objects[s.object] = s.data
        note("PUT \(first)-\(last) -> 200")
        return (objectJSON(s), http(url, 200))
    }

    private func objectJSON(_ s: Session) -> Data {
        json(["name": s.object, "size": String(s.data.count), "crc32c": CRC32C.base64(CRC32C.checksum(s.data))])
    }

    func corrupt(_ object: String) {
        lock.lock(); defer { lock.unlock() }
        if var d = objects[object] { d[0] = 0; objects[object] = d }
    }
}

/// Records a sealed recording of the test signal: `seconds` of each track, made by the tests'
/// default account (`StaticAuth`'s "key:a"); nil makes it while signed out.
func makeSealedRecording(_ j: RecoveryJournal, seconds: Double, mode: CaptureMode = .micOnly, segmentSeconds: Double = 30,
                         accountKey: String? = "key:a") throws -> RecordingSession {
    let s = try RecordingSession(journal: j, captureMode: mode, segmentSeconds: segmentSeconds, accountKey: accountKey)
    var i: Int64 = 0
    let total = Int64(seconds * PCM.sampleRate)
    while i < total {
        let n = Int(min(16_000, total - i))
        for t in s.tracks { try s.append(track: t, samples: TestSignal.block(track: t, from: i, count: n)) }
        i += Int64(n)
    }
    try s.sealAll(reason: .userStop)
    return s
}

/// A browser sign-in's tokens, good for an hour, with `access` as the bearer.
func liveTokens(_ access: String) -> OAuthTokens {
    OAuthTokens(accessToken: access, refreshToken: "rt-\(access)", expiresAt: Date().addingTimeInterval(3600),
                scope: "offline_access milton:voice", clientID: "client-fictional-1",
                tokenEndpoint: "https://auth.test/api/auth/oauth2/token")
}

/// In-memory Keychain for tests: counts writes and can fail the next one.
final class InMemoryKeychainStore: KeychainStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]
    private(set) var writeCount = 0
    var failNextWrites = 0

    init() {}

    func read(account: String) throws -> Data? { lock.lock(); defer { lock.unlock() }; return items[account] }

    func write(_ data: Data, account: String) throws {
        lock.lock(); defer { lock.unlock() }
        if failNextWrites > 0 { failNextWrites -= 1; throw VoiceError.auth("keychain write failed (test)") }
        items[account] = data
        writeCount += 1
    }

    func delete(account: String) throws { lock.lock(); defer { lock.unlock() }; items[account] = nil }
}
