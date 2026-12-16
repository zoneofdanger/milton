import XCTest
@testable import MiltonVoiceCore

/// Request and response parity with server/src/voice/api.ts: methods, paths, query strings,
/// exact JSON bodies, status codes and error bodies.
final class VoiceAPIClientTests: XCTestCase {
    let id = "1f0e4a52-9c3b-4d7e-8a21-5b6c7d8e9f01"
    let speaker = "2a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"

    func client(_ t: ScriptedTransport, auth: AuthProviding = StaticAuth()) -> VoiceAPIClient {
        VoiceAPIClient(baseURL: URL(string: "https://voice.test")!, transport: t, auth: auth)
    }

    func body(_ r: URLRequest) -> String { String(decoding: r.httpBody ?? Data(), as: UTF8.self) }

    func testCreateRecordingSendsTheStrictBodyAndReadsUploadSessions() async throws {
        let t = ScriptedTransport([(201, [:], json(["recording_id": id, "remaining_seconds": 3000,
                                                    "upload_sessions": [["role": "mic", "upload_url": "https://storage.test/u1", "bytes": 1200],
                                                                        ["role": "system", "upload_url": "https://storage.test/u2", "bytes": 900]]]))])
        let r = try await client(t).createRecording(CreateRecordingRequest(
            recordingId: id, captureMode: "dual_track", recordedAt: "2026-12-15T17:05:00.000Z", title: "Vendor sync",
            audioRetention: "30d", timeAnchors: [TimeAnchor(trackMs: 0, wallTime: "2026-12-15T17:05:00.000Z")],
            tracks: [TrackDeclaration(role: "mic", bytes: 1200, crc32c: "4waSgw=="), TrackDeclaration(role: "system", bytes: 900, crc32c: nil)]))
        let req = t.requests[0]
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.absoluteString, "https://voice.test/v1/recordings")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer mk_fictionaltestkey0001")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(body(req), #"{"audio_retention":"30d","capture_mode":"dual_track","recorded_at":"2026-12-15T17:05:00.000Z","recording_id":"\#(id)","time_anchors":[{"track_ms":0,"wall_time":"2026-12-15T17:05:00.000Z"}],"title":"Vendor sync","tracks":[{"bytes":1200,"crc32c":"4waSgw==","role":"mic"},{"bytes":900,"role":"system"}]}"#)
        XCTAssertEqual(r.uploadSessions.map(\.uploadUrl), ["https://storage.test/u1", "https://storage.test/u2"])
        XCTAssertEqual(r.remainingSeconds, 3000)
    }

    func testFinalizeCancelDeleteAndResummarize() async throws {
        let t = ScriptedTransport([
            (200, [:], json(["recording_id": id, "status": "quota_paused", "remaining_seconds": 0])),
            (200, [:], json(["recording_id": id, "deleted": true])),
            (200, [:], json(["recording_id": id, "deleted": true])),
            (202, [:], json(["recording_id": id, "status": "summarizing"])),
        ])
        let c = client(t)
        let f = try await c.finalize(id)
        XCTAssertFalse(f.audioAccepted)
        XCTAssertEqual(FinalizeResponse.accepted, ["transcribing", "transcript_ready", "summarizing", "ready", "summary_failed"])
        _ = try await c.cancel(id)
        let d = try await c.delete(id)
        XCTAssertTrue(d.deleted)
        let s = try await c.resummarize(id)
        XCTAssertEqual(s.status, "summarizing")
        XCTAssertEqual(t.requests.map { "\($0.httpMethod!) \($0.url!.path)" }, [
            "POST /v1/recordings/\(id)/finalize", "POST /v1/recordings/\(id)/cancel", "DELETE /v1/recordings/\(id)",
            "POST /v1/recordings/\(id)/resummarize",
        ])
        XCTAssertTrue(t.requests.allSatisfy { $0.httpBody == nil })
    }

    func testSyncPagesAndTombstones() async throws {
        let t = ScriptedTransport([(200, [:], json(["next_seq": 9, "has_more": true, "items": [
            ["id": id, "sync_seq": 8, "deleted": false, "status": "ready", "title": NSNull(), "recorded_at": "2026-12-15T17:05:00.000Z",
             "duration_ms": 61_000, "markdown": "# Vendor sync\n"],
            ["id": speaker, "sync_seq": 9, "deleted": true],
        ]]))])
        let page = try await client(t).sync(afterSeq: 7, limit: 50)
        XCTAssertEqual(t.requests[0].url?.absoluteString, "https://voice.test/v1/sync?after_seq=7&limit=50")
        XCTAssertEqual(page.nextSeq, 9)
        XCTAssertTrue(page.hasMore)
        XCTAssertEqual(page.items[0].markdown, "# Vendor sync\n")
        XCTAssertNil(page.items[0].title)
        XCTAssertEqual(page.items[1], SyncItem(id: speaker, syncSeq: 9, deleted: true))
    }

    func testRecordingDetailDecodesSpeakersSummaryAndSegments() async throws {
        let t = ScriptedTransport([(200, [:], json([
            "id": id, "sync_seq": 4, "status": "ready", "title": "Vendor sync", "title_source": "ai", "capture_mode": "dual_track",
            "space": NSNull(), "audio_retention": "keep", "recorded_at": "2026-12-15T17:05:00.000Z", "duration_ms": 61_000, "error_code": NSNull(),
            "speakers": [["id": speaker, "name": "Speaker 2", "display_name": NSNull(), "raw_label": "speaker_2", "role": "remote",
                          "person_id": NSNull(), "suggested_name": "Dana Whitfield", "suggestion_evidence": "Thanks, Dana."]],
            "summary": ["version": 1, "tldr": "Renewal moves to March.", "markdown": "- Renewal moves to March."],
            "segments": [["seq": 0, "speaker_id": speaker, "start_ms": 0, "end_ms": 2_500, "text": "Thanks, Dana.", "bleed_suppressed": false]],
        ]))])
        let d = try await client(t).recording(id)
        XCTAssertEqual(d.speakers[0].suggestedName, "Dana Whitfield")
        XCTAssertEqual(d.speakers[0].suggestionEvidence, "Thanks, Dana.")
        XCTAssertEqual(d.summary?.tldr, "Renewal moves to March.")
        XCTAssertEqual(d.segments[0].endMs, 2_500)
    }

    func testRenameSendsDisplayNameEvenWhenNull() async throws {
        let t = ScriptedTransport([(200, [:], json(["sync_seq": 5])), (200, [:], json(["sync_seq": 6])), (200, [:], json(["sync_seq": 7]))])
        let c = client(t)
        let r = try await c.renameSpeaker(recording: id, speaker: speaker, SpeakerRename(displayName: "Dana Whitfield"))
        XCTAssertEqual(r.syncSeq, 5)
        _ = try await c.renameSpeaker(recording: id, speaker: speaker, SpeakerRename(displayName: nil))
        _ = try await c.renameSpeaker(recording: id, speaker: speaker, SpeakerRename(displayName: "Dana", personId: .some(nil)))
        XCTAssertEqual(t.requests[0].httpMethod, "PATCH")
        XCTAssertEqual(t.requests[0].url?.path, "/v1/recordings/\(id)/speakers/\(speaker)")
        XCTAssertEqual(t.requests.map(body), [#"{"display_name":"Dana Whitfield"}"#, #"{"display_name":null}"#,
                                               #"{"display_name":"Dana","person_id":null}"#])
    }

    func testSettingsAndProviderKeys() async throws {
        let settings: [String: Any] = ["default_audio_retention": "keep", "mcp_transcripts_enabled": true, "byok_stt_provider": NSNull(),
                                       "byok_stt_model": NSNull(), "quota": ["allowed_seconds": 18_000, "used_seconds": 600,
                                                                             "reserved_seconds": 0, "remaining_seconds": 17_400, "period_key": "early:2026-12"]]
        var changed = settings
        changed["mcp_transcripts_enabled"] = false
        let key: [String: Any] = ["provider": "deepgram", "key_version": 2, "last4": "a1b2", "created_at": "2026-12-15T17:05:00.000Z"]
        let t = ScriptedTransport([(200, [:], json(settings)), (200, [:], json(changed)), (200, [:], json(["keys": [key]])),
                                   (201, [:], json(key)), (200, [:], json(["provider": "deepgram", "revoked": true]))])
        let c = client(t)
        let s = try await c.settings()
        XCTAssertEqual(s.quota.remainingSeconds, 17_400)
        let s2 = try await c.updateSettings(SettingsChange(mcpTranscriptsEnabled: false))
        XCTAssertFalse(s2.mcpTranscriptsEnabled)
        let list = try await c.byokKeys()
        XCTAssertEqual(list.keys.first?.last4, "a1b2")
        _ = try await c.saveByokKey(provider: "deepgram", apiKey: "fictional-provider-key-0001")
        let revoked = try await c.revokeByokKey(provider: "deepgram")
        XCTAssertTrue(revoked.revoked)
        // PROVIDER_ID_PATTERN is ASCII: a letter with a combining accent or a fullwidth digit is not.
        XCTAssertTrue(VoiceAPIClient.isProviderID("open_ai-2"))
        for bad in ["a\u{301}b", "ab\u{FF11}", "x", String(repeating: "a", count: 33), "Deepgram"] {
            XCTAssertFalse(VoiceAPIClient.isProviderID(bad), bad)
        }
        XCTAssertEqual(t.requests.map { "\($0.httpMethod!) \($0.url!.path) \(body($0))" }, [
            "GET /v1/settings ", #"PATCH /v1/settings {"mcp_transcripts_enabled":false}"#, "GET /v1/byok-keys ",
            #"PUT /v1/byok-keys/deepgram {"api_key":"fictional-provider-key-0001"}"#, "DELETE /v1/byok-keys/deepgram ",
        ])
    }

    func testErrorBodiesCarryCodeTrackReasonAndRetryAfter() async throws {
        let t = ScriptedTransport([
            (422, [:], json(["error": "invalid_flac", "message": "The upload is not 16 kHz mono 16-bit FLAC.", "track": "system", "reason": "no_streaminfo"])),
            (429, ["Retry-After": "30"], json(["error": "too_many_pending", "message": "Too many."])),
        ])
        let c = client(t)
        do { _ = try await c.finalize(id); XCTFail() } catch let e as VoiceAPIError {
            XCTAssertEqual(e, VoiceAPIError(status: 422, code: "invalid_flac", message: "The upload is not 16 kHz mono 16-bit FLAC.", track: "system", reason: "no_streaminfo"))
        }
        do { _ = try await c.createRecording(CreateRecordingRequest(recordingId: id, captureMode: "mic_only", recordedAt: "x", tracks: [])); XCTFail() }
        catch let e as VoiceAPIError { XCTAssertEqual(e.retryAfter, 30); XCTAssertEqual(e.code, "too_many_pending") }
        do { _ = try await c.finalize("../settings"); XCTFail() } catch let e as VoiceAPIError { XCTAssertEqual(e.code, "not_found") }
        XCTAssertEqual(t.requests.count, 2, "a malformed id never reaches the network")
    }

    func testUnauthorizedRefreshesOnceAndRetries() async throws {
        struct Rotating: AuthProviding {
            func activeAccountKey() async -> String? { nil }
            func bearer(forAccount _: String?) async throws -> String { "at-1" }
            func refreshAfterUnauthorized(rejected: String, forAccount _: String?) async throws -> String? { rejected == "at-1" ? "at-2" : nil }
        }
        let t = ScriptedTransport([(401, ["WWW-Authenticate": #"Bearer error="invalid_token""#], json(["error": "invalid_token", "message": "Sign in to Milton again."])),
                                   (200, [:], json(["recording_id": id, "status": "transcribing", "remaining_seconds": 10]))])
        let f = try await client(t, auth: Rotating()).finalize(id)
        XCTAssertTrue(f.audioAccepted)
        XCTAssertEqual(t.requests.map { $0.value(forHTTPHeaderField: "Authorization") }, ["Bearer at-1", "Bearer at-2"])
    }
}
