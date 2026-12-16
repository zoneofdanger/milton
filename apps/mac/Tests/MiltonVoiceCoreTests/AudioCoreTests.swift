@preconcurrency import AVFoundation
import XCTest
@testable import MiltonVoiceCore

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
        XCTAssertEqual(try FileDigest.fileDigests(file).crc32c, "4waSgw==")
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
        let results = try Packager.encode(j, s.id)
        XCTAssertEqual(results.map(\.track), ["mic", "system"])
        for r in results {
            XCTAssertEqual(r.samples, 52_000, "trimmed to 3.25 s across segment boundaries")
            let row = try XCTUnwrap(j.uploads(s.id).first { $0.track == r.track })
            let decoded = try FLACCodec.decode(URL(fileURLWithPath: row.flacPath))
            XCTAssertTrue(TestSignal.matches(track: r.track, decoded))
            XCTAssertEqual(decoded.count, 52_000)
            let d = try FileDigest.fileDigests(URL(fileURLWithPath: row.flacPath))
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
        XCTAssertEqual(try Packager.encode(j, s.id).map(\.track), ["mic"])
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

    func testAnchorsEveryTenSecondsAndMeasuredPPM() {
        var t = ClockAnchorTracker()
        let ppm = 37.0
        var host: Double = 1000
        var anchors = 0
        for _ in 0..<3600 { // 1 h of 1 s buffers on a device clock 37 ppm fast
            if t.onBuffer(hostTime: HostClock.ticks(seconds: host), count: 16_000) != nil { anchors += 1 }
            host += 1 / (1 + ppm * 1e-6)
        }
        XCTAssertEqual(anchors, 360)
        XCTAssertEqual(t.measuredPPM ?? 0, ppm, accuracy: 0.5)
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

    func testTimeAnchorsMapToWallTimeAndCapAt2000() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let anchors = (0..<3000).map { ClockAnchor(sampleIndex: Int64($0) * 16_000, hostSeconds: 50 + Double($0)) }
        let t = TimeAnchor.from(anchors: anchors, startHostSeconds: 50, startWall: start)
        XCTAssertEqual(t.count, 2000)
        XCTAssertEqual(t.first, TimeAnchor(trackMs: 0, wallTime: ISO8601.string(start)))
        XCTAssertEqual(t.last, TimeAnchor(trackMs: 2_999_000, wallTime: ISO8601.string(start.addingTimeInterval(2999))))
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
