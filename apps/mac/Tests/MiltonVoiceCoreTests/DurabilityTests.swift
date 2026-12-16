@preconcurrency import AVFoundation
import XCTest
@testable import MiltonVoiceCore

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

    /// A version 2 journal (one cursor, manifest and library) opens migrated in place: its
    /// sync state becomes its active account's and folder's, and its recordings are kept. One
    /// a connection key owned (`key:`) becomes unowned, for the person to add to an account.
    /// No table holds a credential.
    func testAVersion2JournalMigratesInPlace() throws {
        let s: RecordingSession, ofOAuth: RecordingSession
        do {
            let j = try RecoveryJournal(directory: tmp)
            s = try makeSealedRecording(j, seconds: 1, accountKey: "key:0f3a")
            ofOAuth = try makeSealedRecording(j, seconds: 1, accountKey: "oauth:7c1e")
            // Back to the shape version 2 wrote.
            try j.exec("""
              DROP TABLE sync_cursors; DROP TABLE sync_files; DROP TABLE sync_failures; DROP TABLE library_items;
              CREATE TABLE sync_manifest(recording_id TEXT PRIMARY KEY, relative_path TEXT NOT NULL UNIQUE, last_synced_sha256 TEXT,
                sync_seq INTEGER NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0, tombstoned_local_edit INTEGER NOT NULL DEFAULT 0,
                updated_at REAL NOT NULL);
              CREATE TABLE library(recording_id TEXT PRIMARY KEY, sync_seq INTEGER NOT NULL, status TEXT, title TEXT, recorded_at TEXT,
                duration_ms INTEGER, deleted INTEGER NOT NULL DEFAULT 0);
              INSERT INTO sync_manifest VALUES('r1', '2026/12/a.md', 'abc', 42, 0, 0, 0);
              INSERT INTO library VALUES('r1', 42, 'ready', 'Vendor sync', '2026-12-15T17:05:00.000Z', 1000, 0);
              UPDATE meta SET value='2' WHERE key='schema_version';
              INSERT INTO meta VALUES('last_sync_seq', '42'), ('active_account_key', 'key:a'), ('sync_root', '/Users/x/Transcripts'),
                ('sync_failures', '{}');
              """)
        }
        let j = try RecoveryJournal(directory: tmp)
        XCTAssertEqual(try j.meta("schema_version"), String(RecoveryJournal.schemaVersion))
        XCTAssertEqual(try j.lastSyncSeq(), 42)
        XCTAssertEqual(try j.manifest("r1")?.relativePath, "2026/12/a.md")
        XCTAssertEqual(try j.manifest("r1", in: .init(account: "key:a", root: "/Users/x/Transcripts"))?.syncSeq, 42)
        XCTAssertEqual(try j.library().map(\.title), ["Vendor sync"])
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed)
        XCTAssertNil(try j.recording(s.id)?.accountKey, "a key's recording waits for the person")
        XCTAssertEqual(try j.recording(ofOAuth.id)?.accountKey, "oauth:7c1e", "moved only when that sign-in is confirmed")
        XCTAssertEqual(try j.segments(s.id).count, 1)
        XCTAssertNil(try j.meta("last_sync_seq"))
        let all = try j.query("SELECT sql FROM sqlite_master WHERE type='table'").compactMap { $0.first?.text }.joined()
        XCTAssertFalse(all.contains("sync_manifest"))
        for word in ["token", "secret", "password", "api_key"] { XCTAssertFalse(all.lowercased().contains(word), word) }
        try j.setLastSyncSeq(43)
        XCTAssertEqual(try RecoveryJournal(directory: tmp).lastSyncSeq(), 43)
    }

    /// The library has no cap: past 500 recordings every one is listed, a page at a time, and
    /// search and the status filter run in SQLite over all of them.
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
    }

    /// A FLAC is journaled before it is made, and Discard sweeps the recording's whole folder,
    /// so audio an interrupted encode left behind never outlives the person's Discard.
    func testDiscardSweepsTheRecordingFolder() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        try j.setTrim(s.id, at: 0) // nothing to encode: the encode fails after creating its FLAC
        XCTAssertThrowsError(try Packager.encode(j, s.id))
        XCTAssertEqual(try j.uploads(s.id).map(\.track), ["mic"], "journaled before it was made")
        let stray = s.directory.appendingPathComponent("mic.flac") // as a killed encode leaves it
        try Data("partial".utf8).write(to: stray)
        XCTAssertTrue(try j.localAudioFiles(s.id).contains(stray.path))
        try j.deleteLocalAudio(s.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.directory.path))
        XCTAssertEqual(try j.localAudioFiles(s.id), [])
    }
}

final class CrashRecoveryTests: TempDirTestCase {
    var writer: URL {
        Bundle(for: Self.self).bundleURL.deletingLastPathComponent().appendingPathComponent("MiltonVoiceCrashWriter")
    }

    /// A real child process writing both tracks is SIGKILLed mid-segment; recovery keeps every
    /// whole frame (at least the journal's durable mark), seals the torn segment, and the
    /// recording encodes to FLAC that decodes to exactly the signal written.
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
            let reports = try CrashRecovery.recoverAll(j)
            XCTAssertEqual(reports.map(\.recordingID), [id])
            XCTAssertEqual(reports[0].sealedChecksumFailures, 0)
            XCTAssertEqual(reports[0].lostBelowDurableMark, 0)
            XCTAssertEqual(try j.recording(id)?.state, .sealed)
            XCTAssertEqual(try j.recording(id)?.sealedReason, "crash_recovery")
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
            let encoded = try Packager.encode(j, id)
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
        let s = try RecordingSession(journal: j, captureMode: .micOnly, segmentSeconds: 1, accountKey: "key:a")
        try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 24_000))
        try s.checkpoint() // one sealed segment, one open at 8,000 durable frames
        let segs = try j.segments(s.id)
        XCTAssertEqual(segs.map(\.state), ["sealed", "open"])
        let sealedURL = URL(fileURLWithPath: segs[0].path), openURL = URL(fileURLWithPath: segs[1].path)
        var bytes = try Data(contentsOf: sealedURL)
        bytes[100] ^= 0xFF
        try bytes.write(to: sealedURL)
        let before = [try Data(contentsOf: sealedURL), try Data(contentsOf: openURL)]

        let report = try XCTUnwrap(CrashRecovery.recoverAll(j).first)
        XCTAssertTrue(report.damaged)
        XCTAssertEqual(report.sealedChecksumFailures, 1)
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.state, .damaged)
        XCTAssertTrue(rec.lastError?.contains("changed") == true)
        XCTAssertEqual([try Data(contentsOf: sealedURL), try Data(contentsOf: openURL)], before, "no file touched")
        XCTAssertEqual(try j.segments(s.id).map(\.state), ["sealed", "open"])

        let backend = FakeVoiceBackend()
        let manager = UploadManager(journal: j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: backend, auth: StaticAuth()),
                                    storage: backend, pause: { _ in })
        let pending = await manager.processPending(accountKey: "key:a")
        XCTAssertEqual(pending, [:])
        XCTAssertEqual(backend.requestCount, 0)
        let o = await manager.retry(s.id, accountKey: "key:a")
        XCTAssertEqual(o, .finalizedAndDeleted(status: "transcribing"), "Upload anyway sends what is there")
    }

    /// A sealed segment that vanished before packaging is never encoded around (a shorter FLAC
    /// would still decode and round-trip): the recording is held as damaged with no FLAC. Once
    /// the person chooses Upload anyway, the gap is silence and the track keeps its length.
    func testPackagingRefusesAMissingSegmentUntilThePersonAcceptsIt() throws {
        let j = try RecoveryJournal(directory: tmp)
        let s = try makeSealedRecording(j, seconds: 3, segmentSeconds: 1)
        try FileManager.default.removeItem(atPath: try j.segments(s.id)[1].path)
        XCTAssertThrowsError(try Packager.encode(j, s.id))
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged)
        XCTAssertTrue(try j.recording(s.id)?.lastError?.contains("missing") == true)
        XCTAssertEqual(try j.uploads(s.id).filter { $0.flacBytes > 0 }, [], "no FLAC to upload")

        _ = try CrashRecovery.recover(j, s.id, acceptDamage: true)
        XCTAssertEqual(try Packager.encode(j, s.id).first?.samples, 48_000)
        let decoded = try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first).flacPath))
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[..<16_000])))
        XCTAssertTrue(decoded[16_000..<32_000].allSatisfy { $0 == 0 }, "the missing second is silence")
        XCTAssertTrue(TestSignal.matches(track: "mic", Array(decoded[32_000...]), from: 32_000), "later audio keeps its place")
    }
}
