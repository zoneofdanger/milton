import Foundation
import XCTest
@testable import MiltonVoice
@testable import MiltonVoiceCore
import MiltonVoiceTestSupport

/// The app's coordinator (`AppModel`) on the core's fakes: a journal and transcripts folder in
/// a temporary folder, an in-memory Keychain, the voice API, Cloud Storage and `GET /v1/sync`
/// in process, and defaults of the test's own. No audio device, browser or network is used:
/// a sign-in is the tokens a browser sign-in keeps, and a recording is written as capture
/// writes one.
final class AppModelTests: TempDirTestCase {
    static let accountA = "0b6f3e2a-5c1d-4e8f-9a7b-2c3d4e5f6a7b"
    static let accountB = "7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a"

    /// The voice API and Cloud Storage (`FakeVoiceBackend`) with `GET /v1/sync`, which lists
    /// each recording a bearer created, ready, with a transcript.
    final class Milton: HTTPTransport, @unchecked Sendable {
        let voice = FakeVoiceBackend()
        private let lock = NSLock()
        private var createdBy: [String: [String]] = [:]

        init() {
            voice.settingsByBearer = ["at-a": AppModelTests.accountA, "at-b": AppModelTests.accountB]
        }

        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let bearer = request.value(forHTTPHeaderField: "Authorization").map { String($0.dropFirst(7)) } ?? ""
            if request.url?.path == "/v1/sync" { return sync(request, bearer: bearer) }
            let answer = try await voice.send(request)
            if request.httpMethod == "POST", request.url?.path == "/v1/recordings", answer.1.statusCode == 201,
               let body = try? JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any],
               let id = body["recording_id"] as? String {
                lock.withLock { createdBy[bearer, default: []].append(id) }
            }
            return answer
        }

        private func sync(_ request: URLRequest, bearer: String) -> (Data, HTTPURLResponse) {
            let after = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?
                .first { $0.name == "after_seq" }?.value.flatMap { Int64($0) } ?? 0
            let ids = lock.withLock { createdBy[bearer] ?? [] }
            let items: [[String: Any]] = ids.enumerated().compactMap { n, id in
                let seq = Int64(n + 1)
                guard seq > after else { return nil }
                return ["id": id, "sync_seq": seq, "deleted": false, "status": "ready", "title": "Planning call",
                        "recorded_at": "2026-12-15T17:05:00.000Z", "duration_ms": 2_000,
                        "markdown": "# Planning call\n\n[00:00:00] You: Hello.\n"]
            }
            return (json(["items": items, "next_seq": max(after, Int64(ids.count)), "has_more": false]), http(request.url, 200))
        }
    }

    private var suite: String!
    var transcripts: URL { tmp.appendingPathComponent("Transcripts") }

    override func tearDownWithError() throws {
        if let suite { UserDefaults.standard.removePersistentDomain(forName: suite) }
        try super.tearDownWithError()
    }

    /// A model launched as the app launches it, on `milton`, with nothing kept from before.
    @MainActor
    private func launch(_ milton: Milton) async throws -> AppModel {
        suite = "milton-voice-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.register(defaults: ["transcriptsFolder": transcripts.path]) // in memory, never written
        let lock = try XCTUnwrap(InstanceLock.acquire(directory: tmp.appendingPathComponent("MiltonVoice")))
        let auth = AuthStore(keychain: InMemoryKeychainStore(), oauth: OAuthClient(transport: ScriptedTransport([])))
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: milton, auth: auth)
        let model = AppModel(instance: .success(lock), auth: auth, api: api, storage: milton, defaults: defaults)
        await model.launching?.value
        return model
    }

    /// What a browser sign-in leaves: its tokens kept; then the pass that has Milton confirm them.
    @MainActor
    private func signIn(_ model: AppModel, bearer: String) async throws {
        try await model.auth.signIn(tokens: liveTokens(bearer))
        await model.recoverAndUpload()
    }

    /// Two seconds of mic audio, written and sealed as a recording's capture does.
    @MainActor
    private func record(_ model: AppModel, account: String?) async throws -> String {
        let store = try XCTUnwrap(model.store)
        let s = try await store.newRecording(captureMode: .micOnly, accountKey: account)
        try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 32_000))
        _ = try s.sealAll(reason: .userStop)
        return s.id
    }

    @MainActor
    func testFirstLaunchSignedOutShowsNothingWrongAndCallsNoOne() async throws {
        let milton = Milton()
        let model = try await launch(milton)
        XCTAssertNotNil(model.store)
        XCTAssertNil(model.unavailable)
        XCTAssertNil(model.signedIn)
        XCTAssertNil(model.accountKey)
        XCTAssertEqual(model.statusLine, "Signed out")
        XCTAssertEqual(model.notices, [])
        XCTAssertTrue(model.recent.isEmpty && model.onThisMac.isEmpty && model.otherAccount.isEmpty)
        XCTAssertNil(model.settings)
        XCTAssertEqual(milton.voice.requestCount, 0)
        // No transcripts folder is made before there is a transcript to put in it.
        XCTAssertFalse(FileManager.default.fileExists(atPath: transcripts.path))
    }

    @MainActor
    func testARecordingUploadsAndItsTranscriptIsListedAndWritten() async throws {
        let milton = Milton()
        let model = try await launch(milton)
        try await signIn(model, bearer: "at-a")
        XCTAssertEqual(model.signedIn, "Signed in with Milton")
        XCTAssertEqual(model.accountKey, Self.accountA)
        XCTAssertEqual(model.settings?.accountId, Self.accountA)

        let id = try await record(model, account: model.accountKey)
        await model.refreshLocal()
        XCTAssertEqual(model.waiting.map(\.id), [id])
        XCTAssertEqual(model.statusLine, "1 waiting to upload")

        await model.recoverAndUpload() // as the end of a capture starts it
        XCTAssertEqual(milton.voice.log.last, "finalize -> 200 transcribing")
        XCTAssertTrue(model.waiting.isEmpty)
        XCTAssertEqual(model.statusLine, "All recordings uploaded")
        let serverID = try XCTUnwrap(model.recent.first?.id)
        XCTAssertEqual(model.recent.map(\.status), ["ready"])
        let found = await model.fileURL(serverID)
        let file = try XCTUnwrap(found)
        XCTAssertTrue(file.path.hasPrefix(transcripts.path))
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "# Planning call\n\n[00:00:00] You: Hello.\n")
        XCTAssertEqual(model.notices, [])
    }

    @MainActor
    func testAnotherAccountsSignInShowsNoneOfThePreviousAccountsState() async throws {
        let milton = Milton()
        milton.voice.finalizeMode = .status("quota_paused") // held on this Mac for account A
        let model = try await launch(milton)
        try await signIn(model, bearer: "at-a")
        let id = try await record(model, account: Self.accountA)
        await model.recoverAndUpload()
        XCTAssertEqual(model.attention.map(\.id), [id])
        XCTAssertEqual(model.recent.count, 1)
        XCTAssertEqual(model.settings?.accountId, Self.accountA)

        // Signed in again, and Milton has not yet said which account it is: nothing of A's
        // library, held recordings or settings is shown meanwhile.
        milton.voice.bearersWithoutAccount = ["at-b"]
        try await signIn(model, bearer: "at-b")
        XCTAssertEqual(model.signedIn, "Signed in with Milton")
        XCTAssertNil(model.accountKey)
        XCTAssertNil(model.settings)
        XCTAssertTrue(model.attention.isEmpty && model.recent.isEmpty)
        XCTAssertEqual(model.otherAccount.map(\.id), [id])
        XCTAssertEqual(model.statusLine, "Waiting for Milton to confirm the account: 1 recording(s) wait on this Mac")

        milton.voice.bearersWithoutAccount = []
        await model.recoverAndUpload() // the next pass: Milton names account B
        XCTAssertEqual(model.accountKey, Self.accountB)
        XCTAssertEqual(model.settings?.accountId, Self.accountB)
        XCTAssertTrue(model.attention.isEmpty && model.waiting.isEmpty && model.recent.isEmpty && model.stillOnMilton.isEmpty)
        XCTAssertEqual(model.otherAccount.map(\.id), [id]) // kept on this Mac, never uploaded as B
        XCTAssertEqual(model.statusLine, "1 from another account")
        let page = await model.libraryPage(titleContains: "", filter: .all, limit: 200)
        XCTAssertEqual(page.total, 0)
        XCTAssertEqual(milton.voice.created.count, 1)
    }
}
