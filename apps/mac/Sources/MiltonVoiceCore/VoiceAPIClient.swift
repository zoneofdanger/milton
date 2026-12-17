import Foundation

// MARK: - Wire types (server/src/voice/api.ts and store.ts)

/// `tracks[]` of `POST /v1/recordings`: role, FLAC size and its CRC32C (base64, 8 characters).
public struct TrackDeclaration: Codable, Sendable, Equatable {
    public var role: String
    public var bytes: Int64
    public var crc32c: String?
    public init(role: String, bytes: Int64, crc32c: String?) { self.role = role; self.bytes = bytes; self.crc32c = crc32c }
}

/// `POST /v1/recordings` body. The server's schema is strict: optional fields are left out
/// when nil, never sent as null.
public struct CreateRecordingRequest: Encodable, Sendable, Equatable {
    public var recordingId: String
    public var captureMode: String
    public var recordedAt: String
    public var title: String?
    public var space: String?
    public var audioRetention: String?
    public var tracks: [TrackDeclaration]
    public init(recordingId: String, captureMode: String, recordedAt: String, title: String? = nil, space: String? = nil,
                audioRetention: String? = nil, tracks: [TrackDeclaration]) {
        self.recordingId = recordingId; self.captureMode = captureMode; self.recordedAt = recordedAt; self.title = title
        self.space = space; self.audioRetention = audioRetention; self.tracks = tracks
    }
}

public struct UploadSessionInfo: Decodable, Sendable, Equatable {
    public var role: String
    public var uploadUrl: String
    public var bytes: Int64
}

public struct CreateRecordingResponse: Decodable, Sendable, Equatable {
    public var recordingId: String
    public var uploadSessions: [UploadSessionInfo]
    public var remainingSeconds: Int?
}

public struct FinalizeResponse: Decodable, Sendable, Equatable {
    public var recordingId: String
    public var status: String
    public var remainingSeconds: Int?

    /// Finalize statuses that mean the server holds the audio and is processing it: only
    /// these let the Mac delete its local copy. `summary_failed` still holds the transcript
    /// and audio; `failed` and `quota_paused` keep the local audio.
    public static let accepted: Set<String> = ["transcribing", "transcript_ready", "summarizing", "ready", "summary_failed"]
    public var audioAccepted: Bool { Self.accepted.contains(status) }
}

public struct DeletedResponse: Decodable, Sendable, Equatable {
    public var recordingId: String
    public var deleted: Bool
}

public struct SyncItem: Decodable, Sendable, Equatable {
    public var id: String
    public var syncSeq: Int64
    public var deleted: Bool
    public var status: String?
    public var title: String?
    public var recordedAt: String?
    public var durationMs: Int64?
    public var markdown: String?
    public init(id: String, syncSeq: Int64, deleted: Bool, status: String? = nil, title: String? = nil,
                recordedAt: String? = nil, durationMs: Int64? = nil, markdown: String? = nil) {
        self.id = id; self.syncSeq = syncSeq; self.deleted = deleted; self.status = status; self.title = title
        self.recordedAt = recordedAt; self.durationMs = durationMs; self.markdown = markdown
    }
}

public struct SyncPage: Decodable, Sendable, Equatable {
    public var items: [SyncItem]
    public var nextSeq: Int64
    public var hasMore: Bool
}

public struct Speaker: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var displayName: String?
    public var rawLabel: String?
    public var role: String
    public var suggestedName: String?
    public var suggestionEvidence: String?
}

public struct SummaryInfo: Decodable, Sendable, Equatable {
    public var version: Int
    public var tldr: String?
    public var markdown: String?
}

public struct Segment: Decodable, Sendable, Equatable {
    public var seq: Int
    public var speakerId: String?
    public var startMs: Int64
    public var endMs: Int64
    public var text: String
}

public struct RecordingDetail: Decodable, Sendable, Equatable {
    public var id: String
    public var syncSeq: Int64
    public var status: String
    public var title: String?
    public var titleSource: String?
    public var captureMode: String
    public var space: String?
    public var audioRetention: String
    public var recordedAt: String
    public var durationMs: Int64?
    public var errorCode: String?
    public var speakers: [Speaker]
    public var summary: SummaryInfo?
    public var segments: [Segment]
}

/// `PATCH /v1/recordings/{id}/speakers/{speaker}`: the server accepts exactly
/// `{"display_name": string or null}`, so `display_name` is sent even when null (null clears
/// the name) and nothing else is.
public struct SpeakerRename: Encodable, Sendable, Equatable {
    public var displayName: String?
    public init(displayName: String?) { self.displayName = displayName }
    enum CodingKeys: String, CodingKey { case displayName = "display_name" }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(displayName, forKey: .displayName)
    }
}

public struct RenameResponse: Decodable, Sendable, Equatable { public var syncSeq: Int64 }

public struct ResummarizeResponse: Decodable, Sendable, Equatable {
    public var recordingId: String
    public var status: String
}

/// What the person's Retry on a recording the server holds came to (`POST …/retry`).
public enum ServerRetryOutcome: Sendable, Equatable {
    /// Milton is working on it, with the status it answered: `transcribing` (queued again, or
    /// already transcribing: Milton answers a recording already in a stage with its status
    /// and changes nothing), or `transcript_ready` / `summarizing` (past transcription).
    case underWay(String)
    /// Still over this period's hours: it waits, audio kept.
    case stillQuotaPaused
    /// 409 `not_retryable`: its status no longer allows a retry.
    case notRetryable
    /// 409 `audio_gone`: Milton no longer holds its audio.
    case audioGone
    /// 429 `retry_limit`: Milton has retried it as many times as it allows (a fixed count
    /// per recording, so waiting never helps).
    case retryLimit
    /// Anything else (offline, signed out, a server error), in words.
    case failed(String)

    /// The outcome in plain words for the person, about a recording this Mac holds no audio
    /// of (the app words a held recording's own outcomes, which can offer Upload again).
    public var message: String {
        switch self {
        case .underWay("transcribing"): "Milton is transcribing it."
        case .underWay("transcript_ready"), .underWay("summarizing"): "Its transcript is ready; Milton is summarizing it."
        case .underWay(let status): "Milton has it as \(status)."
        case .stillQuotaPaused: "Still over this period's hours. Its audio is kept: press Retry again once there are hours left."
        case .notRetryable: "This recording can't be retried now: it is no longer failed or paused."
        case .audioGone: "Milton no longer has this recording's audio, so it can't be transcribed again."
        case .retryLimit: "Milton has retried this recording as many times as it allows, so retrying again, now or later, will "
            + "not work. This Mac has no copy of its audio to upload again."
        case .failed(let why): "Retry failed: \(why)"
        }
    }
}

public struct Quota: Decodable, Sendable, Equatable {
    public var allowedSeconds: Int
    public var usedSeconds: Int
    public var reservedSeconds: Int
    public var remainingSeconds: Int
    public var periodKey: String?
}

public struct VoiceSettings: Decodable, Sendable, Equatable {
    /// The Milton account (user id) the credential signs in as, whichever credential it is:
    /// the owner of local recordings and sync state. Optional so an answer without it still
    /// decodes; an account is never activated without it.
    public var accountId: String?
    public var defaultAudioRetention: String
    public var mcpTranscriptsEnabled: Bool
    public var quota: Quota
}

/// `PATCH /v1/settings`: only the fields set are sent.
public struct SettingsChange: Encodable, Sendable, Equatable {
    public var defaultAudioRetention: String?
    public var mcpTranscriptsEnabled: Bool?
    public init(defaultAudioRetention: String? = nil, mcpTranscriptsEnabled: Bool? = nil) {
        self.defaultAudioRetention = defaultAudioRetention
        self.mcpTranscriptsEnabled = mcpTranscriptsEnabled
    }
}

/// An error answer: `{error, message, …}` (with `track` and `reason` on finalize refusals).
public struct VoiceAPIError: Error, Equatable, Sendable, CustomStringConvertible {
    public var status: Int
    public var code: String
    public var message: String
    public var track: String?
    public var reason: String?
    public var retryAfter: Int?
    public var description: String { "\(status) \(code)" }
}

// MARK: - Client

/// The voice API (`docs/voice.md`): every endpoint the Mac app calls. On a 401 it asks auth
/// once for a newer token (single-flight refresh) and retries; it never logs a token or any
/// transcript text.
public struct VoiceAPIClient: Sendable {
    /// Where the voice API is served (live since 2026-12-16; the app itself has not yet been
    /// run against it, docs/mac.md). The app takes its base URL through
    /// `VoiceEndpoints.baseURL(configured:)`, never as typed.
    public static let defaultBaseURL = VoiceEndpoints.defaultBaseURL
    public let baseURL: URL
    public let transport: HTTPTransport
    public let auth: AuthProviding

    public init(baseURL: URL = VoiceAPIClient.defaultBaseURL, transport: HTTPTransport, auth: AuthProviding) {
        self.baseURL = baseURL
        self.transport = transport
        self.auth = auth
    }

    public static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.keyEncodingStrategy = .convertToSnakeCase
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return e
    }()

    public static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }()

    /// A lowercase UUID, as the server's RECORDING_ID pattern requires.
    public static func isRecordingID(_ id: String) -> Bool {
        let hex = Set("0123456789abcdef")
        let parts = id.split(separator: "-", omittingEmptySubsequences: false)
        return parts.map(\.count) == [8, 4, 4, 4, 12] && parts.allSatisfy { $0.allSatisfy(hex.contains) }
    }

    static func checkID(_ id: String) throws -> String {
        guard isRecordingID(id) else { throw VoiceAPIError(status: 404, code: "not_found", message: "No such recording.") }
        return id
    }

    func request(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil, bearer: String) -> URLRequest {
        var c = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { c.queryItems = query }
        var r = URLRequest(url: c.url!)
        r.httpMethod = method
        r.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = body
        }
        return r
    }

    public func isActiveAccount(_ key: String) async -> Bool {
        await auth.activeAccountKey() == key
    }

    /// One call: sends, retries once after a 401 with a refreshed token, decodes the answer or
    /// throws `VoiceAPIError`. Every call is made for an `owner`, with no default: the bearer
    /// is verified to be the owner's before sending and before any retry, so an account switch
    /// mid-flight never sends one account's request under another's credential, and an answer
    /// (a 404 included) is always the owner's.
    func call<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil,
                            for owner: RequestOwner) async throws -> T {
        var bearer = try await auth.bearer(for: owner)
        var (data, resp) = try await transport.send(request(method, path, query: query, body: body, bearer: bearer))
        if resp.statusCode == 401, let newer = try await auth.refreshAfterUnauthorized(rejected: bearer, for: owner) {
            bearer = newer
            (data, resp) = try await transport.send(request(method, path, query: query, body: body, bearer: bearer))
        }
        guard (200..<300).contains(resp.statusCode) else {
            let e = Self.error(resp, data)
            if Self.refusesCredential(e), await auth.credentialRejected(bearer: bearer) { throw VoiceError.signedOut(AuthStore.rejectedReason) }
            throw e
        }
        return try Self.decoder.decode(T.self, from: data)
    }

    /// A refusal of the credential itself rather than of the request: a 401 (already past
    /// one refresh), or a 403 other than `voice_disabled`, which refuses an account without
    /// voice and says nothing about the credential. The voice API accepts only voice
    /// credentials, so this means the credential was revoked or is not one.
    static func refusesCredential(_ e: VoiceAPIError) -> Bool {
        e.status == 401 || (e.status == 403 && e.code != "voice_disabled")
    }

    static func error(_ resp: HTTPURLResponse, _ data: Data) -> VoiceAPIError {
        let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        // The voice API sends `{"error": "<code>", "message": …}`.
        let code = o?["error"] as? String
        return VoiceAPIError(status: resp.statusCode, code: code ?? "http_\(resp.statusCode)",
                             message: o?["message"] as? String ?? "HTTP \(resp.statusCode)",
                             track: o?["track"] as? String, reason: o?["reason"] as? String,
                             retryAfter: resp.value(forHTTPHeaderField: "Retry-After").flatMap { Int($0) })
    }

    // MARK: Recordings

    // Every call below names the account it is made for (`account`), except `settings`, which
    // can also ask about a credential not yet tied to one (`RequestOwner.credential`).

    public func createRecording(_ r: CreateRecordingRequest, account: String) async throws -> CreateRecordingResponse {
        try await call("POST", "v1/recordings", body: try Self.encoder.encode(r), for: .account(account))
    }

    public func finalize(_ id: String, account: String) async throws -> FinalizeResponse {
        try await call("POST", "v1/recordings/\(try Self.checkID(id))/finalize", for: .account(account))
    }

    public func cancel(_ id: String, account: String) async throws -> DeletedResponse {
        try await call("POST", "v1/recordings/\(try Self.checkID(id))/cancel", for: .account(account))
    }

    public func delete(_ id: String, account: String) async throws -> DeletedResponse {
        try await call("DELETE", "v1/recordings/\(try Self.checkID(id))", for: .account(account))
    }

    public func sync(afterSeq: Int64, limit: Int = 20, account: String) async throws -> SyncPage {
        try await call("GET", "v1/sync", query: [URLQueryItem(name: "after_seq", value: String(afterSeq)),
                                                 URLQueryItem(name: "limit", value: String(min(max(limit, 1), 50)))],
                       for: .account(account))
    }

    public func recording(_ id: String, account: String) async throws -> RecordingDetail {
        try await call("GET", "v1/recordings/\(try Self.checkID(id))", for: .account(account))
    }

    public func renameSpeaker(recording id: String, speaker: String, _ change: SpeakerRename, account: String) async throws -> RenameResponse {
        try await call("PATCH", "v1/recordings/\(try Self.checkID(id))/speakers/\(try Self.checkID(speaker))",
                       body: try Self.encoder.encode(change), for: .account(account))
    }

    /// The person's Retry on a recording the server holds as `failed` or `quota_paused`.
    public func retryRecording(_ id: String, account: String) async -> ServerRetryOutcome {
        struct Status: Decodable { var status: String }
        do {
            let s: Status = try await call("POST", "v1/recordings/\(try Self.checkID(id))/retry", for: .account(account))
            return s.status == "quota_paused" ? .stillQuotaPaused : .underWay(s.status)
        } catch let e as VoiceAPIError {
            switch (e.status, e.code) {
            case (409, "not_retryable"): return .notRetryable
            case (409, "audio_gone"): return .audioGone
            case (429, "retry_limit"): return .retryLimit
            default: return .failed(e.message)
            }
        } catch let e as VoiceError {
            return .failed(e.description)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    public func resummarize(_ id: String, account: String) async throws -> ResummarizeResponse {
        try await call("POST", "v1/recordings/\(try Self.checkID(id))/resummarize", for: .account(account))
    }

    // MARK: Settings

    public func settings(for owner: RequestOwner) async throws -> VoiceSettings { try await call("GET", "v1/settings", for: owner) }

    public func updateSettings(_ change: SettingsChange, account: String) async throws -> VoiceSettings {
        try await call("PATCH", "v1/settings", body: try Self.encoder.encode(change), for: .account(account))
    }
}
