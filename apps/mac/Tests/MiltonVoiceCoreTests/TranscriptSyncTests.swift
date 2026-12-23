import XCTest
@testable import MiltonVoiceCore

final class TranscriptSyncTests: TempDirTestCase {
    let id = "abcdef12-3456-4789-8abc-def012345678"
    let recordedAt = "2026-12-15T17:05:00.000Z"
    var root: URL { tmp.appendingPathComponent("Transcripts") }
    let fixedNow = Date(timeIntervalSince1970: 1_797_440_000) // 2026-12-16 11:53:20 in New York
    let newYork = TimeZone(identifier: "America/New_York")!

    /// Milton's sync feed for the engines made without an api of their own.
    let feed = SyncFeed()

    /// An engine made as the app makes one (`TranscriptSyncEngine.make`), for `root`; with no
    /// `api`, it reads `feed`. A journal with no account yet is given one, as sync runs only
    /// for an account.
    func engine(_ j: RecoveryJournal, api: VoiceAPIClient? = nil, root: URL? = nil, now: Date? = nil,
                moves: FileMoves = .system) throws -> TranscriptSyncEngine {
        if try j.activeAccountKey() == nil { try j.activateAccount("key:a") }
        let at = now ?? fixedNow
        return try TranscriptSyncEngine.make(journal: j, api: api ?? VoiceAPIClient(baseURL: URL(string: "https://voice.test")!,
                                                                               transport: feed, auth: StaticAuth()),
                                             root: root ?? self.root, timeZone: newYork, now: { at }, moves: moves)
    }

    /// One change from Milton, through the app's way in: a sync pass whose page holds `item`.
    func sync(_ e: TranscriptSyncEngine, _ item: SyncItem) async throws -> TranscriptSyncEngine.Report {
        feed.serve(item)
        return try await e.syncNow()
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
        let e = try engine(j)
        let r1 = try await sync(e, item(1, "# Vendor sync\n\nFirst.\n"))
        XCTAssertEqual(r1.written, 1)
        XCTAssertEqual(try read(file), "# Vendor sync\n\nFirst.\n")
        // A retitle and new summary keep the file name; an unmodified file is replaced.
        var retitled = item(2, "# Renewal call\n\nSecond.\n")
        retitled.title = "Renewal call"
        let r2 = try await sync(e, retitled)
        XCTAssertEqual(r2.written, 1)
        XCTAssertEqual(try read(file), "# Renewal call\n\nSecond.\n")
        XCTAssertEqual(try names(file.deletingLastPathComponent()), ["2026-12-15-1205-abcdef12.md"], "no temp or conflict files left")
        XCTAssertEqual(try read(root.appendingPathComponent(".trash/2026-12-15-1205-abcdef12.md")), "# Vendor sync\n\nFirst.\n",
                       "the version replaced goes to the trash, never deleted: an editor may still save into it")
        let m = try XCTUnwrap(j.manifest(id))
        XCTAssertEqual(m.relativePath, "2026/12/2026-12-15-1205-abcdef12.md")
        XCTAssertEqual(m.lastSyncedSHA256, FileDigest.sha256Hex(Data("# Renewal call\n\nSecond.\n".utf8)))
        XCTAssertEqual(m.syncSeq, 2)
        XCTAssertEqual(try j.library().first?.title, "Renewal call")
    }

    func testLocalEditIsPreservedAndServerUpdateGoesToConflictFiles() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = try engine(j)
        _ = try await sync(e, item(1, "server v1\n"))
        try "server v1\nmy own notes\n".write(to: file, atomically: true, encoding: .utf8)
        let r = try await sync(e, item(2, "server v2\n"))
        XCTAssertEqual(r.conflicts, ["2026/12/2026-12-15-1205-abcdef12.conflict-20261216-115320.md"])
        XCTAssertEqual(try read(file), "server v1\nmy own notes\n", "the person's file is untouched")
        let conflict = file.deletingLastPathComponent().appendingPathComponent("2026-12-15-1205-abcdef12.conflict-20261216-115320.md")
        XCTAssertEqual(try read(conflict), "server v2\n")
        // Another update in the same second never overwrites the earlier conflict file.
        let r3 = try await sync(e, item(3, "server v3\n"))
        XCTAssertEqual(r3.conflicts, ["2026/12/2026-12-15-1205-abcdef12.conflict-20261216-115320-2.md"])
        XCTAssertEqual(try read(conflict), "server v2\n")
        XCTAssertEqual(try read(file), "server v1\nmy own notes\n")
        XCTAssertEqual(try j.manifest(id)?.lastSyncedSHA256, FileDigest.sha256Hex(Data("server v1\n".utf8)))
    }

    func testUnmodifiedTombstoneMovesToTrash() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = try engine(j)
        _ = try await sync(e, item(1, "server v1\n"))
        let r = try await sync(e, SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(r.trashed, [".trash/2026-12-15-1205-abcdef12.md"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertEqual(try read(root.appendingPathComponent(".trash/2026-12-15-1205-abcdef12.md")), "server v1\n")
        let m = try XCTUnwrap(j.manifest(id))
        XCTAssertTrue(m.tombstoned)
        XCTAssertFalse(m.tombstonedLocalEdit)
        XCTAssertEqual(try j.library(), [], "deleted recordings leave the library")
    }

    /// A tombstone whose transcript cannot be looked at (its folder unreachable) is not
    /// applied: the cursor stays before it, and once the folder is reachable again the next
    /// pass moves the unedited transcript to the trash.
    func testATombstoneWhoseTranscriptCannotBeLookedAtIsTriedAgain() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = try engine(j)
        _ = try await sync(e, item(1, "server v1\n"))
        let month = file.deletingLastPathComponent()
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: month.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: month.path) }
        let r = try await sync(e, SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(r.trashed, [])
        XCTAssertEqual(r.failed, [id])
        XCTAssertEqual(try j.manifest(id)?.tombstoned, false)
        XCTAssertEqual(try j.lastSyncSeq(), 1, "the cursor stays before it")

        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: month.path)
        let again = try await sync(e, SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(again.trashed, [".trash/2026-12-15-1205-abcdef12.md"])
        XCTAssertEqual(try j.manifest(id)?.tombstoned, true)
    }

    func testEditedTombstoneIsLeftAndFlagged() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = try engine(j)
        _ = try await sync(e, item(1, "server v1\n"))
        try "edited by me\n".write(to: file, atomically: true, encoding: .utf8)
        let r = try await sync(e, SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(r.keptLocalEdits, ["2026/12/2026-12-15-1205-abcdef12.md"])
        XCTAssertEqual(try read(file), "edited by me\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent(".trash").path))
        XCTAssertEqual(try j.manifest(id)?.tombstonedLocalEdit, true)
    }

    /// A save landing after the tombstone's check and before the move to .trash is not
    /// trashed as unedited: the file goes back in place, flagged as the person's edit.
    func testASaveJustBeforeTheTombstoneMoveStaysInPlace() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let path = file.path
        // The person saves just as the file is moved to .trash, after every check.
        let e = try engine(j, moves: FileMoves { from, to, flags in
            if from.path == path { try? "edited just now\n".write(toFile: path, atomically: true, encoding: .utf8) }
            return FileMoves.system.rename(from, to, flags)
        })
        _ = try await sync(e, item(1, "server v1\n"))
        let r = try await sync(e, SyncItem(id: id, syncSeq: 2, deleted: true))
        XCTAssertEqual(r.keptLocalEdits, ["2026/12/2026-12-15-1205-abcdef12.md"])
        XCTAssertEqual(r.trashed, [])
        XCTAssertEqual(try read(file), "edited just now\n")
        XCTAssertEqual(try names(root.appendingPathComponent(".trash")), [])
        XCTAssertEqual(try j.manifest(id)?.tombstonedLocalEdit, true)
    }

    /// Offline over a day: the server reaped the stale upload and synced a tombstone. The
    /// unaccepted local audio is never deleted; it is set to upload under a new id.
    func testStaleUploadTombstoneKeepsUnuploadedAudioForReupload() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 1)
        try Packager.encode(j, s.id, cancel: Cancellation())
        try j.run("UPDATE uploads SET upload_url='https://storage.test/upload?upload_id=old', confirmed_offset=262144, state='in_progress' WHERE recording_id=?", [.text(s.id)])
        try j.setState(s.id, .uploading, from: [.encoded])
        let r = try await sync(try engine(j), SyncItem(id: s.id, syncSeq: 3, deleted: true))
        XCTAssertEqual(r.reuploads, [s.id])
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertNotEqual(rec.serverID, s.id)
        XCTAssertEqual(rec.state, .encoded)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2, "segment and FLAC kept")
        XCTAssertEqual(try j.uploads(s.id).map(\.confirmedOffset), [0])
        XCTAssertEqual(try j.uploads(s.id).map(\.uploadURL), [nil])
        // Once finalize was asked (here: paused over quota, then deleted elsewhere), the
        // tombstone never re-uploads it: the audio waits as deleted_on_server.
        try j.markFinalizeAttempted(s.id)
        try j.setState(s.id, .quotaPaused, from: [.encoded])
        let r2 = try await sync(try engine(j), SyncItem(id: rec.serverID, syncSeq: 4, deleted: true))
        XCTAssertEqual(r2.reuploads, [])
        XCTAssertEqual(r2.heldDeletedOnServer, [s.id])
        XCTAssertEqual(try j.recording(s.id)?.state, .deletedOnServer)
        XCTAssertEqual(try j.recording(s.id)?.serverID, rec.serverID)
        XCTAssertEqual(try j.localAudioFiles(s.id).count, 2)
        // A finalized recording's tombstone (deleted elsewhere) changes nothing locally.
        try j.setState(s.id, .finalized, from: [.deletedOnServer])
        let r3 = try await sync(try engine(j), SyncItem(id: rec.serverID, syncSeq: 5, deleted: true))
        XCTAssertEqual(r3.reuploads, [])
        XCTAssertEqual(r3.heldDeletedOnServer, [])
    }

    /// The person saves (as editors do, a new file renamed over the old) after Milton's last
    /// look at the file and before Milton's version goes in: no check can close that window,
    /// so the replace is a swap, and the file it displaced, theirs, is kept beside it as a
    /// conflict file and reported. Nothing they saved is lost.
    func testASaveJustBeforeTheReplaceIsKeptBesideIt() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let path = file.path
        // The person saves just as Milton's version is swapped in, after every check.
        let e = try engine(j, moves: FileMoves { from, to, flags in
            if flags & UInt32(RENAME_SWAP) != 0 {
                try? "server v1\nmine, saved just now\n".write(toFile: path, atomically: true, encoding: .utf8)
            }
            return FileMoves.system.rename(from, to, flags)
        })
        _ = try await sync(e, item(1, "server v1\n"))
        let r = try await sync(e, item(2, "server v2\n"))
        let kept = "2026/12/2026-12-15-1205-abcdef12.conflict-20261216-115320.md"
        XCTAssertEqual(r.displacedEdits, [kept])
        XCTAssertEqual(try read(root.appendingPathComponent(kept)), "server v1\nmine, saved just now\n", "the person's save is kept")
        XCTAssertEqual(try read(file), "server v2\n")
        XCTAssertEqual(try j.manifest(id)?.lastSyncedSHA256, FileDigest.sha256Hex(Data("server v2\n".utf8)))
        XCTAssertEqual(try names(file.deletingLastPathComponent()),
                       ["2026-12-15-1205-abcdef12.conflict-20261216-115320.md", "2026-12-15-1205-abcdef12.md"], "no temp file left")
    }

    /// A crash after Milton's version was swapped in and before the file it displaced was
    /// settled leaves that file hidden beside the transcript. The next run finds it and
    /// settles it as a displaced file: Milton's last version goes to the trash, and anything
    /// else (here a save of the person's that a swap displaced) is kept beside the transcript
    /// as a conflict file and reported.
    func testFilesACrashLeftBesideATranscriptAreSettledByTheNextRun() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = try engine(j)
        _ = try await sync(e, item(1, "v1\n"))
        let month = file.deletingLastPathComponent()
        // As the crashes left them: Milton's v2 in place, the journal still at v1.
        try "v2\n".write(to: file, atomically: false, encoding: .utf8)
        try "v1\n".write(to: month.appendingPathComponent(".2026-12-15-1205-abcdef12.md.milton-0A1B2C3D.tmp"), atomically: false, encoding: .utf8)
        try "v1\nmine\n".write(to: month.appendingPathComponent(".2026-12-15-1205-abcdef12.md.milton-4E5F6A7B.tmp"),
                                atomically: false, encoding: .utf8)
        // The engine that swept on its first run does not list the folder again: only the
        // next process's engine (or one for a new folder) looks.
        _ = try await sync(e, item(1, "v1\n"))
        XCTAssertEqual(try names(month).count, 3, "no sweep on a later run with no failure")
        let r = try await sync(try engine(j), item(2, "v2\n"))
        let kept = "2026/12/2026-12-15-1205-abcdef12.conflict-20261216-115320.md"
        XCTAssertEqual(r.displacedEdits, [kept])
        XCTAssertEqual(try read(root.appendingPathComponent(kept)), "v1\nmine\n", "the person's save is kept and reported")
        XCTAssertEqual(try read(root.appendingPathComponent(".trash/2026-12-15-1205-abcdef12.md")), "v1\n", "Milton's last version is trashed")
        XCTAssertEqual(try names(month), ["2026-12-15-1205-abcdef12.conflict-20261216-115320.md", "2026-12-15-1205-abcdef12.md"])
        XCTAssertEqual(try read(file), "v2\n")

        // A folder the sweep could not read keeps it due: the engine's next run looks again.
        let hidden = root.appendingPathComponent("2025/01")
        try FileManager.default.createDirectory(at: hidden, withIntermediateDirectories: true)
        let orphan = hidden.appendingPathComponent(".2025-01-02-0304-abcdef12.md.milton-11223344.tmp")
        try "never placed\n".write(to: orphan, atomically: false, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: hidden.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: hidden.path) }
        let e3 = try engine(j)
        _ = try await sync(e3, item(2, "v2\n"))
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: hidden.path)
        XCTAssertTrue(FileManager.default.fileExists(atPath: orphan.path), "not swept: it could not be seen")
        _ = try await sync(e3, item(2, "v2\n"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path), "the next run swept it")
        XCTAssertEqual(try read(root.appendingPathComponent(".trash/2025-01-02-0304-abcdef12.md")), "never placed\n")
    }

    /// A transcripts folder on a volume that cannot swap atomically (or rename without
    /// replacing) is refused before anything is fetched or written, with one clear reason;
    /// the folder the tests run in (APFS) passes the same probe.
    func testAFolderThatCannotSwapIsRefusedAndNothingIsWritten() async throws {
        XCTAssertNoThrow(try TranscriptSyncEngine.checkFolder(root))
        XCTAssertEqual(try names(root), [], "the probe leaves nothing behind")
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        for refused in [RENAME_SWAP, RENAME_EXCL] {
            let e = try engine(j, moves: FileMoves { from, to, flags in
                flags & UInt32(refused) != 0 ? ENOTSUP : FileMoves.system.rename(from, to, flags)
            })
            feed.serve(item(1, "server v1\n"))
            do { _ = try await e.syncNow(); XCTFail("expected the folder to be refused") } catch {
                XCTAssertEqual(error as? VoiceError, .transcriptsFolderUnsupported)
                XCTAssertEqual("\(error)", "Milton Voice cannot keep transcripts in this folder. Choose a folder on this Mac's disk.")
            }
            XCTAssertEqual(try names(root), [], "nothing written")
            XCTAssertEqual(try j.lastSyncSeq(), 0)
            XCTAssertNil(try j.manifest(id))
        }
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
        let e = try engine(j, api: api)
        let r = try await e.syncNow(pageSize: 2)
        XCTAssertEqual(r.written, 1)
        XCTAssertEqual(r.pages, 2)
        XCTAssertFalse(r.touchedNothing)
        XCTAssertEqual(try j.lastSyncSeq(), 2)
        XCTAssertEqual(try j.query("PRAGMA synchronous").first?.first?.int, 2, "capture and upload commits are FULL again")
        let idle = try await e.syncNow(pageSize: 2)
        XCTAssertTrue(idle.touchedNothing, "no item came: the idle pass reads the journal no second time")
        XCTAssertTrue(r.complete && idle.complete)
        // A run that stops without fetching (here an engine replaced) is never a complete one,
        // so the app does not report it as synced.
        e.invalidate()
        let stopped = try await e.syncNow(pageSize: 2)
        XCTAssertEqual(stopped.ending, .stopped)
        XCTAssertEqual(t.requests.map { $0.url!.query! }, ["after_seq=0&limit=2", "after_seq=2&limit=2", "after_seq=2&limit=2"])
    }

    /// Two syncs at once share one run (no interleaved pages): the second makes it pass once
    /// more rather than start its own. A new transcripts folder starts the cursor over so
    /// every transcript is written into it.
    func testConcurrentSyncsShareOneRunAndANewFolderStartsOver() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let page: [String: Any] = ["next_seq": 2, "has_more": false, "items": [
            ["id": id, "sync_seq": 2, "deleted": false, "status": "ready", "title": "Vendor sync", "recorded_at": recordedAt, "duration_ms": 61_000, "markdown": "md\n"],
        ]]
        struct Slow: HTTPTransport {
            let inner: ScriptedTransport
            func send(_ r: URLRequest) async throws -> (Data, HTTPURLResponse) {
                try await Task.sleep(nanoseconds: 100_000_000)
                return try await inner.send(r)
            }
        }
        let t = ScriptedTransport([(200, [:], json(page)), (200, [:], json(page)), (200, [:], json(page))])
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: Slow(inner: t), auth: StaticAuth())
        let e = try engine(j, api: api)
        async let a = e.syncNow()
        async let b = e.syncNow()
        let (ra, rb) = try await (a, b)
        XCTAssertEqual(ra, rb)
        XCTAssertEqual(t.requests.map { $0.url!.query! }, ["after_seq=0&limit=50", "after_seq=2&limit=50"],
                       "one run, passing once more for the second call, from where it reached")
        XCTAssertEqual(try j.lastSyncSeq(), 2)

        let elsewhere = tmp.appendingPathComponent("Elsewhere")
        let moved = try engine(j, api: api, root: elsewhere, now: Date())
        let r = try await moved.syncNow()
        XCTAssertEqual(r.written, 1)
        XCTAssertEqual(t.requests.last?.url?.query, "after_seq=0&limit=50")
        XCTAssertTrue(FileManager.default.fileExists(atPath: elsewhere.appendingPathComponent("2026/12/2026-12-15-1205-abcdef12.md").path))
    }

    /// A sync asked for while a run is past its last fetch (here: a rename just made on Milton)
    /// is never answered with that run's result: the run passes once more and the change is
    /// applied before either call returns. No second run starts beside the first. And an item
    /// older than the deletion of its recording never brings its transcript back, though sync
    /// never wrote that transcript's file (so no manifest marks it deleted).
    func testACallJoiningARunGetsItsChangeAndAnOlderItemNeverUndoesADeletion() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        actor Gate {
            var waiting: CheckedContinuation<Void, Never>?, isOpen = false
            func wait() async { if !isOpen { await withCheckedContinuation { waiting = $0 } } }
            func open() { isOpen = true; waiting?.resume(); waiting = nil }
        }
        /// The first page is answered (empty) as soon as it is asked for, then held until the
        /// test opens `release`: the run is past its fetch while the second call arrives.
        final class HeldFirstPage: HTTPTransport, @unchecked Sendable {
            let feed: SyncFeed, fetched = Gate(), release = Gate()
            let lock = NSLock()
            var count = 0
            init(_ feed: SyncFeed) { self.feed = feed }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let answer = try await feed.send(request)
                if lock.withLock({ count += 1; return count }) == 1 {
                    await fetched.open()
                    await release.wait()
                }
                return answer
            }
        }
        let feed = SyncFeed()
        let held = HeldFirstPage(feed)
        let e = try engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: held, auth: StaticAuth()))
        let first = Task { try await e.syncNow() }
        await held.fetched.wait()
        feed.serve(item(3, "renamed\n")) // changed on Milton after the run fetched its page
        let second = Task { try await e.syncNow() }
        try await Task.sleep(nanoseconds: 50_000_000) // the second call has joined the run
        await held.release.open()
        let (r1, r2) = try await (first.value, second.value)
        XCTAssertEqual(r2.written, 1, "the joining call's change is applied before it returns")
        XCTAssertEqual(r1, r2, "one run")
        XCTAssertEqual(held.lock.withLock { held.count }, 2, "one more pass, never a second run beside it")
        XCTAssertEqual(try read(file), "renamed\n")

        let other = "0badf00d-0000-4000-8000-000000000000"
        feed.serve(SyncItem(id: other, syncSeq: 10, deleted: true)) // sync never wrote its file
        _ = try await e.syncNow()
        XCTAssertNil(try j.manifest(other))
        feed.serve(SyncItem(id: other, syncSeq: 9, deleted: false, status: "ready", recordedAt: recordedAt, markdown: "old\n"))
        let late = try await e.syncNow()
        XCTAssertEqual(late.written, 0)
        XCTAssertEqual(late.unchanged, 1, "older than its deletion: stale")
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("2026/12/2026-12-15-1205-0badf00d.md").path))
    }

    /// Each account keeps its own cursor and manifest per folder: a recording deleted on Milton
    /// while another account was signed in still has its unmodified file moved to the trash
    /// once its account is back, and the cursor carries on where that account left off.
    func testSwitchingAccountAndBackKeepsTrackOfItsFiles() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let written: [String: Any] = ["next_seq": 1, "has_more": false, "items": [
            ["id": id, "sync_seq": 1, "deleted": false, "status": "ready", "title": "Vendor sync", "recorded_at": recordedAt, "markdown": "md\n"],
        ]]
        let empty: [String: Any] = ["next_seq": 0, "has_more": false, "items": [Any]()]
        let deleted: [String: Any] = ["next_seq": 2, "has_more": false, "items": [["id": id, "sync_seq": 2, "deleted": true]]]
        let t = ScriptedTransport([(200, [:], json(written)), (200, [:], json(empty)), (200, [:], json(deleted))])
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: StaticAuth())
        try j.activateAccount("account-a")
        _ = try await engine(j, api: api).syncNow()
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))

        try j.activateAccount("account-b")
        _ = try await engine(j, api: api).syncNow()
        XCTAssertEqual(try j.library(), [], "B never sees A's library")
        XCTAssertNil(try j.manifest(id))

        try j.activateAccount("account-a")
        XCTAssertEqual(try j.library().map(\.id), [id], "A's library is back")
        let r = try await engine(j, api: api).syncNow()
        XCTAssertEqual(r.trashed, [".trash/2026-12-15-1205-abcdef12.md"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertEqual(t.requests.map { $0.url!.query! }, ["after_seq=0&limit=50", "after_seq=0&limit=50", "after_seq=1&limit=50"])
    }

    /// A malformed id is skipped, a stale item never goes back, and an item that keeps
    /// failing holds the cursor only for a few tries, never the items after it; it is parked,
    /// and the person's Sync Now writes it once the cause is fixed.
    func testBadStaleAndFailingItemsNeverWedgeTheRest() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let e = try engine(j)
        _ = try await sync(e, item(5, "v5\n"))
        let stale = try await sync(e, item(4, "v4\n"))
        XCTAssertEqual(stale.unchanged, 1)
        XCTAssertEqual(try read(file), "v5\n")
        let bad = try await sync(e, SyncItem(id: "../../etc/x", syncSeq: 6, deleted: false, markdown: "x"))
        XCTAssertEqual(bad.skipped, ["../../etc/x"])

        // 2025's folder cannot be made (a file is in the way): that item fails; 2026's applies.
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data().write(to: root.appendingPathComponent("2025"))
        let poison = "0badf00d-0000-4000-8000-000000000000", good = "600df00d-0000-4000-8000-000000000000"
        let page: [String: Any] = ["next_seq": 8, "has_more": false, "items": [
            ["id": poison, "sync_seq": 7, "deleted": false, "status": "ready", "recorded_at": "2025-06-01T12:00:00.000Z", "markdown": "p\n"],
            ["id": good, "sync_seq": 8, "deleted": false, "status": "ready", "recorded_at": recordedAt, "markdown": "g\n"],
        ]]
        let caughtUp: [String: Any] = ["next_seq": 8, "has_more": false, "items": [Any]()]
        // Five passes, then two Sync Nows of a replay and a caught-up page each.
        let t = ScriptedTransport(Array(repeating: (200, [:], json(page)), count: TranscriptSyncEngine.maxItemAttempts)
            + Array(repeating: [(200, [:], json(page)), (200, [:], json(caughtUp))], count: 2).flatMap { $0 })
        let synced = try engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: StaticAuth()))
        let first = try await synced.syncNow()
        XCTAssertEqual(first.failed, [poison])
        XCTAssertEqual(first.written, 1, "the item after it still applied")
        XCTAssertEqual(try j.lastSyncSeq(), 6, "held just before the failing item")
        for _ in 2..<TranscriptSyncEngine.maxItemAttempts { _ = try await synced.syncNow() }
        let last = try await synced.syncNow()
        XCTAssertEqual(last.skipped, [poison])
        XCTAssertEqual(try j.lastSyncSeq(), 8, "parked, the cursor moves past it")

        // Parked, not forgotten: once the folder is fixed, the person's Sync Now writes it.
        let stillBlocked = try await synced.syncNow(retryParked: true)
        XCTAssertEqual(stillBlocked.skipped, [poison], "still blocked: still parked")
        try FileManager.default.removeItem(at: root.appendingPathComponent("2025"))
        let fixed = try await synced.syncNow(retryParked: true)
        XCTAssertEqual(fixed.written, 1)
        XCTAssertEqual(try read(root.appendingPathComponent("2025/06/2025-06-01-0800-0badf00d.md")), "p\n")
        XCTAssertEqual(try j.lastSyncSeq(), 8, "the saved cursor never went back")
        XCTAssertEqual(try j.parkedSyncItems(minAttempts: 1, in: j.activeSyncScope()), [:])
        XCTAssertEqual(t.requests.suffix(2).map { $0.url!.query! }, ["after_seq=6&limit=50", "after_seq=8&limit=50"])
    }

    /// An item that may still succeed holds the pass on page one: page two (here the recording
    /// an action just changed) is not fetched, so the pass is not complete and says which
    /// item failed.
    func testAPassHeldWithPagesLeftIsNotComplete() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        // 2025's folder cannot be made (a file is in the way): that item fails, retryably.
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data().write(to: root.appendingPathComponent("2025"))
        let poison = "0badf00d-0000-4000-8000-000000000000"
        let page1: [String: Any] = ["next_seq": 1, "has_more": true, "items": [
            ["id": poison, "sync_seq": 1, "deleted": false, "status": "ready", "recorded_at": "2025-06-01T12:00:00.000Z", "markdown": "p\n"],
        ]]
        let page2: [String: Any] = ["next_seq": 2, "has_more": false, "items": [
            ["id": id, "sync_seq": 2, "deleted": false, "status": "ready", "recorded_at": recordedAt, "markdown": "renamed\n"],
        ]]
        let t = ScriptedTransport([(200, [:], json(page1)), (200, [:], json(page2))])
        let e = try engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: StaticAuth()))
        let r = try await e.syncNow(pageSize: 1)
        XCTAssertEqual(r.failed, [poison])
        XCTAssertEqual(r.ending, .held(by: poison), "page two was never fetched")
        XCTAssertEqual(t.requests.count, 1)
        XCTAssertNil(try j.librarySyncSeq(id, account: "key:a"), "the changed recording is not in the journal yet")
    }

    /// A background pass whose first page applies a recording and whose second page throws
    /// leaves no report, yet changed the journal: the app reads it again. Only a pass that went
    /// through and touched nothing skips the read.
    func testABackgroundPassThatFailedPartWayStillRefreshes() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let page1: [String: Any] = ["next_seq": 1, "has_more": true, "items": [
            ["id": id, "sync_seq": 1, "deleted": false, "status": "ready", "recorded_at": recordedAt, "markdown": "md\n"],
        ]]
        // Page two's request finds no answer: the transport throws.
        let t = ScriptedTransport([(200, [:], json(page1))])
        let e = try engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: StaticAuth()))
        let report = try? await e.syncNow(pageSize: 1)
        XCTAssertNil(report, "page two threw")
        XCTAssertEqual(try j.librarySyncSeq(id, account: "key:a"), 1, "page one applied")
        XCTAssertTrue(TranscriptSyncEngine.Report.shouldRefresh(background: true, report: report))
        let idle = try await engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!,
                                                          transport: ScriptedTransport([(200, [:], json(["next_seq": 1, "has_more": false, "items": [Any]()]))]),
                                                          auth: StaticAuth())).syncNow()
        XCTAssertFalse(TranscriptSyncEngine.Report.shouldRefresh(background: true, report: idle))
        XCTAssertTrue(TranscriptSyncEngine.Report.shouldRefresh(background: false, report: idle))
        // A run that stopped (here cancelled: an empty report) may have applied what it
        // does not count, so even the idle pass reads.
        XCTAssertTrue(TranscriptSyncEngine.Report.shouldRefresh(background: true, report: TranscriptSyncEngine.Report()))
    }

    /// Sync Now's replay of a parked item starts just before it, not at 0, and stops once
    /// every parked item has come by, instead of walking every page up to the cursor.
    func testSyncNowReplaysOnlyUntilEveryParkedItemHasComeBy() async throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        try j.activateAccount("key:a")
        _ = try j.activateSyncRoot(root.standardizedFileURL.path)
        let scope = try j.activeSyncScope()
        try j.setLastSyncSeq(100, in: scope)
        let parked = "0badf00d-0000-4000-8000-000000000000"
        for _ in 0..<TranscriptSyncEngine.maxItemAttempts {
            _ = try j.noteSyncFailure(parked, syncSeq: 7, error: "the folder was in the way", in: scope)
        }
        let replay: [String: Any] = ["next_seq": 8, "has_more": true, "items": [
            ["id": parked, "sync_seq": 7, "deleted": false, "status": "ready", "recorded_at": recordedAt, "markdown": "p\n"],
            ["id": "600df00d-0000-4000-8000-000000000000", "sync_seq": 8, "deleted": false, "status": "ready",
             "recorded_at": recordedAt, "markdown": "g\n"],
        ]]
        let caughtUp: [String: Any] = ["next_seq": 100, "has_more": false, "items": [Any]()]
        let t = ScriptedTransport([(200, [:], json(replay)), (200, [:], json(caughtUp))])
        let e = try engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: StaticAuth()))
        let r = try await e.syncNow(pageSize: 2, retryParked: true)
        XCTAssertEqual(r.written, 1, "the parked item, and only it")
        XCTAssertEqual(t.requests.map { $0.url!.query! }, ["after_seq=6&limit=2", "after_seq=100&limit=2"],
                       "one replay page, then the pass from the cursor")
        XCTAssertEqual(try j.parkedSyncItems(minAttempts: 1, in: scope), [:])
    }

    /// An account switch or folder change during an in-flight sync stops the old pass from
    /// writing its stale cursor or files into the new account or folder.
    func testAccountSwitchDuringInFlightSyncDoesNotWriteStaleCursor() async throws {
        let j = try RecoveryJournal(directory: tmp)
        try j.activateAccount("key:a")
        let page: [String: Any] = ["next_seq": 42, "has_more": false, "items": [
            ["id": "11111111-2222-4333-8444-555555555555", "sync_seq": 42, "deleted": false, "status": "ready",
             "recorded_at": recordedAt, "markdown": "account A secret\n"],
        ]]
        final class SwitchDuringFetch: HTTPTransport, @unchecked Sendable {
            let j: RecoveryJournal
            let body: Data
            init(j: RecoveryJournal, body: Data) { self.j = j; self.body = body }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                _ = try j.activateAccount("key:b")
                return (body, http(request.url, 200))
            }
        }
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!,
                                 transport: SwitchDuringFetch(j: j, body: json(page)), auth: StaticAuth())
        let synced = try engine(j, api: api)
        let r = try await synced.syncNow()
        XCTAssertEqual(r.written, 0)
        XCTAssertEqual(try j.lastSyncSeq(), 0, "account B's reset cursor stays at 0")
        XCTAssertEqual(try j.library(), [], "account A's item never enters account B's library")

        // Changing transcriptsFolder mid-flight also drops the stale page without advancing cursor.
        let j2 = try RecoveryJournal(directory: tmp.appendingPathComponent("j2"))
        try j2.activateAccount("key:a")
        let otherFolder = tmp.appendingPathComponent("OtherTranscripts")
        final class SwitchFolderDuringFetch: HTTPTransport, @unchecked Sendable {
            let j: RecoveryJournal
            let other: URL
            let body: Data
            init(j: RecoveryJournal, other: URL, body: Data) { self.j = j; self.other = other; self.body = body }
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                _ = try j.activateSyncRoot(other.standardizedFileURL.path)
                return (body, http(request.url, 200))
            }
        }
        let api2 = VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!,
                                  transport: SwitchFolderDuringFetch(j: j2, other: otherFolder, body: json(page)),
                                  auth: StaticAuth())
        let synced2 = try engine(j2, api: api2)
        let r2 = try await synced2.syncNow()
        XCTAssertEqual(r2.written, 0)
        XCTAssertEqual(try j2.lastSyncSeq(), 0, "new folder's reset cursor stays at 0")

        // Invalidating and cancelling an in-flight sync returns cleanly without throwing
        // CancellationError (so folder changes / sign-outs never surface as Sync failed).
        let j3 = try RecoveryJournal(directory: tmp.appendingPathComponent("j3"))
        try j3.activateAccount("key:a")
        final class HangingTransport: HTTPTransport, @unchecked Sendable {
            let started = DispatchSemaphore(value: 0)
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                started.signal()
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return (Data(), http(request.url, 200))
            }
        }
        let hanging = HangingTransport()
        let api3 = VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!, transport: hanging, auth: StaticAuth())
        let synced3 = try engine(j3, api: api3)
        let inFlight = Task { try await synced3.syncNow() }
        XCTAssertEqual(hanging.started.wait(timeout: .now() + 2), .success)
        synced3.invalidate()
        await synced3.cancel()
        let r3 = try await inFlight.value
        XCTAssertEqual(r3.written, 0)
        XCTAssertEqual(try j3.lastSyncSeq(), 0)
    }

    /// An unwritable transcripts folder (or read-only month subfolder) fails the pass cleanly
    /// instead of counting the error as a poison item and skipping transcripts.
    func testUnwritableTranscriptsFolderFailsWithoutSkippingItems() async throws {
        let j = try RecoveryJournal(directory: tmp)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: root.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: root.path) }
        let page: [String: Any] = ["next_seq": 3, "has_more": false, "items": [
            ["id": "22222222-3333-4444-8555-666666666666", "sync_seq": 3, "deleted": false, "status": "ready",
             "recorded_at": recordedAt, "markdown": "hello\n"],
        ]]
        let api = VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!,
                                 transport: ScriptedTransport([(200, [:], json(page))]), auth: StaticAuth())
        let synced = try engine(j, api: api)
        do {
            _ = try await synced.syncNow()
            XCTFail("expected unwritable folder to throw")
        } catch VoiceError.io {
            XCTAssertEqual(try j.lastSyncSeq(), 0)
        }

        // Read-only month subdirectory while root is writable: fails as systemic POSIXError
        // across repeated tries and never skips the item or advances the cursor.
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: root.path)
        let month = root.appendingPathComponent("2026/12", isDirectory: true)
        try FileManager.default.createDirectory(at: month, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: month.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: month.path) }
        let t2 = ScriptedTransport(Array(repeating: (200, [:], json(page)), count: TranscriptSyncEngine.maxItemAttempts + 2))
        let synced2 = try engine(j, api: VoiceAPIClient(baseURL: URL(string: "https://voice.meetmilton.com")!,
                                                    transport: t2, auth: StaticAuth()))
        for _ in 0..<(TranscriptSyncEngine.maxItemAttempts + 1) {
            do {
                _ = try await synced2.syncNow()
                XCTFail("expected read-only subdir to throw")
            } catch is POSIXError {
                XCTAssertLessThan(try j.lastSyncSeq(), 3, "cursor stays before the unwritable item")
            }
        }
        // Restoring write permissions lets the same item sync cleanly without having been skipped.
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: month.path)
        let recovered = try await synced2.syncNow()
        XCTAssertEqual(recovered.written, 1)
        XCTAssertEqual(recovered.skipped, [])
        XCTAssertEqual(try j.lastSyncSeq(), 3)
    }
}
