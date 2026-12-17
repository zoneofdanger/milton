@preconcurrency import AVFoundation
import AppKit
import XCTest
@testable import MiltonVoiceCore
import MiltonVoiceTestSupport

final class UploadTests: TempDirTestCase {
    func makeManager(_ j: RecoveryJournal, _ backend: FakeVoiceBackend, accountKey: String? = "key:a") -> UploadManager {
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth(accountKey: accountKey))
        return UploadManager(journal: j, api: api, storage: backend, pause: { _ in })
    }

    /// willSleep seals locally (under 50 ms, F_FULLFSYNC, no network); wake runs crash recovery
    /// and the upload: 8 MiB chunks, a dropped connection resumed by a `bytes */N` probe (308),
    /// the final chunk's `x-goog-hash: crc32c=`, then finalize `200 transcribing` deletes the
    /// local audio.
    func testWillSleepSealsLocallyThenWakeResumesChunkedUploadAndFinalizeDeletes() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let backend = FakeVoiceBackend()
        backend.disconnectOnChunkPut = 1
        let manager = makeManager(j, backend)
        // About 9.3 MB of incompressible audio (two 8 MiB chunks) in the app's 30 s segments,
        // the last one open when the Mac sleeps.
        let s = try RecordingSession(journal: j, captureMode: .micOnly, accountKey: "key:a")
        var i: Int64 = 0
        while i < 290 * 16_000 {
            try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: i, count: 16_000))
            i += 16_000
        }
        // The app's path: its capture engine's sleep seal (here with no device attached).
        let engine = CaptureEngine(session: s) { _ in }
        try engine.prepareForTesting(micFormat: AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!, systemFormat: nil)
        let center = NotificationCenter()
        final class Box: @unchecked Sendable { var seal: RecordingSession.SealReport?; var woke = false }
        let box = Box()
        let controller = SleepSealController(center: center, onWillSleep: { box.seal = try? engine.sealForSleep() },
                                             onWake: { box.woke = true })
        let before = backend.requestCount
        center.post(name: NSWorkspace.willSleepNotification, object: nil)
        let seal = try XCTUnwrap(box.seal)
        XCTAssertLessThan(seal.seconds, 0.05, "the sleep seal is local and fast")
        XCTAssertEqual(seal.segmentsSealed, 1)
        XCTAssertGreaterThanOrEqual(seal.fullFsyncs, 1)
        XCTAssertEqual(backend.requestCount, before, "no network call while sealing for sleep")
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed)
        XCTAssertEqual(try j.recording(s.id)?.sealedReason, .willSleep)
        XCTAssertFalse(try CAFSegment.recover(URL(fileURLWithPath: j.segments(s.id).last!.path)).wasUnsealed, "header patched")

        center.post(name: NSWorkspace.didWakeNotification, object: nil)
        XCTAssertTrue(box.woke)
        _ = try CrashRecovery.recoverAll(j, cancel: Cancellation())
        let outcome = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .finalizedAndDeleted(status: "transcribing"))
        withExtendedLifetime(controller) {}

        XCTAssertGreaterThan(try XCTUnwrap(backend.created.first?["tracks"] as? [[String: Any]]).first?["bytes"] as? Int64 ?? 0,
                             Int64(UploadManager.chunkSize))
        XCTAssertEqual(backend.injectedDisconnects, 1)
        XCTAssertGreaterThanOrEqual(backend.statusProbes, 1)
        let resumes = await manager.resumes
        XCTAssertEqual(resumes, 1)
        XCTAssertTrue(backend.log.contains { $0.contains("DISCONNECT") })
        XCTAssertTrue(backend.log.contains { $0.contains("-> 308") })
        XCTAssertTrue(backend.log.contains("finalize -> 200 transcribing"))
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
        XCTAssertEqual(try j.recording(s.id)?.state, .finalized)
    }

    /// Cloud Storage took the first chunk, but the app stopped before committing its offset (a
    /// crash, or a power cut losing the commit): the journal still says 0. The next drive asks
    /// the session what it holds before sending, so no byte goes twice and none is skipped.
    func testResumedUploadAsksTheSessionFirstEvenAtOffsetZero() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        final class StopAfterFirstChunk: HTTPTransport, @unchecked Sendable {
            struct Stopped: Error {}
            let inner: FakeVoiceBackend
            let lock = NSLock()
            var stopped = false
            var bytesSent: Int64 = 0
            init(_ inner: FakeVoiceBackend) { self.inner = inner }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let result = try await inner.send(request)
                guard let body = request.httpBody, !body.isEmpty else { return result }
                let stopNow = lock.withLock { () -> Bool in
                    bytesSent += Int64(body.count)
                    defer { stopped = true }
                    return !stopped
                }
                if stopNow { throw Stopped() } // taken by Cloud Storage, never answered here
                return result
            }
        }
        let storage = StopAfterFirstChunk(backend)
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth())
        let manager = UploadManager(journal: j, api: api, storage: storage, pause: { _ in })
        await manager.setChunkSize(256 * 1024)
        let s = try makeSealedRecording(j, seconds: 20) // about 640 KB: three chunks
        _ = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(try j.uploads(s.id).map(\.confirmedOffset), [0])
        XCTAssertEqual(backend.sessions.values.first?.data.count, 256 * 1024, "Cloud Storage holds the first chunk")

        let outcome = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .finalizedAndDeleted(status: "transcribing"))
        let size = try XCTUnwrap(backend.created.first?["tracks"] as? [[String: Any]]).first?["bytes"] as? Int64
        XCTAssertEqual(storage.lock.withLock { storage.bytesSent }, size, "every byte sent exactly once")
    }

    func testCreatePayloadMatchesTheVoiceAPI() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 2, mode: .dualTrack)
        try j.insertAnchor(s.id, track: "mic", sampleIndex: 0, hostTime: HostClock.now)
        _ = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        let body = try XCTUnwrap(backend.created.first)
        XCTAssertEqual(Set(body.keys), ["recording_id", "capture_mode", "recorded_at", "tracks"],
                       "nil optionals are left out, and clock anchors stay on this Mac")
        XCTAssertEqual(body["recording_id"] as? String, s.id)
        XCTAssertEqual(body["capture_mode"] as? String, "dual_track")
        let tracks = try XCTUnwrap(body["tracks"] as? [[String: Any]])
        XCTAssertEqual(tracks.map { $0["role"] as? String }, ["mic", "system"])
        for t in tracks {
            XCTAssertEqual(Set(t.keys), ["role", "bytes", "crc32c"])
            let crc = try XCTUnwrap(t["crc32c"] as? String)
            XCTAssertTrue(crc.count == 8 && crc.hasSuffix("==") && Data(base64Encoded: crc)?.count == 4, "base64 of 4 bytes, as the server's pattern wants")
        }
        XCTAssertNotNil(ISO8601.date(body["recorded_at"] as! String))
    }

    func assertPreserved(_ mode: FakeVoiceBackend.FinalizeMode, expect: String, state: RecordingState = .uploaded,
                         file: StaticString = #filePath, line: UInt = #line) async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent(UUID().uuidString))
        let backend = FakeVoiceBackend()
        backend.finalizeMode = mode
        let s = try makeSealedRecording(j, seconds: 2)
        let outcome = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .preserved(expect), file: file, line: line)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2, "segment and FLAC kept", file: file, line: line)
        XCTAssertEqual(try j.recording(s.id)?.state, state, file: file, line: line)
    }

    /// A 5xx is transient: the audio stays and the recording waits (backing off) instead of
    /// being retried on every pass.
    func testFinalize500KeepsLocalAudioAndBacksOff() async throws {
        try await assertPreserved(.error(500, "server_unavailable", [:]), expect: "server_unavailable")
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("backoff"))
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .error(503, "server_unavailable", [:])
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 1)
        let first = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(first, [s.id: .preserved("server_unavailable")])
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.attempts, 1)
        XCTAssertGreaterThan(rec.nextAttemptAt ?? 0, Date().timeIntervalSince1970 + 30)
        let second = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(second, [:], "waits out its backoff")
    }

    /// A refusal retrying cannot fix is held for the person, not retried every 5 minutes.
    func testFinalize422InvalidFLACKeepsLocalAudio() async throws {
        try await assertPreserved(.error(422, "invalid_flac", ["track": "mic", "reason": "not_flac"]), expect: "invalid_flac (mic)",
                                  state: .needsAttention)
    }

    func testFinalizeQuotaPausedKeepsLocalAudioThenRetryDeletes() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .status("quota_paused")
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 2)
        let o1 = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(o1, .preserved("quota_paused"))
        XCTAssertEqual(try j.recording(s.id)?.state, .quotaPaused)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        let o2 = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(o2, [:], "paused recordings wait for Retry")
        backend.finalizeMode = .status("transcribing")
        let o3 = await manager.retry(s.id, accountKey: "key:a")
        XCTAssertEqual(o3, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
    }

    func testUnacceptedFinalizeStatusKeepsLocalAudio() async throws {
        try await assertPreserved(.status("failed"), expect: "failed", state: .needsAttention)
    }

    /// Finalize answered `failed` (say its first answer was lost and transcription then
    /// failed): Retry asks Milton to transcribe its copy again instead of asking finalize,
    /// which would only answer `failed` again, and the local audio goes only once finalize
    /// says Milton holds it. When Milton no longer has the audio, the intact copy on this Mac
    /// is offered as Upload again, which sends it as a new recording.
    func testRetryOfARecordingMiltonFailedAsksMiltonToRetry() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .status("failed")
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 1)
        let held = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(held, .preserved("failed"))
        XCTAssertEqual(try j.recording(s.id)?.state, .needsAttention)
        backend.retryAnswer = (200, ["status": "transcribing"])
        backend.finalizeMode = .status("transcribing")
        let retried = await manager.retry(s.id, accountKey: "key:a")
        XCTAssertEqual(retried, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertEqual(backend.log.filter { $0.hasPrefix("retry") || $0.hasPrefix("finalize") },
                       ["finalize -> 200 failed", "retry -> 200 transcribing", "finalize -> 200 transcribing"])
        XCTAssertEqual(try j.localAudioFiles(s.id), [])

        let gone = try makeSealedRecording(j, seconds: 1)
        backend.finalizeMode = .status("failed")
        _ = await manager.process(gone.id, accountKey: "key:a")
        backend.retryAnswer = (409, ["error": "audio_gone", "message": "Gone."])
        let o = await manager.retry(gone.id, accountKey: "key:a")
        XCTAssertEqual(o, .preserved("audio_gone"))
        XCTAssertEqual(try j.recording(gone.id)?.state, .deletedOnServer)
        XCTAssertEqual(try j.recording(gone.id)?.holdReason, .audioGone)
        XCTAssertEqual(try j.localAudioFiles(gone.id).count, 2, "kept")
        backend.finalizeMode = .status("transcribing")
        let again = await manager.retry(gone.id, accountKey: "key:a")
        XCTAssertEqual(again, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertNotEqual(try j.recording(gone.id)?.serverID, gone.id, "a new recording")
    }

    /// When Milton will never transcribe its copy (retried as often as it allows, or its audio
    /// gone), an intact copy on this Mac is offered as Upload again, which sends it as a new
    /// recording; a copy that changed since it was recorded is held damaged under a new id,
    /// never offered as an upload that could not pass its check.
    func testRetryThatMiltonWillNeverRunOffersThisMacsCopyByItsState() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .status("failed")
        let manager = makeManager(j, backend)
        let limited = try makeSealedRecording(j, seconds: 1)
        _ = await manager.process(limited.id, accountKey: "key:a")
        backend.retryAnswer = (429, ["error": "retry_limit", "message": "Limit."])
        let limit = await manager.retry(limited.id, accountKey: "key:a")
        XCTAssertEqual(limit, .preserved("retry_limit"))
        XCTAssertEqual(try j.recording(limited.id)?.holdReason, .retryLimit)
        // What Retry does reads the hold, never the words: a later error written over them
        // changes nothing, and the schema refuses a hold outside its own state.
        try j.setError(limited.id, "a later error")
        XCTAssertThrowsError(try j.run("UPDATE recordings SET state='sealed' WHERE id=?", [.text(limited.id)]))
        backend.finalizeMode = .status("transcribing")
        let again = await manager.retry(limited.id, accountKey: "key:a")
        XCTAssertEqual(again, .finalizedAndDeleted(status: "transcribing"), "Upload again, not another retry Milton would refuse")
        XCTAssertNotEqual(try j.recording(limited.id)?.serverID, limited.id)

        let changed = try makeSealedRecording(j, seconds: 1)
        backend.finalizeMode = .status("failed")
        _ = await manager.process(changed.id, accountKey: "key:a")
        for path in try j.segments(changed.id).map(\.path) + j.uploads(changed.id).map(\.flacPath) {
            try Data("changed".utf8).write(to: URL(fileURLWithPath: path))
        }
        backend.retryAnswer = (409, ["error": "audio_gone", "message": "Gone."])
        let damaged = await manager.retry(changed.id, accountKey: "key:a")
        XCTAssertEqual(damaged, .preserved("audio_gone_damaged"))
        let held = try XCTUnwrap(j.recording(changed.id))
        XCTAssertEqual(held.state, .damaged)
        XCTAssertNotEqual(held.serverID, changed.id, "Upload anyway would send it as a new recording")
        XCTAssertFalse(held.finalizeAttempted)
    }

    /// Milton's acceptance is claimed in the journal before any audio is deleted, in one step
    /// that checks the recording is still uploaded under the id finalize accepted. A sync
    /// tombstone (another actor) that lands first wins: the audio stays, held as deleted on
    /// Milton. Once claimed, a tombstone can no longer move it, and audio that will not go
    /// yet stays listed as accepted, removed by a later pass.
    func testAcceptedAudioIsClaimedInTheJournalBeforeItIsDeleted() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        try j.activateAccount("key:a")
        let feed = SyncFeed()
        let sync = try TranscriptSyncEngine.make(journal: j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!,
                                                                                 transport: feed, auth: StaticAuth()),
                                                 root: tmp.appendingPathComponent("Transcripts"))
        let backend = FakeVoiceBackend()
        /// Processes a tombstone for the recording as finalize's acceptance comes back.
        final class TombstoneDuringFinalize: HTTPTransport, @unchecked Sendable {
            let inner: FakeVoiceBackend, feed: SyncFeed, sync: TranscriptSyncEngine
            let lock = NSLock()
            var armed = true
            init(_ inner: FakeVoiceBackend, _ feed: SyncFeed, _ sync: TranscriptSyncEngine) { self.inner = inner; self.feed = feed; self.sync = sync }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let answer = try await inner.send(request)
                let path = request.url!.path
                if path.hasSuffix("/finalize"), lock.withLock({ defer { armed = false }; return armed }) {
                    let id = String(path.dropFirst("/v1/recordings/".count).dropLast("/finalize".count))
                    feed.serve(SyncItem(id: id, syncSeq: 1, deleted: true))
                    _ = try await sync.syncNow()
                }
                return answer
            }
        }
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!,
                                 transport: TombstoneDuringFinalize(backend, feed, sync), auth: StaticAuth())
        let manager = UploadManager(journal: j, api: api, storage: backend, pause: { _ in })
        let first = try makeSealedRecording(j, seconds: 1)
        let o1 = await manager.process(first.id, accountKey: "key:a")
        XCTAssertEqual(o1, .preserved("changed meanwhile"))
        XCTAssertEqual(try j.recording(first.id)?.state, .deletedOnServer)
        XCTAssertEqual(try j.localAudioFiles(first.id).count, 2, "the tombstone came first: the audio stays")

        // Claimed, but this Mac's files will not go yet: it stays finalized, listed with why,
        // and a tombstone now changes nothing; a later pass removes the rest.
        let second = try makeSealedRecording(j, seconds: 1)
        try Packager.encode(j, second.id, cancel: Cancellation())
        let folder = j.recordingDirectory(second.id).path
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder) }
        let o2 = await makeManager(j, backend).process(second.id, accountKey: "key:a")
        guard case .finalizedKeepingLocal(status: "transcribing", _) = o2 else { return XCTFail("\(o2)") }
        XCTAssertEqual(try j.recording(second.id)?.state, .finalized)
        XCTAssertEqual(try j.recordingsAwaitingAudioRemoval().map(\.id), [second.id])
        // Found from the audio rows by id, never by walking every finalized recording.
        let plan = try j.query("EXPLAIN QUERY PLAN " + RecoveryJournal.awaitingAudioRemovalSQL).compactMap { $0.last?.text }
        XCTAssertFalse(plan.contains { $0.contains("recordings_by_state") || $0.hasPrefix("SCAN recordings") }, "\(plan)")
        XCTAssertTrue(plan.contains { $0.hasPrefix("SEARCH recordings USING INDEX sqlite_autoindex_recordings_1 (id=?)") }, "\(plan)")
        XCTAssertTrue(try j.recording(second.id)?.lastError?.hasPrefix(RecoveryJournal.acceptedAudioLeft) == true)
        feed.serve(SyncItem(id: second.id, syncSeq: 2, deleted: true))
        let r = try await sync.syncNow()
        XCTAssertEqual(r.heldDeletedOnServer, [])
        XCTAssertEqual(try j.recording(second.id)?.state, .finalized)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder)
        let stuck = try await makeManager(j, backend).finishPendingDiscards()
        XCTAssertEqual(stuck, [:])
        XCTAssertEqual(try j.localAudioFiles(second.id), [])
        XCTAssertEqual(try j.recordingsAwaitingAudioRemoval(), [])
        XCTAssertEqual(try j.recording(second.id)?.state, .finalized)
    }

    /// Local audio is deleted only when finalize answers for this recording's own id.
    func testFinalizeAnsweringForAnotherRecordingKeepsLocalAudio() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeAnswersFor = "00000000-0000-4000-8000-000000000000"
        let s = try makeSealedRecording(j, seconds: 1)
        let outcome = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .preserved("finalize answered for another recording"))
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        XCTAssertEqual(try j.recording(s.id)?.state, .needsAttention)
    }

    /// Only Cloud Storage's resumable upload prefix may receive audio, checked when the
    /// voice API hands out a session and again before every PUT; the voice API's address must
    /// be HTTPS on meetmilton.com; and no redirect is ever followed.
    func testUploadURLsArePinnedAndRedirectsRefused() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.uploadURLPrefix = "https://storage.evil.test/upload/storage/v1/b/x/o?uploadType=resumable"
        let s = try makeSealedRecording(j, seconds: 1)
        let outcome = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        guard case .preserved(let why) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertTrue(why.contains("not Cloud Storage"), why)
        XCTAssertEqual(backend.chunkPuts + backend.statusProbes, 0, "no audio left the Mac")
        // A journaled URL is checked again before it is used.
        try j.resumeFromAttention(s.id)
        try j.run("UPDATE uploads SET upload_url='https://storage.googleapis.com.evil.test/upload/storage/v1/b/x', confirmed_offset=1, state='in_progress' WHERE recording_id=?", [.text(s.id)])
        try j.setState(s.id, .uploading, from: [.encoded])
        _ = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        XCTAssertEqual(backend.chunkPuts + backend.statusProbes, 0)
        XCTAssertTrue(VoiceEndpoints.isAllowedUploadURL(URL(string: FakeVoiceBackend.storagePrefix)!))
        XCTAssertFalse(VoiceEndpoints.isAllowedUploadURL(URL(string: "http://127.0.0.1:9000/upload")!))
        XCTAssertTrue(VoiceEndpoints.isAllowedUploadURL(URL(string: "http://127.0.0.1:9000/upload")!, allowLoopback: true))

        let def = VoiceEndpoints.defaultBaseURL
        XCTAssertEqual(VoiceEndpoints.baseURL(configured: "https://voice-staging.meetmilton.com", debugBuild: true).host, "voice-staging.meetmilton.com")
        XCTAssertEqual(VoiceEndpoints.baseURL(configured: "http://127.0.0.1:8787", debugBuild: true).port, 8787)
        for bad in ["http://voice.meetmilton.com", "https://meetmilton.com.evil.test", "https://evil.test", "https://u:p@voice.meetmilton.com",
                    "not a url"] {
            XCTAssertEqual(VoiceEndpoints.baseURL(configured: bad, debugBuild: true), def, bad)
        }
        for configured in ["https://voice-staging.meetmilton.com", "http://127.0.0.1:8787"] {
            XCTAssertEqual(VoiceEndpoints.baseURL(configured: configured, debugBuild: false), def, "a release build ignores \(configured)")
        }

        final class Box: @unchecked Sendable { var request: URLRequest?? }
        let box = Box()
        let task = URLSession.shared.dataTask(with: URL(string: "https://voice.meetmilton.com/v1/settings")!)
        NoRedirectDelegate().urlSession(URLSession.shared, task: task, willPerformHTTPRedirection: http(nil, 302, ["Location": "https://evil.test"]),
                                        newRequest: URLRequest(url: URL(string: "https://evil.test")!)) { box.request = $0 }
        XCTAssertEqual(box.request, .some(nil), "the redirect is refused")
    }

    /// 499 (like 404 and 410) means the session is gone: upload again under a new id. A
    /// session that keeps answering 308 without moving stops instead of looping.
    func testStorage499StartsOverAndStalled308Stops() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.chunkStatuses = [499]
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 1)
        let outcome = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertEqual(backend.created.count, 2, "registered again under a new id")
        XCTAssertNotEqual(try j.recording(s.id)?.serverID, s.id)

        let stalled = FakeVoiceBackend()
        stalled.stallChunks = true
        let s2 = try makeSealedRecording(j, seconds: 1)
        let o2 = await makeManager(j, stalled).process(s2.id, accountKey: "key:a")
        XCTAssertEqual(o2, .preserved("http: upload made no progress"))
        XCTAssertEqual(stalled.chunkPuts, 4, "three stalled answers allowed, then it stops")
        XCTAssertEqual(try j.localAudioFiles(s2.id).count, 2)
    }

    /// Each account uploads only its own recordings: another account's pending audio stays
    /// on this Mac untouched, one made while signed out uploads only once the person adds it,
    /// and a newly signed-in account starts with its own empty library and sync state.
    func testRecordingsUploadOnlyToTheAccountThatMadeThem() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        XCTAssertTrue(try j.activateAccount("key:a"))
        let a = try RecordingSession(journal: j, captureMode: .micOnly, accountKey: "key:a")
        try a.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 16_000))
        try a.sealAll(reason: .userStop)
        try j.setLastSyncSeq(9)
        try j.upsertLibrary(.init(id: a.id, syncSeq: 9, status: "ready", title: "A's call", recordedAt: nil, durationMs: nil, deleted: false))
        try j.upsertManifest(.init(recordingID: a.id, relativePath: "2026/12/a.md", lastSyncedSHA256: nil, syncSeq: 9, tombstoned: false, tombstonedLocalEdit: false))

        XCTAssertTrue(try j.activateAccount("key:b"), "a different account")
        XCTAssertEqual(try j.lastSyncSeq(), 0)
        XCTAssertEqual(try j.library(), [])
        XCTAssertNil(try j.manifest(a.id))
        let managerB = makeManager(j, backend, accountKey: "key:b")
        // Made while signed out: it waits until the person adds it to B.
        let b = try makeSealedRecording(j, seconds: 1, accountKey: nil)
        let waiting = try await managerB.processPending(accountKey: "key:b")
        XCTAssertEqual(waiting, [:])
        let notYours = await managerB.retry(b.id, accountKey: "key:b")
        XCTAssertEqual(notYours, .preserved("recorded while signed out"))
        XCTAssertNil(try j.recording(b.id)?.accountKey)
        XCTAssertEqual(backend.requestCount, 0)
        try j.claimUnowned(accountKey: "key:b", only: [b.id])
        let out = try await managerB.processPending(accountKey: "key:b")
        XCTAssertEqual(out, [b.id: .finalizedAndDeleted(status: "transcribing")])
        XCTAssertEqual(backend.created.map { $0["recording_id"] as? String }, [b.id], "A's audio never reached B")
        XCTAssertEqual(try j.recording(a.id)?.state, .sealed)
        XCTAssertEqual(try j.localAudioFiles(a.id).count, 1)
        let refused = await managerB.retry(a.id, accountKey: "key:b")
        XCTAssertEqual(refused, .preserved("belongs to another account"))
        XCTAssertFalse(try j.activateAccount("key:b"), "the same account changes nothing")
    }

    func testCRCMismatchIsRefusedAndLocalAudioKept() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 2)
        try Packager.encode(j, s.id, cancel: Cancellation())
        try j.run("UPDATE uploads SET crc32c='AAAAAA==' WHERE recording_id=?", [.text(s.id)])
        let outcome = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .preserved("http: chunk PUT 400"))
        XCTAssertTrue(backend.log.contains("PUT final -> 400 crc32c mismatch"))
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        XCTAssertNotEqual(try j.recording(s.id)?.state, .finalized)
    }

    /// A FLAC changed after encode is never uploaded: with intact segments it is encoded
    /// again from them; without, the recording is held for the person.
    func testLocalFLACChangedAfterEncodeIsReencodedFromIntactSegments() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 2)
        let encoded = try Packager.encode(j, s.id, cancel: Cancellation())
        let flac = try XCTUnwrap(j.uploads(s.id).first?.flacPath)
        let fh = try FileHandle(forWritingTo: URL(fileURLWithPath: flac))
        try fh.seekToEnd(); try fh.write(contentsOf: Data([1])); try fh.close()
        let outcome = await makeManager(j, backend).process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .finalizedAndDeleted(status: "transcribing"))
        let object = try XCTUnwrap(backend.objects.values.first)
        XCTAssertEqual(CRC32C.base64(CRC32C.checksum(object)), encoded[0].crc32c, "the re-encoded FLAC, not the changed one")
        XCTAssertEqual(FLACCodec.parseStreamInfo(object)?.totalSamples, 32_000)

        let s2 = try makeSealedRecording(j, seconds: 1)
        try Packager.encode(j, s2.id, cancel: Cancellation())
        try Data("changed".utf8).write(to: URL(fileURLWithPath: try XCTUnwrap(j.uploads(s2.id).first?.flacPath)))
        try Data("changed".utf8).write(to: URL(fileURLWithPath: try XCTUnwrap(j.segments(s2.id).first?.path)))
        let o2 = await makeManager(j, backend).process(s2.id, accountKey: "key:a")
        XCTAssertEqual(o2, .preserved("verification: local FLAC changed since encode"))
        XCTAssertEqual(try j.recording(s2.id)?.state, .needsAttention)

        // Encoding again never removes or replaces the changed FLAC: the new one goes beside it.
        let s3 = try makeSealedRecording(j, seconds: 1)
        try Packager.encode(j, s3.id, cancel: Cancellation())
        let changed = URL(fileURLWithPath: try XCTUnwrap(j.uploads(s3.id).first?.flacPath))
        try Data("changed".utf8).write(to: changed)
        try j.resetForReencode(s3.id)
        try Packager.encode(j, s3.id, cancel: Cancellation())
        XCTAssertEqual(try Data(contentsOf: changed), Data("changed".utf8))
        let again = URL(fileURLWithPath: try XCTUnwrap(j.uploads(s3.id).first?.flacPath))
        XCTAssertEqual(again.lastPathComponent, "mic-2.flac")
        XCTAssertEqual(try FLACCodec.decode(again), TestSignal.block(track: "mic", from: 0, count: 16_000))
    }

    func testReapedUploadIsReuploadedUnderANewIDKeepingAudio() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .error(404, "not_found", [:])
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 2)
        _ = await manager.process(s.id, accountKey: "key:a")
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertNotEqual(rec.serverID, s.id, "a new recording id for the server")
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        backend.finalizeMode = .status("transcribing")
        let o4 = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(o4, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertEqual(backend.created.last?["recording_id"] as? String, try j.recording(s.id)?.serverID)
    }

    /// Once finalize has been asked, a missing server copy may have been accepted and then
    /// deleted elsewhere: the audio is kept as deleted_on_server, never re-uploaded on its own.
    func testCopyGoneAfterFinalizeWasAskedIsNeverReuploadedOnItsOwn() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .status("quota_paused")
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 1)
        _ = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(try j.recording(s.id)?.finalizeAttempted, true)
        backend.finalizeMode = .error(404, "not_found", [:])
        let o = await manager.retry(s.id, accountKey: "key:a")
        XCTAssertEqual(o, .preserved("deleted_on_server"))
        XCTAssertEqual(try j.recording(s.id)?.state, .deletedOnServer)
        XCTAssertEqual(try j.recording(s.id)?.serverID, s.id)
        XCTAssertEqual(backend.created.count, 1, "not uploaded again")
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        let pending = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(pending, [:])
    }

    /// The upload action a recording offers comes from one place (`Recording.uploadAction`),
    /// for every state and hold reason it can be in, and Retry refuses what none is offered
    /// for: one held `no_local_audio` (neither Milton nor this Mac has its audio) gets no
    /// Upload again, keeps its id and sends nothing.
    func testOnlyAnActionThatCanSucceedIsOffered() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 1)
        typealias A = RecoveryJournal.Recording.UploadAction
        let table: [(RecordingState, HoldReason?, String?, Bool, A?)] = [
            (.recording, nil, nil, false, nil), (.sealed, nil, nil, false, .uploadNow), (.encoded, nil, nil, false, .uploadNow),
            (.uploading, nil, nil, false, .uploadNow), (.uploaded, nil, nil, true, .uploadNow), (.finalized, nil, nil, true, nil),
            (.quotaPaused, nil, "quota_paused", true, .retryPaused), (.needsAttention, nil, nil, false, .resume),
            (.needsAttention, nil, "failed", true, .retryOnMilton), (.needsAttention, .retryLimit, "failed", true, .uploadAgain),
            (.damaged, nil, nil, false, .uploadAnyway), (.deletedOnServer, nil, nil, true, .uploadAgain),
            (.deletedOnServer, .audioGone, nil, true, .uploadAgain), (.deletedOnServer, .uploadGone, nil, true, .uploadAgain),
            (.deletedOnServer, .noLocalAudio, nil, true, nil), (.discarding, nil, nil, false, nil), (.discarded, nil, nil, false, nil),
        ]
        for (state, hold, status, asked, action) in table {
            try j.run("UPDATE recordings SET state=?, hold_reason=?, server_status=?, finalize_attempted=? WHERE id=?",
                      [.text(state.rawValue), .opt(hold?.rawValue), .opt(status), .int(asked ? 1 : 0), .text(s.id)])
            XCTAssertEqual(try XCTUnwrap(j.recording(s.id)).uploadAction, action, "\(state) \(hold?.rawValue ?? "")")
        }
        try j.run("UPDATE recordings SET state='deleted_on_server', hold_reason='no_local_audio' WHERE id=?", [.text(s.id)])
        let o = await makeManager(j, backend).retry(s.id, accountKey: "key:a")
        XCTAssertEqual(o, .preserved("no_local_audio"))
        XCTAssertEqual(try j.recording(s.id)?.serverID, s.id, "no new id")
        XCTAssertEqual(try j.recording(s.id)?.state, .deletedOnServer)
        XCTAssertEqual(backend.requestCount, 0)
    }

    /// An upload session found gone never starts the upload over on its own once finalize
    /// was asked: here finalize answered `upload_incomplete`, the person then deleted the
    /// recording on the web, and the status probe's 404 arrives after sync has held it as
    /// deleted on Milton (it stays so, under its id), or before (it is held the same way).
    /// Only the person's Upload again sends it again.
    func testAGoneSessionNeverReuploadsARecordingWhoseFinalizeWasAsked() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        try j.activateAccount("key:a")
        let feed = SyncFeed()
        let sync = try TranscriptSyncEngine.make(journal: j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!,
                                                                                 transport: feed, auth: StaticAuth()),
                                                 root: tmp.appendingPathComponent("Transcripts"))
        let backend = FakeVoiceBackend()
        /// Every status probe answers 404; with `tombstone`, sync applies one first.
        final class GoneOnProbe: HTTPTransport, @unchecked Sendable {
            let inner: FakeVoiceBackend, feed: SyncFeed, sync: TranscriptSyncEngine
            let lock = NSLock()
            var tombstone: String?
            init(_ inner: FakeVoiceBackend, _ feed: SyncFeed, _ sync: TranscriptSyncEngine) { self.inner = inner; self.feed = feed; self.sync = sync }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                guard request.httpBody?.isEmpty != false else { return try await inner.send(request) }
                if let id = lock.withLock({ defer { tombstone = nil }; return tombstone }) {
                    feed.serve(SyncItem(id: id, syncSeq: 1, deleted: true))
                    _ = try await sync.syncNow()
                }
                return (Data(), http(request.url, 404))
            }
        }
        let storage = GoneOnProbe(backend, feed, sync)
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth())
        let manager = UploadManager(journal: j, api: api, storage: storage, pause: { _ in })
        for tombstoned in [true, false] {
            backend.finalizeMode = .error(409, "upload_incomplete", [:])
            let s = try makeSealedRecording(j, seconds: 1)
            _ = await manager.process(s.id, accountKey: "key:a")
            XCTAssertEqual(try j.recording(s.id)?.state, .uploading)
            XCTAssertEqual(try j.recording(s.id)?.finalizeAttempted, true)
            let created = backend.created.count
            storage.lock.withLock { storage.tombstone = tombstoned ? s.id : nil }
            let o = await manager.process(s.id, accountKey: "key:a")
            XCTAssertEqual(o, tombstoned ? .preserved("changed meanwhile") : .preserved(RecordingState.deletedOnServer.rawValue))
            let rec = try XCTUnwrap(j.recording(s.id))
            XCTAssertEqual(rec.state, .deletedOnServer)
            XCTAssertEqual(rec.serverID, s.id, "never given a new id on its own")
            XCTAssertEqual(rec.holdReason, tombstoned ? nil : .uploadGone)
            XCTAssertEqual(backend.created.count, created, "not registered again")
            XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        }
    }

    /// Discard during packaging returns promptly. Packaging a long recording (hashing its
    /// segments, encoding, decoding the FLAC back and hashing it) runs off the uploader's
    /// actor and stops at its next piece when the drive is cancelled, so the person's
    /// Discard waits for none of it: the recording is discarded, its files gone, and nothing
    /// was registered with Milton.
    func testDiscardDuringPackagingReturnsPromptly() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let manager = makeManager(j, backend)
        // Twenty minutes of audio: packaging it takes about a second here (with packaging run
        // on the actor, Discard waited 0.99 s), ten times the bound below.
        let s = try makeSealedRecording(j, seconds: 1200, segmentSeconds: 30)
        let drive = Task { await manager.process(s.id, accountKey: "key:a") }
        // Packaging has begun once its first FLAC is journaled (before the file exists).
        let deadline = Date().addingTimeInterval(10)
        while try j.uploads(s.id).isEmpty {
            guard Date() < deadline else { return XCTFail("packaging never began") }
            try await Task.sleep(nanoseconds: 1_000_000)
        }
        let started = Date()
        let discarded = try await manager.discard(s.id, reason: .discarded)
        let waited = Date().timeIntervalSince(started)
        XCTAssertTrue(discarded)
        XCTAssertLessThan(waited, 0.1, "Discard waited \(waited) s for packaging")
        let outcome = await drive.value
        XCTAssertEqual(outcome, .preserved("cancelled"))
        XCTAssertEqual(try j.recording(s.id)?.state, .discarded)
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
        XCTAssertTrue(backend.created.isEmpty, "nothing registered with Milton")
    }

    /// A Discard while the last PUT is in flight wins. Made straight in the journal (as a
    /// sync or the app could), the finishing upload cannot overwrite it; made through the
    /// uploader, it cancels the drive and waits for it. Either way nothing is marked uploaded
    /// or finalized, and the audio is gone from this Mac.
    func testDiscardDuringTheLastPutIsNeverOverwritten() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let manager = makeManager(j, backend)
        let s1 = try makeSealedRecording(j, seconds: 1)
        backend.whileChunkPutInFlight = { [backend] in
            backend.whileChunkPutInFlight = nil
            _ = try? j.discard(s1.id, reason: .discarded)
        }
        let o1 = await manager.process(s1.id, accountKey: "key:a")
        XCTAssertEqual(o1, .preserved("changed meanwhile"))
        XCTAssertEqual(try j.recording(s1.id)?.state, .discarded)
        XCTAssertEqual(try j.uploads(s1.id), [], "its upload rows, session URL included, are gone")

        final class Pending: @unchecked Sendable { var discard: Task<Bool, Error>? }
        let pending = Pending()
        let s2 = try makeSealedRecording(j, seconds: 1)
        backend.whileChunkPutInFlight = { [backend] in
            backend.whileChunkPutInFlight = nil
            pending.discard = Task { try await manager.discard(s2.id, reason: .discarded) }
            // Cut short when the Discard reaches the uploader and cancels this drive.
            try? await Task.sleep(nanoseconds: 2_000_000_000)
        }
        let o2 = await manager.process(s2.id, accountKey: "key:a")
        XCTAssertEqual(o2, .preserved("cancelled"))
        let discarded = try await XCTUnwrap(pending.discard).value
        XCTAssertTrue(discarded)
        XCTAssertEqual(try j.recording(s2.id)?.state, .discarded)
        XCTAssertEqual(try j.localAudioFiles(s2.id), [])
        XCTAssertEqual(backend.chunkPuts, 2)
        XCTAssertFalse(backend.log.contains { $0.hasPrefix("finalize") }, "never finalized")
    }

    /// A Discard during a chunk PUT ends it as URLSession does, with `URLError(.cancelled)`:
    /// that is the person's cancellation, not a dropped connection, so the drive stops at once
    /// with no retry, pause or status probe, and the recording ends discarded.
    func testDiscardCancellingAChunkPutIsNotRetried() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        final class CancelledPut: HTTPTransport, @unchecked Sendable {
            let inner: FakeVoiceBackend
            let lock = NSLock()
            var onFirstPut: (@Sendable () -> Void)?
            init(_ inner: FakeVoiceBackend) { self.inner = inner }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                guard request.httpBody?.isEmpty == false, let hook = lock.withLock({ () -> (@Sendable () -> Void)? in
                    defer { onFirstPut = nil }
                    return onFirstPut
                }) else { return try await inner.send(request) }
                hook()
                // In flight until the Discard cancels the drive, then answered as URLSession would.
                let deadline = Date().addingTimeInterval(5)
                while !Task.isCancelled, Date() < deadline { try? await Task.sleep(nanoseconds: 1_000_000) }
                throw URLError(.cancelled)
            }
        }
        let storage = CancelledPut(backend)
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth())
        final class Pauses: @unchecked Sendable { let lock = NSLock(); var count = 0 }
        let pauses = Pauses()
        let manager = UploadManager(journal: j, api: api, storage: storage, pause: { _ in pauses.lock.withLock { pauses.count += 1 } })
        let s = try makeSealedRecording(j, seconds: 1)
        final class Pending: @unchecked Sendable { var discard: Task<Bool, Error>? }
        let pending = Pending()
        storage.onFirstPut = { pending.discard = Task { try await manager.discard(s.id, reason: .discarded) } }
        let outcome = await manager.process(s.id, accountKey: "key:a")
        XCTAssertEqual(outcome, .preserved("cancelled"))
        let discarded = try await XCTUnwrap(pending.discard).value
        XCTAssertTrue(discarded)
        XCTAssertEqual(try j.recording(s.id)?.state, .discarded)
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
        let resumes = await manager.resumes
        XCTAssertEqual(resumes, 0, "not retried")
        XCTAssertEqual(pauses.lock.withLock { pauses.count }, 0, "never paused")
        XCTAssertEqual(backend.statusProbes, 0, "never probed")
        XCTAssertFalse(backend.log.contains { $0.hasPrefix("finalize") }, "never finalized")
    }

    /// Switching accounts while an upload is in flight stops before finalize or re-upload:
    /// account A's recording is never finalized under account B and keeps its local audio.
    func testAccountSwitchMidUploadNeverFinalizesOrReuploadsUnderNewAccount() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let keyB = "at-account-b"
        let auth = AuthStore(keychain: InMemoryKeychainStore(),
                             oauth: OAuthClient(transport: ScriptedTransport([])))
        try await auth.signIn(tokens: liveTokens("at-account-a"))
        let accountA = "account-a"
        try await auth.bindAccount(accountA, generation: await auth.authGeneration)
        let backend = FakeVoiceBackend()
        final class SwitchOnChunk: HTTPTransport, @unchecked Sendable {
            let inner: FakeVoiceBackend
            let auth: AuthStore
            let keyB: String
            let lock = NSLock()
            var switched = false
            var authHeaders: [String] = []
            init(inner: FakeVoiceBackend, auth: AuthStore, keyB: String) {
                self.inner = inner; self.auth = auth; self.keyB = keyB
            }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                if let h = request.value(forHTTPHeaderField: "Authorization") {
                    lock.withLock { authHeaders.append(h) }
                }
                let result = try await inner.send(request)
                if request.url?.host == "storage.googleapis.com" {
                    let shouldSwitch = lock.withLock { () -> Bool in
                        if switched { return false }
                        switched = true
                        return true
                    }
                    if shouldSwitch {
                        try await auth.signOut()
                        try await auth.signIn(tokens: liveTokens(keyB))
                    }
                }
                return result
            }
        }
        let spy = SwitchOnChunk(inner: backend, auth: auth, keyB: keyB)
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: spy, auth: auth)
        let manager = UploadManager(journal: j, api: api, storage: spy, pause: { _ in })
        let s = try makeSealedRecording(j, seconds: 1, accountKey: accountA)

        let outcome = await manager.process(s.id, accountKey: accountA)
        XCTAssertEqual(outcome, .preserved("account changed"))
        XCTAssertFalse(spy.authHeaders.contains("Bearer \(keyB)"), "zero API calls may use account B's token")
        XCTAssertEqual(backend.created.count, 1, "must not re-create under account B")
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.accountKey, accountA)
        XCTAssertEqual(rec.serverID, s.id)
        XCTAssertEqual(rec.finalizeAttempted, false)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2, "local audio stays intact for account A")
    }

    /// Switching accounts while an OAuth token refresh is in flight for finalize maps to
    /// accountChanged, sends zero requests under B, and resets finalize_attempted so A can
    /// recover cleanly later.
    func testAccountSwitchDuringFinalizeOAuthRefreshResetsFinalizeAttempted() async throws {
        let j = try RecoveryJournal(directory: tmp)
        func jwt(_ sub: String) -> String {
            let h = PKCE.base64url(json(["alg": "EdDSA"]))
            let p = PKCE.base64url(json(["iss": "https://auth.test/api/auth", "sub": sub]))
            return "\(h).\(p).sig"
        }
        let keyB = "at-account-b"
        final class SwitchDuringRefresh: HTTPTransport, @unchecked Sendable {
            weak var auth: AuthStore?
            let keyB: String
            let freshToken: String
            init(keyB: String, freshToken: String) { self.keyB = keyB; self.freshToken = freshToken }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                try await auth?.signIn(tokens: liveTokens(keyB))
                return (json(["access_token": freshToken, "refresh_token": "rt-2", "expires_in": 3600]), http(request.url, 200))
            }
        }
        let switcher = SwitchDuringRefresh(keyB: keyB, freshToken: jwt("user-a"))
        let auth = AuthStore(keychain: InMemoryKeychainStore(),
                             oauth: OAuthClient(config: FakeAuthServer.config, transport: switcher))
        switcher.auth = auth
        try await auth.signIn(tokens: OAuthTokens(
            accessToken: jwt("user-a"), refreshToken: "rt-1",
            expiresAt: Date().addingTimeInterval(-10), scope: "offline_access milton:voice",
            clientID: "client-1", tokenEndpoint: "https://auth.test/api/auth/oauth2/token"))
        let accountA = "account-a"
        try await auth.bindAccount(accountA, generation: await auth.authGeneration)
        let backend = FakeVoiceBackend()
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: backend, auth: auth)
        let manager = UploadManager(journal: j, api: api, storage: backend, pause: { _ in })
        let s = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        try Packager.encode(j, s.id, cancel: Cancellation())
        try j.setState(s.id, .uploaded, from: [.encoded])

        let outcome = await manager.process(s.id, accountKey: accountA)
        XCTAssertEqual(outcome, .preserved("account changed"))
        XCTAssertEqual(backend.requestCount, 0, "no finalize call sent under account B")
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.state, .uploaded)
        XCTAssertEqual(rec.finalizeAttempted, false, "finalize_attempted reset because finalize never left")
        XCTAssertEqual(rec.attempts, 0, "account switch does not incur retry backoff")
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
    }

    /// Repeated SessionGone (404/499), 409 recording_exists, and 409 upload_incomplete all back
    /// off instead of looping every pass.
    func testRepeatedSessionGoneBacksOff() async throws {
        let t0 = 1_700_000_000.0
        // 1) Finalize 404 SessionGone
        let j1 = try RecoveryJournal(directory: tmp.appendingPathComponent("j1"))
        let b1 = FakeVoiceBackend()
        b1.finalizeMode = .error(404, "not_found", [:])
        let m1 = UploadManager(journal: j1,
                               api: VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: b1, auth: StaticAuth()),
                               storage: b1, pause: { _ in }, now: { t0 })
        let s1 = try makeSealedRecording(j1, seconds: 1)
        let o1 = await m1.process(s1.id, accountKey: "key:a")
        XCTAssertEqual(o1, .preserved("reupload"))
        let r1 = try XCTUnwrap(j1.recording(s1.id))
        XCTAssertGreaterThanOrEqual(r1.attempts, 1)
        XCTAssertGreaterThan(r1.nextAttemptAt ?? 0, t0)
        let p1 = try await m1.processPending(accountKey: "key:a")
        XCTAssertEqual(p1, [:])

        // 2) Repeated chunk 499 SessionGone
        let j2 = try RecoveryJournal(directory: tmp.appendingPathComponent("j2"))
        let b2 = FakeVoiceBackend()
        b2.chunkStatuses = [499, 499]
        let m2 = UploadManager(journal: j2,
                               api: VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: b2, auth: StaticAuth()),
                               storage: b2, pause: { _ in }, now: { t0 })
        let s2 = try makeSealedRecording(j2, seconds: 1)
        let o2 = await m2.process(s2.id, accountKey: "key:a")
        XCTAssertEqual(o2, .preserved("reupload"))
        let r2 = try XCTUnwrap(j2.recording(s2.id))
        XCTAssertGreaterThanOrEqual(r2.attempts, 1)
        XCTAssertGreaterThan(r2.nextAttemptAt ?? 0, t0)

        // 3) Repeated 409 recording_exists
        let j3 = try RecoveryJournal(directory: tmp.appendingPathComponent("j3"))
        let b3 = FakeVoiceBackend()
        b3.createError = (409, "recording_exists")
        let m3 = UploadManager(journal: j3,
                               api: VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: b3, auth: StaticAuth()),
                               storage: b3, pause: { _ in }, now: { t0 })
        let s3 = try makeSealedRecording(j3, seconds: 1)
        let o3 = await m3.process(s3.id, accountKey: "key:a")
        XCTAssertEqual(o3, .preserved("reupload"))
        let r3 = try XCTUnwrap(j3.recording(s3.id))
        XCTAssertGreaterThanOrEqual(r3.attempts, 1)
        XCTAssertGreaterThan(r3.nextAttemptAt ?? 0, t0)

        // 4) Finalize 409 upload_incomplete
        let j4 = try RecoveryJournal(directory: tmp.appendingPathComponent("j4"))
        let b4 = FakeVoiceBackend()
        b4.finalizeMode = .error(409, "upload_incomplete", [:])
        let m4 = UploadManager(journal: j4,
                               api: VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: b4, auth: StaticAuth()),
                               storage: b4, pause: { _ in }, now: { t0 })
        let s4 = try makeSealedRecording(j4, seconds: 1)
        let o4 = await m4.process(s4.id, accountKey: "key:a")
        XCTAssertEqual(o4, .preserved("upload_incomplete"))
        let r4 = try XCTUnwrap(j4.recording(s4.id))
        XCTAssertGreaterThanOrEqual(r4.attempts, 1)
        XCTAssertGreaterThan(r4.nextAttemptAt ?? 0, t0)
        let p4 = try await m4.processPending(accountKey: "key:a")
        XCTAssertEqual(p4, [:])
    }

    /// A Discard never waits for a whole intactness scan, and a stopped scan is never read as
    /// changed audio: a cancelled check throws `CancellationError` at its next file, and work
    /// on `FileWork` that ignores its token still comes back cancelled.
    func testACancelledCheckIsCancellationNotChangedAudio() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, segmentSeconds: 1)
        let stopped = Cancellation()
        stopped.cancel()
        XCTAssertThrowsError(try UploadManager.segmentsIntact(j, s.id, cancel: stopped)) { XCTAssertTrue($0 is CancellationError, "\($0)") }
        XCTAssertThrowsError(try UploadManager.localAudioIntact(j, s.id, cancel: stopped)) { XCTAssertTrue($0 is CancellationError, "\($0)") }
        XCTAssertTrue(try UploadManager.segmentsIntact(j, s.id, cancel: Cancellation()))
        let ignoring = Task { try await FileWork.run { _ in Thread.sleep(forTimeInterval: 0.2); return true } }
        ignoring.cancel()
        do { _ = try await ignoring.value; XCTFail("a cancelled run answered") } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
    }
}
