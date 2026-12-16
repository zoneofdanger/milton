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

/// In-memory Keychain for tests and previews: counts writes and can fail the next one.
public final class InMemoryKeychainStore: KeychainStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]
    public private(set) var writeCount = 0
    public var failNextWrites = 0

    public init() {}

    public func read(account: String) throws -> Data? { lock.lock(); defer { lock.unlock() }; return items[account] }

    public func write(_ data: Data, account: String) throws {
        lock.lock(); defer { lock.unlock() }
        if failNextWrites > 0 { failNextWrites -= 1; throw VoiceError.auth("keychain write failed (test)") }
        items[account] = data
        writeCount += 1
    }

    public func delete(account: String) throws { lock.lock(); defer { lock.unlock() }; items[account] = nil }
}

// MARK: - Credentials

public struct OAuthTokens: Codable, Equatable, Sendable {
    public var accessToken: String
    public var refreshToken: String?
    public var expiresAt: Date
    public var scope: String?
    public var clientID: String
    public var tokenEndpoint: String

    public init(accessToken: String, refreshToken: String?, expiresAt: Date, scope: String?, clientID: String, tokenEndpoint: String) {
        self.accessToken = accessToken; self.refreshToken = refreshToken; self.expiresAt = expiresAt
        self.scope = scope; self.clientID = clientID; self.tokenEndpoint = tokenEndpoint
    }
}

public enum Credential: Codable, Equatable, Sendable {
    case oauth(OAuthTokens)
    /// A pasted `read_write` connection key (`mk_…`).
    case connectionKey(String)

    public var bearer: String {
        switch self {
        case .oauth(let t): t.accessToken
        case .connectionKey(let k): k
        }
    }

    /// What Settings may show: never the token itself.
    public var summary: String {
        switch self {
        case .oauth: "Signed in with Milton"
        case .connectionKey(let k): "Connection key …\(k.suffix(4))"
        }
    }

    /// A connection key as Milton issues it: `mk_` then URL-safe characters.
    public static func validConnectionKey(_ s: String) -> Bool {
        s.hasPrefix("mk_") && s.count >= 12 && s.count <= 512
            && s.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) || "_-".unicodeScalars.contains($0) }
            && s.allSatisfy(\.isASCII)
    }
}

// MARK: - OAuth 2.0 with PKCE

public struct OAuthConfig: Sendable {
    public var metadataURL: URL
    public var resource: String
    public var scopes: String
    public var clientName: String

    /// Milton's auth service (issuer `https://auth.meetmilton.com/api/auth`), the MCP resource
    /// and the scopes the voice API needs to read and write.
    public static let milton = OAuthConfig(
        metadataURL: URL(string: "https://auth.meetmilton.com/.well-known/oauth-authorization-server/api/auth")!,
        resource: "https://mcp.meetmilton.com/mcp",
        scopes: "openid milton:read milton:write",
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
    public var authorizationEndpoint: String
    public var tokenEndpoint: String
    public var registrationEndpoint: String?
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
        return try Self.decoder.decode(OAuthMetadata.self, from: data)
    }

    public func register(redirectURI: String, metadata: OAuthMetadata) async throws -> String {
        guard let endpoint = metadata.registrationEndpoint.flatMap(URL.init(string:)) else { throw VoiceError.auth("no registration endpoint") }
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = [
            "client_name": config.clientName, "redirect_uris": [redirectURI], "application_type": "native",
            "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
            "token_endpoint_auth_method": "none", "scope": config.scopes,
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
        /// The grant is gone (used, revoked, expired): sign in again.
        case invalidGrant
        case http(Int)
    }

    private func token(_ items: [(String, String)], clientID: String, endpoint: String, now: Date) async throws -> OAuthTokens {
        guard let url = URL(string: endpoint) else { throw VoiceError.auth("bad token endpoint") }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.httpBody = Self.form(items)
        let (data, resp) = try await transport.send(req)
        guard resp.statusCode == 200 else {
            let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw code == "invalid_grant" ? TokenError.invalidGrant : TokenError.http(resp.statusCode)
        }
        let t = try Self.decoder.decode(TokenResponse.self, from: data)
        return OAuthTokens(accessToken: t.accessToken, refreshToken: t.refreshToken,
                           expiresAt: now.addingTimeInterval(t.expiresIn ?? 3600), scope: t.scope,
                           clientID: clientID, tokenEndpoint: endpoint)
    }

    public func exchange(code: String, pkce: PKCE, redirectURI: String, clientID: String, metadata: OAuthMetadata, now: Date = Date()) async throws -> OAuthTokens {
        try await token([("grant_type", "authorization_code"), ("code", code), ("redirect_uri", redirectURI),
                         ("client_id", clientID), ("code_verifier", pkce.verifier), ("resource", config.resource)],
                        clientID: clientID, endpoint: metadata.tokenEndpoint, now: now)
    }

    /// Spends the single-use refresh token; the answer carries its rotated successor.
    public func refresh(_ tokens: OAuthTokens, now: Date = Date()) async throws -> OAuthTokens {
        guard let rt = tokens.refreshToken else { throw TokenError.invalidGrant }
        var fresh = try await token([("grant_type", "refresh_token"), ("refresh_token", rt), ("client_id", tokens.clientID),
                                     ("resource", config.resource)],
                                    clientID: tokens.clientID, endpoint: tokens.tokenEndpoint, now: now)
        // A server that does not rotate keeps the old refresh token valid.
        if fresh.refreshToken == nil { fresh.refreshToken = rt }
        return fresh
    }
}

// MARK: - Loopback redirect

/// Receives the authorization redirect on `http://127.0.0.1:<port>/callback` (RFC 8252 §7.3).
/// Listens on the loopback interface only, answers one request and stops.
public final class LoopbackRedirectServer: @unchecked Sendable {
    public struct Callback: Sendable, Equatable { public var code: String?; public var state: String?; public var error: String? }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "com.meetmilton.voice.oauth-loopback")
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Callback, Error>?
    private var result: Result<Callback, Error>?
    public private(set) var port: UInt16 = 0
    public var redirectURI: String { "http://127.0.0.1:\(port)/callback" }

    public init() throws {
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
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
            listener.start(queue: queue)
        }
    }

    private func accept(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, _, _ in
            guard let self else { return }
            let head = String(decoding: data ?? Data(), as: UTF8.self)
            let target = head.split(separator: " ", maxSplits: 2).dropFirst().first.map(String.init) ?? ""
            let comps = URLComponents(string: "http://127.0.0.1\(target)")
            guard comps?.path == "/callback" else {
                self.respond(conn, status: "404 Not Found", body: "Not found.")
                return
            }
            let item = { (n: String) in comps?.queryItems?.first { $0.name == n }?.value }
            let cb = Callback(code: item("code"), state: item("state"), error: item("error"))
            self.respond(conn, status: "200 OK", body: cb.code != nil
                ? "Milton Voice is signed in. You can close this tab."
                : "Sign-in did not finish. Return to Milton Voice and try again.")
            self.finish(.success(cb))
        }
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

/// What the API client needs from auth.
public protocol AuthProviding: Sendable {
    /// The bearer for the next request, refreshed first when it expires within a minute.
    func bearer() async throws -> String
    /// After a 401 for `rejected`: a newer bearer to retry with, or nil to stop.
    func refreshAfterUnauthorized(rejected: String) async throws -> String?
}

/// Holds the person's credential: an OAuth grant or a pasted connection key, read from and
/// written to the Keychain. Refreshing is single-flight: however many requests see an expired
/// token or a 401 at once, one refresh request spends the single-use refresh token, and its
/// rotated successor is written to the Keychain (one atomic item) before any caller uses it.
public actor AuthStore: AuthProviding {
    public static let account = "credential"
    private let keychain: KeychainStore
    private let oauth: OAuthClient
    private let now: @Sendable () -> Date
    private var loaded = false
    private var current: Credential?
    private var refreshTask: Task<OAuthTokens, Error>?
    public private(set) var refreshCount = 0
    /// Set when a refreshed credential could not be saved: it is kept in memory and saved again
    /// on the next change, so a rotated refresh token is never dropped.
    public private(set) var unsavedCredential = false

    public init(keychain: KeychainStore, oauth: OAuthClient, now: @escaping @Sendable () -> Date = { Date() }) {
        self.keychain = keychain
        self.oauth = oauth
        self.now = now
    }

    public func credential() throws -> Credential? {
        if !loaded {
            if let d = try keychain.read(account: Self.account) { current = try JSONDecoder().decode(Credential.self, from: d) }
            loaded = true
        }
        return current
    }

    private func save(_ c: Credential) throws {
        current = c
        loaded = true
        let data = try JSONEncoder().encode(c)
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

    public func signIn(connectionKey: String) throws {
        let key = connectionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Credential.validConnectionKey(key) else { throw VoiceError.auth("That is not a Milton connection key (mk_…).") }
        refreshTask?.cancel()
        refreshTask = nil
        try save(.connectionKey(key))
    }

    public func signIn(tokens: OAuthTokens) throws {
        refreshTask?.cancel()
        refreshTask = nil
        try save(.oauth(tokens))
    }

    public func signOut() throws {
        refreshTask?.cancel()
        refreshTask = nil
        current = nil
        loaded = true
        try keychain.delete(account: Self.account)
    }

    public func bearer() async throws -> String {
        if unsavedCredential, let c = current { try? save(c) }
        guard let c = try credential() else { throw VoiceError.auth("Sign in to Milton Voice.") }
        guard case .oauth(let t) = c else { return c.bearer }
        if t.expiresAt.timeIntervalSince(now()) > 60 { return t.accessToken }
        return try await refreshed(from: t).accessToken
    }

    public func refreshAfterUnauthorized(rejected: String) async throws -> String? {
        guard let c = try credential(), case .oauth(let t) = c else { return nil }
        // Another request already refreshed past the rejected token: use the new one.
        if t.accessToken != rejected { return t.accessToken }
        return try await refreshed(from: t).accessToken
    }

    /// The single flight: joins a refresh in progress, or starts one. The rotated tokens are
    /// saved inside the shared task, so every caller (first or joining) receives them only
    /// after the Keychain holds them.
    private func refreshed(from tokens: OAuthTokens) async throws -> OAuthTokens {
        if let task = refreshTask { return try await task.value }
        let client = oauth
        let clock = now
        let task = Task { [weak self] () throws -> OAuthTokens in
            do {
                let fresh = try await client.refresh(tokens, now: clock())
                await self?.adopt(fresh)
                return fresh
            } catch OAuthClient.TokenError.invalidGrant {
                // The grant is gone: the person must sign in again. Network errors keep it.
                await self?.expireGrant()
                throw VoiceError.auth("Your Milton sign-in expired. Sign in again.")
            }
        }
        refreshTask = task
        defer { if refreshTask == task { refreshTask = nil } }
        return try await task.value
    }

    /// Keeps rotated tokens: in memory at once, then in the Keychain. If the Keychain refuses,
    /// they stay in memory (`unsavedCredential`) and are saved on the next `bearer()`, so the
    /// spent refresh token's successor is never dropped.
    private func adopt(_ fresh: OAuthTokens) {
        refreshCount += 1
        do { try save(.oauth(fresh)) } catch { unsavedCredential = true }
    }

    private func expireGrant() {
        current = nil
        loaded = true
        try? keychain.delete(account: Self.account)
    }

    /// The whole browser sign-in: loopback listener, discovery, dynamic registration, the
    /// authorize page in the browser (`open`), the code exchange, then the Keychain.
    public func signInWithBrowser(open: @Sendable (URL) -> Void) async throws {
        let server = try LoopbackRedirectServer()
        try await server.start()
        let pkce = PKCE.generate()
        do {
            let metadata = try await oauth.discover()
            let clientID = try await oauth.register(redirectURI: server.redirectURI, metadata: metadata)
            guard let url = oauth.authorizeURL(metadata: metadata, clientID: clientID, redirectURI: server.redirectURI, pkce: pkce) else {
                throw VoiceError.auth("bad authorization endpoint")
            }
            open(url)
            let cb = try await server.waitForCallback()
            guard cb.state == pkce.state else { throw VoiceError.auth("sign-in state did not match") }
            guard let code = cb.code else { throw VoiceError.auth(cb.error == "access_denied" ? "Sign-in was denied." : "Sign-in did not finish.") }
            let tokens = try await oauth.exchange(code: code, pkce: pkce, redirectURI: server.redirectURI, clientID: clientID, metadata: metadata, now: now())
            try signIn(tokens: tokens)
        } catch {
            server.cancel()
            throw error
        }
    }
}
