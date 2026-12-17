@preconcurrency import AVFoundation
import XCTest
import os
@testable import MiltonVoiceCore
import MiltonVoiceTestSupport

final class AudioCoreTests: TempDirTestCase {
    // MARK: CRC32C (what Cloud Storage's x-goog-hash carries)

    func testCRC32CKnownVectorsAndBase64() {
        XCTAssertEqual(CRC32C.checksum(Data("123456789".utf8)), 0xE306_9283)
        XCTAssertEqual(CRC32C.checksum(Data()), 0)
        XCTAssertEqual(CRC32C.checksum(Data(repeating: 0, count: 32)), 0x8A91_36AA) // RFC 3720 B.4
        var inc = CRC32C()
        inc.update(Data("1234".utf8)); inc.update(Data("56789".utf8))
        XCTAssertEqual(inc.value, 0xE306_9283)
        XCTAssertEqual(CRC32C.base64(0xE306_9283), "4waSgw==")
        let file = tmp.appendingPathComponent("v.bin")
        try? Data("123456789".utf8).write(to: file)
        XCTAssertEqual(try FileDigest.fileDigests(file, cancel: Cancellation()).crc32c, "4waSgw==")
    }

    // MARK: CAF segments

    func testCAFTornTrailingFrameIsDroppedAndFileStaysValid() throws {
        let url = tmp.appendingPathComponent("a.caf")
        let w = try CAFSegmentWriter(url: url)
        let s = TestSignal.block(track: "mic", from: 0, count: 1000)
        try w.append(s)
        // A SIGKILL mid-frame: one stray byte past the last whole frame, header never patched.
        let fh = try FileHandle(forWritingTo: url)
        try fh.seekToEnd(); try fh.write(contentsOf: Data([0xAB])); try fh.close()
        XCTAssertEqual(try CAFSegment.recover(url), CAFRecoveryResult(frames: 1000, tornBytesDropped: 1, wasUnsealed: true, headerValid: true))
        XCTAssertEqual(try CAFSegment.readSamples(url), s)
        let af = try AVAudioFile(forReading: url) // Apple's CAF parser agrees
        XCTAssertEqual(af.length, 1000)
        XCTAssertEqual(af.fileFormat.sampleRate, 16_000)
        XCTAssertEqual(try CAFSegment.recover(url), CAFRecoveryResult(frames: 1000, tornBytesDropped: 0, wasUnsealed: false, headerValid: true))
    }

    func testCAFHeaderOnlyTruncatedHeaderAndSealedFile() throws {
        let a = tmp.appendingPathComponent("h.caf")
        _ = try CAFSegmentWriter(url: a)
        XCTAssertEqual(try CAFSegment.recover(a).frames, 0)
        let b = tmp.appendingPathComponent("t.caf")
        try Data(CAFSegmentWriter.header(dataChunkSize: -1).prefix(30)).write(to: b)
        XCTAssertFalse(try CAFSegment.recover(b).headerValid)
        let c = tmp.appendingPathComponent("s.caf")
        let w = try CAFSegmentWriter(url: c)
        try w.append(TestSignal.block(track: "system", from: 0, count: 16_000))
        try w.seal()
        XCTAssertEqual(w.fullFsyncCount, 1)
        XCTAssertEqual(try AVAudioFile(forReading: c).length, 16_000)
        XCTAssertFalse(try CAFSegment.recover(c).wasUnsealed)
    }

    // MARK: FLAC

    func testNativeCoreAudioFLACIsLosslessWithVoiceStreamInfo() throws {
        let s = TestSignal.block(track: "mic", from: 0, count: 48_000)
        let url = tmp.appendingPathComponent("x.flac")
        try FLACCodec.encode(s, to: url)
        XCTAssertEqual(try FLACCodec.decode(url), s)
        let si = try XCTUnwrap(FLACCodec.parseStreamInfo(Data(contentsOf: url)))
        XCTAssertEqual(si, .init(sampleRate: 16_000, channels: 1, bitsPerSample: 16, totalSamples: 48_000))
        XCTAssertTrue(si.isVoiceFormat)
        XCTAssertNil(FLACCodec.parseStreamInfo(Data("JUNK".utf8) + Data(count: 60)))
    }

    func testPackagerTrimsBeforeEncodeAndRecordsDigests() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 5, mode: .dualTrack, segmentSeconds: 2)
        try j.setTrim(s.id, at: 3.25)
        let results = try Packager.encode(j, s.id, cancel: Cancellation())
        XCTAssertEqual(results.map(\.track), ["mic", "system"])
        for r in results {
            XCTAssertEqual(r.samples, 52_000, "trimmed to 3.25 s across segment boundaries")
            let row = try XCTUnwrap(j.uploads(s.id).first { $0.track == r.track })
            let decoded = try FLACCodec.decode(URL(fileURLWithPath: row.flacPath))
            XCTAssertTrue(TestSignal.matches(track: r.track, decoded))
            XCTAssertEqual(decoded.count, 52_000)
            let d = try FileDigest.fileDigests(URL(fileURLWithPath: row.flacPath), cancel: Cancellation())
            XCTAssertEqual(row.crc32c, d.crc32c)
            XCTAssertEqual(row.sha256, d.sha256)
            XCTAssertEqual(row.flacBytes, d.bytes)
        }
        XCTAssertEqual(try j.recording(s.id)?.state, .encoded)
    }

    func testDualTrackWithoutSystemSamplesUploadsAsMicOnly() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .dualTrack)
        try s.append(track: "mic", samples: TestSignal.block(track: "mic", from: 0, count: 16_000))
        try s.sealAll(reason: "user_stop")
        XCTAssertEqual(try Packager.encode(j, s.id, cancel: Cancellation()).map(\.track), ["mic"])
        XCTAssertEqual(try j.recording(s.id)?.captureMode, .micOnly)
    }

    // MARK: Conversion

    func testConverterNative48kStereoTo16kMonoFlushesTail() throws {
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let conv = try TrackConverter(inputFormat: fmt)
        var out: [Float] = []
        for b in 0..<10 { // 10 x 4800 frames = 1 s, streamed
            let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4800)!
            buf.frameLength = 4800
            for c in 0..<2 { for i in 0..<4800 { buf.floatChannelData![c][i] = 0.5 * sin(2 * .pi * 1000 * Float(b * 4800 + i) / 48_000) } }
            out += try conv.convert(buf)
        }
        XCTAssertLessThan(out.count, 16_000, "the converter holds back its filter latency until flushed")
        out += try conv.flush()
        XCTAssertEqual(Double(out.count), 16_000, accuracy: 2, "every input frame accounted for after flush")
        let mid = Array(out[2000..<14_000])
        let zc = zip(mid, mid.dropFirst()).filter { ($0 < 0) != ($1 < 0) }.count
        XCTAssertEqual(Double(zc) / 0.75, 2000, accuracy: 20)
        XCTAssertEqual(PCM.rms(mid), 0.5 / sqrt(2), accuracy: 0.03)
    }

    // MARK: Clock alignment

    func testAnchorsEveryTenSecondsCarryTheDeviceClock() {
        var t = ClockAnchorTracker()
        let ppm = 37.0
        var host: Double = 1000
        var anchors: [ClockAnchor] = []
        for i in 0..<3600 { // 1 h of 1 s buffers on a device clock 37 ppm fast
            if let a = t.onBuffer(at: Int64(i) * 16_000, hostTime: HostClock.ticks(seconds: host)) { anchors.append(a) }
            host += 1 / (1 + ppm * 1e-6)
        }
        XCTAssertEqual(anchors.count, 360)
        XCTAssertEqual(anchors.map(\.sampleIndex), (0..<360).map { Int64($0) * 160_000 })
        // The anchors hold the device's rate: the timeline they make runs 37 ppm fast.
        let (f, l) = (anchors.first!, anchors.last!)
        let measured = (Double(l.sampleIndex - f.sampleIndex) / PCM.sampleRate / (l.hostSeconds - f.hostSeconds) - 1) * 1e6
        XCTAssertEqual(measured, ppm, accuracy: 0.5)
    }

    /// Two device clocks at +/-40 ppm with slow thermal wander, anchored every 10 s with
    /// 0.5 ms timestamp jitter, stay aligned within 2 ms over 3 hours; one anchor alone does not.
    func testThreeHourDriftAlignmentWithinTwoMilliseconds() {
        for (m, s) in [(40.0, -40.0), (-40.0, 40.0), (40.0, 0.0)] {
            XCTAssertLessThanOrEqual(DriftSimulation.maxErrorMS(hours: 3, micPPM: m, systemPPM: s, anchorInterval: 10), 2.0)
        }
        XCTAssertGreaterThan(DriftSimulation.maxErrorMS(hours: 3, micPPM: 40, systemPPM: -40, anchorInterval: nil), 100)
    }

    func testRouteChangeIsADiscontinuity() {
        // Before sample 160,000 the device runs at host rate; after the switch a new device
        // starts 5 s later on the host clock. No segment may interpolate across the switch.
        let a = [ClockAnchor(sampleIndex: 0, hostSeconds: 100), ClockAnchor(sampleIndex: 80_000, hostSeconds: 105),
                 ClockAnchor(sampleIndex: 160_000, hostSeconds: 115), ClockAnchor(sampleIndex: 240_000, hostSeconds: 120)]
        let tl = AnchorTimeline(a, discontinuities: [160_000])
        XCTAssertEqual(tl.spans.count, 2)
        XCTAssertEqual(tl.hostSeconds(at: 120_000), 107.5, accuracy: 1e-9, "extrapolated within its own span")
        XCTAssertEqual(tl.hostSeconds(at: 200_000), 117.5, accuracy: 1e-9)
        let joined = AnchorTimeline(a)
        XCTAssertEqual(joined.hostSeconds(at: 120_000), 110, accuracy: 1e-9, "without the cut it would smear")
    }

    /// The 4-hour limit holds in the packager itself, trim or no trim: a 4 h 10 s track
    /// (a sparse file, so no 460 MB is written) encodes to exactly 230,400,000 samples.
    func testPackagerClampsATrackPastFourHoursTo230400000Samples() throws {
        XCTAssertEqual(RecordingLimits.maxTrackFrames, 230_400_000)
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        try s.sealAll(reason: "user_stop")
        let frames = RecordingLimits.maxTrackFrames + 160_000
        let url = s.directory.appendingPathComponent("mic-00000.caf")
        try Data(CAFSegmentWriter.header(dataChunkSize: 4 + frames * 2)).write(to: url)
        let fh = try FileHandle(forWritingTo: url)
        try fh.truncate(atOffset: UInt64(CAFSegmentWriter.headerBytes + frames * 2))
        try fh.close()
        try j.run("INSERT INTO segments(recording_id, track, seq, path, start_sample, state, frames_durable, frames_final, sha256) VALUES(?, 'mic', 0, ?, 0, 'sealed', ?, ?, ?)",
                  [.text(s.id), .text(url.path), .int(frames), .int(frames), .text(try FileDigest.sha256Hex(smallFile: url))])
        XCTAssertNil(try j.recording(s.id)?.trimAt)
        let r = try XCTUnwrap(Packager.encode(j, s.id, cancel: Cancellation()).first)
        XCTAssertEqual(r.samples, 230_400_000)
        XCTAssertEqual(try FLACCodec.parseStreamInfo(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first?.flacPath)))?.totalSamples, 230_400_000)
    }

    /// Packaging reads only sealed and recovered segments. A sealed recording with a segment
    /// the journal still has `open` (its seal's journal write failed) is held damaged, never
    /// encoded with that segment's audio left out.
    func testPackagerHoldsARecordingWithASegmentNeverJournaledSealed() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 3, segmentSeconds: 1)
        let last = try XCTUnwrap(j.segments(s.id).last)
        try j.run("UPDATE segments SET state='open', frames_final=NULL, sha256=NULL WHERE id=?", [.int(last.id)])
        XCTAssertThrowsError(try Packager.encode(j, s.id, cancel: Cancellation()))
        let held = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(held.state, .damaged)
        XCTAssertTrue(held.lastError?.contains("never sealed") == true, held.lastError ?? "")
        XCTAssertEqual(try j.uploads(s.id), [], "nothing encoded")
    }

    /// With anchors on both tracks, the system track is laid onto the mic's timeline: it
    /// started 0.5 s later (silence before it) and its clock runs 1,000 ppm fast (samples
    /// dropped to match), so each output sample is the one heard at the same host time.
    func testPackagerAlignsTheSystemTrackOffsetAndDrift() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 10, mode: .dualTrack, segmentSeconds: 4)
        let sec = { (x: Double) in HostClock.ticks(seconds: x) }
        try j.insertAnchor(s.id, track: "mic", sampleIndex: 0, hostTime: sec(100))
        try j.insertAnchor(s.id, track: "mic", sampleIndex: 160_000, hostTime: sec(110))
        try j.insertAnchor(s.id, track: "system", sampleIndex: 0, hostTime: sec(100.5))
        try j.insertAnchor(s.id, track: "system", sampleIndex: 160_000, hostTime: sec(100.5 + 10 / 1.001))
        try Packager.encode(j, s.id, cancel: Cancellation())
        let sys = try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first { $0.track == "system" }?.flacPath)))
        let mic = try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first { $0.track == "mic" }?.flacPath)))
        XCTAssertTrue(TestSignal.matches(track: "mic", mic), "the mic is the reference, untouched")
        XCTAssertTrue(sys[0..<7_990].allSatisfy { $0 == 0 }, "silence before the system track started")
        for k in stride(from: 8_100, to: 150_000, by: 4_999) {
            let expected = (Double(k) / 16_000 - 0.5) * 1.001 * 16_000
            let near = (-1...1).map { TestSignal.sample(track: "system", index: Int64(expected.rounded()) + Int64($0)) }
            XCTAssertTrue(near.contains(sys[k]), "sample \(k) is the one heard at the same host time")
        }
        XCTAssertEqual(Double(sys.count), (160_000 / 1.001 / 16_000 + 0.5) * 16_000, accuracy: 2, "ends with its audio")
    }

    /// Route changes restarted each device once: the mic stopped for 0.5 s after 5 s, the
    /// system tap for 0.25 s after 3 s. Both tracks go on one timeline that keeps those gaps
    /// as silence: the mic's 0.5 s of silence is inserted, and the system track is silent for
    /// its own 0.25 s and otherwise the sample heard at each moment, never squeezed or
    /// stretched across a gap and never stepping back.
    func testPackagerKeepsRestartGapsAsSilenceOnOneTimeline() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try makeSealedRecording(j, seconds: 10, mode: .dualTrack, segmentSeconds: 4)
        let sec = { (x: Double) in HostClock.ticks(seconds: x) }
        try j.insertAnchor(s.id, track: "mic", sampleIndex: 0, hostTime: sec(100))
        try j.insertAnchor(s.id, track: "mic", sampleIndex: 80_000, hostTime: sec(105.5))
        try j.insertAnchor(s.id, track: "system", sampleIndex: 0, hostTime: sec(100))
        try j.insertAnchor(s.id, track: "system", sampleIndex: 48_000, hostTime: sec(103.25))
        for (host, mic, sys) in [(105.0, 80_000, 48_000), (103.0, 48_000, 48_000)] as [(Double, Int64, Int64)] {
            try j.run("INSERT INTO route_changes(recording_id, host_time, mic_sample, system_sample, kind, detail) VALUES(?,?,?,?,'test','')",
                      [.text(s.id), .int(Int64(sec(host))), .int(mic), .int(sys)])
        }
        try Packager.encode(j, s.id, cancel: Cancellation())
        func decoded(_ track: String) throws -> [Int16] {
            try FLACCodec.decode(URL(fileURLWithPath: try XCTUnwrap(j.uploads(s.id).first { $0.track == track }?.flacPath)))
        }
        let signal = { (track: String, from: Int64, count: Int) in TestSignal.block(track: track, from: from, count: count) }
        let silence = { (n: Int) in [Int16](repeating: 0, count: n) }
        XCTAssertEqual(try decoded("mic"), signal("mic", 0, 80_000) + silence(8_000) + signal("mic", 80_000, 80_000))
        XCTAssertEqual(try decoded("system"), signal("system", 0, 48_000) + silence(4_000) + signal("system", 48_000, 112_000))
    }

    /// The sleep seal on the real capture engine (no device): inputs stop, the capture queue
    /// drains what it holds, the converters' tails are written and every track is sealed
    /// with F_FULLFSYNC, quickly and with no network.
    func testCaptureEngineSleepSealDrainsQueueAndConverterTails() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .dualTrack)
        let engine = CaptureEngine(session: s) { _ in }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: fmt)
        for b in 0..<10 { // 1 s per track in 100 ms buffers
            let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4_800)!
            buf.frameLength = 4_800
            for c in 0..<2 { for i in 0..<4_800 { buf.floatChannelData![c][i] = 0.3 * sin(2 * .pi * 440 * Float(b * 4_800 + i) / 48_000) } }
            engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now)
            engine.deliverForTesting(track: "system", buf, hostTime: HostClock.now)
        }
        let report = try engine.sealForSleep(budget: 1)
        XCTAssertLessThan(report.seconds, 0.05)
        XCTAssertGreaterThanOrEqual(report.fullFsyncs, 2)
        for t in ["mic", "system"] { XCTAssertEqual(Double(report.framesPerTrack[t] ?? 0), 16_000, accuracy: 2, "\(t) whole, tail included") }
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed)
        XCTAssertEqual(try j.recording(s.id)?.sealedReason, "will_sleep")
        XCTAssertEqual(try j.segments(s.id).map(\.state), ["sealed", "sealed"])
        XCTAssertTrue(s.sealed)
    }

    /// A device restart whose old converter still held samples: its tail is written, and the
    /// new clock's first anchor and the journaled discontinuity both name the track's real
    /// sample count at that point, so the packager's gap mapping lands where the samples are.
    func testARestartAnchorsTheNewClockAtTheTracksRealSampleCount() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        let engine = CaptureEngine(session: s) { _ in }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4_800)!
        buf.frameLength = 4_800
        for c in 0..<2 { for i in 0..<4_800 { buf.floatChannelData![c][i] = 0.3 * sin(Float(i) * 0.06) } }
        for _ in 0..<10 { engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now) }
        engine.drainForTesting()
        let converted = s.frames("mic")
        try engine.restartForTesting(track: "mic", format: fmt)
        let boundary = s.frames("mic")
        XCTAssertGreaterThan(boundary, converted, "the old converter's tail was written")
        engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now)
        _ = try engine.stop(reason: "user_stop") // anchors are journaled by the checkpoint or the seal
        XCTAssertEqual(try j.anchors(s.id, track: "mic").map(\.sampleIndex), [0, boundary])
        XCTAssertEqual(try j.discontinuities(s.id, track: "mic"), [boundary])
    }

    /// Each anchor names the track sample where its buffer's first input frame lands, on both
    /// tracks alike, though their converters hold back different amounts (48 kHz mic in 4,096
    /// frame buffers, 44.1 kHz system audio in 512): counting what the converter had emitted
    /// put every anchor after the first about 11 samples late on the mic and 12 on the system
    /// track (0.69 and 0.76 ms), read by packaging as clock offset and drift.
    func testAnchorsNameWhereTheirBuffersFirstFrameLands() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .dualTrack)
        let engine = CaptureEngine(session: s) { _ in }
        let micFmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let sysFmt = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2)!
        try engine.prepareForTesting(micFormat: micFmt, systemFormat: sysFmt)
        let t0 = 1_000.0
        var fed: [String: Int] = ["mic": 0, "system": 0]
        for second in 1...25 {
            for (track, fmt, size) in [("mic", micFmt, 4_096), ("system", sysFmt, 512)] {
                let rate = Int(fmt.sampleRate)
                while fed[track]! < second * rate {
                    let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(size))!
                    buf.frameLength = AVAudioFrameCount(size)
                    for c in 0..<Int(fmt.channelCount) {
                        for i in 0..<size { buf.floatChannelData![c][i] = 0.2 * sin(Float(fed[track]! + i) * 0.05) }
                    }
                    engine.deliverForTesting(track: track, buf, hostTime: HostClock.ticks(seconds: t0 + Double(fed[track]!) / fmt.sampleRate))
                    fed[track]! += size
                }
            }
            engine.drainForTesting()
        }
        _ = try engine.stop(reason: "user_stop")
        for track in ["mic", "system"] {
            let anchors = try j.anchors(s.id, track: track)
            XCTAssertEqual(anchors.count, 3, track)
            for a in anchors {
                let truth = (a.hostSeconds - t0) * PCM.sampleRate
                XCTAssertEqual(Double(a.sampleIndex), truth, accuracy: 1, "\(track) anchor at \(a.sampleIndex)")
            }
        }
    }

    /// System audio permission denied, decided by the probe: the system track reaches its 3 s
    /// window of zeros first, so it is the probe's next buffer that decides. The app still
    /// hears the verdict, once, through the same capture queue the devices feed.
    func testADeniedVerdictTheProbeDecidesReachesTheApp() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .dualTrack)
        final class Verdicts: @unchecked Sendable { let lock = NSLock(); var seen: [SystemAudioPermissionDetector.Verdict] = [] }
        let verdicts = Verdicts()
        let engine = CaptureEngine(session: s) { e in
            if case .permission(let v) = e { verdicts.lock.withLock { verdicts.seen.append(v) } }
        }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: fmt, probe: true)
        let zeros = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4_800)! // 0.1 s, zero-filled
        zeros.frameLength = 4_800
        for _ in 0..<31 { // main then probe, as the device callbacks happen to arrive
            engine.deliverForTesting(track: "system", zeros, hostTime: HostClock.now)
            engine.deliverForTesting(track: "probe", zeros, hostTime: HostClock.now)
        }
        engine.drainForTesting()
        XCTAssertEqual(verdicts.lock.withLock { verdicts.seen }, [.systemAudioPermissionDenied])
        XCTAssertLessThanOrEqual(s.frames("system"), 31 * 1_600, "probe buffers are never written")
        _ = try engine.stop(reason: "user_stop")
    }

    /// A sleep seal whose writer is stalled inside a locked write (a disk that stops
    /// answering mid-write, held here for 2 s by slow granular writes) returns within its
    /// budget, without waiting on that write or the session's lock, and never seals the
    /// recording as whole: once the write finishes, what is on disk is sealed and the
    /// recording is marked damaged with the reason, for Upload anyway or Discard.
    func testSleepSealNeverWaitsOnAStalledWrite() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        s.writeGranularity = 3_200 // 100 ms of audio per write(), each followed by a 200 ms pause
        s.interWriteDelayMicros = 200_000
        let engine = CaptureEngine(session: s) { _ in }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 16_000)!
        buf.frameLength = 16_000
        for i in 0..<16_000 { buf.floatChannelData![0][i] = 0.3 * sin(Float(i) * 0.17) }
        engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now) // 1 s: a 2 s locked write
        let t0 = Date()
        let report = try engine.sealForSleep(budget: 0.1)
        XCTAssertLessThan(Date().timeIntervalSince(t0), 0.6, "returned within its budget, not after the write")
        XCTAssertEqual(report.interrupted, "the Mac went to sleep before the last audio was written")
        engine.drainForTesting() // the stalled write, then the queued end
        let r = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(r.state, .damaged)
        XCTAssertEqual(r.sealedReason, CaptureEngine.sleepInterrupted)
        XCTAssertEqual(r.lastError, "the Mac went to sleep before the last audio was written")
        XCTAssertTrue(s.sealed)
        XCTAssertEqual(try j.segments(s.id).map(\.state), ["sealed"], "what reached the disk is sealed")
    }

    /// A sleep while the device queue is still busy (a start bringing the devices up): the
    /// inputs cannot be stopped in time, so the recording is cut short and never continues as
    /// healthy, but nothing already captured is lost: what the capture queue holds and the
    /// converter's tail are written before it is ended damaged.
    func testASleepWhileTheDevicesStartKeepsWhatWasCaptured() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        let engine = CaptureEngine(session: s) { _ in }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        let release = engine.stallLifecycleForTesting()
        defer { release() }
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4_800)!
        buf.frameLength = 4_800
        for c in 0..<2 { for i in 0..<4_800 { buf.floatChannelData![c][i] = 0.3 * sin(Float(i) * 0.06) } }
        for _ in 0..<10 { engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now) } // 1 s
        let report = try engine.sealForSleep(stopBudget: 0.05, budget: 1)
        XCTAssertEqual(report.interrupted, "the Mac went to sleep before capture had stopped")
        XCTAssertEqual(Double(s.frames("mic")), 16_000, accuracy: 2, "every buffer and the tail written")
        let r = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(r.state, .damaged)
        XCTAssertEqual(r.sealedReason, CaptureEngine.sleepInterrupted)
        XCTAssertEqual(try j.segments(s.id).map(\.state), ["sealed"])
    }

    /// While a stalled write from an interrupted sleep seal still runs, neither the wake's
    /// recovery pass nor Upload anyway touches the recording: its writer still holds the
    /// open segment. Once the writer ends, the person can upload what is there.
    func testNothingRecoversARecordingItsWriterStillHolds() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        s.writeGranularity = 3_200 // 100 ms of audio per write(), each followed by a 200 ms pause
        s.interWriteDelayMicros = 200_000
        let engine = CaptureEngine(session: s) { _ in }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 16_000)!
        buf.frameLength = 16_000
        for i in 0..<16_000 { buf.floatChannelData![0][i] = 0.3 * sin(Float(i) * 0.17) }
        engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now) // 1 s: a 2 s locked write
        XCTAssertEqual(try engine.sealForSleep(budget: 0.1).interrupted, "the Mac went to sleep before the last audio was written")

        XCTAssertEqual(try CrashRecovery.recoverAll(j, cancel: Cancellation()).count, 0, "the wake's pass skips it")
        XCTAssertEqual(try j.recording(s.id)?.state, .recording)
        XCTAssertThrowsError(try CrashRecovery.recover(j, s.id, acceptDamage: true, cancel: Cancellation())) { e in
            XCTAssertEqual(e as? VoiceError, .stillBeingSaved(s.id), "Upload anyway waits")
        }
        XCTAssertThrowsError(try Packager.encode(j, s.id, cancel: Cancellation()))

        engine.drainForTesting() // the stalled write, then the queued end
        XCTAssertFalse(j.isBeingWritten(s.id))
        XCTAssertEqual(try j.recording(s.id)?.sealedReason, CaptureEngine.sleepInterrupted)
        _ = try CrashRecovery.recover(j, s.id, acceptDamage: true, cancel: Cancellation()) // Upload anyway, now
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed)
    }

    /// Quit, logout, restart or shutdown with nothing recording ends at once. While a
    /// recording seals, the app answers once: after the seal when it finishes in time, or when
    /// the budget runs out, never waiting on a seal that stalls.
    @MainActor
    func testQuitWaitsForTheSealOnlyWithinItsBudget() async throws {
        XCTAssertEqual(QuitSeal.shouldTerminate(sealing: false, seal: { XCTFail("nothing to seal") }, reply: { _ in XCTFail("no reply") }), .now)

        let finished = OSAllocatedUnfairLock(initialState: false)
        let sealed = expectation(description: "answered after the seal")
        XCTAssertEqual(QuitSeal.shouldTerminate(sealing: true, budget: 2, seal: {
            try? await Task.sleep(nanoseconds: 100_000_000)
            finished.withLock { $0 = true }
        }, reply: { ok in
            XCTAssertTrue(ok)
            XCTAssertTrue(finished.withLock { $0 }, "the seal finished first")
            sealed.fulfill()
        }), .later)
        await fulfillment(of: [sealed], timeout: 3)

        let t0 = Date()
        let letGo = expectation(description: "answered when the budget ran out") // fulfilled twice fails
        XCTAssertEqual(QuitSeal.shouldTerminate(sealing: true, budget: 0.2, seal: {
            try? await Task.sleep(nanoseconds: 1_000_000_000) // a stalled seal
        }, reply: { ok in
            XCTAssertFalse(ok)
            XCTAssertLessThan(Date().timeIntervalSince(t0), 0.8, "never waited on the stalled seal")
            letGo.fulfill()
        }), .later)
        await fulfillment(of: [letGo], timeout: 3)
        try await Task.sleep(nanoseconds: 1_200_000_000) // the stalled seal ends: no second answer
    }

    /// A write that fails mid-recording (the recording's folder stops taking new files, as on
    /// a full disk) stops capture once, keeps what was written, and marks the recording
    /// damaged, instead of leaving it running while buffers are dropped.
    func testCaptureFailureStopsTheRecordingAndMarksItDamaged() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly, segmentSeconds: 1)
        final class Failures: @unchecked Sendable { let lock = NSLock(); var reasons: [String] = [] }
        let failures = Failures()
        let engine = CaptureEngine(session: s) { e in
            if case .failed(let why) = e { failures.lock.withLock { failures.reasons.append(why) } }
        }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        func second() -> AVAudioPCMBuffer {
            let b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 16_000)!
            b.frameLength = 16_000
            for i in 0..<16_000 { b.floatChannelData![0][i] = 0.3 * sin(Float(i) * 0.17) }
            return b
        }
        engine.deliverForTesting(track: "mic", second(), hostTime: HostClock.now)
        engine.drainForTesting()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: s.directory.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: s.directory.path) }
        for _ in 0..<3 { engine.deliverForTesting(track: "mic", second(), hostTime: HostClock.now) }
        engine.drainForTesting()
        engine.drainForTesting() // the end the failure queued behind them
        XCTAssertEqual(failures.lock.withLock { failures.reasons.count }, 1, "reported once")
        XCTAssertTrue(failures.lock.withLock { failures.reasons.first?.hasPrefix("mic") } == true)
        XCTAssertTrue(s.sealed, "nothing more is accepted")
        let rec = try XCTUnwrap(j.recording(s.id))
        XCTAssertEqual(rec.state, .damaged)
        XCTAssertEqual(rec.sealedReason, "capture_failed")
        let first = try XCTUnwrap(j.segments(s.id).first)
        XCTAssertEqual(first.state, "sealed")
        XCTAssertTrue(FileManager.default.fileExists(atPath: first.path), "what was written is kept")
        _ = try engine.stop(reason: "user_stop")
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged, "a later Stop never seals it as whole")
    }

    /// A failed capture ends twice: the end the failure queues, then the person's Stop after
    /// the devices are torn down. If the person chose Upload anyway in between, the second
    /// end changes nothing: the recording stays `sealed` for packaging, not damaged again.
    func testASecondEndOfAFailedCaptureLeavesTheRecordingAlone() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        let engine = CaptureEngine(session: s) { _ in }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 16_000)!
        buf.frameLength = 16_000
        for i in 0..<16_000 { buf.floatChannelData![0][i] = 0.3 * sin(Float(i) * 0.17) }
        engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now)
        engine.drainForTesting()
        engine.failCapture("system audio: rebuilding after an output change failed")
        engine.drainForTesting()
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged)
        _ = try CrashRecovery.recover(j, s.id, acceptDamage: true, cancel: Cancellation()) // Upload anyway
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed)
        let segments = try j.segments(s.id).map { "\($0.state) \($0.framesFinal ?? -1) \($0.sha256 ?? "")" }

        _ = try engine.stop(reason: "capture_failed") // the Stop the failure's event ran
        XCTAssertEqual(try j.recording(s.id)?.state, .sealed, "the person's Upload anyway stands")
        XCTAssertEqual(try j.segments(s.id).map { "\($0.state) \($0.framesFinal ?? -1) \($0.sha256 ?? "")" }, segments)
    }

    /// Storage that stops keeping up: once ten seconds of a track wait on the capture queue,
    /// capture fails visibly (no unbounded queue, nothing dropped silently); what was already
    /// queued is still written before the recording ends damaged.
    func testCaptureBacklogIsBoundedAndStopsVisibly() throws {
        let j = try RecoveryJournal(directory: tmp.appendingPathComponent("j"))
        let s = try RecordingSession(journal: j, captureMode: .micOnly)
        final class Failures: @unchecked Sendable { let lock = NSLock(); var reasons: [String] = [] }
        let failures = Failures()
        let engine = CaptureEngine(session: s) { e in
            if case .failed(let why) = e { failures.lock.withLock { failures.reasons.append(why) } }
        }
        let fmt = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        try engine.prepareForTesting(micFormat: fmt, systemFormat: nil)
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 16_000)!
        buf.frameLength = 16_000
        for i in 0..<16_000 { buf.floatChannelData![0][i] = 0.3 * sin(Float(i) * 0.17) }
        let resume = engine.stallWorkForTesting()
        for _ in 0..<10 { engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now) }
        XCTAssertEqual(failures.lock.withLock { failures.reasons }, [], "ten seconds may wait")
        engine.deliverForTesting(track: "mic", buf, hostTime: HostClock.now)
        XCTAssertEqual(failures.lock.withLock { failures.reasons }, ["mic: storage fell 10 s behind the recording"])
        resume()
        engine.drainForTesting()
        XCTAssertEqual(s.frames("mic"), 160_000, "the queued ten seconds were written")
        XCTAssertEqual(try j.recording(s.id)?.state, .damaged)
    }
}

/// Simulated drift: true host time of each track's samples integrates 1/(fs * (1 + ppm(t))).
enum DriftSimulation {
    static func maxErrorMS(hours: Double, micPPM: Double, systemPPM: Double, wanderPPM: Double = 5,
                           anchorInterval: Double?, hostJitterMS: Double = 0.5, seed: UInt64 = 42) -> Double {
        var rng = seed
        func uniform() -> Double {
            rng &+= 0x9E37_79B9_7F4A_7C15
            var z = rng
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return Double((z ^ (z >> 31)) >> 11) / 9_007_199_254_740_992.0
        }
        let duration = hours * 3600
        func clock(_ basePPM: Double, phase: Double) -> (Double) -> Double {
            var table: [Double] = [0]
            var host = 0.0, t = 0.0
            while t < duration + 2 {
                host += 1 / (1 + (basePPM + wanderPPM * sin(2 * .pi * t / 2700 + phase)) * 1e-6)
                table.append(host)
                t += 1
            }
            return { d in
                let i = min(Int(d), table.count - 2)
                return table[i] + (d - Double(i)) * (table[i + 1] - table[i])
            }
        }
        let mic = clock(micPPM, phase: 0.3), sys = clock(systemPPM, phase: 1.7)
        func timeline(_ c: (Double) -> Double) -> AnchorTimeline {
            let interval = anchorInterval ?? duration * 2
            var a: [ClockAnchor] = []
            var s = 0.0
            while s <= duration + interval {
                a.append(ClockAnchor(sampleIndex: Int64(s * PCM.sampleRate), hostSeconds: c(s) + (uniform() * 2 - 1) * hostJitterMS / 1000))
                s += interval
            }
            return AnchorTimeline(anchorInterval == nil ? [a[0]] : a)
        }
        let mt = timeline(mic), st = timeline(sys)
        var worst = 0.0
        var t = 0.0
        while t < duration {
            var dm = t, ds = t
            for _ in 0..<3 { dm -= mic(dm) - t; ds -= sys(ds) - t }
            worst = max(worst, abs(mt.hostSeconds(at: dm * PCM.sampleRate) - st.hostSeconds(at: ds * PCM.sampleRate)) * 1000)
            t += 1
        }
        return worst
    }
}
