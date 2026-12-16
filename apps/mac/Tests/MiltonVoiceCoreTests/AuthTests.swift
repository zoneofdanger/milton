import XCTest
@testable import MiltonVoiceCore

/// A fake Milton auth service: discovery, registration and a token endpoint that rotates its
/// single-use refresh tokens and refuses a spent one (invalid_grant).
final class FakeAuthServer: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var tokenCalls = 0
    private(set) var forms: [[String: String]] = []
    private var generation = 1
    private var spent: Set<String> = []
    var delayNanos: UInt64 = 50_000_000

    static let config = OAuthConfig(metadataURL: URL(string: "https://auth.test/.well-known/oauth-authorization-server/api/auth")!,
                                    resource: "https://mcp.meetmilton.com/mcp", scopes: "openid milton:read milton:write",
                                    clientName: "Milton Voice for Mac")

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        switch url.path {
        case "/.well-known/oauth-authorization-server/api/auth":
            return (json(["authorization_endpoint": "https://auth.test/api/auth/oauth2/authorize",
                          "token_endpoint": "https://auth.test/api/auth/oauth2/token",
                          "registration_endpoint": "https://auth.test/api/auth/oauth2/register"]), http(url, 200))
        case "/api/auth/oauth2/register":
            return (json(["client_id": "client-fictional-1"]), http(url, 201))
        case "/api/auth/oauth2/token":
            try await Task.sleep(nanoseconds: delayNanos) // let concurrent callers pile up
            return lock.withLock { token(url, request) }
        default:
            return (Data(), http(url, 404))
        }
    }

    private func token(_ url: URL, _ request: URLRequest) -> (Data, HTTPURLResponse) {
            let form = Dictionary(uniqueKeysWithValues: String(decoding: request.httpBody ?? Data(), as: UTF8.self)
                .split(separator: "&").map { kv -> (String, String) in
                    let p = kv.split(separator: "=", maxSplits: 1)
                    return (String(p[0]), String(p.count > 1 ? p[1] : "").removingPercentEncoding ?? "")
                })
            tokenCalls += 1
            forms.append(form)
            if form["grant_type"] == "refresh_token" {
                let rt = form["refresh_token"] ?? ""
                guard rt == "rt-\(generation)", !spent.contains(rt) else { return (json(["error": "invalid_grant"]), http(url, 400)) }
                spent.insert(rt)
            } else if form["code"] != "code-fictional" { return (json(["error": "invalid_grant"]), http(url, 400)) }
            generation += 1
            return (json(["access_token": "at-\(generation)", "refresh_token": "rt-\(generation)", "expires_in": 3600,
                          "token_type": "Bearer", "scope": "openid milton:read milton:write"]), http(url, 200))
    }
}

final class AuthTests: XCTestCase {
    func expired(at gen: Int = 1) -> OAuthTokens {
        OAuthTokens(accessToken: "at-\(gen)", refreshToken: "rt-\(gen)", expiresAt: Date(timeIntervalSinceNow: -10),
                    scope: nil, clientID: "client-fictional-1", tokenEndpoint: "https://auth.test/api/auth/oauth2/token")
    }

    func stored(_ k: InMemoryKeychainStore) throws -> Credential? {
        try k.read(account: AuthStore.account).map { try JSONDecoder().decode(Credential.self, from: $0) }
    }

    func testPKCEMatchesRFC7636AndAuthorizeURLAsksForTheMCPResource() throws {
        XCTAssertEqual(PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let p = PKCE.generate()
        XCTAssertEqual(p.verifier.count, 43)
        XCTAssertEqual(PKCE.challenge(for: p.verifier), p.challenge)
        let meta = OAuthMetadata(authorizationEndpoint: "https://auth.meetmilton.com/api/auth/oauth2/authorize", tokenEndpoint: "t", registrationEndpoint: nil)
        let url = try XCTUnwrap(OAuthClient(transport: FakeAuthServer()).authorizeURL(metadata: meta, clientID: "c", redirectURI: "http://127.0.0.1:5555/callback", pkce: p))
        let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
        XCTAssertEqual(q["resource"], "https://mcp.meetmilton.com/mcp")
        XCTAssertEqual(q["scope"], "openid milton:read milton:write")
        XCTAssertEqual(q["code_challenge_method"], "S256")
        XCTAssertEqual(q["redirect_uri"], "http://127.0.0.1:5555/callback")
        XCTAssertEqual(OAuthConfig.milton.metadataURL.host, "auth.meetmilton.com")
    }

    /// Twenty requests find the token expired at once: exactly one refresh spends the
    /// single-use refresh token, every caller gets its successor, and the Keychain holds it.
    func testConcurrentExpiryRefreshesOnceAndSavesRotatedToken() async throws {
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await store.signIn(tokens: expired())
        let bearers = try await withThrowingTaskGroup(of: String.self) { g in
            for _ in 0..<20 { g.addTask { try await store.bearer() } }
            return try await g.reduce(into: [String]()) { $0.append($1) }
        }
        XCTAssertEqual(Set(bearers), ["at-2"])
        XCTAssertEqual(server.tokenCalls, 1)
        XCTAssertEqual(server.forms.first?["grant_type"], "refresh_token")
        XCTAssertEqual(server.forms.first?["resource"], "https://mcp.meetmilton.com/mcp")
        guard case .oauth(let t) = try stored(keychain) else { return XCTFail("no oauth credential saved") }
        XCTAssertEqual(t.refreshToken, "rt-2")
        let refreshes = await store.refreshCount
        XCTAssertEqual(refreshes, 1)
    }

    /// Many 401s for the same token refresh once; a 401 for an older token just retries with
    /// the current one.
    func testConcurrentUnauthorizedRefreshesOnce() async throws {
        let server = FakeAuthServer()
        let store = AuthStore(keychain: InMemoryKeychainStore(), oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        var live = expired()
        live.expiresAt = Date(timeIntervalSinceNow: 3600)
        try await store.signIn(tokens: live)
        let retried = try await withThrowingTaskGroup(of: String?.self) { g in
            for _ in 0..<10 { g.addTask { try await store.refreshAfterUnauthorized(rejected: "at-1") } }
            return try await g.reduce(into: [String?]()) { $0.append($1) }
        }
        XCTAssertEqual(Set(retried), ["at-2"])
        XCTAssertEqual(server.tokenCalls, 1)
        let stale = try await store.refreshAfterUnauthorized(rejected: "at-1")
        XCTAssertEqual(stale, "at-2")
        XCTAssertEqual(server.tokenCalls, 1, "a 401 for a superseded token does not refresh again")
    }

    /// If the Keychain refuses the rotated tokens, they stay in memory and are saved on the
    /// next request: the spent refresh token's successor is never lost.
    func testKeychainFailureNeverLosesTheRotatedRefreshToken() async throws {
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await store.signIn(tokens: expired())
        keychain.failNextWrites = 3
        let b = try await store.bearer()
        XCTAssertEqual(b, "at-2")
        let unsaved = await store.unsavedCredential
        XCTAssertTrue(unsaved)
        guard case .oauth(let old) = try stored(keychain) else { return XCTFail() }
        XCTAssertEqual(old.refreshToken, "rt-1", "the Keychain still holds the old pair, whole")
        _ = try await store.bearer()
        guard case .oauth(let now) = try stored(keychain) else { return XCTFail() }
        XCTAssertEqual(now.refreshToken, "rt-2")
        XCTAssertEqual(now.accessToken, "at-2", "access and refresh tokens are written together")
        XCTAssertEqual(server.tokenCalls, 1)
    }

    func testSpentGrantSignsOutButNetworkErrorsDoNot() async throws {
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await store.signIn(tokens: expired(at: 7)) // a refresh token the server never issued
        do { _ = try await store.bearer(); XCTFail("expected sign-in error") } catch {}
        XCTAssertNil(try stored(keychain))
        let offline = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: ScriptedTransport([])))
        try await offline.signIn(tokens: expired())
        do { _ = try await offline.bearer(); XCTFail("expected network error") } catch {}
        XCTAssertNotNil(try stored(keychain), "a network failure keeps the grant")
    }

    func testConnectionKeyIsValidatedAndNeverRefreshed() async throws {
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: FakeAuthServer()))
        do { try await store.signIn(connectionKey: "sk-not-milton"); XCTFail() } catch {}
        try await store.signIn(connectionKey: "  mk_fictionalReadWrite0001\n")
        let b = try await store.bearer()
        XCTAssertEqual(b, "mk_fictionalReadWrite0001")
        let r = try await store.refreshAfterUnauthorized(rejected: b)
        XCTAssertNil(r)
        XCTAssertEqual(try stored(keychain)?.summary, "Connection key …0001")
        try await store.signOut()
        XCTAssertNil(try stored(keychain))
    }

    /// The whole browser flow against the fake auth service, with the real loopback listener
    /// on 127.0.0.1 receiving the redirect.
    func testBrowserSignInThroughLoopbackRedirect() async throws {
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await store.signInWithBrowser { url in
            let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
            var redirect = URLComponents(string: q["redirect_uri"]!)!
            redirect.queryItems = [URLQueryItem(name: "code", value: "code-fictional"), URLQueryItem(name: "state", value: q["state"])]
            let target = redirect.url!
            Task.detached { _ = try? await URLSession(configuration: .ephemeral).data(from: target) }
        }
        guard case .oauth(let t) = try stored(keychain) else { return XCTFail("not signed in") }
        XCTAssertEqual(t.accessToken, "at-2")
        XCTAssertEqual(t.clientID, "client-fictional-1")
        let exchange = try XCTUnwrap(server.forms.first)
        XCTAssertEqual(exchange["grant_type"], "authorization_code")
        XCTAssertTrue(exchange["redirect_uri"]?.hasPrefix("http://127.0.0.1:") == true)
        XCTAssertEqual(exchange["code_verifier"]?.count, 43)
    }
}
