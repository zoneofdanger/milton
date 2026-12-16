import AppKit
import XCTest
@testable import MiltonVoiceCore

final class UploadTests: TempDirTestCase {
    func makeManager(_ j: RecoveryJournal, _ backend: FakeVoiceBackend) -> UploadManager {
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth())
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
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        var i: Int64 = 0
        while i < 290 * 16_000 {
            try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: i, count: 16_000))
            i += 16_000
        }
        let center = NotificationCenter()
        final class Box: @unchecked Sendable { var seal: RecordingSession.SealReport?; var woke = false }
        let box = Box()
        let controller = SleepSealController(center: center, onWillSleep: { box.seal = try? s.sealAll(reason: "will_sleep") },
                                             onWake: { box.woke = true })
        let before = backend.requestCount
        center.post(name: NSWorkspace.willSleepNotification, object: nil)
        let seal = try XCTUnwrap(box.seal)
        XCTAssertLessThan(seal.seconds, 0.05, "the sleep seal is local and fast")
        XCTAssertEqual(seal.segmentsSealed, 1)
        XCTAssertGreaterThanOrEqual(seal.fullFsyncs, 1)
        XCTAssertEqual(backend.requestCount, before, "no network call while sealing for sleep")
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed)
        XCTAssertEqual(try j.recording(s.id)?.sealedReason, "will_sleep")
        XCTAssertFalse(try CAFSegment.recover(URL(fileURLWithPath: j.segments(s.id).last!.path)).wasUnsealed, "header patched")

        center.post(name: NSWorkspace.didWakeNotification, object: nil)
        XCTAssertTrue(box.woke)
        _ = try CrashRecovery.recoverAll(j)
        let outcome = await manager.process(s.id)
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

    func testCreatePayloadMatchesTheVoiceAPI() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 2, mode: .dualTrack)
        try s.addAnchor(track: "mic", sampleIndex: 0, hostTime: HostClock.ticks(seconds: try j.recording(s.id)!.startHostSeconds))
        _ = await makeManager(j, backend).process(s.id)
        let body = try XCTUnwrap(backend.created.first)
        XCTAssertEqual(Set(body.keys), ["recording_id", "capture_mode", "recorded_at", "time_anchors", "tracks"], "nil optionals are left out")
        XCTAssertEqual(body["recording_id"] as? String, s.id)
        XCTAssertEqual(body["capture_mode"] as? String, "dual_track")
        let tracks = try XCTUnwrap(body["tracks"] as? [[String: Any]])
        XCTAssertEqual(tracks.map { $0["role"] as? String }, ["mic", "system"])
        for t in tracks {
            XCTAssertEqual(Set(t.keys), ["role", "bytes", "crc32c"])
            let crc = try XCTUnwrap(t["crc32c"] as? String)
            XCTAssertTrue(crc.count == 8 && crc.hasSuffix("==") && Data(base64Encoded: crc)?.count == 4, "base64 of 4 bytes, as the server's pattern wants")
        }
        let anchors = try XCTUnwrap(body["time_anchors"] as? [[String: Any]])
        XCTAssertEqual(Set(anchors[0].keys), ["track_ms", "wall_time"])
        XCTAssertEqual(anchors[0]["track_ms"] as? Int, 0)
        XCTAssertNotNil(ISO8601.date(body["recorded_at"] as! String))
    }

    func assertPreserved(_ mode: FakeVoiceBackend.FinalizeMode, expect: String, state: RecordingState = .uploaded,
                         file: StaticString = #filePath, line: UInt = #line) async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent(UUID().uuidString))
        let backend = FakeVoiceBackend()
        backend.finalizeMode = mode
        let s = try makeSealedRecording(j, seconds: 2)
        let outcome = await makeManager(j, backend).process(s.id)
        XCTAssertEqual(outcome, .preserved(expect), file: file, line: line)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2, "segment and FLAC kept", file: file, line: line)
        XCTAssertEqual(try j.recording(s.id)?.state, state, file: file, line: line)
    }

    func testFinalize500KeepsLocalAudio() async throws {
        try await assertPreserved(.error(500, "server_unavailable", [:]), expect: "server_unavailable")
    }

    func testFinalize422InvalidFLACKeepsLocalAudio() async throws {
        try await assertPreserved(.error(422, "invalid_flac", ["track": "mic", "reason": "not_flac"]), expect: "invalid_flac (mic)")
    }

    func testFinalizeQuotaPausedKeepsLocalAudioThenRetryDeletes() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .status("quota_paused")
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 2)
        let o1 = await manager.process(s.id)
        XCTAssertEqual(o1, .preserved("quota_paused"))
        XCTAssertEqual(try j.recording(s.id)?.state, .quotaPaused)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        let o2 = await manager.processPending()
        XCTAssertEqual(o2, [:], "paused recordings wait for Retry")
        backend.finalizeMode = .status("transcribing")
        let o3 = await manager.retryQuotaPaused(s.id)
        XCTAssertEqual(o3, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
    }

    func testUnacceptedFinalizeStatusKeepsLocalAudio() async throws {
        try await assertPreserved(.status("failed"), expect: "finalize status failed")
    }

    func testCRCMismatchIsRefusedAndLocalAudioKept() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 2)
        try Packager.encode(j, s.id)
        try j.run("UPDATE uploads SET crc32c='AAAAAA==' WHERE recording_id=?", [.text(s.id)])
        let outcome = await makeManager(j, backend).process(s.id)
        XCTAssertEqual(outcome, .preserved("http: chunk PUT 400"))
        XCTAssertTrue(backend.log.contains("PUT final -> 400 crc32c mismatch"))
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        XCTAssertNotEqual(try j.recording(s.id)?.state, .finalized)
    }

    func testLocalFLACChangedAfterEncodeIsNotUploaded() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let s = try makeSealedRecording(j, seconds: 2)
        try Packager.encode(j, s.id)
        let flac = try XCTUnwrap(j.uploads(s.id).first?.flacPath)
        let fh = try FileHandle(forWritingTo: URL(fileURLWithPath: flac))
        try fh.seekToEnd(); try fh.write(contentsOf: Data([1])); try fh.close()
        let outcome = await makeManager(j, backend).process(s.id)
        XCTAssertEqual(outcome, .preserved("verification: local FLAC changed since encode"))
        XCTAssertEqual(backend.chunkPuts, 0)
    }

    func testReapedUploadIsReuploadedUnderANewIDKeepingAudio() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        backend.finalizeMode = .error(404, "not_found", [:])
        let manager = makeManager(j, backend)
        let s = try makeSealedRecording(j, seconds: 2)
        _ = await manager.process(s.id)
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertNotEqual(rec.serverID, s.id, "a new recording id for the server")
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        backend.finalizeMode = .status("transcribing")
        let o4 = await manager.process(s.id)
        XCTAssertEqual(o4, .finalizedAndDeleted(status: "transcribing"))
        XCTAssertEqual(backend.created.last?["recording_id"] as? String, try j.recording(s.id)?.serverID)
    }
}
