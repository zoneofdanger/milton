import CryptoKit
import Foundation
import Network
import Security

// MARK: - Keychain

/// Where credentials live: the Keychain only, never UserDefaults, SQLite or a log. A write
/// replaces one item in one call, so the access and refresh tokens always change together.
public protocol KeychainStore: Sendable {
    func read(account: String) throws -> Data?
    func write(_ data: Data, account: String) throws
    func delete(account: String) throws
}

public struct SystemKeychainStore: KeychainStore {
    public let service: String
    public init(service: String = "com.meetmilton.voice") { self.service = service }

    private func base(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    public func read(account: String) throws -> Data? {
        var q = base(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let s = SecItemCopyMatching(q as CFDictionary, &out)
        if s == errSecItemNotFound { return nil }
        guard s == errSecSuccess else { throw VoiceError.auth("keychain read failed (\(s))") }
        return out as? Data
    }

    /// Updates the item in place when it exists, else adds it: either way one atomic
    /// SecItem call holds the whole credential.
    public func write(_ data: Data, account: String) throws {
        let attrs: [String: Any] = [kSecValueData as String: data,
                                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var s = SecItemUpdate(base(account) as CFDictionary, attrs as CFDictionary)
        if s == errSecItemNotFound {
            var add = base(account)
            add.merge(attrs) { $1 }
            s = SecItemAdd(add as CFDictionary, nil)
            if s == errSecDuplicateItem { s = SecItemUpdate(base(account) as CFDictionary, attrs as CFDictionary) }
        }
        guard s == errSecSuccess else { throw VoiceError.auth("keychain write failed (\(s))") }
    }

    public func delete(account: String) throws {
        let s = SecItemDelete(base(account) as CFDictionary)
        guard s == errSecSuccess || s == errSecItemNotFound else { throw VoiceError.auth("keychain delete failed (\(s))") }
    }
}

// MARK: - Credentials

public struct OAuthTokens: Codable, Equatable, Sendable {
    public var accessToken: String
    public var refreshToken: String?
    public var expiresAt: Date
    public var scope: String?
    public var clientID: String
    public var tokenEndpoint: String
    /// Where Sign out asks for the grant to be revoked, as discovery named it at sign-in; nil
    /// when it named none.
    public var revocationEndpoint: String?

    public init(accessToken: String, refreshToken: String?, expiresAt: Date, scope: String?, clientID: String, tokenEndpoint: String,
                revocationEndpoint: String? = nil) {
        self.accessToken = accessToken; self.refreshToken = refreshToken; self.expiresAt = expiresAt
        self.scope = scope; self.clientID = clientID; self.tokenEndpoint = tokenEndpoint
        self.revocationEndpoint = revocationEndpoint
    }
}

/// The app's one kind of credential: a browser sign-in for the voice resource. A pasted
/// connection key is not accepted; the voice API takes only voice credentials.
public enum Credential: Codable, Equatable, Sendable {
    case oauth(OAuthTokens)

    public var tokens: OAuthTokens {
        switch self { case .oauth(let t): t }
    }

    public var bearer: String { tokens.accessToken }

    /// What Settings may show: never the token itself.
    public var summary: String { "Signed in with Milton" }
}

// MARK: - OAuth 2.0 with PKCE

public struct OAuthConfig: Sendable {
    public var metadataURL: URL
    /// The issuer discovery must name; every endpoint must share its origin.
    public var issuer: String
    public var resource: String
    public var scopes: String
    public var clientName: String
    /// Tests only: lets endpoints be loopback HTTP.
    public var allowLoopback: Bool

    public init(metadataURL: URL, issuer: String, resource: String, scopes: String, clientName: String, allowLoopback: Bool = false) {
        self.metadataURL = metadataURL; self.issuer = issuer; self.resource = resource; self.scopes = scopes
        self.clientName = clientName; self.allowLoopback = allowLoopback
    }

    /// Milton's auth service (issuer `https://auth.meetmilton.com/api/auth`) and the voice
    /// resource: the voice origin exactly as the auth service and the voice API name it (no
    /// trailing slash), with its one scope `milton:voice` and `offline_access` for a refresh
    /// token. The MCP resource's credentials, which AIs hold, are never asked for.
    public static let milton = OAuthConfig(
        metadataURL: URL(string: "https://auth.meetmilton.com/.well-known/oauth-authorization-server/api/auth")!,
        issuer: "https://auth.meetmilton.com/api/auth",
        resource: "https://voice.meetmilton.com",
        scopes: "offline_access milton:voice",
        clientName: "Milton Voice for Mac")
}

public struct PKCE: Sendable, Equatable {
    public var verifier: String
    public var challenge: String
    public var state: String

    public static func base64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func challenge(for verifier: String) -> String { base64url(Data(SHA256.hash(data: Data(verifier.utf8)))) }

    public static func generate() -> PKCE {
        func random(_ n: Int) -> Data {
            var b = [UInt8](repeating: 0, count: n)
            precondition(SecRandomCopyBytes(kSecRandomDefault, n, &b) == errSecSuccess)
            return Data(b)
        }
        let v = base64url(random(32))
        return PKCE(verifier: v, challenge: challenge(for: v), state: base64url(random(16)))
    }
}

public struct OAuthMetadata: Codable, Sendable {
    public var issuer: String?
    public var authorizationEndpoint: String
    public var tokenEndpoint: String
    public var registrationEndpoint: String?
    /// RFC 7009 token revocation (`revocation_endpoint`).
    public var revocationEndpoint: String?
}

/// The OAuth calls: discovery, dynamic registration (a native public client with a loopback
/// redirect), the code exchange and the refresh. Never logs a token.
public struct OAuthClient: Sendable {
    public let config: OAuthConfig
    public let transport: HTTPTransport

    public init(config: OAuthConfig = .milton, transport: HTTPTransport) {
        self.config = config
        self.transport = transport
    }

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }()

    public func discover() async throws -> OAuthMetadata {
        var req = URLRequest(url: config.metadataURL)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, resp) = try await transport.send(req)
        guard resp.statusCode == 200 else { throw VoiceError.auth("discovery HTTP \(resp.statusCode)") }
        let m = try Self.decoder.decode(OAuthMetadata.self, from: data)
        try validate(m)
        return m
    }

    /// RFC 8414 §3.3: the metadata's issuer is the one configured, and each endpoint is on the
    /// issuer's own origin over HTTPS (`checkedEndpoint`), so a tampered document cannot send
    /// the code, the PKCE verifier or a refresh token anywhere else.
    func validate(_ m: OAuthMetadata) throws {
        guard m.issuer == config.issuer else { throw VoiceError.auth("discovery issuer mismatch") }
        for e in [m.authorizationEndpoint, m.tokenEndpoint] + [m.registrationEndpoint, m.revocationEndpoint].compactMap({ $0 }) {
            _ = try checkedEndpoint(e)
        }
    }

    /// `endpoint` as a URL the app may send a code, verifier or token to: on the configured
    /// issuer's own origin, over HTTPS (loopback HTTP only when the config allows it, in
    /// tests), with no user info. Discovery checks every endpoint it names, and each request
    /// checks again the one it is about to use, since an endpoint kept with the credential
    /// in the Keychain is trusted no more than discovery's answer was.
    func checkedEndpoint(_ endpoint: String) throws -> URL {
        guard let issuer = URL(string: config.issuer) else { throw VoiceError.auth("bad issuer") }
        func origin(_ u: URL) -> String { "\(u.scheme ?? "")://\(u.host?.lowercased() ?? ""):\(u.port ?? (u.scheme == "https" ? 443 : 80))" }
        let secure = issuer.scheme == "https" || (config.allowLoopback && VoiceEndpoints.isLoopbackHTTP(issuer))
        guard secure, issuer.user == nil else { throw VoiceError.auth("issuer is not HTTPS") }
        guard let u = URL(string: endpoint), u.user == nil, u.password == nil, origin(u) == origin(issuer) else {
            throw VoiceError.auth("endpoint off the issuer's origin")
        }
        return u
    }

    /// Registers a native public client for the voice resource: the auth service links a new
    /// client to the voice resource only when its registration names it in `resources`.
    public func register(redirectURI: String, metadata: OAuthMetadata) async throws -> String {
        guard let endpoint = metadata.registrationEndpoint.flatMap(URL.init(string:)) else { throw VoiceError.auth("no registration endpoint") }
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = [
            "client_name": config.clientName, "redirect_uris": [redirectURI], "application_type": "native",
            "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
            "token_endpoint_auth_method": "none", "scope": config.scopes, "resources": [config.resource],
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        let (data, resp) = try await transport.send(req)
        guard resp.statusCode == 200 || resp.statusCode == 201,
              let id = (try JSONSerialization.jsonObject(with: data) as? [String: Any])?["client_id"] as? String
        else { throw VoiceError.auth("registration HTTP \(resp.statusCode)") }
        return id
    }

    public func authorizeURL(metadata: OAuthMetadata, clientID: String, redirectURI: String, pkce: PKCE) -> URL? {
        guard var c = URLComponents(string: metadata.authorizationEndpoint) else { return nil }
        c.queryItems = [
            URLQueryItem(name: "response_type", value: "code"), URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "redirect_uri", value: redirectURI), URLQueryItem(name: "scope", value: config.scopes),
            URLQueryItem(name: "state", value: pkce.state), URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"), URLQueryItem(name: "resource", value: config.resource),
        ]
        return c.url
    }

    static func form(_ items: [(String, String)]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return Data(items.map { "\($0.0)=\($0.1.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }.joined(separator: "&").utf8)
    }

    struct TokenResponse: Decodable {
        var accessToken: String
        var refreshToken: String?
        var expiresIn: Double?
        var scope: String?
    }

    public enum TokenError: Error, Equatable {
        /// The token endpoint refused with this OAuth error code (RFC 6749 §5.2).
        case refused(String)
        case http(Int)
        /// The token endpoint kept with the credential is not on the issuer's origin over
        /// HTTPS (`checkedEndpoint`): nothing was sent, and the grant is never used again.
        case untrustedEndpoint

        /// The grant cannot be used again (used, revoked, expired, not for the voice
        /// resource, or kept with an endpoint it must never be sent to): sign in again.
        public var endsGrant: Bool {
            switch self {
            case .refused(let code): OAuthClient.grantRefusals.contains(code)
            case .untrustedEndpoint: true
            case .http: false
            }
        }

        /// The auth service does not know this client or will not let it use this grant type:
        /// the only answers after which a kept client id is forgotten.
        public var rejectsClient: Bool {
            if case .refused(let code) = self { return OAuthClient.clientRefusals.contains(code) }
            return false
        }
    }

    /// Token-endpoint errors (RFC 6749 §5.2, RFC 8707 §2) after which this grant can never
    /// succeed, so the app signs out rather than retry: `invalid_grant` (spent or revoked),
    /// `invalid_client` and `unauthorized_client` (the client is gone or not allowed),
    /// `invalid_scope`, and `invalid_target` (the grant is not for the voice resource).
    static let grantRefusals: Set<String> = ["invalid_grant", "invalid_client", "unauthorized_client", "invalid_scope", "invalid_target"]

    /// Errors that say the client itself is unknown or not allowed (RFC 6749 §4.1.2.1 and
    /// §5.2). Each dynamic registration is a permanent row on the auth service, so a kept
    /// client id is dropped only on these, never on a Deny, a timeout or a network error.
    static let clientRefusals: Set<String> = ["invalid_client", "unauthorized_client"]

    /// `endpoint` is checked first (`checkedEndpoint`): a refresh's comes from the Keychain.
    private func token(_ items: [(String, String)], clientID: String, endpoint: String, revocationEndpoint: String?,
                       now: Date) async throws -> OAuthTokens {
        guard let url = try? checkedEndpoint(endpoint) else { throw TokenError.untrustedEndpoint }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.httpBody = Self.form(items)
        let (data, resp) = try await transport.send(req)
        guard resp.statusCode == 200 else {
            let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw code.map(TokenError.refused) ?? TokenError.http(resp.statusCode)
        }
        let t = try Self.decoder.decode(TokenResponse.self, from: data)
        return OAuthTokens(accessToken: t.accessToken, refreshToken: t.refreshToken,
                           expiresAt: now.addingTimeInterval(t.expiresIn ?? 3600), scope: t.scope,
                           clientID: clientID, tokenEndpoint: endpoint, revocationEndpoint: revocationEndpoint)
    }

    public func exchange(code: String, pkce: PKCE, redirectURI: String, clientID: String, metadata: OAuthMetadata, now: Date = Date()) async throws -> OAuthTokens {
        try await token([("grant_type", "authorization_code"), ("code", code), ("redirect_uri", redirectURI),
                         ("client_id", clientID), ("code_verifier", pkce.verifier), ("resource", config.resource)],
                        clientID: clientID, endpoint: metadata.tokenEndpoint, revocationEndpoint: metadata.revocationEndpoint, now: now)
    }

    /// Spends the single-use refresh token; the answer carries its rotated successor.
    public func refresh(_ tokens: OAuthTokens, now: Date = Date()) async throws -> OAuthTokens {
        guard let rt = tokens.refreshToken else { throw TokenError.refused("invalid_grant") }
        var fresh = try await token([("grant_type", "refresh_token"), ("refresh_token", rt), ("client_id", tokens.clientID),
                                     ("resource", config.resource)],
                                    clientID: tokens.clientID, endpoint: tokens.tokenEndpoint,
                                    revocationEndpoint: tokens.revocationEndpoint, now: now)
        // A server that does not rotate keeps the old refresh token valid.
        if fresh.refreshToken == nil { fresh.refreshToken = rt }
        return fresh
    }

    /// How long Sign out waits for the auth service to confirm a revocation: the person is
    /// waiting on the button, and a reachable auth service answers in well under a second.
    public static let revokeTimeout: TimeInterval = 5

    /// Asks the auth service to revoke the grant (RFC 7009): the refresh token, hinted as one,
    /// with the client id alone, as the auth service lets a public client revoke its own token.
    /// Revoking it ends the grant, so it can never be refreshed again. Best effort: true only
    /// when the auth service answered 200 within `revokeTimeout`; no endpoint named, one that
    /// fails `checkedEndpoint` (nothing is sent), a network error or any other answer is false.
    public func revoke(_ tokens: OAuthTokens) async -> Bool {
        guard let e = tokens.revocationEndpoint, let url = try? checkedEndpoint(e) else { return false }
        var req = URLRequest(url: url, timeoutInterval: Self.revokeTimeout)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let (token, hint) = tokens.refreshToken.map { ($0, "refresh_token") } ?? (tokens.accessToken, "access_token")
        req.httpBody = Self.form([("token", token), ("token_type_hint", hint), ("client_id", tokens.clientID)])
        let transport = transport, request = req
        // The request's own timeout bounds each wait inside URLSession; the race bounds the
        // whole of it, so Sign out never waits longer whatever the transport does.
        return await withTaskGroup(of: Bool?.self) { g in
            g.addTask { (try? await transport.send(request)).map { $0.1.statusCode == 200 } ?? false }
            g.addTask { try? await Task.sleep(nanoseconds: UInt64(Self.revokeTimeout * 1_000_000_000)); return nil }
            let first = await g.next() ?? nil
            g.cancelAll()
            return first ?? false
        }
    }
}

// MARK: - Loopback redirect

/// Receives the authorization redirect on `http://127.0.0.1:<port>/callback` (RFC 8252 §7.3).
/// Listens on the loopback interface only and stops after the callback with the expected state.
public final class LoopbackRedirectServer: @unchecked Sendable {
    public struct Callback: Sendable, Equatable { public var code: String?; public var state: String?; public var error: String? }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "com.meetmilton.voice.oauth-loopback")
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Callback, Error>?
    private var result: Result<Callback, Error>?
    /// A callback whose `state` differs is answered 400 and ignored, so a stray request
    /// cannot end the sign-in.
    private let expectedState: String?
    public private(set) var port: UInt16 = 0
    public var redirectURI: String { "http://127.0.0.1:\(port)/callback" }

    public init(expectedState: String? = nil) throws {
        self.expectedState = expectedState
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
    }

    public func start() async throws {
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            final class Once: @unchecked Sendable { var done = false }
            let once = Once()
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard !once.done else { return }
                    once.done = true
                    self?.port = self?.listener.port?.rawValue ?? 0
                    c.resume()
                case .failed(let e):
                    guard !once.done else { return }
                    once.done = true
                    c.resume(throwing: e)
                case .cancelled:
                    // Cancelled (by a newer sign-in) before it was ready.
                    guard !once.done else { return }
                    once.done = true
                    c.resume(throwing: CancellationError())
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
            listener.start(queue: queue)
        }
    }

    /// The most a connection may send before its request line ends: the browser's callback
    /// line is the path with the code and state, well under 2 KiB, so 16 KiB holds any real
    /// one while bounding what a stray connection makes this keep.
    static let maxRequestLine = 16_384
    /// How long a connection has to send its whole request line: a browser sends it at once,
    /// and one that stalls is closed rather than held, leaving the sign-in waiting.
    static let requestLineTimeout: TimeInterval = 5

    /// Reads up to the end of the request line, however TCP splits it, then answers. A
    /// connection that closes, fails, stalls or sends too much before a whole line is closed
    /// unanswered and leaves the sign-in waiting for its callback.
    private func accept(_ conn: NWConnection) {
        let reading = Reading()
        conn.start(queue: queue)
        queue.asyncAfter(deadline: .now() + Self.requestLineTimeout) {
            if !reading.done { reading.done = true; conn.cancel() }
        }
        read(conn, Data(), reading)
    }

    /// Whether a connection is still sending its request line; touched on `queue` only.
    private final class Reading: @unchecked Sendable { var done = false }

    private func read(_ conn: NWConnection, _ have: Data, _ reading: Reading) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: Self.maxRequestLine - have.count) { [weak self] data, _, isComplete, error in
            guard !reading.done else { return }
            let head = have + (data ?? Data())
            guard let self else { reading.done = true; conn.cancel(); return }
            if let end = head.firstIndex(of: UInt8(ascii: "\n")) {
                reading.done = true
                var line = head[head.startIndex..<end]
                if line.last == UInt8(ascii: "\r") { line = line.dropLast() }
                self.answer(conn, requestLine: String(decoding: line, as: UTF8.self))
            } else if isComplete || error != nil || head.count >= Self.maxRequestLine {
                reading.done = true
                conn.cancel()
            } else {
                self.read(conn, head, reading)
            }
        }
    }

    /// Answers one request line (`GET <target> HTTP/1.1`): only `/callback` with the expected
    /// state ends the sign-in.
    private func answer(_ conn: NWConnection, requestLine: String) {
        let target = requestLine.split(separator: " ", maxSplits: 2).dropFirst().first.map(String.init) ?? ""
        let comps = URLComponents(string: "http://127.0.0.1\(target)")
        guard comps?.path == "/callback" else {
            respond(conn, status: "404 Not Found", body: "Not found.")
            return
        }
        let item = { (n: String) in comps?.queryItems?.first { $0.name == n }?.value }
        let cb = Callback(code: item("code"), state: item("state"), error: item("error"))
        if let expected = expectedState, cb.state != expected {
            respond(conn, status: "400 Bad Request", body: "This sign-in link is not the one Milton Voice is waiting for.")
            return
        }
        respond(conn, status: "200 OK", body: cb.code != nil
            // Only the approval has arrived: the token exchange, the Keychain and Milton's
            // account check are still to come, and the app says how they went.
            ? "Milton Voice received your approval. Return to Milton Voice to finish signing in; you can close this tab."
            : "Sign-in did not finish. Return to Milton Voice and try again.")
        finish(.success(cb))
    }

    private func respond(_ conn: NWConnection, status: String, body: String) {
        let html = "<!doctype html><meta charset=utf-8><title>Milton Voice</title><p style=\"font-family:-apple-system;padding:2rem\">\(body)</p>"
        let response = "HTTP/1.1 \(status)\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: \(html.utf8.count)\r\nConnection: close\r\n\r\n\(html)"
        conn.send(content: Data(response.utf8), completion: .contentProcessed { _ in conn.cancel() })
    }

    private func finish(_ r: Result<Callback, Error>) {
        lock.lock()
        guard result == nil else { lock.unlock(); return }
        result = r
        let c = continuation
        continuation = nil
        lock.unlock()
        listener.cancel()
        c?.resume(with: r)
    }

    /// Waits for the redirect, or fails after `timeout` seconds.
    public func waitForCallback(timeout: TimeInterval = 300) async throws -> Callback {
        queue.asyncAfter(deadline: .now() + timeout) { [weak self] in self?.finish(.failure(VoiceError.auth("sign-in timed out"))) }
        return try await withCheckedThrowingContinuation { c in
            lock.lock()
            if let r = result { lock.unlock(); c.resume(with: r); return }
            continuation = c
            lock.unlock()
        }
    }

    public func cancel() { finish(.failure(CancellationError())) }
}

// MARK: - The store

/// Whom a voice API request is made for. Every authenticated call names one (there is no
/// default), so no request can go out under whichever credential happens to be signed in by
/// the time it is sent.
public enum RequestOwner: Sendable, Equatable {
    /// A Milton account Milton confirmed: the request is sent, and retried after a refresh,
    /// only while the credential signed in still belongs to it (`VoiceError.accountChanged`
    /// otherwise). What the person does to a recording or a setting is made for the account
    /// shown when they acted; uploads and sync for the recording's or the cursor's owner.
    case account(String)
    /// Asking Milton which account a credential is (`AccountVerification`), before any
    /// account is known: only the credential signed in at this auth generation may send it.
    case credential(generation: UInt64)
}

/// What the API client needs from auth.
public protocol AuthProviding: Sendable {
    /// The verified Milton account id of the credential signed in, or nil when signed out or
    /// not yet verified.
    func activeAccountKey() async -> String?
    /// The bearer for the next request made for `owner`, refreshed first when it expires
    /// within a minute; `VoiceError.accountChanged` unless the credential issuing it still
    /// belongs to `owner`, before and after any refresh.
    func bearer(for owner: RequestOwner) async throws -> String
    /// After a 401 for `rejected`: a newer bearer to retry with (still `owner`'s), or nil to stop.
    func refreshAfterUnauthorized(rejected: String, for owner: RequestOwner) async throws -> String?
    /// The voice API refused `bearer` for good (401 after any refresh, or a credential 403):
    /// signs out, keeping every local recording, if the credential signed in still issues it.
    /// True when it signed out; false when a newer sign-in or sign-out came first.
    func credentialRejected(bearer: String) async -> Bool
}

/// Holds the person's credential, a browser sign-in for the voice resource, read from and
/// written to the Keychain. Refreshing is single-flight: however many requests see an expired
/// token or a 401 at once, one refresh request spends the single-use refresh token, and its
/// rotated successor is written to the Keychain (one atomic item) before any caller uses it.
///
/// `authGeneration` rises on every sign-in, sign-out and expiry. A refresh remembers the
/// generation it started in and changes nothing once that has passed, so a refresh that
/// finishes late can never overwrite a newer sign-in or clear a fresh grant.
///
/// The account a credential signs in as is the Milton account id `GET /v1/settings` names
/// (`AccountVerification`), kept with the credential in its one Keychain item: two browser
/// sign-ins to the same account are the same account.
///
/// The actor runs on a serial queue of its own: every Keychain call and the journal work it
/// does for the account check (`bindAccount`, `serially`) blocks that queue only, never one
/// of Swift's shared threads, so a Keychain or a journal that stalls never starves the rest
/// of the app.
public actor AuthStore: AuthProviding {
    public static let account = "credential"
    private let queue = DispatchSerialQueue(label: "com.meetmilton.voice.auth")
    public nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    private let keychain: KeychainStore
    private let oauth: OAuthClient
    private let now: @Sendable () -> Date
    private var loaded = false
    private var current: Credential?
    /// The verified account of `current`; nil until `bindAccount`.
    private var accountID: String?
    private var refreshTask: Task<OAuthTokens, Error>?
    /// The browser sign-in waiting for its redirect, and how many have been started: a newer
    /// one, or any other sign-in or sign-out, cancels the older one's listener.
    private var browserListener: LoopbackRedirectServer?
    private var browserAttempts: UInt64 = 0
    public private(set) var authGeneration: UInt64 = 0
    public private(set) var refreshCount = 0
    /// Set when a refreshed credential could not be saved: it is kept in memory and saved again
    /// on the next change, so a rotated refresh token is never dropped.
    public private(set) var unsavedCredential = false
    /// Why Milton, not the person, ended the last sign-in (a refused grant or credential), for
    /// the app to say; cleared by the next sign-in or sign-out.
    public private(set) var signedOutReason: String?

    public init(keychain: KeychainStore, oauth: OAuthClient, now: @escaping @Sendable () -> Date = { Date() }) {
        self.keychain = keychain
        self.oauth = oauth
        self.now = now
    }

    /// The Keychain item: the credential and its verified account, which always change together.
    struct Stored: Codable {
        var credential: Credential
        var accountID: String?
    }

    public func credential() throws -> Credential? {
        if !loaded {
            // An item in a shape this version cannot read counts as signed out.
            if let d = try keychain.read(account: Self.account), let stored = try? JSONDecoder().decode(Stored.self, from: d) {
                current = stored.credential
                accountID = stored.accountID
            }
            loaded = true
        }
        return current
    }

    /// The Milton account id the signed-in credential was verified as, or nil.
    public func verifiedAccountID() -> String? {
        (try? credential()) == nil ? nil : accountID
    }

    /// Keeps `id` as the account of the credential signed in at `generation`, after running
    /// `body` with nothing else on this actor in between; nil (and nothing kept or run) when
    /// a sign-in, sign-out or expiry has happened since, so a check that finishes late never
    /// binds a newer credential or moves the journal to an older account.
    public func bindAccount<T: Sendable>(_ id: String, generation: UInt64, then body: @Sendable () throws -> T) throws -> T? {
        guard generation == authGeneration, let c = try credential() else { return nil }
        let result = try body()
        // The Keychain item is written only when it would change (a new account) or holds an
        // older credential: confirming the account already kept writes nothing. A refused
        // write keeps it in memory, saved on the next request (`bearer`).
        if accountID != id || unsavedCredential {
            accountID = id
            try? save(c)
        }
        return result
    }

    @discardableResult
    public func bindAccount(_ id: String, generation: UInt64) throws -> Bool {
        try bindAccount(id, generation: generation) { true } ?? false
    }

    /// Runs `body` on this store's own queue (blocking work the sign-in path must do, such as
    /// a journal write), never on the caller's shared thread.
    public func serially<T: Sendable>(_ body: @Sendable () throws -> T) throws -> T { try body() }

    /// Runs `body` (on this store's queue) only while `account` is the verified account of
    /// the credential signed in, with no sign-in, sign-out or expiry in between; throws
    /// `VoiceError.accountChanged` otherwise. For local changes made for an account, as
    /// `RequestOwner.account` is for requests.
    public func whileAccount<T: Sendable>(_ account: String, _ body: @Sendable () throws -> T) throws -> T {
        guard verifiedAccountID() == account else { throw VoiceError.accountChanged }
        return try body()
    }

    private func save(_ c: Credential) throws {
        current = c
        loaded = true
        let data = try JSONEncoder().encode(Stored(credential: c, accountID: accountID))
        var lastError: Error?
        for _ in 0..<3 {
            do {
                try keychain.write(data, account: Self.account)
                unsavedCredential = false
                return
            } catch { lastError = error }
        }
        unsavedCredential = true
        throw lastError ?? VoiceError.auth("keychain write failed")
    }

    private func newGeneration() {
        authGeneration &+= 1
        accountID = nil
        browserListener?.cancel()
        browserListener = nil
        refreshTask?.cancel()
        refreshTask = nil
    }

    public func signIn(tokens: OAuthTokens) throws {
        newGeneration()
        signedOutReason = nil
        try save(.oauth(tokens))
    }

    public func signOut() throws {
        newGeneration()
        signedOutReason = nil
        current = nil
        loaded = true
        unsavedCredential = false
        try keychain.delete(account: Self.account)
    }

    /// A sign-in the person ended on this Mac (`endSignIn`), whose grant is still to be
    /// revoked on Milton (`revoke`). Opaque: the app holds it only to hand it back, never the
    /// tokens inside.
    public struct EndedSignIn: Sendable {
        let tokens: OAuthTokens?
        /// Why the Keychain item could not be deleted; memory is signed out either way.
        public let keychainError: String?
    }

    /// The person's Sign out of the sign-in at `generation`: it ends on this Mac at once, as
    /// `signOut` does, whatever happens next, and its grant is returned for `revoke`. nil when
    /// a newer sign-in, sign-out or expiry took its place: nothing ended.
    public func endSignIn(ifGeneration generation: UInt64) -> EndedSignIn? {
        guard generation == authGeneration else { return nil }
        let tokens = (try? credential())?.tokens
        do { try signOut() } catch { return EndedSignIn(tokens: tokens, keychainError: LocalStore.describe(error)) }
        return EndedSignIn(tokens: tokens, keychainError: nil)
    }

    /// One best-effort request asking Milton to revoke an ended sign-in's grant
    /// (`OAuthClient.revoke`), so its refresh token is never usable again and Milton stops
    /// listing this Mac among the account's AIs. True when Milton confirmed it, or there was
    /// no grant; false otherwise, and the person is told (this Mac is signed out either way).
    public nonisolated func revoke(_ ended: EndedSignIn) async -> Bool {
        guard let tokens = ended.tokens else { return true }
        return await oauth.revoke(tokens)
    }

    /// Signs out only if nothing has changed since `generation`; true when it did.
    @discardableResult
    public func signOut(ifGeneration generation: UInt64) throws -> Bool {
        guard generation == authGeneration else { return false }
        try signOut()
        return true
    }

    public func activeAccountKey() -> String? { verifiedAccountID() }

    public static let rejectedReason = "Milton no longer accepts this sign-in: it was revoked, or is not a Milton Voice "
        + "sign-in. Your recordings stay on this Mac; sign in again to upload them."

    public func credentialRejected(bearer: String) -> Bool {
        guard let c = try? credential(), c.bearer == bearer else { return false }
        try? signOut() // the Keychain item may outlive a failed delete; memory is signed out either way
        signedOutReason = Self.rejectedReason
        return true
    }

    /// Whether the credential signed in may send a request made for `owner`.
    private func issues(for owner: RequestOwner) -> Bool {
        switch owner {
        case .account(let id): verifiedAccountID() == id
        case .credential(let generation): generation == authGeneration && (try? credential()) != nil
        }
    }

    public func bearer(for owner: RequestOwner) async throws -> String {
        if unsavedCredential, let c = current { try? save(c) }
        guard let c = try credential() else {
            if case .account = owner { throw VoiceError.accountChanged }
            throw VoiceError.auth("Sign in to Milton Voice.")
        }
        guard issues(for: owner) else { throw VoiceError.accountChanged }
        let t = c.tokens
        if t.expiresAt.timeIntervalSince(now()) > 60 { return t.accessToken }
        let fresh: OAuthTokens
        do {
            fresh = try await refreshed(from: t)
        } catch let e as VoiceError {
            if case .auth(let m) = e, m.contains("expired") { throw e }
            guard issues(for: owner) else { throw VoiceError.accountChanged }
            throw e
        } catch {
            guard issues(for: owner) else { throw VoiceError.accountChanged }
            throw error
        }
        guard issues(for: owner) else { throw VoiceError.accountChanged }
        return fresh.accessToken
    }

    public func refreshAfterUnauthorized(rejected: String, for owner: RequestOwner) async throws -> String? {
        guard let c = try credential() else {
            if case .account = owner { throw VoiceError.accountChanged }
            return nil
        }
        guard issues(for: owner) else { throw VoiceError.accountChanged }
        let t = c.tokens
        // Another request already refreshed past the rejected token: use the new one.
        if t.accessToken != rejected { return t.accessToken }
        let fresh: OAuthTokens
        do {
            fresh = try await refreshed(from: t)
        } catch let e as VoiceError {
            if case .auth(let m) = e, m.contains("expired") { throw e }
            guard issues(for: owner) else { throw VoiceError.accountChanged }
            throw e
        } catch {
            guard issues(for: owner) else { throw VoiceError.accountChanged }
            throw error
        }
        guard issues(for: owner) else { throw VoiceError.accountChanged }
        return fresh.accessToken
    }

    /// The single flight: joins a refresh in progress, or starts one. The rotated tokens are
    /// saved inside the shared task, so every caller (first or joining) receives them only
    /// after the Keychain holds them. A refresh overtaken by a sign-in or sign-out changes
    /// nothing and fails its callers.
    private func refreshed(from tokens: OAuthTokens) async throws -> OAuthTokens {
        if let task = refreshTask { return try await task.value }
        let client = oauth
        let clock = now
        let generation = authGeneration
        let task = Task { [weak self] () throws -> OAuthTokens in
            do {
                let fresh = try await client.refresh(tokens, now: clock())
                guard await self?.adopt(fresh, generation: generation) == true else {
                    throw VoiceError.auth("Your Milton sign-in changed. Try again.")
                }
                return fresh
            } catch let e as OAuthClient.TokenError where e.endsGrant {
                // The grant is gone: the person must sign in again. Network errors keep it.
                if await self?.expireGrant(generation: generation) == true {
                    throw VoiceError.auth("Your Milton sign-in expired. Sign in again.")
                }
                throw VoiceError.auth("Your Milton sign-in changed. Try again.")
            }
        }
        refreshTask = task
        defer { if refreshTask == task { refreshTask = nil } }
        return try await task.value
    }

    /// Keeps rotated tokens: in memory at once, then in the Keychain. If the Keychain refuses,
    /// they stay in memory (`unsavedCredential`) and are saved on the next `bearer()`, so the
    /// spent refresh token's successor is never dropped. False when the refresh is obsolete.
    private func adopt(_ fresh: OAuthTokens, generation: UInt64) -> Bool {
        guard generation == authGeneration else { return false }
        refreshCount += 1
        do { try save(.oauth(fresh)) } catch { unsavedCredential = true }
        return true
    }

    private func expireGrant(generation: UInt64) -> Bool {
        guard generation == authGeneration else { return false }
        authGeneration &+= 1
        signedOutReason = "Your Milton sign-in expired. Sign in again; your recordings stay on this Mac."
        accountID = nil
        current = nil
        loaded = true
        unsavedCredential = false
        try? keychain.delete(account: Self.account)
        return true
    }

    // MARK: Browser sign-in

    /// The dynamically registered client for an issuer and resource is kept (it is public, not
    /// a secret) and reused, so signing in again does not register another client. Keyed by
    /// the resource too, because a client registered for another resource is not linked to the
    /// voice resource and must never be reused.
    /// A space separates the two: neither URL can contain one. The auth service matches a
    /// loopback redirect ignoring its port (RFC 8252 §7.3).
    static func clientAccount(issuer: String, resource: String) -> String { "oauth-client:\(issuer) \(resource)" }

    private var clientAccount: String { Self.clientAccount(issuer: oauth.config.issuer, resource: oauth.config.resource) }

    private func cachedClientID() -> String? {
        (try? keychain.read(account: clientAccount)).flatMap { $0 }.map { String(decoding: $0, as: UTF8.self) }
    }

    /// The whole browser sign-in: loopback listener, discovery, dynamic registration (once per
    /// issuer and resource), the authorize page in the browser (`open`), the code exchange, then the
    /// Keychain. A newer browser sign-in cancels this one's listener; and if any sign-in,
    /// sign-out or newer browser sign-in happened while this one waited, its tokens are not
    /// kept (it throws `CancellationError`), so an old authorization never replaces a newer
    /// session; tokens it was already given are revoked first.
    public func signInWithBrowser(open: @Sendable (URL) -> Void) async throws {
        let pkce = PKCE.generate()
        let server = try LoopbackRedirectServer(expectedState: pkce.state)
        browserListener?.cancel()
        browserAttempts &+= 1
        let attempt = browserAttempts
        browserListener = server
        let generation = authGeneration
        func superseded() -> Bool { attempt != browserAttempts || generation != authGeneration }
        defer { if browserListener === server { browserListener = nil } }
        try await server.start()
        let cached = cachedClientID()
        do {
            let metadata = try await oauth.discover()
            let clientID: String
            if let cached { clientID = cached } else {
                clientID = try await oauth.register(redirectURI: server.redirectURI, metadata: metadata)
                try? keychain.write(Data(clientID.utf8), account: clientAccount)
            }
            guard let url = oauth.authorizeURL(metadata: metadata, clientID: clientID, redirectURI: server.redirectURI, pkce: pkce) else {
                throw VoiceError.auth("bad authorization endpoint")
            }
            open(url)
            let cb = try await server.waitForCallback()
            if superseded() { throw CancellationError() }
            guard cb.state == pkce.state else { throw VoiceError.auth("sign-in state did not match") }
            guard let code = cb.code else {
                // The authorize page says the client is unknown or not allowed only this way.
                if let e = cb.error, OAuthClient.clientRefusals.contains(e) { throw OAuthClient.TokenError.refused(e) }
                throw VoiceError.auth(cb.error == "access_denied" ? "Sign-in was denied." : "Sign-in did not finish.")
            }
            let tokens = try await oauth.exchange(code: code, pkce: pkce, redirectURI: server.redirectURI, clientID: clientID, metadata: metadata, now: now())
            // Checked with nothing else on this actor until the tokens are kept. A superseded
            // one's grant is revoked as Sign out's is (best effort), so Milton does not keep
            // listing it under Connected AIs.
            if superseded() {
                _ = await oauth.revoke(tokens)
                throw CancellationError()
            }
            try signIn(tokens: tokens)
        } catch is CancellationError {
            server.cancel()
            throw CancellationError()
        } catch let e as OAuthClient.TokenError where e.rejectsClient {
            server.cancel()
            // The auth service no longer knows the kept client: forget it, so the next
            // attempt registers afresh. Any other failure keeps it.
            if cached != nil { try? keychain.delete(account: clientAccount) }
            throw VoiceError.auth("Milton's sign-in did not recognise this app. Sign in again.")
        } catch let e as OAuthClient.TokenError {
            server.cancel()
            throw VoiceError.auth("Sign-in did not finish (\(e)). Try again.")
        } catch {
            server.cancel()
            throw error
        }
    }
}

// MARK: - Account verification

/// What the app runs after a sign-in, and at launch for a credential not yet verified:
/// `GET /v1/settings` names the Milton account the credential signs in as (`account_id`).
/// Only then does the credential become the active account and the journal switch to it.
public enum AccountVerification {
    public enum Outcome: Sendable, Equatable {
        /// Verified and active. `switched`: the journal moved from another account.
        case active(accountID: String, summary: String, settings: VoiceSettings, switched: Bool)
        /// A newer sign-in or sign-out overtook it: nothing changed.
        case superseded
        /// Milton could not confirm the account (offline, or a server error): the credential
        /// is kept but not active, and nothing uploads until a later check succeeds.
        case unconfirmed(String)
    }

    /// Throws `VoiceError.auth` with the reason when Milton refused the credential, after
    /// signing it out (only if no newer sign-in has happened).
    public static func verify(auth: AuthStore, api: VoiceAPIClient, journal: RecoveryJournal?) async throws -> Outcome {
        let generation = await auth.authGeneration
        guard let credential = try await auth.credential() else { throw VoiceError.auth("Sign in to Milton Voice.") }
        let settings: VoiceSettings
        do {
            settings = try await api.settings(for: .credential(generation: generation))
        } catch VoiceError.accountChanged {
            return .superseded // a sign-in, sign-out or expiry came first: this credential is not the one held
        } catch VoiceError.signedOut(let why) {
            // The voice API refused this credential and the client signed it out.
            throw VoiceError.auth(why)
        } catch let e as VoiceAPIError where e.status == 401 || e.status == 403 {
            // Refused after a newer sign-in or sign-out: only one still current is signed out.
            return try await refuse(auth, generation, "Milton refused this sign-in (\(e.code)). Sign in again.")
        } catch let e as VoiceError {
            if await auth.authGeneration != generation { return .superseded }
            if case .auth = e { throw e } // a spent grant: AuthStore already signed it out
            return .unconfirmed(e.description)
        } catch let e as VoiceAPIError {
            return .unconfirmed(e.message)
        } catch {
            return .unconfirmed(error.localizedDescription)
        }
        guard let accountID = settings.accountId, !accountID.isEmpty else {
            return .unconfirmed("Milton did not say which account this is.")
        }
        guard let switched = try await auth.bindAccount(accountID, generation: generation, then: { () throws -> Bool in
            try journal?.activateAccount(accountID) ?? false
        }) else { return .superseded }
        return .active(accountID: accountID, summary: credential.summary, settings: settings, switched: switched)
    }

    private static func refuse(_ auth: AuthStore, _ generation: UInt64, _ why: String) async throws -> Outcome {
        guard try await auth.signOut(ifGeneration: generation) else { return .superseded }
        throw VoiceError.auth(why)
    }
}

/// The one path from the auth store to an active account, run by the app and driven as is by
/// the tests: a browser sign-in is checked with Milton straight away, and what the app shows
/// as signed in and active is read from the auth store, never from a flag the UI keeps.
public struct AccountSession: Sendable {
    public let auth: AuthStore
    public let api: VoiceAPIClient
    /// Internal: the app reaches the journal only through `LocalStore`.
    let journal: RecoveryJournal?
    /// The journal note naming the account last asked about the recordings made while signed
    /// out; a new sign-in clears it, so that question is asked again.
    public static let unownedAskedKey = "unowned_asked_account"

    public init(auth: AuthStore, api: VoiceAPIClient, journal: RecoveryJournal?) {
        self.auth = auth
        self.api = api
        self.journal = journal
    }

    public struct State: Sendable, Equatable {
        /// A credential is held (confirmed or not).
        public var signedIn: Bool
        /// The account Milton confirmed for it, which recordings upload to; nil until then.
        public var accountKey: String?
    }

    public func state() async -> State {
        guard (try? await auth.credential()) != nil else { return State(signedIn: false, accountKey: nil) }
        return State(signedIn: true, accountKey: await auth.verifiedAccountID())
    }

    /// Signs in through the browser, then asks Milton which account it is, so a fresh sign-in
    /// becomes the active account at once. Throws as `AccountVerification.verify` does.
    public func signInWithBrowser(open: @Sendable (URL) -> Void) async throws -> AccountVerification.Outcome {
        try await auth.signInWithBrowser(open: open)
        if let journal { try await auth.serially { try journal.setMeta(Self.unownedAskedKey, "") } }
        return try await confirm() ?? .superseded
    }

    /// Asks Milton about the credential the auth store holds (offline at sign-in, or a
    /// relaunch, leaves it unconfirmed until a pass succeeds); nil when signed out.
    public func confirm() async throws -> AccountVerification.Outcome? {
        guard try await auth.credential() != nil else { return nil }
        return try await AccountVerification.verify(auth: auth, api: api, journal: journal)
    }
}
