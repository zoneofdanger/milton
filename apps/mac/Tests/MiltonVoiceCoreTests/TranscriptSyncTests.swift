import XCTest
@testable import MiltonVoiceCore

final class TranscriptSyncTests: TempDirTestCase {
    let id = "abcdef12-3456-4789-8abc-def012345678"
    let recordedAt = "2026-12-15T17:05:00.000Z"
    var root: URL { tmp.appendingPathComponent("Transcripts") }
    let fixedNow = Date(timeIntervalSince1970: 1_797_440_000) // 2026-12-16 11:53:20 in New York
    let newYork = TimeZone(identifier: "America/New_York")!

    func engine(_ j: RecoveryJournal, api: VoiceAPIClient? = nil) -> TranscriptSyncEngine {
        let now = fixedNow
        return TranscriptSyncEngine(journal: j, api: api, root: root, timeZone: newYork, now: { now })
    }

    func item(_ seq: Int64, _ md: String) -> SyncItem {
        SyncItem(id: id, syncSeq: seq, deleted: false, status: "ready", title: "Vendor sync", recordedAt: recordedAt, durationMs: 61_000, markdown: md)
    }

    var file: URL { root.appendingPathComponent("2026/12/2026-12-15-1205-abcdef12.md") }
    func read(_ u: URL) throws -> String { try String(contentsOf: u, encoding: .utf8) }
    func names(_ dir: URL) throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: dir.path).sorted() }

    func testImmutableFilenameInLocalTimeAndAtomicUpdates() async throws {
        XCTAssertEqual(TranscriptSyncEngine.relativePath(recordedAt: ISO8601.date(recordedAt)!, recordingID: "ABCDEF12-0000", timeZone: TimeZone(identifier: "UTC")!),
                       "2026/12/2026-12-15-1705-abcdef12.md")
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = engine(j)
        let r1 = try await e.apply(item(1, "# Vendor sync\n\nFirst.\n"))
        XCTAssertEqual(r1.written, 1)
        XCTAssertEqual(try read(file), "# Vendor sync\n\nFirst.\n")
        // A retitle and new summary keep the file name; an unmodified file is replaced.
        var retitled = item(2, "# Renewal call\n\nSecond.\n")
        retitled.title = "Renewal call"
        let r2 = try await e.apply(retitled)
        XCTAssertEqual(r2.written, 1)
        XCTAssertEqual(try read(file), "# Renewal call\n\nSecond.\n")
        XCTAssertEqual(try names(file.deletingLastPathComponent()), ["2026-12-15-1205-abcdef12.md"], "no temp or conflict files left")
        let m = try XCTUnwrap(j.manifest(id))
        XCTAssertEqual(m.relativePath, "2026/12/2026-12-15-1205-abcdef12.md")
        XCTAssertEqual(m.lastSyncedSHA256, FileDigest.sha256Hex(Data("# Renewal call\n\nSecond.\n".utf8)))
        XCTAssertEqual(m.syncSeq, 2)
        XCTAssertEqual(try j.library().first?.title, "Renewal call")
    }

    func testLocalEditIsPreservedAndServerUpdateGoesToConflictFiles() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = engine(j)
        _ = try await e.apply(item(1, "server v1\n"))
        try "server v1\nmy own notes\n".write(to: file, atomically: true, encoding: .utf8)
        let r = try await e.apply(item(2, "server v2\n"))
        XCTAssertEqual(r.conflicts, ["2026/12/2026-12-15-1205-abcdef12.conflict-20261216-115320.md"])
        XCTAssertEqual(try read(file), "server v1\nmy own notes\n", "the person's file is untouched")
        let conflict = file.deletingLastPathComponent().appendingPathComponent("2026-12-15-1205-abcdef12.conflict-20261216-115320.md")
        XCTAssertEqual(try read(conflict), "server v2\n")
        // Another update in the same second never overwrites the earlier conflict file.
        let r3 = try await e.apply(item(3, "server v3\n"))
        XCTAssertEqual(r3.conflicts, ["2026/12/2026-12-15-1205-abcdef12.conflict-20261216-115320-2.md"])
        XCTAssertEqual(try read(conflict), "server v2\n")
        XCTAssertEqual(try read(file), "server v1\nmy own notes\n")
        XCTAssertEqual(try j.manifest(id)?.lastSyncedSHA256, FileDigest.sha256Hex(Data("server v1\n".utf8)))
    }

    func testUnmodifiedTombstoneMovesToTrash() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = engine(j)
        _ = try await e.apply(item(1, "server v1\n"))
        let r = try await e.apply(SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(r.trashed, [".trash/2026-12-15-1205-abcdef12.md"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertEqual(try read(root.appendingPathComponent(".trash/2026-12-15-1205-abcdef12.md")), "server v1\n")
        let m = try XCTUnwrap(j.manifest(id))
        XCTAssertTrue(m.tombstoned)
        XCTAssertFalse(m.tombstonedLocalEdit)
        XCTAssertEqual(try j.library(), [], "deleted recordings leave the library")
    }

    func testEditedTombstoneIsLeftAndFlagged() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = engine(j)
        _ = try await e.apply(item(1, "server v1\n"))
        try "edited by me\n".write(to: file, atomically: true, encoding: .utf8)
        let r = try await e.apply(SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(r.keptLocalEdits, ["2026/12/2026-12-15-1205-abcdef12.md"])
        XCTAssertEqual(try read(file), "edited by me\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent(".trash").path))
        XCTAssertEqual(try j.manifest(id)?.tombstonedLocalEdit, true)
    }

    /// Offline over a day: the server reaped the stale upload and synced a tombstone. The
    /// unaccepted local audio is never deleted; it is set to upload under a new id.
    func testStaleUploadTombstoneKeepsUnuploadedAudioForReupload() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        try Packager.encode(j, s.id)
        try j.run("UPDATE uploads SET upload_url='https://storage.test/upload?upload_id=old', confirmed_offset=262144, state='in_progress' WHERE recording_id=?", [.text(s.id)])
        try j.setState(s.id, .uploading)
        let r = try await engine(j).apply(SyncItem(id: s.id, syncSeq: 3, deleted: true))
        XCTAssertEqual(r.reuploads, [s.id])
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertNotEqual(rec.serverID, s.id)
        XCTAssertEqual(rec.state, .encoded)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2, "segment and FLAC kept")
        XCTAssertEqual(try j.uploads(s.id).map(\.confirmedOffset), [0])
        XCTAssertEqual(try j.uploads(s.id).map(\.uploadURL), [nil])
        // A finalized recording's tombstone (deleted elsewhere) changes nothing locally.
        try j.setState(s.id, .finalized)
        let r2 = try await engine(j).apply(SyncItem(id: rec.serverID, syncSeq: 4, deleted: true))
        XCTAssertEqual(r2.reuploads, [])
    }

    func testSyncNowPagesAndSavesTheCursor() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let page1: [String: Any] = ["next_seq": 2, "has_more": true, "items": [
            ["id": id, "sync_seq": 1, "deleted": false, "status": "transcribing", "title": NSNull(), "recorded_at": recordedAt, "duration_ms": NSNull()],
            ["id": id, "sync_seq": 2, "deleted": false, "status": "ready", "title": "Vendor sync", "recorded_at": recordedAt, "duration_ms": 61_000, "markdown": "md\n"],
        ]]
        let page2: [String: Any] = ["next_seq": 2, "has_more": false, "items": [Any]()]
        let t = ScriptedTransport([(200, [:], json(page1)), (200, [:], json(page2)), (200, [:], json(page2))])
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: StaticAuth())
        let e = engine(j, api: api)
        let r = try await e.syncNow(pageSize: 2)
        XCTAssertEqual(r.written, 1)
        XCTAssertEqual(r.pages, 2)
        XCTAssertEqual(try j.lastSyncSeq(), 2)
        _ = try await e.syncNow(pageSize: 2)
        XCTAssertEqual(t.requests.map { $0.url!.query! }, ["after_seq=0&limit=2", "after_seq=2&limit=2", "after_seq=2&limit=2"])
    }
}
