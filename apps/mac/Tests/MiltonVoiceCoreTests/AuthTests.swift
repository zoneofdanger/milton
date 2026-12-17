import Network
import XCTest
@testable import MiltonVoiceCore

/// A fake Milton auth service: discovery, registration and a token endpoint that rotates its
/// single-use refresh tokens and refuses a spent one (invalid_grant).
final class FakeAuthServer: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var tokenCalls = 0
    private(set) var registrations = 0
    private(set) var forms: [[String: String]] = []
    private(set) var registrationBodies: [[String: Any]] = []
    private var generation = 1
    private var spent: Set<String> = []
    var delayNanos: UInt64 = 50_000_000
    /// When set, every refresh is refused with this error code.
    var refreshRefusal: String?
    /// When set, every code exchange is refused with this error code.
    var exchangeRefusal: String?
    /// What the revocation endpoint answers, and the forms it was sent.
    var revokeStatus = 200
    private(set) var revocations: [[String: String]] = []

    /// The app's own configuration (`OAuthConfig.milton`: the voice resource and scopes), on
    /// this fake's address.
    static let config: OAuthConfig = {
        var c = OAuthConfig.milton
        c.metadataURL = URL(string: "https://auth.test/.well-known/oauth-authorization-server/api/auth")!
        c.issuer = "https://auth.test/api/auth"
        return c
    }()
    var metadata: [String: Any] = ["issuer": "https://auth.test/api/auth",
                                   "authorization_endpoint": "https://auth.test/api/auth/oauth2/authorize",
                                   "token_endpoint": "https://auth.test/api/auth/oauth2/token",
                                   "registration_endpoint": "https://auth.test/api/auth/oauth2/register",
                                   "revocation_endpoint": "https://auth.test/api/auth/oauth2/revoke"]

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        switch url.path {
        case "/.well-known/oauth-authorization-server/api/auth":
            return (json(lock.withLock { metadata }), http(url, 200))
        case "/api/auth/oauth2/register":
            let body = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: Any] ?? [:]
            lock.withLock { registrations += 1; registrationBodies.append(body) }
            return (json(["client_id": "client-fictional-1"]), http(url, 201))
        case "/api/auth/oauth2/revoke":
            return lock.withLock { revocations.append(Self.form(request)); return (Data(), http(url, revokeStatus)) }
        case "/api/auth/oauth2/token":
            // Let concurrent callers pile up; like a real server, it answers even if the
            // caller has given up.
            try? await Task.sleep(nanoseconds: delayNanos)
            return lock.withLock { token(url, request) }
        default:
            return (Data(), http(url, 404))
        }
    }

    static func form(_ request: URLRequest) -> [String: String] {
        Dictionary(uniqueKeysWithValues: String(decoding: request.httpBody ?? Data(), as: UTF8.self)
            .split(separator: "&").map { kv -> (String, String) in
                let p = kv.split(separator: "=", maxSplits: 1)
                return (String(p[0]), String(p.count > 1 ? p[1] : "").removingPercentEncoding ?? "")
            })
    }

    private func token(_ url: URL, _ request: URLRequest) -> (Data, HTTPURLResponse) {
            let form = Self.form(request)
            tokenCalls += 1
            forms.append(form)
            if form["grant_type"] == "refresh_token" {
                if let refreshRefusal { return (json(["error": refreshRefusal]), http(url, 400)) }
                let rt = form["refresh_token"] ?? ""
                guard rt == "rt-\(generation)", !spent.contains(rt) else { return (json(["error": "invalid_grant"]), http(url, 400)) }
                spent.insert(rt)
            } else if let exchangeRefusal {
                return (json(["error": exchangeRefusal]), http(url, 400))
            } else if form["code"] != "code-fictional" { return (json(["error": "invalid_grant"]), http(url, 400)) }
            generation += 1
            return (json(["access_token": "at-\(generation)", "refresh_token": "rt-\(generation)", "expires_in": 3600,
                          "token_type": "Bearer", "scope": "offline_access milton:voice"]), http(url, 200))
    }
}

final class AuthTests: XCTestCase {
    func expired(at gen: Int = 1) -> OAuthTokens {
        OAuthTokens(accessToken: "at-\(gen)", refreshToken: "rt-\(gen)", expiresAt: Date(timeIntervalSinceNow: -10),
                    scope: nil, clientID: "client-fictional-1", tokenEndpoint: "https://auth.test/api/auth/oauth2/token")
    }

    func stored(_ k: InMemoryKeychainStore) throws -> Credential? {
        try k.read(account: AuthStore.account).map { try JSONDecoder().decode(AuthStore.Stored.self, from: $0).credential }
    }

    func testPKCEMatchesRFC7636AndAuthorizeURLAsksForTheVoiceResource() throws {
        XCTAssertEqual(PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let p = PKCE.generate()
        XCTAssertEqual(p.verifier.count, 43)
        XCTAssertEqual(PKCE.challenge(for: p.verifier), p.challenge)
        let meta = OAuthMetadata(issuer: nil, authorizationEndpoint: "https://auth.meetmilton.com/api/auth/oauth2/authorize", tokenEndpoint: "t", registrationEndpoint: nil)
        let url = try XCTUnwrap(OAuthClient(transport: FakeAuthServer()).authorizeURL(metadata: meta, clientID: "c", redirectURI: "http://127.0.0.1:5555/callback", pkce: p))
        let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
        XCTAssertEqual(q["resource"], "https://voice.meetmilton.com", "the voice origin, byte for byte")
        XCTAssertEqual(q["scope"], "offline_access milton:voice")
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
        XCTAssertEqual(server.forms.first?["resource"], "https://voice.meetmilton.com")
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

    /// Sign out ends the sign-in on this Mac first, whatever comes next, then asks the auth
    /// service once to revoke the grant at the endpoint discovery named (the refresh token,
    /// hinted, with the client id alone). Milton refusing, or an endpoint off the issuer's
    /// origin (nothing sent), is reported as not revoked, and this Mac is signed out anyway.
    func testSignOutRevokesTheGrantAndSaysSoWhenMiltonDidNotConfirm() async throws {
        for answer in [200, 503, 0] { // 0: a revocation endpoint off the issuer's origin
            let server = FakeAuthServer()
            let keychain = InMemoryKeychainStore()
            let oauth = OAuthClient(config: FakeAuthServer.config, transport: server)
            let store = AuthStore(keychain: keychain, oauth: oauth)
            var meta = try await oauth.discover()
            if answer == 0 { meta.revocationEndpoint = "https://evil.test/api/auth/oauth2/revoke" } else { server.revokeStatus = answer }
            let tokens = try await oauth.exchange(code: "code-fictional", pkce: .generate(), redirectURI: "http://127.0.0.1:5555/callback",
                                                  clientID: "client-fictional-1", metadata: meta)
            try await store.signIn(tokens: tokens)
            let generation = await store.authGeneration
            let maybeEnded = await store.endSignIn(ifGeneration: generation)
            let ended = try XCTUnwrap(maybeEnded)
            XCTAssertNil(try stored(keychain), "signed out on this Mac before Milton is asked")
            let after = try await store.credential()
            XCTAssertNil(after)
            let revoked = await store.revoke(ended)
            XCTAssertEqual(revoked, answer == 200)
            XCTAssertEqual(server.revocations, answer == 0 ? [] : [["token": "rt-2", "token_type_hint": "refresh_token",
                                                                    "client_id": "client-fictional-1"]])
        }
        // A sign-in replaced meanwhile is not ended, and nothing is revoked.
        let server = FakeAuthServer()
        let store = AuthStore(keychain: InMemoryKeychainStore(), oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await store.signIn(tokens: expired())
        let shown = await store.authGeneration
        try await store.signIn(tokens: expired(at: 2))
        let stale = await store.endSignIn(ifGeneration: shown)
        XCTAssertNil(stale)
        let kept = try await store.credential()
        XCTAssertNotNil(kept)
    }

    /// A refresh checks the token endpoint kept with the credential as discovery checks it:
    /// one off the issuer's origin, or not HTTPS, is never sent the refresh token, and the
    /// grant ends (sign in again) rather than being tried there.
    func testRefreshNeverSendsTheTokenToAStoredEndpointOffTheIssuersOrigin() async throws {
        for endpoint in ["https://evil.test/api/auth/oauth2/token", "http://auth.test/api/auth/oauth2/token"] {
            let server = FakeAuthServer()
            let keychain = InMemoryKeychainStore()
            let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
            var tampered = expired()
            tampered.tokenEndpoint = endpoint
            try await store.signIn(tokens: tampered)
            do { _ = try await store.bearer(); XCTFail(endpoint) } catch {}
            XCTAssertEqual(server.tokenCalls, 0, endpoint)
            XCTAssertNil(try stored(keychain), "signed out: \(endpoint)")
        }
    }

    /// The whole browser flow against the fake auth service, with the real loopback listener
    /// on 127.0.0.1 receiving the redirect. Registration, the authorize page and the code
    /// exchange all name the voice resource and `offline_access milton:voice`; a client kept
    /// from a registration for the MCP resource is not reused. A stray callback with another
    /// state is refused and the sign-in still finishes; a second sign-in reuses the client.
    /// The page the browser lands on claims only what has happened when it is sent: the
    /// approval arrived, and the app finishes signing in.
    func testBrowserSignInThroughLoopbackRedirect() async throws {
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let voice = "https://voice.meetmilton.com", scopes = "offline_access milton:voice"
        try keychain.write(Data("client-for-mcp".utf8),
                           account: AuthStore.clientAccount(issuer: FakeAuthServer.config.issuer, resource: "https://mcp.meetmilton.com/mcp"))
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        final class Statuses: @unchecked Sendable {
            let lock = NSLock()
            var codes: [Int] = []; var authorize: [String: String] = [:]; var page: String?
        }
        let statuses = Statuses()
        let open: @Sendable (URL) -> Void = { url in
            let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
            statuses.authorize = q
            var redirect = URLComponents(string: q["redirect_uri"]!)!
            redirect.queryItems = [URLQueryItem(name: "code", value: "code-stray"), URLQueryItem(name: "state", value: "not-the-state")]
            let stray = redirect.url!
            redirect.queryItems = [URLQueryItem(name: "code", value: "code-fictional"), URLQueryItem(name: "state", value: q["state"])]
            let target = redirect.url!
            Task.detached {
                let session = URLSession(configuration: .ephemeral)
                if let (_, r) = try? await session.data(from: stray) { statuses.codes.append((r as? HTTPURLResponse)?.statusCode ?? 0) }
                let page = (try? await session.data(from: target)).map { String(decoding: $0.0, as: UTF8.self) } ?? ""
                statuses.lock.withLock { statuses.page = page }
            }
        }
        try await store.signInWithBrowser(open: open)
        guard case .oauth(let t) = try stored(keychain) else { return XCTFail("not signed in") }
        XCTAssertEqual(statuses.codes, [400], "the stray callback was refused, not taken")
        let deadline = Date().addingTimeInterval(5)
        while statuses.lock.withLock({ statuses.page }) == nil, Date() < deadline { try await Task.sleep(nanoseconds: 10_000_000) }
        let page = try XCTUnwrap(statuses.lock.withLock { statuses.page })
        XCTAssertTrue(page.contains("Return to Milton Voice to finish signing in"), page)
        XCTAssertFalse(page.contains("is signed in"), "sent before the token exchange and the account check")
        XCTAssertEqual(t.accessToken, "at-2")
        XCTAssertEqual(t.clientID, "client-fictional-1", "the client registered for the MCP resource is not reused")
        let registration = try XCTUnwrap(server.registrationBodies.first)
        XCTAssertEqual(registration["resources"] as? [String], [voice])
        XCTAssertEqual(registration["scope"] as? String, scopes)
        XCTAssertEqual((registration["redirect_uris"] as? [String])?.first?.hasPrefix("http://127.0.0.1:"), true)
        XCTAssertEqual(statuses.authorize["resource"], voice)
        XCTAssertEqual(statuses.authorize["scope"], scopes)
        let exchange = try XCTUnwrap(server.forms.first)
        XCTAssertEqual(exchange["grant_type"], "authorization_code")
        XCTAssertEqual(exchange["code"], "code-fictional")
        XCTAssertEqual(exchange["resource"], voice)
        XCTAssertTrue(exchange["redirect_uri"]?.hasPrefix("http://127.0.0.1:") == true)
        XCTAssertEqual(exchange["code_verifier"]?.count, 43)
        try await store.signInWithBrowser(open: open)
        XCTAssertEqual(server.registrations, 1, "the registered client is reused")
    }

    /// Each dynamic registration is a permanent row on the auth service, so the kept client
    /// survives a Deny and a refused code; only the auth service saying it does not know the
    /// client (`invalid_client`) makes the next sign-in register again.
    func testKeptClientIsForgottenOnlyWhenTheAuthServiceRejectsIt() async throws {
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        let deny: @Sendable (URL) -> Void = { url in
            let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
            var redirect = URLComponents(string: q["redirect_uri"]!)!
            redirect.queryItems = [URLQueryItem(name: "error", value: "access_denied"), URLQueryItem(name: "state", value: q["state"])]
            let target = redirect.url!
            Task.detached { _ = try? await URLSession(configuration: .ephemeral).data(from: target) }
        }
        do { try await store.signInWithBrowser(open: deny); XCTFail("a Deny signed in") } catch VoiceError.auth(let why) {
            XCTAssertEqual(why, "Sign-in was denied.")
        }
        server.exchangeRefusal = "invalid_grant"
        do { try await store.signInWithBrowser(open: Self.allowInBrowser); XCTFail("a refused code signed in") } catch {}
        XCTAssertEqual(server.registrations, 1, "a Deny and a refused code keep the client")
        server.exchangeRefusal = "invalid_client"
        do { try await store.signInWithBrowser(open: Self.allowInBrowser); XCTFail("an unknown client signed in") } catch {}
        XCTAssertEqual(server.registrations, 1)
        server.exchangeRefusal = nil
        try await store.signInWithBrowser(open: Self.allowInBrowser)
        XCTAssertEqual(server.registrations, 2, "an unknown client is registered afresh")
        XCTAssertNotNil(try stored(keychain))
    }

    /// Opens nothing: answers the authorize page at once with the code the fake accepts, on
    /// the real loopback listener, as a browser would after Allow.
    static let allowInBrowser: @Sendable (URL) -> Void = { url in
        let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
        var redirect = URLComponents(string: q["redirect_uri"]!)!
        redirect.queryItems = [URLQueryItem(name: "code", value: "code-fictional"), URLQueryItem(name: "state", value: q["state"])]
        let target = redirect.url!
        Task.detached { _ = try? await URLSession(configuration: .ephemeral).data(from: target) }
    }

    /// The path the app runs for every browser sign-in (`AccountSession`: sign in, have
    /// Milton confirm the account at once, then upload), against settings answers shaped like
    /// the server's. A fresh sign-in Milton confirms is active straight away, with no other
    /// pass. One whose answer names no account stays signed in but unconfirmed: nothing is
    /// bound, claimed or uploaded. One the voice API refuses (here 403 `insufficient_scope`)
    /// is signed out with the reason, with nothing claimed. Of two overlapping sign-ins, the
    /// older one's check finishes last and changes nothing: the newer account is the one bound
    /// and active, and only its own recordings upload.
    func testOnlyAConfirmedSignInBecomesTheActiveAccount() async throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("milton-voice-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let j = try RecoveryJournal(directory: tmp)
        let unowned = try makeSealedRecording(j, seconds: 1, accountKey: nil)
        let accountA = "0b6c9e44-2f1d-4c8a-9e57-3a1b2c3d4e5f", accountB = "7d2e1f00-5a6b-4c7d-8e9f-a0b1c2d3e4f5"
        let ofB = try makeSealedRecording(j, seconds: 1, accountKey: accountB)
        let backend = FakeVoiceBackend()
        // The fake auth service issues at-2, at-3, … in turn, one per sign-in.
        backend.settingsByBearer = ["at-2": accountA, "at-5": accountA, "at-6": accountB]
        backend.bearersWithoutAccount = ["at-3"]
        backend.refusedBearers = ["at-4": 403]
        let keychain = InMemoryKeychainStore()
        let auth = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: FakeAuthServer()))
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: auth)
        let session = AccountSession(auth: auth, api: api, journal: j)
        let uploads = UploadManager(journal: j, api: api, storage: backend, pause: { _ in })

        // A fresh sign-in is confirmed and active at once.
        guard case .active(accountA, _, _, true) = try await session.signInWithBrowser(open: Self.allowInBrowser) else {
            return XCTFail("a fresh sign-in did not become active")
        }
        let fresh = await session.state()
        XCTAssertEqual(fresh, AccountSession.State(signedIn: true, accountKey: accountA))
        XCTAssertEqual(try j.activeAccountKey(), accountA)

        // Milton answers without naming the account.
        guard case .unconfirmed = try await session.signInWithBrowser(open: Self.allowInBrowser) else {
            return XCTFail("an account Milton did not name became active")
        }
        let unconfirmed = await session.state()
        XCTAssertEqual(unconfirmed, AccountSession.State(signedIn: true, accountKey: nil), "kept, to be checked again")
        _ = try await uploads.processPending(accountKey: accountB)
        XCTAssertTrue(backend.created.isEmpty, "nothing uploads")

        // The voice API refuses the credential.
        do {
            _ = try await session.signInWithBrowser(open: Self.allowInBrowser)
            XCTFail("a refused sign-in became active")
        } catch VoiceError.auth(let why) { XCTAssertEqual(why, AuthStore.rejectedReason) }
        let refused = await session.state()
        XCTAssertEqual(refused, AccountSession.State(signedIn: false, accountKey: nil))
        XCTAssertNil(try stored(keychain), "signed out")
        XCTAssertNil(try j.recording(unowned.id)?.accountKey, "nothing claimed")

        // A is checked; while that check is in flight the person signs in again, as B.
        backend.whileSettingsInFlight = { [backend] in
            backend.whileSettingsInFlight = nil
            try? await auth.signInWithBrowser(open: Self.allowInBrowser)
        }
        let older = try await session.signInWithBrowser(open: Self.allowInBrowser)
        XCTAssertEqual(older, .superseded)
        XCTAssertEqual(try j.activeAccountKey(), accountA, "the older check bound nothing")
        guard case .active(accountB, _, _, true) = try await session.confirm() else {
            return XCTFail("B is not active")
        }
        let bound = await session.state()
        XCTAssertEqual(bound, AccountSession.State(signedIn: true, accountKey: accountB))
        XCTAssertEqual(try j.activeAccountKey(), accountB)
        // Confirming the account already kept rewrites no Keychain item.
        let writes = keychain.writeCount
        guard case .active(accountB, _, _, false) = try await session.confirm() else {
            return XCTFail("B is no longer active")
        }
        XCTAssertEqual(keychain.writeCount, writes)
        let out = try await uploads.processPending(accountKey: accountB)
        XCTAssertEqual(out, [ofB.id: .finalizedAndDeleted(status: "transcribing")])
        XCTAssertNil(try j.recording(unowned.id)?.accountKey, "still waits for the person")
    }

    /// An older browser sign-in never replaces a newer session: starting another cancels its
    /// listener, and one whose authorization completes after the person signed out keeps
    /// nothing.
    func testOverlappingBrowserSignInsKeepOnlyTheNewest() async throws {
        let server = FakeAuthServer()
        server.delayNanos = 400_000_000
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        final class Redirected: @unchecked Sendable { let done = DispatchSemaphore(value: 0) }
        let redirected = Redirected()
        let finish: @Sendable (URL) -> Void = { url in
            let q = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
            var redirect = URLComponents(string: q["redirect_uri"]!)!
            redirect.queryItems = [URLQueryItem(name: "code", value: "code-fictional"), URLQueryItem(name: "state", value: q["state"])]
            let target = redirect.url!
            Task.detached {
                _ = try? await URLSession(configuration: .ephemeral).data(from: target)
                redirected.done.signal()
            }
        }
        // The person leaves the first browser tab unfinished and starts again.
        let abandoned = Task { try await store.signInWithBrowser(open: { _ in }) }
        try await Task.sleep(nanoseconds: 200_000_000)
        try await store.signInWithBrowser(open: finish)
        do { try await abandoned.value; XCTFail("the older sign-in finished") } catch is CancellationError {}
        guard case .oauth(let t) = try stored(keychain) else { return XCTFail("not signed in") }
        XCTAssertEqual(t.accessToken, "at-2")

        // A browser authorization that completes after the person signed out keeps nothing.
        let late = Task { try await store.signInWithBrowser(open: finish) }
        XCTAssertEqual(redirected.done.wait(timeout: .now() + 5), .success) // the first sign-in's redirect
        XCTAssertEqual(redirected.done.wait(timeout: .now() + 5), .success) // this one's: its exchange is under way
        try await store.signOut()
        do { try await late.value; XCTFail("the late sign-in was kept") } catch is CancellationError {}
        XCTAssertNil(try stored(keychain))
        XCTAssertEqual(server.tokenCalls, 2, "the late code was exchanged, and its tokens dropped")
        XCTAssertEqual(server.revocations.map { $0["token"] }, ["rt-3"], "and its grant revoked")
    }

    /// The browser's callback can reach the loopback listener in several TCP deliveries: the
    /// request line is read to its end before it is parsed, so a split one still signs in. A
    /// connection that closes before a whole line is closed unanswered and the sign-in keeps
    /// waiting for its callback.
    func testACallbackSplitAcrossDeliveriesStillSignsIn() async throws {
        let server = try LoopbackRedirectServer(expectedState: "state-fictional")
        try await server.start()
        /// Sends `parts` on one connection, a pause between them, then ends it.
        func send(_ parts: [String]) async throws {
            let conn = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: server.port)!, using: .tcp)
            conn.start(queue: DispatchQueue(label: "test-callback"))
            defer { conn.cancel() }
            for (i, part) in parts.enumerated() {
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                    conn.send(content: Data(part.utf8), isComplete: i == parts.count - 1,
                              completion: .contentProcessed { e in if let e { c.resume(throwing: e) } else { c.resume() } })
                }
                try await Task.sleep(nanoseconds: 100_000_000) // delivered on its own
            }
        }
        let waiting = Task { try await server.waitForCallback(timeout: 10) }
        try await send(["GET /callback?code=code-stray&st"]) // ends before its line does
        try await send(["GET /callb", "ack?code=code-fictional&state=state-fictional HT", "TP/1.1\r\nHost: 127.0.0.1\r\n\r\n"])
        let callback = try await waiting.value
        XCTAssertEqual(callback, .init(code: "code-fictional", state: "state-fictional", error: nil), "the cut-off connection took nothing")
    }

    /// Discovery must name the configured issuer, and every endpoint must be HTTPS on the
    /// issuer's origin, so a tampered document cannot redirect the code or tokens.
    func testDiscoveryRejectsAnotherIssuerOrAnEndpointOffItsOrigin() async throws {
        let server = FakeAuthServer()
        let client = OAuthClient(config: FakeAuthServer.config, transport: server)
        _ = try await client.discover()
        for (key, value) in [("issuer", "https://evil.test/api/auth"), ("token_endpoint", "https://evil.test/token"),
                             ("authorization_endpoint", "http://auth.test/api/auth/oauth2/authorize"),
                             ("registration_endpoint", "https://auth.test:8443/register")] {
            let tampered = FakeAuthServer()
            tampered.metadata[key] = value
            do { _ = try await OAuthClient(config: FakeAuthServer.config, transport: tampered).discover(); XCTFail(key) } catch {}
        }
    }

    /// A refresh that finishes after a new sign-in changes nothing: its tokens are not
    /// adopted and its invalid_grant does not clear the new credential.
    func testRefreshOvertakenByANewSignInNeverOverwritesIt() async throws {
        let server = FakeAuthServer()
        server.delayNanos = 200_000_000
        let keychain = InMemoryKeychainStore()
        let store = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        for stale in [expired(), expired(at: 7)] { // one the server refreshes, one it refuses (invalid_grant)
            try await store.signIn(tokens: stale)
            let refreshing = Task { try await store.bearer() }
            try await Task.sleep(nanoseconds: 50_000_000)
            try await store.signIn(tokens: liveTokens("at-newer"))
            _ = try? await refreshing.value
            try await Task.sleep(nanoseconds: 200_000_000)
            XCTAssertEqual(try stored(keychain)?.bearer, "at-newer")
            let b = try await store.bearer()
            XCTAssertEqual(b, "at-newer")
        }
    }

    /// The owner is the account Milton names, not the credential: a grant revoked and replaced
    /// by a new sign-in to the same account keeps the account's sync state, and its recordings
    /// upload.
    func testReplacedCredentialKeepsItsAccountsRecordings() async throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("milton-voice-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let account = backend.settingsAccountID
        let s = try makeSealedRecording(j, seconds: 1, accountKey: account)
        let auth = AuthStore(keychain: InMemoryKeychainStore(), oauth: OAuthClient(config: FakeAuthServer.config, transport: FakeAuthServer()))
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: auth)
        try await auth.signIn(tokens: liveTokens("at-first"))
        guard case .active(account, _, _, true) = try await AccountVerification.verify(auth: auth, api: api, journal: j) else {
            return XCTFail("not active")
        }
        try j.setLastSyncSeq(7)

        // The grant is revoked, and the person signs in again to the same account.
        backend.refusedBearers = ["at-first": 401]
        try await auth.signIn(tokens: liveTokens("at-second"))
        guard case .active(account, _, _, false) = try await AccountVerification.verify(auth: auth, api: api, journal: j) else {
            return XCTFail("not active")
        }
        XCTAssertEqual(try j.lastSyncSeq(), 7, "the same account keeps its sync state")
        let manager = UploadManager(journal: j, api: api, storage: backend, pause: { _ in })
        let out = try await manager.processPending(accountKey: account)
        XCTAssertEqual(out, [s.id: .finalizedAndDeleted(status: "transcribing")], "its own recording uploads")
    }

    /// A credential the voice API refuses after sign-in signs out with a plain reason, and the
    /// recording waits on this Mac as it was (no backoff, not held, nothing sent): one still
    /// refused after a refresh (revoked, or not a voice credential), and a grant the auth
    /// service will not refresh for the voice resource (`invalid_target`).
    func testRefusedCredentialSignsOutAndKeepsTheRecording() async throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("milton-voice-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let j = try RecoveryJournal(directory: tmp)
        let server = FakeAuthServer()
        let keychain = InMemoryKeychainStore()
        let auth = AuthStore(keychain: keychain, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        let backend = FakeVoiceBackend()
        backend.refusedBearers = ["at-1": 401, "at-2": 401]
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: auth)
        let uploads = UploadManager(journal: j, api: api, storage: backend, pause: { _ in })
        let account = "0b6c9e44-2f1d-4c8a-9e57-3a1b2c3d4e5f"
        let s = try makeSealedRecording(j, seconds: 1, accountKey: account)
        func untouched(_ why: String) throws {
            let rec = try XCTUnwrap(j.recording(s.id))
            XCTAssertEqual(rec.state, .encoded, why)
            XCTAssertEqual(rec.accountKey, account, why)
            XCTAssertEqual(rec.attempts, 0, why)
            XCTAssertNil(rec.nextAttemptAt, why)
            XCTAssertEqual(try j.localAudioFiles(s.id).count, 2, why)
            XCTAssertTrue(backend.created.isEmpty, why)
        }

        var live = expired()
        live.expiresAt = Date(timeIntervalSinceNow: 3600)
        try await auth.signIn(tokens: live)
        try await auth.bindAccount(account, generation: await auth.authGeneration)
        let refused = try await uploads.processPending(accountKey: account)
        XCTAssertEqual(refused, [s.id: .preserved(AuthStore.rejectedReason)])
        XCTAssertEqual(server.tokenCalls, 1, "refreshed once before giving up")
        XCTAssertNil(try stored(keychain), "signed out")
        let reason = await auth.signedOutReason
        XCTAssertEqual(reason, AuthStore.rejectedReason)
        try untouched("refused after a refresh")

        server.refreshRefusal = "invalid_target"
        try await auth.signIn(tokens: expired(at: 2))
        try await auth.bindAccount(account, generation: await auth.authGeneration)
        _ = try await uploads.processPending(accountKey: account)
        XCTAssertNil(try stored(keychain), "signed out")
        let expiry = await auth.signedOutReason
        XCTAssertTrue(expiry?.contains("Sign in again") == true, expiry ?? "")
        try untouched("refresh refused")
    }

    /// A spent grant (invalid_grant) on a pinned account still reports sign-in expiry rather
    /// than accountChanged, for both bearer() and refreshAfterUnauthorized().
    func testSpentGrantOnPinnedAccountReportsExpiryNotAccountChanged() async throws {
        let jwt = "at-spent-fictional"
        let spent = OAuthTokens(accessToken: jwt, refreshToken: "rt-spent",
                                expiresAt: Date().addingTimeInterval(-10),
                                scope: "offline_access milton:voice", clientID: "client-fictional-1",
                                tokenEndpoint: "https://auth.test/api/auth/oauth2/token")
        let server = FakeAuthServer()
        // Spend rt-1 once so FakeAuthServer has a non-matching/spent token and returns invalid_grant for rt-spent.
        let kc1 = InMemoryKeychainStore()
        let s1 = AuthStore(keychain: kc1, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await s1.signIn(tokens: spent)
        let key1 = "account-exp"
        try await s1.bindAccount(key1, generation: await s1.authGeneration)
        do {
            _ = try await s1.bearer(for: .account(key1))
            XCTFail("expected sign-in expired")
        } catch VoiceError.auth(let msg) {
            XCTAssertTrue(msg.contains("expired"), msg)
        }

        let live = OAuthTokens(accessToken: jwt, refreshToken: "rt-spent",
                               expiresAt: Date().addingTimeInterval(3600),
                               scope: "offline_access milton:voice", clientID: "client-fictional-1",
                               tokenEndpoint: "https://auth.test/api/auth/oauth2/token")
        let kc2 = InMemoryKeychainStore()
        let s2 = AuthStore(keychain: kc2, oauth: OAuthClient(config: FakeAuthServer.config, transport: server))
        try await s2.signIn(tokens: live)
        let key2 = "account-exp"
        try await s2.bindAccount(key2, generation: await s2.authGeneration)
        do {
            _ = try await s2.refreshAfterUnauthorized(rejected: jwt, for: .account(key2))
            XCTFail("expected sign-in expired")
        } catch VoiceError.auth(let msg) {
            XCTAssertTrue(msg.contains("expired"), msg)
        }
    }
}
