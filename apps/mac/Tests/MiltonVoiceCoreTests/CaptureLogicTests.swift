import XCTest
@testable import MiltonVoiceCore

/// The silence auto-stop on a fast clock (real 16 kHz frames, 17-40 simulated minutes in
/// seconds) and the denied system-audio permission self-probe.
final class SilenceDetectorTests: XCTestCase {
    /// Fan or HVAC: low-passed noise with a slow +/-1 dB wobble (7 s period), 7 s computed once
    /// at unit level and scaled to the wanted dBFS.
    static let fan: [Float] = {
        var state: UInt64 = 1
        var lp: Float = 0
        return (0..<112_000).map { i in
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            let u = Float(Double((z ^ (z >> 31)) >> 11) / 9_007_199_254_740_992.0) * 2 - 1
            lp = 0.9 * lp + 0.1 * u
            return 3.2 * lp * Float(pow(10, sin(Double(i) / 16_000 * 2 * .pi / 7) / 20))
        }
    }()

    /// Speech-like: a 150 Hz harmonic buzz with a 4 Hz syllabic envelope, periodic over 1 s,
    /// so one second is computed once.
    static let speech: [Float] = (0..<16_000).map { k in
        let t = Double(k) / 16_000
        var v: Float = 0
        for h in 1...5 { v += sin(Float(2 * .pi * 150 * Double(h) * t)) / Float(h) }
        return Float(max(0, sin(2 * .pi * 4 * t))) * v
    }

    static func addSpeech(_ db: Double, _ f: inout [Float], t0: Double) {
        let a = Float(pow(10, db / 20)) * 1.4
        let start = Int((t0 * 16_000).rounded()) % 16_000
        f.withUnsafeMutableBufferPointer { dst in speech.withUnsafeBufferPointer { src in
            for k in 0..<dst.count { dst[k] += a * src[(start + k) % 16_000] }
        } }
    }

    func simulate(fanDB: Double?, maxMinutes: Double, keepAt: Double? = nil, mic: (Double) -> Bool,
                  system: (Double) -> Bool = { _ in false }) -> [SilenceDetector.Event] {
        var d = SilenceDetector()
        var m = [Float](repeating: 0, count: 320), s = [Float](repeating: 0, count: 320)
        var events: [SilenceDetector.Event] = []
        var kept = false
        for k in 0..<Int(maxMinutes * 60 * 50) {
            let t = Double(k) * 0.02
            let off = (k * 320) % 112_000
            if let db = fanDB {
                let a = Float(pow(10, db / 20))
                m.withUnsafeMutableBufferPointer { dst in Self.fan.withUnsafeBufferPointer { src in for i in 0..<320 { dst[i] = a * src[off + i] } } }
            } else { m.withUnsafeMutableBufferPointer { $0.update(repeating: 0) } }
            s.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
            if mic(t) { Self.addSpeech(-22, &m, t0: t) }
            if system(t) { Self.addSpeech(-20, &s, t0: t) }
            if let e = d.process(mic: m, system: s) {
                events.append(e)
                if case .autoStop = e { break }
            }
            if let keepAt, !kept, t >= keepAt, d.state == .warning {
                kept = true
                if let e = d.keepRecording() { events.append(e) }
            }
        }
        return events
    }

    func testSpeakerphoneSteadyFanNoiseStillAutoStopsWithSharedTrim() {
        let ev = simulate(fanDB: -35, maxMinutes: 17, mic: { $0 < 30 })
        XCTAssertEqual(ev.count, 2, "\(ev)")
        guard case .warningStarted(let w) = ev[0], case .autoStop(let at, let trim) = ev[1] else { return XCTFail("\(ev)") }
        XCTAssertEqual(w, 30 + 14 * 60, accuracy: 1)
        XCTAssertEqual(at, 30 + 15 * 60, accuracy: 1)
        XCTAssertEqual(trim, 32, accuracy: 1, "last activity + 2 s, one trim time for both tracks")
    }

    func testIntermittentSpeechNeverStops() {
        XCTAssertEqual(simulate(fanDB: -40, maxMinutes: 20, mic: { $0.truncatingRemainder(dividingBy: 300) < 2 }), [])
    }

    func testSpeechDuringWarningCancelsIt() {
        let ev = simulate(fanDB: -38, maxMinutes: 31, mic: { $0 < 5 || ($0 > 875 && $0 < 877) })
        XCTAssertEqual(ev.count, 4, "\(ev)")
        guard case .warningStarted = ev[0], case .warningCancelled(let c) = ev[1], case .warningStarted = ev[2],
              case .autoStop(let at, let trim) = ev[3] else { return XCTFail("\(ev)") }
        XCTAssertEqual(c, 875, accuracy: 1)
        XCTAssertEqual(at, 877 + 900, accuracy: 1)
        XCTAssertEqual(trim, 879, accuracy: 1)
    }

    func testPureDigitalSilenceStopsAtFifteenMinutes() {
        let ev = simulate(fanDB: nil, maxMinutes: 16, mic: { _ in false })
        guard ev.count == 2, case .autoStop(let at, let trim) = ev[1] else { return XCTFail("\(ev)") }
        XCTAssertEqual(at, 900, accuracy: 0.1)
        XCTAssertEqual(trim, 2, accuracy: 0.1)
    }

    func testRemoteSpeechOnSystemTrackAloneKeepsRecording() {
        XCTAssertEqual(simulate(fanDB: nil, maxMinutes: 20, mic: { _ in false }, system: { $0.truncatingRemainder(dividingBy: 240) < 3 }), [])
    }

    func testFourHourCap() {
        var c = SilenceDetector.Config(); c.maxDuration = 2
        var d = SilenceDetector(config: c)
        let speech = (0..<320).map { Float(sin(Double($0) * 0.3)) * 0.3 }
        var last: SilenceDetector.Event?
        for _ in 0..<200 { if let e = d.process(mic: speech, system: speech) { last = e; break } }
        XCTAssertEqual(last, .capReached(at: 2))
        XCTAssertEqual(SilenceDetector.Config().maxDuration, 4 * 3600)
    }

    func testKeepRecordingCancelsWarningAndRestartsTimeout() {
        let ev = simulate(fanDB: nil, maxMinutes: 31, keepAt: 850, mic: { _ in false })
        guard ev.count == 4, case .warningCancelled(let k) = ev[1], case .autoStop(let at, let trim) = ev[3] else { return XCTFail("\(ev)") }
        XCTAssertEqual(k, 850, accuracy: 0.1)
        XCTAssertEqual(at, 850 + 900, accuracy: 0.1)
        XCTAssertEqual(trim, 852, accuracy: 0.1)
    }
}

final class PermissionProbeTests: XCTestCase {
    let zeros = [Float](repeating: 0, count: 4800)
    let tone = (0..<4800).map { Float(sin(Double($0) * 0.06)) * 0.01 }

    func testAudioFlowingIsGrantedAtOnce() {
        var d = SystemAudioPermissionDetector()
        d.feedMain(zeros, sampleRate: 48_000)
        d.feedMain(tone, sampleRate: 48_000)
        XCTAssertEqual(d.verdict, .flowing)
    }

    func testQuietCallWithProbeHeardIsPermitted() {
        var d = SystemAudioPermissionDetector()
        for _ in 0..<31 { d.feedMain(zeros, sampleRate: 48_000); d.feedProbe(tone, sampleRate: 48_000) }
        XCTAssertEqual(d.verdict, .silentButPermitted)
        d.feedMain(tone, sampleRate: 48_000)
        XCTAssertEqual(d.verdict, .flowing, "real audio later still upgrades the verdict")
    }

    func testProbeAlsoSilentMeansDenied() {
        var d = SystemAudioPermissionDetector()
        for _ in 0..<29 { d.feedMain(zeros, sampleRate: 48_000); d.feedProbe(zeros, sampleRate: 48_000) }
        XCTAssertEqual(d.verdict, .pending, "undecided before the 3 s window")
        for _ in 0..<2 { d.feedMain(zeros, sampleRate: 48_000); d.feedProbe(zeros, sampleRate: 48_000) }
        XCTAssertEqual(d.verdict, .systemAudioPermissionDenied)
    }

    func testNoProbeFailsLoud() {
        var d = SystemAudioPermissionDetector(probeAvailable: false)
        for _ in 0..<31 { d.feedMain(zeros, sampleRate: 48_000) }
        XCTAssertEqual(d.verdict, .systemAudioPermissionDenied)
    }
}

/// Which device change rebuilds what. The rebuild itself needs real devices (docs/mac.md
/// lists it as unverified); the decision is checked here.
final class RouteResponseTests: XCTestCase {
    func testOutputChangeRebuildsTheSystemTapOnlyWhenItsDeviceIsNoLongerTheDefault() {
        func r(_ kind: String, _ system: Bool, _ tap: String?, _ now: String?) -> CaptureEngine.RouteResponse {
            CaptureEngine.response(to: kind, capturesSystem: system, tapOutputUID: tap, currentOutputUID: now)
        }
        XCTAssertEqual(r("default_output_changed", true, "speakers", "headphones"), .rebuildSystem, "headphones plugged in")
        XCTAssertEqual(r("default_system_output_changed", true, "headphones", "speakers"), .rebuildSystem, "headphones removed")
        XCTAssertEqual(r("default_output_changed", true, "headphones", nil), .rebuildSystem, "no output left: the rebuild fails visibly")
        XCTAssertEqual(r("default_output_changed", true, "speakers", "speakers"), .none, "the tap's device is still the default")
        XCTAssertEqual(r("default_output_changed", false, nil, "headphones"), .none, "mic only")
        XCTAssertEqual(r("default_input_changed", true, "speakers", "headphones"), .none, "the engine's own change covers the input")
        XCTAssertEqual(r("engine_configuration_change", true, "speakers", "speakers"), .rebuildMic)
    }
}
