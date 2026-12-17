@preconcurrency import AVFoundation
import XCTest
@testable import MiltonVoiceCore
import MiltonVoiceTestSupport

final class JournalTests: TempDirTestCase {
    func testWALFullSyncAndTimeMachineExclusion() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("MiltonVoice"))
        XCTAssertEqual(try j.pragma("journal_mode"), "wal")
        XCTAssertEqual(try j.pragma("synchronous"), "2", "FULL")
        XCTAssertEqual(try j.pragma("fullfsync"), "1")
        XCTAssertEqual(try j.pragma("checkpoint_fullfsync"), "1")
        XCTAssertTrue(try j.isExcludedFromBackup())
        XCTAssertEqual(j.url.lastPathComponent, "journal.db")
        XCTAssertEqual(try RecoveryJournal.defaultDirectory().pathComponents.suffix(3), ["Library", "Application Support", "MiltonVoice"])
    }

    /// A journal another build wrote (here one stamped as the earlier `schema_version` 4) is
    /// neither migrated nor deleted: opening it says so and leaves the file and the
    /// recordings' folders byte for byte as they were. No table holds a credential.
    func testAJournalFromAnotherBuildIsLeftUntouched() throws {
        let s: RecordingSession
        do {
            let j = try RecoveryJournal(directory: tmp)
            let all = try j.query("SELECT sql FROM sqlite_master WHERE type='table'").compactMap { $0.first?.text }.joined()
            for word in ["token", "secret", "password", "api_key"] { XCTAssertFalse(all.lowercased().contains(word), word) }
            s = try makeSealedRecording(j, seconds: 1)
            try j.exec("DELETE FROM meta WHERE key='schema'; INSERT INTO meta VALUES('schema_version', '4')")
        }
        let file = tmp.appendingPathComponent("journal.db")
        let before = try Data(contentsOf: file)
        let segment = try Data(contentsOf: s.directory.appendingPathComponent("mic-00000.caf"))
        XCTAssertThrowsError(try RecoveryJournal(directory: tmp)) { e in
            XCTAssertEqual(e as? VoiceError, .journalFromAnotherBuild(file.path))
        }
        XCTAssertEqual(try Data(contentsOf: file), before, "not migrated, not deleted")
        XCTAssertEqual(try Data(contentsOf: s.directory.appendingPathComponent("mic-00000.caf")), segment)
    }

    /// The library has no cap: past 500 recordings every one is listed, a page at a time, and
    /// search and the status filter run in SQLite over all of them, read newest first from
    /// an index rather than sorted on every page.
    func testLibraryListsEveryRecordingAPageAtATime() throws {
        let j = try RecoveryJournal(directory: tmp)
        try j.activateAccount("account-a")
        try j.transaction {
            for i in 0..<600 {
                try j.upsertLibrary(.init(id: String(format: "r%04d", i), syncSeq: Int64(i + 1), status: i % 2 == 0 ? "ready" : "quota_paused",
                                          title: i == 7 ? "100%_done" : "Call \(i)", recordedAt: String(format: "2026-01-01T00:%02d:%02d.000Z", i / 60, i % 60),
                                          durationMs: nil, deleted: false))
            }
        }
        XCTAssertEqual(try j.library().count, 600)
        XCTAssertEqual(try j.libraryCount(), 600)
        let second = try j.library(limit: 200, offset: 200)
        XCTAssertEqual(second.first?.id, "r0399", "newest first")
        XCTAssertEqual(second.last?.id, "r0200")
        XCTAssertEqual(try j.library(titleContains: "call 59").map(\.id), ["r0599", "r0598", "r0597", "r0596", "r0595", "r0594", "r0593", "r0592", "r0591", "r0590", "r0059"])
        XCTAssertEqual(try j.library(titleContains: "%_").map(\.id), ["r0007"], "LIKE wildcards are searched for as text")
        XCTAssertEqual(try j.libraryCount(statuses: ["quota_paused"]), 300)
        XCTAssertEqual(try j.libraryCount(statuses: []), 0)
        for plan in [try j.libraryQueryPlan(), try j.libraryQueryPlan(titleContains: "call", statuses: ["ready"])] {
            XCTAssertTrue(plan.contains { $0.contains("library_items_newest") }, "\(plan)")
            XCTAssertFalse(plan.contains { $0.contains("TEMP B-TREE") }, "no sort: \(plan)")
        }
    }

    /// A FLAC is journaled before it is made, and Discard sweeps the recording's whole folder,
    /// so audio an interrupted encode left behind never outlives the person's Discard.
    func testDiscardSweepsTheRecordingFolder() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        try j.setTrim(s.id, at: 0) // nothing to encode: the encode fails after creating its FLAC
        XCTAssertThrowsError(try Packager.encode(j, s.id, cancel: Cancellation()))
        XCTAssertEqual(try j.uploads(s.id).map(\.track), ["mic"], "journaled before it was made")
        let stray = s.directory.appendingPathComponent("mic.flac") // as a killed encode leaves it
        try Data("partial".utf8).write(to: stray)
        XCTAssertTrue(try j.localAudioFiles(s.id).contains(stray.path))
        XCTAssertThrowsError(try j.deleteLocalAudio(s.id, .personAsked), "only once the Discard is journaled")
        XCTAssertTrue(try j.discard(s.id, reason: .discarded))
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.directory.path))
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
    }

    /// A close no one asked for (no audio, a failed start) deletes nothing unless the folder
    /// itself proves it holds no audio, whatever the journal counts: a FLAC of any size
    /// refuses it, and the recording is held damaged with every file as found. Once the folder
    /// holds only a segment no longer than its header, it closes.
    func testAnAutomaticDiscardRefusesAFolderHoldingAFLAC() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        let seg = URL(fileURLWithPath: try XCTUnwrap(j.segments(s.id).first).path)
        try FileHandle(forWritingTo: seg).truncate(atOffset: UInt64(CAFSegmentWriter.headerBytes))
        try j.run("UPDATE segments SET frames_durable=0, frames_final=0 WHERE recording_id=?", [.text(s.id)])
        let flac = s.directory.appendingPathComponent("mic.flac")
        try Data([0x66]).write(to: flac)
        for (reason, held) in [(SealedReason.noAudio, SealedReason.packaging), (.startFailed, .captureFailed)] {
            XCTAssertThrowsError(try j.discard(s.id, reason: reason)) { XCTAssertEqual($0 as? VoiceError, .keptHoldingAudio("mic.flac")) }
            let rec = try XCTUnwrap(j.recording(s.id))
            XCTAssertEqual(rec.state, .damaged, "\(reason)")
            XCTAssertEqual(rec.sealedReason, held)
            XCTAssertTrue(rec.lastError?.contains("mic.flac") == true)
            XCTAssertEqual(try Data(contentsOf: flac), Data([0x66]), "kept as found")
            XCTAssertTrue(FileManager.default.fileExists(atPath: seg.path))
            try j.setState(s.id, .sealed, from: [.damaged])
        }
        try FileManager.default.removeItem(at: flac)
        XCTAssertTrue(try j.discard(s.id, reason: .noAudio))
        XCTAssertEqual(try j.recording(s.id)?.state, .discarded)
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.directory.path))
    }

    /// Only the person's Discard or Delete everywhere deletes without proof: a recording
    /// `discarding` with no reason (none is made today) whose folder holds audio is held
    /// damaged, its files kept as found.
    func testADiscardWithNoReasonIsHeldWhileItsFolderHoldsAudio() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        try j.run("UPDATE recordings SET state='discarding', sealed_reason=NULL WHERE id=?", [.text(s.id)])
        let seg = URL(fileURLWithPath: try XCTUnwrap(j.segments(s.id).first).path)
        XCTAssertThrowsError(try j.discard(s.id, reason: nil)) { XCTAssertEqual($0 as? VoiceError, .keptHoldingAudio(seg.lastPathComponent)) }
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged)
        XCTAssertTrue(FileManager.default.fileExists(atPath: seg.path), "kept as found")
    }

    /// A clock anchor costs no full-sync commit of its own: the next checkpoint journals it
    /// with the durable frame counts, and the seal journals any the last checkpoint missed.
    func testAnchorsAreJournaledByTheCheckpointAndTheSeal() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        func journaled() throws -> [Int64] { try j.anchors(s.id, track: "mic").map(\.sampleIndex) }
        s.addAnchor(track: "mic", sampleIndex: 0, hostTime: 1_000)
        try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 16_000))
        XCTAssertEqual(try journaled(), [], "not a commit of its own")
        try s.checkpoint()
        XCTAssertEqual(try journaled(), [0])
        s.addAnchor(track: "mic", sampleIndex: 16_000, hostTime: 2_000)
        try s.sealAll(reason: .userStop)
        XCTAssertEqual(try journaled(), [0, 16_000])
        s.addAnchor(track: "mic", sampleIndex: 32_000, hostTime: 3_000)
        XCTAssertEqual(try journaled(), [0, 16_000], "nothing after the end")
    }

    /// Once a recording's audio is gone (discarded here; finalized takes the same step), its
    /// segment, anchor and route-change rows go with it, leaving every other recording's, and
    /// packaging reads anchors and route changes through an index, not a scan.
    func testARecordingsRowsGoWithItsAudioAndPackagingReadsAnIndex() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        func clocked() throws -> RecordingSession {
            let s = try RecordingSession(journal: j, captureMode: .micOnly)
            s.addAnchor(track: "mic", sampleIndex: 0, hostTime: 1_000)
            try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 16_000))
            s.addAnchor(track: "mic", sampleIndex: 16_000, hostTime: 2_000)
            try s.addDiscontinuity(track: "mic", kind: "default_input_changed", detail: "test", hostTime: 2_000)
            try s.sealAll(reason: .userStop)
            return s
        }
        let gone = try clocked(), kept = try clocked()
        func rows(_ id: String) throws -> [Int64] {
            try ["segments", "anchors", "route_changes"].map {
                try j.query("SELECT COUNT(*) FROM \($0) WHERE recording_id=?", [.text(id)]).first?.first?.int ?? -1
            }
        }
        XCTAssertEqual(try rows(gone.id), [1, 2, 1])
        XCTAssertTrue(try j.discard(gone.id, reason: .discarded))
        XCTAssertEqual(try rows(gone.id), [0, 0, 0])
        XCTAssertEqual(try rows(kept.id), [1, 2, 1])

        for sql in ["SELECT sample_index, host_time FROM anchors WHERE recording_id=? AND track=? ORDER BY sample_index",
                    "SELECT mic_sample FROM route_changes WHERE recording_id=? AND mic_sample IS NOT NULL ORDER BY mic_sample"] {
            let plan = try j.query("EXPLAIN QUERY PLAN " + sql, sql.contains("track=?") ? [.text("x"), .text("mic")] : [.text("x")])
                .compactMap { $0.last?.text }.joined(separator: "; ")
            XCTAssertTrue(plan.contains("USING INDEX") || plan.contains("USING COVERING INDEX"), plan)
            XCTAssertFalse(plan.contains("SCAN anchors") || plan.contains("SCAN route_changes"), plan)
        }
    }

    /// Discard removes only this Mac's files, so what it says depends on whether Milton has a
    /// copy: none until an upload completed, maybe once every byte went up or finalize was
    /// asked (paused over quota, failed there), and none again once Milton deleted it. Driven
    /// through the journal steps the uploader takes.
    func testDiscardKnowsWhetherMiltonMayHaveACopy() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        func copy() throws -> RecoveryJournal.Recording.MiltonCopy { try XCTUnwrap(j.recording(s.id)).miltonCopy }
        XCTAssertEqual(try copy(), .none, "sealed, never uploaded")
        try j.setState(s.id, .encoded, from: [.sealed])
        try j.holdForAttention(s.id, error: "refused before any byte went up")
        XCTAssertEqual(try copy(), .none, "held before uploading")
        try j.resumeFromAttention(s.id)
        try j.setState(s.id, .uploading, from: [.encoded])
        XCTAssertEqual(try copy(), .mayHave, "bytes on their way to Milton")
        try j.setState(s.id, .uploaded, from: [.uploading])
        try j.holdForAttention(s.id, error: "a check failed after the upload")
        XCTAssertEqual(try copy(), .mayHave, "held after every byte went up")
        try j.resumeFromAttention(s.id)
        try j.markFinalizeAttempted(s.id)
        try j.setState(s.id, .quotaPaused, from: [.uploaded])
        XCTAssertEqual(try copy(), .mayHave, "paused over quota: Milton holds it")
        try j.setState(s.id, .deletedOnServer, from: [.quotaPaused])
        XCTAssertEqual(try copy(), .gone, "deleted on Milton: this Mac's is the only copy")
    }

    /// A Discard whose files cannot all be removed is never forgotten: the recording stays
    /// listed as discarding with the reason, never uploads, and a later pass deletes it once
    /// the files can go.
    func testADiscardThatCannotDeleteStaysListedAndIsRetried() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        let backend = FakeVoiceBackend()
        let manager = UploadManager(journal: j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth()),
                                    storage: backend, pause: { _ in })
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: s.directory.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: s.directory.path) }
        do { try await manager.discard(s.id, reason: .discarded); XCTFail("the files could not have gone") } catch {}
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.state, .discarding)
        XCTAssertNotNil(rec.lastError, "the reason is kept for the person")
        XCTAssertEqual(try j.recordings(in: [.discarding]).map(\.id), [s.id], "still listed")
        XCTAssertFalse(try j.localAudioFiles(s.id).isEmpty)
        let pending = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(pending, [:], "never uploaded")
        let stuck = try await manager.finishPendingDiscards()
        XCTAssertEqual(Array(stuck.keys), [s.id], "tried again, and still reported")
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: s.directory.path)
        let done = try await manager.finishPendingDiscards()
        XCTAssertEqual(done, [:])
        XCTAssertEqual(try j.recording(s.id)?.state, .discarded)
        XCTAssertEqual(try j.recording(s.id)?.sealedReason, .discarded)
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.directory.path))
        XCTAssertEqual(backend.requestCount, 0)
    }
}

final class CrashRecoveryTests: TempDirTestCase {
    var writer: URL {
        Bundle(for: Self.self).bundleURL.deletingLastPathComponent().appendingPathComponent("MiltonVoiceCrashWriter")
    }

    /// A seal that fails (here its segment cannot be read back to hash) stays failed: the
    /// recording is held as cut short, never sealed as whole, and a second seal throws again
    /// instead of reporting success.
    func testAFailedSealStaysFailedAndHoldsTheRecording() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try RecordingSession(journal: j, captureMode: .micOnly, segmentSeconds: 1)
        try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 8_000)) // one open segment
        let path = try XCTUnwrap(j.segments(s.id).first).path
        try FileManager.default.setAttributes([.posixPermissions: 0o200], ofItemAtPath: path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path) }

        XCTAssertThrowsError(try s.sealAll(reason: .userStop))
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.state, .damaged)
        XCTAssertEqual(rec.sealedReason, .sealFailed)
        XCTAssertTrue(rec.lastError?.hasPrefix("saving it failed") == true)
        XCTAssertThrowsError(try s.sealAll(reason: .userStop), "a second seal does not report success")
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged)
        XCTAssertFalse(j.isBeingWritten(s.id))
    }

    /// A write that puts part of its samples down and then fails (the disk fills: here the
    /// file size limit) leaves the count at what the file holds, a torn half-sample cut off,
    /// so the capture failure's seal journals exactly the frames of the file it hashed.
    func testAPartialWriteIsCountedFromTheFile() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 16_000))
        let path = try XCTUnwrap(j.segments(s.id).first).path
        // Room for 500 more samples and one byte of the next: the write stops there with EFBIG.
        var saved = rlimit()
        getrlimit(RLIMIT_FSIZE, &saved)
        let oldHandler = signal(SIGXFSZ, SIG_IGN)
        var limit = saved
        limit.rlim_cur = rlim_t(CAFSegmentWriter.headerBytes + 16_500 * 2 + 1)
        setrlimit(RLIMIT_FSIZE, &limit)
        XCTAssertThrowsError(try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 16_000, count: 1_000)))
        setrlimit(RLIMIT_FSIZE, &saved)
        signal(SIGXFSZ, oldHandler)
        XCTAssertEqual(s.frames("mic"), 16_500)

        let report = try s.fail(reason: .captureFailed, error: "disk full")
        XCTAssertEqual(report.framesPerTrack["mic"], 16_500)
        let seg = try XCTUnwrap(j.segments(s.id).first)
        XCTAssertEqual(seg.framesFinal, 16_500)
        XCTAssertEqual(seg.sha256, try FileDigest.sha256Hex(smallFile: URL(fileURLWithPath: path)))
        XCTAssertEqual(try CAFSegment.inspect(URL(fileURLWithPath: path)),
                       CAFRecoveryResult(frames: 16_500, tornBytesDropped: 0, wasUnsealed: false, headerValid: true))
        XCTAssertEqual(try CAFSegment.readSamples(URL(fileURLWithPath: path)), TestSignal.block(track: "mic", from: 0, count: 16_500))
    }

    /// A real child process writing both tracks is SIGKILLed mid-segment. Recovery holds the
    /// recording for the person; once they choose Upload anyway it keeps every whole frame (at
    /// least the journal's durable mark), seals the torn segment, and the recording encodes to
    /// FLAC that decodes to exactly the signal written.
    func testSIGKILLedWriterRecoversLosslesslyIntoValidFLAC() throws {
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: writer.path), writer.path)
        for run in 1...2 {
            let dir = tmp.appendingPathComponent("run-\(run)")
            let id = UUID().uuidString.lowercased()
            let child = Process()
            child.executableURL = writer
            child.arguments = [dir.path, id]
            child.standardOutput = Pipe()
            try child.run()
            // Wait for at least 2 sealed segments per track, then kill at a varying offset.
            let deadline = Date().addingTimeInterval(30)
            var sealed = 0
            while Date() < deadline {
                usleep(20_000)
                guard FileManager.default.fileExists(atPath: dir.appendingPathComponent("journal.db").path),
                      let reader = try? RecoveryJournal(directory: dir) else { continue }
                sealed = (try? reader.query("SELECT MIN(c) FROM (SELECT track, COUNT(*) c FROM segments WHERE recording_id=? AND state='sealed' GROUP BY track)",
                                            [.text(id)]).first?.first?.int).flatMap { $0 }.map(Int.init) ?? 0
                if sealed >= 2 { break }
            }
            XCTAssertGreaterThanOrEqual(sealed, 2)
            usleep(UInt32(7_000 + run * 23_000))
            kill(child.processIdentifier, SIGKILL)
            child.waitUntilExit()
            XCTAssertEqual(child.terminationReason, .uncaughtSignal)

            let j = try RecoveryJournal(directory: dir)
            let durable = Dictionary(uniqueKeysWithValues: try j.query("SELECT track, SUM(frames_durable) FROM segments WHERE recording_id=? GROUP BY track", [.text(id)])
                .map { ($0[0].text!, $0[1].int ?? 0) })
            let reports = try CrashRecovery.recoverAll(j, cancel: Cancellation())
            XCTAssertEqual(reports.map(\.recordingID), [id])
            XCTAssertEqual(reports[0].sealedChecksumFailures, 0)
            XCTAssertEqual(reports[0].lostBelowDurableMark, 0)
            // Never sealed, so cut short at a moment nothing recorded: held for the person.
            XCTAssertEqual(try j.recording(id)?.state, .damaged)
            XCTAssertEqual(try j.recording(id)?.sealedReason, .interrupted)
            XCTAssertTrue(try j.segments(id).contains { $0.state == .open }, "no file touched until the person chooses")
            _ = try CrashRecovery.recover(j, id, acceptDamage: true, cancel: Cancellation()) // Upload anyway
            XCTAssertEqual(try j.recording(id)?.state, .sealed)
            for t in ["mic", "system"] {
                var all: [Int16] = []
                for s in try j.segments(id) where s.track == t {
                    let samples = try CAFSegment.readSamples(URL(fileURLWithPath: s.path))
                    XCTAssertEqual(Int64(samples.count), s.framesFinal)
                    XCTAssertEqual(try AVAudioFile(forReading: URL(fileURLWithPath: s.path)).length, Int64(samples.count))
                    all += samples
                }
                XCTAssertTrue(TestSignal.matches(track: t, all), "\(t) samples match what was written")
                XCTAssertGreaterThanOrEqual(Int64(all.count), durable[t] ?? 0)
            }
            let encoded = try Packager.encode(j, id, cancel: Cancellation())
            for r in encoded {
                let row = try XCTUnwrap(j.uploads(id).first { $0.track == r.track })
                let decoded = try FLACCodec.decode(URL(fileURLWithPath: row.flacPath))
                XCTAssertTrue(TestSignal.matches(track: r.track, decoded))
                XCTAssertEqual(try FLACCodec.parseStreamInfo(URL(fileURLWithPath: row.flacPath))?.totalSamples, Int64(decoded.count))
            }
        }
    }

    /// A sealed segment that changed after sealing (or vanished, or an open one short of its
    /// durable frames) makes the recording `damaged`: every file stays byte for byte as found,
    /// and nothing uploads it until the person chooses Upload anyway.
    func testDamagedRecordingIsHeldWithItsFilesUntouched() async throws {
        let j = try RecoveryJournal(directory: tmp)
        // The writer is released unsealed, as when its process died: nothing writes to it now.
        let id: String = try {
            let s = try RecordingSession(journal: j, captureMode: .micOnly, segmentSeconds: 1, accountKey: "key:a")
            try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 24_000))
            try s.checkpoint() // one sealed segment, one open at 8,000 durable frames
            return s.id
        }()
        let segs = try j.segments(id)
        XCTAssertEqual(segs.map(\.state), [.sealed, .open])
        let sealedURL = URL(fileURLWithPath: segs[0].path), openURL = URL(fileURLWithPath: segs[1].path)
        var bytes = try Data(contentsOf: sealedURL)
        bytes[100] ^= 0xFF
        try bytes.write(to: sealedURL)
        let before = [try Data(contentsOf: sealedURL), try Data(contentsOf: openURL)]

        let report = try XCTUnwrap(CrashRecovery.recoverAll(j, cancel: Cancellation()).first)
        XCTAssertTrue(report.damaged)
        XCTAssertEqual(report.sealedChecksumFailures, 1)
        let rec = try XCTUnwrap(j.recording(id))
        XCTAssertEqual(rec.state, .damaged)
        XCTAssertTrue(rec.lastError?.contains("changed") == true)
        XCTAssertEqual([try Data(contentsOf: sealedURL), try Data(contentsOf: openURL)], before, "no file touched")
        XCTAssertEqual(try j.segments(id).map(\.state), [.sealed, .open])

        let backend = FakeVoiceBackend()
        let manager = UploadManager(journal: j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth()),
                                    storage: backend, pause: { _ in })
        let pending = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(pending, [:])
        XCTAssertEqual(backend.requestCount, 0)
        let o = await manager.retry(id, accountKey: "key:a")
        XCTAssertEqual(o, .finalizedAndDeleted(status: "transcribing"), "Upload anyway sends what is there")
    }

    /// An open segment whose header was damaged, with real audio behind it and no durable
    /// frame journaled, is damage, never "no audio": crash recovery holds the recording,
    /// Upload anyway refuses rather than read zero frames, and packaging (had it been sealed)
    /// holds it rather than discard it. The file stays byte for byte as found throughout.
    func testAnUnreadableSegmentIsHeldNeverDiscardedAsEmpty() throws {
        let j = try RecoveryJournal(directory: tmp)
        let id: String = try {
            let s = try RecordingSession(journal: j, captureMode: .micOnly, accountKey: "key:a")
            try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 8_000))
            return s.id // released unsealed and never checkpointed: no durable frame journaled
        }()
        let url = URL(fileURLWithPath: try XCTUnwrap(j.segments(id).first).path)
        var bytes = try Data(contentsOf: url)
        bytes[0] ^= 0xFF
        try bytes.write(to: url)

        _ = try CrashRecovery.recoverAll(j, cancel: Cancellation())
        XCTAssertEqual(try j.recording(id)?.state, .damaged)
        XCTAssertTrue(try j.recording(id)?.lastError?.contains("cannot be read") == true)
        XCTAssertThrowsError(try CrashRecovery.recover(j, id, acceptDamage: true, cancel: Cancellation()))
        XCTAssertEqual(try j.recording(id)?.state, .damaged)
        XCTAssertEqual(try j.segments(id).map(\.state), [.open], "nothing recovered from it")

        try j.setState(id, .sealed, from: [.damaged])
        XCTAssertThrowsError(try Packager.encode(j, id, cancel: Cancellation()))
        XCTAssertEqual(try j.recording(id)?.state, .damaged, "held, not discarded as holding no audio")
        XCTAssertEqual(try Data(contentsOf: url), bytes, "the file is kept exactly as found")
    }

    /// A sealed segment that vanished before packaging is never encoded around (a shorter FLAC
    /// would still decode and round-trip): the recording is held as damaged with no FLAC. Once
    /// the person chooses Upload anyway, the gap is silence and the track keeps its length.
    func testPackagingRefusesAMissingSegmentUntilThePersonAcceptsIt() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, segmentSeconds: 1)
        try FileManager.default.removeItem(atPath: try j.segments(s.id)[1].path)
        XCTAssertThrowsError(try Packager.encode(j, s.id, cancel: Cancellation()))
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged)
        XCTAssertTrue(try j.recording(s.id)?.lastError?.contains("missing") == true)
        XCTAssertEqual(try j.uploads(s.id).filter { $0.flacBytes > 0 }, [], "no FLAC to upload")

        _ = try CrashRecovery.recover(j, s.id, acceptDamage: true, cancel: Cancellation())
        XCTAssertEqual(try Packager.encode(j, s.id, cancel: Cancellation()).first?.samples, 48_000)
        let decoded = try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first).flacPath))
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[..<16_000])))
        XCTAssertTrue(decoded[16_000..<32_000].allSatisfy { $0 == 0 }, "the missing second is silence")
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[32_000...]), from: 32_000), "later audio keeps its place")
    }

    /// Packaging proved the mic FLAC and the app died before the system track was done and
    /// the recording became `encoded`; the mic's segments were lost after. The next pass keeps
    /// the proved mic FLAC byte for byte (never deleted, re-encoded from less audio, or its row
    /// reset) and encodes only the system track, beside its own FLAC's place.
    func testAProvedFLACIsKeptWhenItsSegmentsAreLostAfter() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, mode: .dualTrack, segmentSeconds: 1)
        try Packager.encode(j, s.id, cancel: Cancellation())
        let mic = try XCTUnwrap(j.uploads(s.id).first { $0.track == "mic" })
        let micBytes = try Data(contentsOf: URL(fileURLWithPath: mic.flacPath))
        try FileManager.default.removeItem(atPath: try XCTUnwrap(j.uploads(s.id).first { $0.track == "system" }).flacPath)
        try j.run("DELETE FROM uploads WHERE recording_id=? AND track='system'", [.text(s.id)])
        try j.run("UPDATE recordings SET state='sealed' WHERE id=?", [.text(s.id)])
        for seg in try j.segments(s.id) where seg.track == "mic" { try FileManager.default.removeItem(atPath: seg.path) }

        XCTAssertEqual(try Packager.encode(j, s.id, cancel: Cancellation()).map(\.track), ["mic", "system"])
        XCTAssertEqual(try j.recording(s.id)?.state, .encoded)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: mic.flacPath)), micBytes, "the proved FLAC is kept as it was")
        XCTAssertEqual(try j.uploads(s.id).first { $0.track == "mic" }, mic)
        let system = try XCTUnwrap(j.uploads(s.id).first { $0.track == "system" })
        XCTAssertEqual(try FLACCodec.decode(URL(fileURLWithPath: system.flacPath)), TestSignal.block(track: "system", from: 0, count: 48_000))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: s.directory.path).filter { $0.contains("encoding") }, [])
    }

    /// Every segment of one track lost, the damage accepted: that track goes as silence as long
    /// as the other, so the other party's audio still uploads, on every retry alike.
    func testATrackWithNoAudioLeftGoesAsSilenceOnceTheDamageIsAccepted() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, mode: .dualTrack, segmentSeconds: 1)
        for seg in try j.segments(s.id) where seg.track == "mic" { try FileManager.default.removeItem(atPath: seg.path) }
        XCTAssertThrowsError(try Packager.encode(j, s.id, cancel: Cancellation()))
        _ = try CrashRecovery.recover(j, s.id, acceptDamage: true, cancel: Cancellation()) // Upload anyway

        XCTAssertEqual(try Packager.encode(j, s.id, cancel: Cancellation()).map(\.samples), [48_000, 48_000])
        func decoded(_ track: String) throws -> [Int16] {
            try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first { $0.track == track }).flacPath))
        }
        XCTAssertEqual(try decoded("mic"), [Int16](repeating: 0, count: 48_000))
        XCTAssertEqual(try decoded("system"), TestSignal.block(track: "system", from: 0, count: 48_000))
        XCTAssertEqual(try j.recording(s.id)?.state, .encoded)
    }

    /// Segments changed after sealing, their damage accepted: one now longer than its journaled
    /// frames gives only those (nothing after it moves later, so the end is not cut off), and
    /// one now shorter is followed by silence to its place's end.
    func testAChangedSegmentKeepsItsPlaceOnTheTrack() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, segmentSeconds: 1)
        let segs = try j.segments(s.id)
        let longer = try FileHandle(forWritingTo: URL(fileURLWithPath: segs[0].path))
        try longer.seekToEnd()
        try longer.write(contentsOf: PCM.littleEndianBytes([Int16](repeating: 1_234, count: 1_000)[...]))
        try longer.close()
        let shorter = try FileHandle(forWritingTo: URL(fileURLWithPath: segs[1].path))
        try shorter.truncate(atOffset: UInt64(CAFSegmentWriter.headerBytes + 12_000 * 2))
        try shorter.close()
        XCTAssertThrowsError(try Packager.encode(j, s.id, cancel: Cancellation()))
        _ = try CrashRecovery.recover(j, s.id, acceptDamage: true, cancel: Cancellation()) // Upload anyway

        XCTAssertEqual(try Packager.encode(j, s.id, cancel: Cancellation()).first?.samples, 48_000)
        let decoded = try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first).flacPath))
        XCTAssertEqual(decoded.count, 48_000)
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[..<16_000])))
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[16_000..<28_000]), from: 16_000))
        XCTAssertTrue(decoded[28_000..<32_000].allSatisfy { $0 == 0 }, "the shortened segment's place ends in silence")
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[32_000...]), from: 32_000), "the last second is all there")
    }

    /// Upload anyway over every way one track's only segment can be found after a crash, the
    /// other track intact: {mic, system} x {open, sealed} x {intact, missing, truncated, longer,
    /// unreadable} x {no frame made durable, some} x {a FLAC proved before the damage for no
    /// track, the mic, the system}. Each case uploads FLACs holding exactly what was readable
    /// on disk within the segment's place (a track with none goes as silence; a system track
    /// that never saved a frame may leave a mic-only recording) or a proved FLAC as it was, or
    /// is held saying why a second Upload anyway cannot help. Never held again for a loss the
    /// person accepted, and a proved FLAC is uploaded or still on disk, never deleted. Last,
    /// both tracks' segments lost: the recording closes as holding no audio, unless a FLAC was
    /// proved, which uploads.
    func testUploadAnywayOverEveryWayASegmentCanBeFound() async throws {
        enum File: CaseIterable { case intact, missing, truncated, longer, unreadable }
        let written = 8_000 // frames the writer put in a segment holding any
        let silence = { (n: Int) in [Int16](repeating: 0, count: n) }

        /// A dual-track recording left `recording` by a crash; `make` adds its segments.
        func leftOpen(_ make: (RecoveryJournal, String) throws -> Void) throws -> (RecoveryJournal, String, UploadManager, FakeVoiceBackend) {
            let j = try RecoveryJournal(directory: tmp.appendingPathComponent(UUID().uuidString))
            let id = UUID().uuidString.lowercased()
            try FileManager.default.createDirectory(at: j.recordingDirectory(id), withIntermediateDirectories: true)
            try j.insertRecording(id: id, captureMode: .dualTrack, recordedAt: Date(), accountKey: "key:a")
            try make(j, id)
            let backend = FakeVoiceBackend()
            let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth())
            return (j, id, UploadManager(journal: j, api: api, storage: backend, pause: { _ in }), backend)
        }
        /// One segment as its writer left it: `frames` of the test signal, sealed or open.
        @discardableResult
        func segment(_ j: RecoveryJournal, _ id: String, _ track: String, frames: Int, sealed: Bool, durable: Int64) throws -> URL {
            let url = j.recordingDirectory(id).appendingPathComponent("\(track)-00000.caf")
            let w = try CAFSegmentWriter(url: url)
            try w.append(TestSignal.block(track: track, from: 0, count: frames))
            if sealed { try w.seal() }
            _ = try j.run("""
              INSERT INTO segments(recording_id, track, seq, path, start_sample, state, frames_durable, frames_final, sha256)
              VALUES(?,?,0,?,0,?,?,?,?)
              """, [.text(id), .text(track), .text(url.path), .text(sealed ? "sealed" : "open"), .int(durable),
                    sealed ? .int(Int64(frames)) : .null, sealed ? .text(try FileDigest.sha256Hex(smallFile: url)) : .null])
            return url
        }

        /// A FLAC of `track`'s whole signal that packaging proved before the damage (and stopped
        /// before the recording became `encoded`): its bytes, journaled with their digests.
        func proveFLAC(_ j: RecoveryJournal, _ id: String, _ track: String) throws -> (path: String, bytes: Data) {
            let url = j.recordingDirectory(id).appendingPathComponent("\(track).flac")
            let encoder = try FLACCodec.Encoder(url: url)
            try encoder.write(TestSignal.block(track: track, from: 0, count: written))
            encoder.finish()
            let d = try FileDigest.fileDigests(url, cancel: Cancellation())
            try j.run("""
              INSERT INTO uploads(recording_id, track, flac_path, flac_bytes, flac_sha256, crc32c, state) VALUES(?,?,?,?,?,?,'pending')
              """, [.text(id), .text(track), .text(url.path), .int(d.bytes), .text(d.sha256), .text(d.crc32c)])
            return (url.path, try Data(contentsOf: url))
        }

        for track in ["mic", "system"] { for sealed in [false, true] { for file in File.allCases { for durable in [false, true] {
        for provedTrack in [nil, "mic", "system"] {
            let label = "\(track) \(sealed ? "sealed" : "open") \(file) durable \(durable ? ">0" : "0") proved \(provedTrack ?? "none")"
            let other = track == "mic" ? "system" : "mic"
            // A sealed segment's durable count is its final one, so "none durable" is one sealed empty.
            let frames = sealed && !durable ? 0 : written
            var url: URL!
            var proved: (path: String, bytes: Data)?
            let (j, id, manager, backend) = try leftOpen { j, id in
                try segment(j, id, other, frames: written, sealed: true, durable: Int64(written))
                url = try segment(j, id, track, frames: frames, sealed: sealed, durable: sealed ? Int64(frames) : durable ? 4_000 : 0)
                proved = try provedTrack.map { try proveFLAC(j, id, $0) }
            }
            // What is readable on disk from its segment: real frames, then silence to the end of
            // a sealed segment's place (a sealed file's extra bytes were never recorded audio).
            var readable = 0
            switch file {
            case .intact: readable = frames
            case .missing: try FileManager.default.removeItem(at: url)
            case .truncated: // short of its durable or sealed frames; part of a header when it had none
                readable = min(frames, 2_000)
                try FileManager.default.removeItem(at: url)
                try Data(Data(CAFSegmentWriter.header(dataChunkSize: -1)) + PCM.littleEndianBytes(TestSignal.block(track: track, from: 0, count: readable)[...]))
                    .prefix(readable > 0 ? Int(CAFSegmentWriter.headerBytes) + readable * 2 : 40).write(to: url)
            case .longer: // more frames than journaled, and a torn trailing byte
                readable = sealed ? frames : frames + 1_000
                let h = try FileHandle(forWritingTo: url)
                try h.seekToEnd()
                try h.write(contentsOf: PCM.littleEndianBytes(TestSignal.block(track: track, from: Int64(frames), count: 1_000)[...]) + Data([0x7F]))
                try h.close()
            case .unreadable: try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: url.path)
            }
            var expected = TestSignal.block(track: track, from: 0, count: readable) + silence(sealed ? max(0, frames - readable) : 0)
            // A track shorter than one FLAC block ends in silence to one block.
            if !expected.isEmpty { expected += silence(max(0, Int(FLACCodec.blockFrames) - expected.count)) }

            _ = try CrashRecovery.recoverAll(j, cancel: Cancellation()) // the launch's hold
            XCTAssertEqual(try j.recording(id)?.state, .damaged, label)
            let first = await manager.retry(id, accountKey: "key:a") // Upload anyway
            if first == .finalizedAndDeleted(status: "transcribing") {
                XCTAssertNotEqual(file, .unreadable, label)
                let serverID = try XCTUnwrap(j.recording(id)).serverID
                func uploaded(_ t: String) throws -> [Int16]? {
                    guard let data = backend.objects["staging/\(serverID)/\(t).flac"] else { return nil }
                    let flac = tmp.appendingPathComponent("\(UUID().uuidString).flac")
                    try data.write(to: flac)
                    return try FLACCodec.decode(flac)
                }
                XCTAssertEqual(try uploaded(other), TestSignal.block(track: other, from: 0, count: written), label)
                let sent = try uploaded(track)
                if let provedTrack {
                    XCTAssertEqual(backend.objects["staging/\(serverID)/\(provedTrack).flac"], proved?.bytes, "\(label): sent as proved")
                }
                if provedTrack == track {
                    XCTAssertEqual(sent, TestSignal.block(track: track, from: 0, count: written), label)
                } else if expected.isEmpty {
                    // Nothing readable: silence as long as the other track, or no system track at all.
                    XCTAssertTrue(sent == silence(written) || (sent == nil && track == "system"), "\(label): \(sent?.count ?? -1)")
                } else {
                    XCTAssertEqual(sent, expected, label)
                }
            } else {
                // Held: only for a file that cannot be read, saying so, and a second Upload
                // anyway says why it cannot help rather than loop.
                let held = try XCTUnwrap(j.recording(id))
                XCTAssertEqual(file, .unreadable, "\(label): \(first) \(held.lastError ?? "")")
                XCTAssertEqual(held.state, .damaged, label)
                _ = await manager.retry(id, accountKey: "key:a")
                let again = try XCTUnwrap(j.recording(id))
                XCTAssertTrue(again.state != held.state || again.lastError?.contains("cannot be uploaded") == true,
                              "\(label): \(again.lastError ?? "")")
                XCTAssertEqual(backend.chunkPuts, 0, label)
                if let proved { XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: proved.path)), proved.bytes, "\(label): kept") }
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            }
        }}}}}

        // Both tracks' segments lost, some of their audio made durable: with no proved FLAC
        // there is nothing to send, so once the person accepts that, the recording closes
        // rather than being held again; a proved mic FLAC uploads, the system as silence.
        for provedMic in [false, true] {
            var proved: (path: String, bytes: Data)?
            let (j, id, manager, backend) = try leftOpen { j, id in
                for t in ["mic", "system"] {
                    try FileManager.default.removeItem(at: try segment(j, id, t, frames: written, sealed: false, durable: 4_000))
                }
                if provedMic { proved = try proveFLAC(j, id, "mic") }
            }
            _ = try CrashRecovery.recoverAll(j, cancel: Cancellation())
            let outcome = await manager.retry(id, accountKey: "key:a")
            if let proved {
                XCTAssertEqual(outcome, .finalizedAndDeleted(status: "transcribing"))
                let serverID = try XCTUnwrap(j.recording(id)).serverID
                XCTAssertEqual(backend.objects["staging/\(serverID)/mic.flac"], proved.bytes)
            } else {
                XCTAssertEqual(outcome, .preserved("verification: \(Packager.noAudio)"))
                XCTAssertEqual(try j.recording(id)?.state, .discarded)
                XCTAssertEqual(backend.requestCount, 0)
            }
        }
    }

    /// The sequence that once lost a proved FLAC: a two-track packaging proves the mic FLAC and
    /// stops before the system track; every segment is lost after; packaging holds the
    /// recording damaged; the person chooses Upload anyway. The proved mic FLAC uploads as it
    /// was, the system track as silence as long as it, never closed as holding no audio.
    func testUploadAnywayAfterEverySegmentIsLostSendsTheProvedFLAC() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, mode: .dualTrack, segmentSeconds: 1)
        try Packager.encode(j, s.id, cancel: Cancellation())
        let mic = try XCTUnwrap(j.uploads(s.id).first { $0.track == "mic" })
        let micBytes = try Data(contentsOf: URL(fileURLWithPath: mic.flacPath))
        try FileManager.default.removeItem(atPath: try XCTUnwrap(j.uploads(s.id).first { $0.track == "system" }).flacPath)
        try j.run("DELETE FROM uploads WHERE recording_id=? AND track='system'", [.text(s.id)])
        try j.run("UPDATE recordings SET state='sealed' WHERE id=?", [.text(s.id)])
        for seg in try j.segments(s.id) { try FileManager.default.removeItem(atPath: seg.path) }
        let backend = FakeVoiceBackend()
        let manager = UploadManager(journal: j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth()),
                                    storage: backend, pause: { _ in })

        _ = try await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged, "the system segments are missing")
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: mic.flacPath)), micBytes)
        let outcome = await manager.retry(s.id, accountKey: "key:a") // Upload anyway
        XCTAssertEqual(outcome, .finalizedAndDeleted(status: "transcribing"))
        let serverID = try XCTUnwrap(j.recording(s.id)).serverID
        XCTAssertEqual(backend.objects["staging/\(serverID)/mic.flac"], micBytes)
        let system = tmp.appendingPathComponent("system.flac")
        try XCTUnwrap(backend.objects["staging/\(serverID)/system.flac"]).write(to: system)
        XCTAssertEqual(try FLACCodec.decode(system), [Int16](repeating: 0, count: 48_000))
    }
}

/// What the app reads and writes through `LocalStore`, the one way its main actor reaches
/// the journal.
final class LocalStoreTests: TempDirTestCase {
    let accountA = "0b6c9e44-2f1d-4c8a-9e57-3a1b2c3d4e5f"

    /// A store over `j`, with an auth store signed in and confirmed as `account` (nil: signed out).
    static func store(_ j: RecoveryJournal, account: String?, api transport: HTTPTransport = ScriptedTransport([]))
        async throws -> (LocalStore, AuthStore) {
        let auth = AuthStore(keychain: InMemoryKeychainStore(), oauth: OAuthClient(transport: ScriptedTransport([])))
        if let account {
            try await auth.signIn(tokens: liveTokens("at-1"))
            try await auth.bindAccount(account, generation: await auth.authGeneration)
            try j.activateAccount(account)
        }
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: transport, auth: auth)
        return (LocalStore(journal: j, auth: auth, api: api, storage: ScriptedTransport([])), auth)
    }

    /// A segment file that is there but cannot be read (mode 000) is damage, never a reason to
    /// stop: the pass holds that recording damaged with the file as found, still holds the
    /// recording left open beside it, finishes, and a new recording can start. Until a pass
    /// holds them, recordings left open are listed for the person (with Discard).
    func testAnUnreadableSegmentFileIsHeldAndRecoveryGoesOn() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, _) = try await Self.store(j, account: accountA)
        // Each writer is released unsealed, as when its process died: one sealed segment and
        // one open one at 8,000 durable frames.
        func leftOpen() throws -> (id: String, path: String) {
            let s = try RecordingSession(journal: j, captureMode: .micOnly, segmentSeconds: 1, accountKey: accountA)
            try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 24_000))
            try s.checkpoint()
            return (s.id, try XCTUnwrap(j.segments(s.id).first).path)
        }
        let bad = try leftOpen(), good = try leftOpen()
        let before = try Data(contentsOf: URL(fileURLWithPath: bad.path))
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: bad.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: bad.path) }
        let listed = try await store.snapshot()
        XCTAssertEqual(listed.leftOpen, [bad.id, good.id], "listed with Discard before any pass holds them")
        XCTAssertEqual(Set(listed.attention.map(\.id)), [bad.id, good.id])

        let pass = try await store.recoverLeftOpen(failedCaptures: [])
        XCTAssertEqual(pass.failed, [:])
        XCTAssertEqual(pass.held, 2)
        let held = try XCTUnwrap(j.recording(bad.id))
        XCTAssertEqual(held.state, .damaged)
        XCTAssertTrue(held.lastError?.contains("cannot be read") == true, held.lastError ?? "")
        XCTAssertEqual(try j.segments(bad.id).map(\.state), [.sealed, .open], "nothing recovered from it")
        XCTAssertEqual(try j.recording(good.id)?.state, .damaged)
        XCTAssertEqual(try j.recording(good.id)?.sealedReason, .interrupted)
        let after = try await store.snapshot()
        XCTAssertEqual(after.leftOpen, [])
        let next = try await store.newRecording(captureMode: .micOnly, accountKey: accountA)
        XCTAssertEqual(try j.recording(next.id)?.state, .recording, "a new recording starts")
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: bad.path)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: bad.path)), before, "the file is kept exactly as found")
    }

    /// The app redraws and reloads the library only when the snapshot changes, so a sync that
    /// changes a library row outside the five recent ones must change the snapshot too, and
    /// a read with nothing changed must not.
    func testTheSnapshotChangesWhenAnyLibraryRowChanges() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, _) = try await Self.store(j, account: accountA)
        func row(_ n: Int, seq: Int64, title: String) -> RecoveryJournal.LibraryRow {
            .init(id: String(format: "abcdef12-3456-4789-8abc-%012d", n), syncSeq: seq, status: "ready", title: title,
                  recordedAt: String(format: "2026-12-%02dT17:05:00.000Z", n), durationMs: 61_000, deleted: false)
        }
        for n in 1...6 { try j.upsertLibrary(row(n, seq: Int64(n), title: "Call \(n)"), account: accountA) }
        let before = try await store.snapshot()
        let again = try await store.snapshot()
        XCTAssertEqual(again, before, "nothing changed")
        try j.upsertLibrary(row(1, seq: 7, title: "Vendor sync"), account: accountA) // the oldest: not among the recent five
        let after = try await store.snapshot()
        XCTAssertEqual(after.recent, before.recent)
        XCTAssertNotEqual(after, before)
    }

    /// Many callers asking for a recovery pass at once (launch, wake, a start, Upload anyway)
    /// all come back: one waiting on a pass that has finished clears it itself rather than
    /// await it again on the store's queue, where the pass's own clean-up could never run.
    func testRecoveryPassesAskedForAtOnceAllFinish() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, _) = try await Self.store(j, account: accountA)
        for _ in 0..<3 { _ = try RecordingSession(journal: j, captureMode: .micOnly, accountKey: accountA) } // left open
        let finished = expectation(description: "every caller returns")
        Task {
            for _ in 0..<40 {
                await withTaskGroup(of: Void.self) { group in
                    for _ in 0..<8 { group.addTask { _ = try? await store.recoverLeftOpen(failedCaptures: []) } }
                }
            }
            finished.fulfill()
        }
        await fulfillment(of: [finished], timeout: 60)
    }

    /// Every status Milton sends is found under a named filter, not only under All: Ready
    /// holds every readable recording, a summary that failed included, and Failed holds
    /// the failed ones.
    func testEveryStatusMiltonSendsHasANamedFilter() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, _) = try await Self.store(j, account: accountA)
        let statuses = LocalStore.LibraryFilter.serverStatuses
        for (n, status) in statuses.enumerated() {
            try j.upsertLibrary(.init(id: String(format: "abcdef12-3456-4789-8abc-%012d", n), syncSeq: Int64(n + 1), status: status,
                                      title: status, recordedAt: "2026-12-15T17:05:00.000Z", durationMs: 1_000, deleted: false))
        }
        var shown: [LocalStore.LibraryFilter: Set<String>] = [:]
        for filter in LocalStore.LibraryFilter.allCases {
            shown[filter] = Set(try await store.libraryPage(titleContains: "", filter: filter, limit: 50).rows.compactMap(\.status))
        }
        XCTAssertEqual(shown[.all], Set(statuses))
        let named = LocalStore.LibraryFilter.allCases.filter { $0 != .all }.reduce(into: Set<String>()) { $0.formUnion(shown[$1] ?? []) }
        XCTAssertEqual(named, Set(statuses), "every status under a named filter")
        XCTAssertEqual(shown[.ready], ["ready", "transcript_ready", "summary_failed"])
        XCTAssertEqual(shown[.failed], ["failed"])
    }

    /// Delete everywhere says what it came to, as the library's Delete shows it: one still
    /// being written is left alone and Milton is not asked; offline, Milton deletes nothing and
    /// the result says so, naming the local copy already discarded; Milton's yes, or its 404
    /// (already gone), is deleted.
    func testDeleteEverywhereSaysWhetherMiltonDeletedIt() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let api = ScriptedTransport([(503, [:], json(["error": "unavailable", "message": "Milton is busy"])),
                                     (200, [:], json(["recording_id": "x", "deleted": true])),
                                     (404, [:], json(["error": "not_found", "message": "Not found"]))])
        let (store, _) = try await Self.store(j, account: accountA, api: api)

        let writing = try RecordingSession(journal: j, captureMode: .micOnly, accountKey: accountA)
        let r = try XCTUnwrap(try j.recordings(in: [.recording]).first { $0.id == writing.id })
        var outcome = await store.deleteEverywhere(serverID: r.serverID, account: accountA)
        guard case .notDeleted(let why, localRemoved: false) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertTrue(why.contains("still being saved"), why)
        XCTAssertEqual(api.requests.count, 0, "Milton is not asked while it is being written")

        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        let serverID = try XCTUnwrap(try j.recordings(in: [.sealed]).first { $0.id == held.id }).serverID
        outcome = await store.deleteEverywhere(serverID: serverID, account: accountA)
        XCTAssertEqual(outcome, .notDeleted("Milton is busy", localRemoved: true))
        XCTAssertEqual(try j.recordings(in: [.discarded]).map(\.id), [held.id])

        outcome = await store.deleteEverywhere(serverID: serverID, account: accountA)
        XCTAssertEqual(outcome, .deleted(ids: [serverID]))
        outcome = await store.deleteEverywhere(serverID: "abcdef12-3456-4789-8abc-def012345678", account: accountA)
        XCTAssertEqual(outcome, .deleted(ids: ["abcdef12-3456-4789-8abc-def012345678"]), "already gone on Milton")
        XCTAssertEqual(api.requests.map(\.httpMethod), ["DELETE", "DELETE", "DELETE"])
    }

    /// A Delete everywhere Milton did not carry out, after this Mac's copy was discarded (so
    /// the row it was chosen in is gone), is kept in the journal, not in any view: listed as
    /// still on Milton with why until a later Delete everywhere of it succeeds. Dismiss drops
    /// one.
    func testAFailedDeleteEverywhereStaysListedUntilItSucceedsOrIsDismissed() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let busy = json(["error": "unavailable", "message": "Milton is busy"])
        let api = ScriptedTransport([(503, [:], busy), (200, [:], json(["recording_id": "x", "deleted": true])), (503, [:], busy)])
        let (store, _) = try await Self.store(j, account: accountA, api: api)
        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        try j.setState(held.id, .quotaPaused, from: [.sealed])
        let serverID = try XCTUnwrap(j.recording(held.id)).serverID

        var outcome = await store.deleteEverywhere(serverID: serverID, account: accountA)
        XCTAssertEqual(outcome, .notDeleted("Milton is busy", localRemoved: true))
        var s = try await store.snapshot()
        XCTAssertEqual(s.attention, [], "the row Delete was chosen in is gone")
        XCTAssertEqual(s.stillOnMilton.map(\.serverID), [serverID])
        XCTAssertEqual(s.stillOnMilton.first?.reason, "Milton is busy")
        XCTAssertEqual(s.stillOnMilton.first?.account, accountA)

        outcome = await store.deleteEverywhere(serverID: serverID, account: accountA)
        XCTAssertEqual(outcome, .deleted(ids: [serverID]))
        s = try await store.snapshot()
        XCTAssertEqual(s.stillOnMilton, [], "deleted on Milton: no longer listed")

        let onlyOnMilton = "abcdef12-3456-4789-8abc-def012345678"
        try j.upsertLibrary(.init(id: onlyOnMilton, syncSeq: 1, status: "ready", title: "Vendor sync",
                                  recordedAt: "2026-12-15T17:05:00.000Z", durationMs: 61_000, deleted: false))
        outcome = await store.deleteEverywhere(serverID: onlyOnMilton, account: accountA)
        XCTAssertEqual(outcome, .notDeleted("Milton is busy"))
        s = try await store.snapshot()
        XCTAssertEqual(s.stillOnMilton.map(\.title), ["Vendor sync"])
        try await store.dismissStillOnMilton(onlyOnMilton)
        s = try await store.snapshot()
        XCTAssertEqual(s.stillOnMilton, [])
    }

    /// Delete everywhere notes its intent before it touches anything: while the DELETE is in
    /// flight (this Mac's copy already discarded), a relaunch at that moment reads the entry
    /// from the journal and lists it as not confirmed, with Delete on Milton again. When the
    /// request then fails, the entry says why.
    func testDeleteEverywhereIsNotedBeforeAnythingIsDeleted() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        let serverID = try XCTUnwrap(j.recording(held.id)).serverID
        actor Seen { var listed: [RecoveryJournal.StillOnMilton] = []; func set(_ l: [RecoveryJournal.StillOnMilton]) { listed = l } }
        let seen = Seen(), dir = tmp!, a = accountA
        let inFlight = OnRequest { _ in
            // The app ends here, before Milton answers: what does the next launch show?
            let (relaunched, _) = try await LocalStoreTests.store(try RecoveryJournal(directory: dir), account: a)
            await seen.set(try await relaunched.snapshot().stillOnMilton)
            throw URLError(.networkConnectionLost)
        }
        let (store, _) = try await Self.store(j, account: accountA, api: inFlight)
        let outcome = await store.deleteEverywhere(serverID: serverID, account: accountA)

        let listed = await seen.listed
        XCTAssertEqual(listed.map(\.serverID), [serverID], "listed at launch while the DELETE was in flight")
        XCTAssertEqual(listed.first?.reason, LocalStore.deletionUnconfirmed)
        guard case .notDeleted(_, localRemoved: true) = outcome else { return XCTFail("\(outcome)") }
        let after = try await store.snapshot().stillOnMilton
        XCTAssertEqual(after.map(\.serverID), [serverID])
        XCTAssertNotEqual(after.first?.reason, LocalStore.deletionUnconfirmed, "the failure's reason replaces it")
    }

    /// Delete everywhere on a held row names the recording by its local id. Its server id
    /// changed after the row was drawn (here an upload session expired): the id it has now is
    /// deleted on Milton, never the one the row showed, this Mac's copy is discarded, and no
    /// upload of it starts again. The outcome names the id deleted, so the app finds that
    /// recording's transcript still in the transcripts folder (a finalize whose answer was
    /// lost, then a sync) and says it goes at the next sync rather than calling it done.
    func testDeleteEverywhereOnAHeldRowDeletesTheIdTheRecordingHasNow() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let api = ScriptedTransport([(200, [:], json(["recording_id": "x", "deleted": true]))])
        let (store, _) = try await Self.store(j, account: accountA, api: api)
        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        let drawn = try XCTUnwrap(j.recording(held.id)) // the row as drawn
        let now = try j.reassignForReupload(held.id, expecting: drawn.serverID, reason: .staleUpload)
        XCTAssertNotEqual(now, drawn.serverID)
        let root = tmp.appendingPathComponent("Transcripts")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data("# Vendor sync".utf8).write(to: root.appendingPathComponent("vendor-sync.md"))
        try j.upsertManifest(.init(recordingID: now, relativePath: "vendor-sync.md", lastSyncedSHA256: nil, syncSeq: 1,
                                   tombstoned: false, tombstonedLocalEdit: false),
                             in: .init(account: accountA, root: root.standardizedFileURL.path))

        let outcome = await store.deleteEverywhere(localID: drawn.id, account: accountA)
        XCTAssertEqual(outcome, .deleted(ids: [now]))
        let awaiting = try await store.transcriptAwaitsDeletion(now, account: accountA, root: root)
        XCTAssertTrue(awaiting, "its transcript is still in the folder until a sync brings the deletion")
        XCTAssertEqual(api.requests.map { "\($0.httpMethod ?? "") \($0.url?.lastPathComponent ?? "")" }, ["DELETE \(now)"])
        XCTAssertEqual(try j.recording(held.id)?.state, .discarded)
        XCTAssertEqual(try j.localAudioFiles(held.id), [])
        let pending = try await store.uploads.processPending(accountKey: accountA)
        XCTAssertEqual(pending, [:], "nothing left to upload")
        XCTAssertEqual(api.requests.count, 1)
        let listed = try await store.snapshot().stillOnMilton
        XCTAssertEqual(listed, [], "Milton confirmed it")
        // A manifest that cannot be read is never "nothing awaits deletion".
        try j.run("ALTER TABLE sync_files RENAME TO sync_files_unreadable")
        do { _ = try await store.transcriptAwaitsDeletion(now, account: accountA, root: root); XCTFail("not known") } catch {}
    }

    /// Delete in a detail shown under an id the recording no longer has deletes both ids on
    /// Milton, and both are noted before either is deleted: an app that ends while the first
    /// DELETE is in flight lists both as not confirmed at the next launch, never only one.
    /// Each entry goes only with its own confirmation.
    func testDeleteEverywhereUnderAnOldIdNotesBothIdsBeforeEither() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        let shown = try XCTUnwrap(j.recording(held.id)).serverID // the detail as drawn
        let now = try j.reassignForReupload(held.id, expecting: shown, reason: .staleUpload)
        actor Seen { var listed: [[String]] = []; func add(_ l: [String]) { listed.append(l) } }
        let seen = Seen(), dir = tmp!, a = accountA
        let api = OnRequest { request in
            // The app ends here, before Milton answers this DELETE: what does the next launch show?
            let (relaunched, _) = try await LocalStoreTests.store(try RecoveryJournal(directory: dir), account: a)
            await seen.add(try await relaunched.snapshot().stillOnMilton.map(\.serverID).sorted())
            guard request.url?.lastPathComponent == now else { throw URLError(.networkConnectionLost) }
            return (json(["recording_id": now, "deleted": true]), http(request.url, 200))
        }
        let (store, _) = try await Self.store(j, account: accountA, api: api)
        let outcome = await store.deleteEverywhere(localID: held.id, account: accountA, shownAs: shown)
        let listed = await seen.listed
        XCTAssertEqual(listed.first, [now, shown].sorted(), "both noted before the first DELETE went out")
        XCTAssertEqual(listed.last, [shown], "the first went with its own confirmation")
        XCTAssertEqual(outcome, .notDeleted(URLError(.networkConnectionLost).localizedDescription, localRemoved: true))
        let after = try await store.snapshot().stillOnMilton.map(\.serverID)
        XCTAssertEqual(after, [shown], "the one Milton has not deleted stays listed")
    }

    /// Delete everywhere is made for the account the person acted as. When another account
    /// signs in while it waits (here: for the upload in flight to stop before the local copy
    /// is discarded), no DELETE goes out under the new account, whose 404 would read as
    /// "already gone" while the first account's copy stays on Milton: it fails, and says why.
    func testAnAccountSwitchDuringDeleteEverywhereFailsAndSendsNothingAsTheOtherAccount() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let backend = FakeVoiceBackend()
        let auth = AuthStore(keychain: InMemoryKeychainStore(), oauth: OAuthClient(transport: ScriptedTransport([])))
        try await auth.signIn(tokens: liveTokens("at-a"))
        try await auth.bindAccount(accountA, generation: await auth.authGeneration)
        try j.activateAccount(accountA)
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: auth)
        let store = LocalStore(journal: j, auth: auth, api: api, storage: backend)
        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)

        actor Gate {
            var waiting: CheckedContinuation<Void, Never>?, isOpen = false
            func wait() async { if !isOpen { await withCheckedContinuation { waiting = $0 } } }
            func open() { isOpen = true; waiting?.resume(); waiting = nil }
        }
        let inFlight = Gate(), proceed = Gate()
        backend.whileChunkPutInFlight = {
            await inFlight.open()
            await proceed.wait()
            // Another account signs in while the upload and the deletion wait.
            try? await auth.signIn(tokens: liveTokens("at-b"))
            _ = try? await auth.bindAccount("7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f", generation: await auth.authGeneration)
        }
        let a = accountA
        let upload = Task { try await store.uploads.processPending(accountKey: a) }
        await inFlight.wait()
        let serverID = try XCTUnwrap(j.recording(held.id)).serverID
        let deleting = Task { await store.deleteEverywhere(serverID: serverID, account: a) }
        try await Task.sleep(nanoseconds: 200_000_000) // the deletion is waiting on the upload
        await proceed.open()
        let outcome = await deleting.value
        _ = try await upload.value
        XCTAssertEqual(outcome, .notDeleted(LocalStore.accountChangedReason, localRemoved: true))
        XCTAssertEqual(backend.deletesBy, [], "no DELETE as the other account")
    }

    /// Signing out (or losing the credential) leaves no account's library on screen: the
    /// list, the five recent and the open recording's version all follow the account the
    /// auth store has confirmed, and the journal's active account (unchanged by a sign-out)
    /// no longer decides. The previous account's recordings stay on this Mac, listed as
    /// waiting for their account. A sign-in Milton has not confirmed shows none either.
    func testTheLibraryShownFollowsTheConfirmedAccount() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, auth) = try await Self.store(j, account: accountA)
        let id = "abcdef12-3456-4789-8abc-def012345678"
        try j.upsertLibrary(.init(id: id, syncSeq: 3, status: "ready", title: "Vendor sync", recordedAt: "2026-12-15T17:05:00.000Z",
                                  durationMs: 61_000, deleted: false))
        let held = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        try j.setState(held.id, .quotaPaused, from: [.sealed])
        var s = try await store.snapshot()
        XCTAssertEqual(s.accountKey, accountA)
        XCTAssertEqual(s.recent.map(\.id), [id])
        XCTAssertEqual(s.attention.map(\.id), [held.id])
        let version = try await store.libraryVersion(id)
        XCTAssertEqual(version, 3)

        try await auth.signOut()
        XCTAssertEqual(try j.activeAccountKey(), accountA, "the journal still names A")
        s = try await store.snapshot()
        XCTAssertNil(s.accountKey)
        XCTAssertEqual(s.recent, [])
        XCTAssertEqual(s.attention, [])
        XCTAssertEqual(s.otherAccount.map(\.id), [held.id], "kept, waiting for its account")
        let page = try await store.libraryPage(titleContains: "", filter: .all, limit: 200)
        XCTAssertEqual(page.rows, [])
        XCTAssertEqual(page.total, 0)
        let closed = try await store.libraryVersion(id)
        XCTAssertNil(closed, "the open recording closes")

        try await auth.signIn(tokens: liveTokens("at-2")) // not yet confirmed by Milton
        s = try await store.snapshot()
        XCTAssertEqual(s.recent, [])
        let unconfirmed = try await store.libraryVersion(id)
        XCTAssertNil(unconfirmed)
        XCTAssertEqual(LocalStore.shownLibraryAccount(confirmed: accountA, active: "another"), nil, "nor before the journal switched")
    }

    /// Every recording not yet safely on Milton counts in the upload status and is listed,
    /// whether its upload is due now or backing off after a failure, and before the server
    /// has registered it (so no library row exists for it yet). "All recordings uploaded"
    /// only once none is left.
    func testEveryRecordingNotYetOnMiltonCountsAndIsListed() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, auth) = try await Self.store(j, account: accountA)
        let due = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        let backingOff = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        try j.backOff(backingOff.id, error: "network -1009")
        let paused = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        try j.setState(paused.id, .quotaPaused, from: [.sealed])
        var s = try await store.snapshot()
        XCTAssertEqual(Set(s.waiting.map(\.id)), [due.id, backingOff.id], "backing off still waits")
        XCTAssertEqual(s.attention.map(\.id), [paused.id])
        XCTAssertEqual(s.uploadStatus(signedIn: true), "2 waiting to upload, 1 held on this Mac")
        for r in [due, backingOff, paused] { try j.discard(r.id, reason: .discarded) }
        s = try await store.snapshot()
        XCTAssertEqual(s.uploadStatus(signedIn: true), "All recordings uploaded")
        _ = try makeSealedRecording(j, seconds: 1, accountKey: accountA)
        try await auth.signOut()
        s = try await store.snapshot()
        XCTAssertEqual(s.uploadStatus(signedIn: false), "Signed out: 1 recording(s) wait on this Mac")
    }

    /// While a journal write holds the journal (as one stalled in its full-sync commit does),
    /// the app's read waits on the store's queue and the main actor stays free; the read
    /// finishes once the write does. Made the old way, straight from the main actor
    /// (`journal.library(limit: 5)` as the app's refresh did), the same read blocks it.
    @MainActor
    func testTheMainActorNeverWaitsOnTheJournal() async throws {
        let j = try RecoveryJournal(directory: tmp)
        let (store, _) = try await Self.store(j, account: accountA)
        await withCheckedContinuation { (held: CheckedContinuation<Void, Never>) in
            DispatchQueue.global().async { try? j.transaction { held.resume(); Thread.sleep(forTimeInterval: 1) } }
        }
        let t0 = Date()
        let read = Task { try await store.snapshot() } // on the main actor, as the app calls it
        await Task.yield()
        XCTAssertLessThan(Date().timeIntervalSince(t0), 0.3, "the main actor ran on while the journal was held")
        _ = try await read.value
        XCTAssertGreaterThan(Date().timeIntervalSince(t0), 0.7, "the read waited for the write, off the main actor")
    }
}
