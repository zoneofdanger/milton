import AudioToolbox
@preconcurrency import AVFoundation
import CoreAudio
import Darwin
import Foundation

// MARK: - Denied system-audio permission detector

/// Core Audio does not fail when system-audio capture is denied: the tap delivers zeros.
/// The detector watches the system tap's first `window` seconds. Any non-zero sample proves
/// audio is flowing. Bit-exact zeros for the whole window are ambiguous alone (denied, or
/// nothing is playing), so the engine also runs an active probe: a private, muted tap of our
/// own process while it plays a quiet tone. Probe hears signal: permission granted, the call
/// is just quiet. Probe hears zeros too: `.systemAudioPermissionDenied`. Without a probe,
/// sustained zeros report denied (fail loud, never record dead air silently).
public struct SystemAudioPermissionDetector: Sendable {
    public enum Verdict: Equatable, Sendable {
        case pending, flowing, silentButPermitted, systemAudioPermissionDenied
    }

    public var window: Double
    public private(set) var verdict: Verdict = .pending
    public private(set) var mainSeconds = 0.0
    public private(set) var mainNonZero = false
    public private(set) var probeSeconds = 0.0
    public private(set) var probeNonZero = false
    public var probeAvailable: Bool

    public init(window: Double = 3.0, probeAvailable: Bool = true) {
        self.window = window
        self.probeAvailable = probeAvailable
    }

    static func anyNonZero(_ x: UnsafeBufferPointer<Float>) -> Bool {
        for v in x where v != 0 { return true }
        return false
    }

    public mutating func feedMain(_ samples: UnsafeBufferPointer<Float>, sampleRate: Double) {
        guard verdict == .pending || verdict == .silentButPermitted else { return }
        if Self.anyNonZero(samples) { mainNonZero = true; verdict = .flowing; return }
        mainSeconds += Double(samples.count) / sampleRate
        decide()
    }

    public mutating func feedProbe(_ samples: UnsafeBufferPointer<Float>, sampleRate: Double) {
        if Self.anyNonZero(samples) { probeNonZero = true }
        probeSeconds += Double(samples.count) / sampleRate
        decide()
    }

    private mutating func decide() {
        guard verdict == .pending, !mainNonZero, mainSeconds >= window else { return }
        if !probeAvailable { verdict = .systemAudioPermissionDenied; return }
        if probeNonZero { verdict = .silentButPermitted } else if probeSeconds >= window { verdict = .systemAudioPermissionDenied }
    }

    public mutating func feedMain(_ samples: [Float], sampleRate: Double) { samples.withUnsafeBufferPointer { feedMain($0, sampleRate: sampleRate) } }
    public mutating func feedProbe(_ samples: [Float], sampleRate: Double) { samples.withUnsafeBufferPointer { feedProbe($0, sampleRate: sampleRate) } }
}

// MARK: - Core Audio helpers

enum CA {
    static func check(_ s: OSStatus, _ what: String) throws {
        guard s == noErr else { throw VoiceError.audio("\(what) failed: OSStatus \(s)") }
    }

    static func address(_ sel: AudioObjectPropertySelector, scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    static func defaultDevice(_ sel: AudioObjectPropertySelector) throws -> AudioDeviceID {
        var addr = address(sel)
        var id = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &id), "default device")
        return id
    }

    static func string(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
        var addr = address(sel)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, &value) == noErr, let v = value else { return nil }
        return v.takeRetainedValue() as String
    }

    static func processObject(for pid: pid_t) -> AudioObjectID? {
        var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var p = pid
        var obj = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let s = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, UInt32(MemoryLayout<pid_t>.size), &p, &size, &obj)
        return (s == noErr && obj != kAudioObjectUnknown) ? obj : nil
    }

    static func tapFormat(_ tap: AudioObjectID) throws -> AudioStreamBasicDescription {
        var addr = address(kAudioTapPropertyFormat)
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try check(AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, &asbd), "tap format")
        return asbd
    }
}

/// A Core Audio process tap in a private aggregate device with an IOProc.
/// `globalExcluding`: a global stereo tap of everything but those processes (the call audio).
/// `onlyProcesses`: a mixdown of just those processes (the permission probe).
public final class ProcessTapCapture: @unchecked Sendable {
    public private(set) var tapID = AudioObjectID(kAudioObjectUnknown)
    public private(set) var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    public private(set) var format: AVAudioFormat
    private let queue = DispatchQueue(label: "com.meetmilton.voice.tap-io", qos: .userInteractive)
    public var onBuffer: (@Sendable (AVAudioPCMBuffer, UInt64) -> Void)?

    public enum Mode { case globalExcluding([AudioObjectID]), onlyProcesses([AudioObjectID]) }

    public init(mode: Mode, muteWhenTapped: Bool = false, name: String) throws {
        let desc: CATapDescription
        switch mode {
        case .globalExcluding(let ex): desc = CATapDescription(stereoGlobalTapButExcludeProcesses: ex)
        case .onlyProcesses(let inc): desc = CATapDescription(stereoMixdownOfProcesses: inc)
        }
        desc.uuid = UUID()
        desc.name = "Milton Voice \(name)"
        desc.isPrivate = true
        desc.muteBehavior = muteWhenTapped ? .mutedWhenTapped : .unmuted
        var tap = AudioObjectID(kAudioObjectUnknown)
        try CA.check(AudioHardwareCreateProcessTap(desc, &tap), "AudioHardwareCreateProcessTap")
        tapID = tap

        let outputID = try CA.defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice)
        guard let outputUID = CA.string(outputID, kAudioDevicePropertyDeviceUID) else {
            AudioHardwareDestroyProcessTap(tap)
            throw VoiceError.audio("no output device UID")
        }
        let agg: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Milton Voice \(name)",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
        ]
        var aggID = AudioObjectID(kAudioObjectUnknown)
        let s = AudioHardwareCreateAggregateDevice(agg as CFDictionary, &aggID)
        guard s == noErr else {
            AudioHardwareDestroyProcessTap(tap)
            throw VoiceError.audio("AudioHardwareCreateAggregateDevice failed: OSStatus \(s)")
        }
        aggregateID = aggID
        var asbd = try CA.tapFormat(tap)
        guard let f = AVAudioFormat(streamDescription: &asbd) else { throw VoiceError.audio("unsupported tap format") }
        format = f
    }

    public func start() throws {
        let fmt = format
        try CA.check(AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, queue) { [weak self] _, inInput, inInputTime, _, _ in
            guard let self, let cb = self.onBuffer else { return }
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInput))
            guard let first = abl.first, first.mDataByteSize > 0 else { return }
            let frames = AVAudioFrameCount(first.mDataByteSize / fmt.streamDescription.pointee.mBytesPerFrame)
            // Copy out of the IO buffer; conversion and disk writes happen off the IO thread.
            guard let copy = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: frames) else { return }
            copy.frameLength = frames
            let dst = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
            for (i, b) in abl.enumerated() where i < dst.count {
                memcpy(dst[i].mData, b.mData, Int(min(b.mDataByteSize, dst[i].mDataByteSize)))
            }
            cb(copy, inInputTime.pointee.mHostTime)
        }, "AudioDeviceCreateIOProcIDWithBlock")
        try CA.check(AudioDeviceStart(aggregateID, procID), "AudioDeviceStart")
    }

    public func stop() {
        if let p = procID { AudioDeviceStop(aggregateID, p); AudioDeviceDestroyIOProcID(aggregateID, p); procID = nil }
        if aggregateID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregateID); aggregateID = AudioObjectID(kAudioObjectUnknown) }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID); tapID = AudioObjectID(kAudioObjectUnknown) }
    }

    deinit { stop() }
}

// MARK: - Route changes

/// Reports default input and output device changes and AVAudioEngine configuration changes;
/// the session journals each as a clock discontinuity.
public final class RouteChangeMonitor: @unchecked Sendable {
    public typealias Handler = @Sendable (_ kind: String, _ detail: String, _ hostTime: UInt64) -> Void
    private let queue = DispatchQueue(label: "com.meetmilton.voice.route-change")
    private var listeners: [(AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []
    private var token: NSObjectProtocol?

    public init(engine: AVAudioEngine?, handler: @escaping Handler) {
        for (sel, kind) in [(kAudioHardwarePropertyDefaultInputDevice, "default_input_changed"),
                            (kAudioHardwarePropertyDefaultOutputDevice, "default_output_changed")] {
            var addr = CA.address(sel)
            let block: AudioObjectPropertyListenerBlock = { _, _ in
                let id = (try? CA.defaultDevice(sel)) ?? 0
                handler(kind, CA.string(id, kAudioObjectPropertyName) ?? "device \(id)", HostClock.now)
            }
            if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block) == noErr {
                listeners.append((addr, block))
            }
        }
        if let engine {
            token = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in
                handler("engine_configuration_change", "AVAudioEngineConfigurationChange", HostClock.now)
            }
        }
    }

    deinit {
        for (a, b) in listeners {
            var addr = a
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, b)
        }
        if let token { NotificationCenter.default.removeObserver(token) }
    }
}

// MARK: - Frame FIFO

/// A FIFO of 16 kHz samples handed to the silence detector in 20 ms frames.
struct FrameFIFO {
    private var buffer: [Float] = []
    private var head = 0
    var count: Int { buffer.count - head }
    mutating func append(_ x: [Float]) { buffer += x }
    mutating func pop(_ n: Int) -> [Float] {
        let out = Array(buffer[head..<head + n])
        head += n
        if head > 16_000 { buffer.removeFirst(head); head = 0 }
        return out
    }
}

// MARK: - Capture engine

/// mic (AVAudioEngine input, voice processing explicitly off) plus system audio (a process
/// tap excluding this app) -> AVAudioConverter -> 16 kHz mono -> rolling CAF segments and the
/// journal, with 10 s clock anchors, route-change discontinuities, the shared silence
/// auto-stop and the system-audio permission detector. Hardware-bound: exercised by hand,
/// not by `swift test` (docs/mac.md lists what is unverified).
public final class CaptureEngine: @unchecked Sendable {
    public struct Levels: Sendable, Equatable {
        public var micDB = -120.0
        public var systemDB = -120.0
        public init() {}
    }

    public enum Event: Sendable {
        case levels(Levels)
        case silence(SilenceDetector.Event, secondsUntilStop: Double?)
        case permission(SystemAudioPermissionDetector.Verdict)
        case routeChange(String)
        case error(String)
    }

    public let session: RecordingSession
    private let engine = AVAudioEngine()
    private var systemTap: ProcessTapCapture?
    private var probeTap: ProcessTapCapture?
    private var probeNode: AVAudioSourceNode?
    private var micConverter: TrackConverter?
    private var sysConverter: TrackConverter?
    private var routeMonitor: RouteChangeMonitor?
    private let work = DispatchQueue(label: "com.meetmilton.voice.capture")
    private var micAnchors = ClockAnchorTracker()
    private var systemAnchors = ClockAnchorTracker()
    private var permission = SystemAudioPermissionDetector()
    private var silence = SilenceDetector()
    private var levels = Levels()
    private var pendingMic = FrameFIFO()
    private var pendingSys = FrameFIFO()
    private var lastLevelsAt = 0.0
    private var checkpointTimer: DispatchSourceTimer?
    private let onEvent: @Sendable (Event) -> Void

    public init(session: RecordingSession, onEvent: @escaping @Sendable (Event) -> Void) {
        self.session = session
        self.onEvent = onEvent
    }

    public func start(runPermissionProbe: Bool = true) throws {
        let captureSystem = session.captureMode == .dualTrack
        let s = session
        routeMonitor = RouteChangeMonitor(engine: engine) { [weak self] kind, detail, host in
            try? s.addRouteChange(hostTime: host, kind: kind, detail: detail)
            self?.onEvent(.routeChange(kind))
        }
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(false) // voice processing explicitly off
        let fmt = input.outputFormat(forBus: 0)
        micConverter = try TrackConverter(inputFormat: fmt)
        input.installTap(onBus: 0, bufferSize: 4096, format: fmt) { [weak self] buf, when in
            guard let self else { return }
            let host = when.hostTime
            self.work.async { self.ingest(track: "mic", buf, hostTime: host) }
        }
        if captureSystem && runPermissionProbe {
            // A quiet tone from our own process, heard only by a private muted tap of ourselves.
            final class Phase: @unchecked Sendable { var value: Float = 0 }
            let phase = Phase()
            let src = AVAudioSourceNode { _, _, frameCount, abl -> OSStatus in
                let buffers = UnsafeMutableAudioBufferListPointer(abl)
                for f in 0..<Int(frameCount) {
                    let v = 0.01 * sin(phase.value) // about -40 dBFS
                    phase.value += 2 * .pi * 440 / 48_000
                    if phase.value > 2 * .pi { phase.value -= 2 * .pi }
                    for b in buffers { b.mData!.assumingMemoryBound(to: Float.self)[f] = v }
                }
                return noErr
            }
            engine.attach(src)
            engine.connect(src, to: engine.mainMixerNode, format: AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
            probeNode = src
        }
        engine.prepare()
        try engine.start()

        if captureSystem {
            let me = CA.processObject(for: getpid())
            let tap = try ProcessTapCapture(mode: .globalExcluding(me.map { [$0] } ?? []), name: "system")
            sysConverter = try TrackConverter(inputFormat: tap.format)
            tap.onBuffer = { [weak self] buf, host in
                guard let self else { return }
                self.work.async { self.ingest(track: "system", buf, hostTime: host) }
            }
            try tap.start()
            systemTap = tap
            if runPermissionProbe, let me {
                let probe = try ProcessTapCapture(mode: .onlyProcesses([me]), muteWhenTapped: true, name: "probe")
                probe.onBuffer = { [weak self] buf, _ in
                    guard let self else { return }
                    self.work.async {
                        guard let ch = buf.floatChannelData else { return }
                        self.permission.feedProbe(UnsafeBufferPointer(start: ch[0], count: Int(buf.frameLength)), sampleRate: buf.format.sampleRate)
                    }
                }
                try probe.start()
                probeTap = probe
            } else {
                permission.probeAvailable = false
            }
        }
        // Durability point about once a second.
        let timer = DispatchSource.makeTimerSource(queue: work)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in
            do { try self?.session.checkpoint() } catch { self?.onEvent(.error("checkpoint: \(error)")) }
        }
        timer.resume()
        checkpointTimer = timer
    }

    private func ingest(track: String, _ buf: AVAudioPCMBuffer, hostTime: UInt64) {
        guard !session.sealed else { return }
        do {
            if track == "system", let ch = buf.floatChannelData {
                let before = permission.verdict
                permission.feedMain(UnsafeBufferPointer(start: ch[0], count: Int(buf.frameLength)), sampleRate: buf.format.sampleRate)
                if permission.verdict != before { onEvent(.permission(permission.verdict)) }
                if permission.verdict != .pending, let p = probeTap {
                    p.stop(); probeTap = nil
                    if let n = probeNode { engine.disconnectNodeOutput(n) }
                }
            }
            guard let conv = track == "mic" ? micConverter : sysConverter else { return }
            let out = try conv.convert(buf)
            guard !out.isEmpty else { return }
            if track == "mic" {
                if let a = micAnchors.onBuffer(hostTime: hostTime, count: out.count) { try session.addAnchor(track: "mic", sampleIndex: a.sampleIndex, hostTime: hostTime) }
                pendingMic.append(out)
                levels.micDB = PCM.dbfs(rms: PCM.rms(out))
            } else {
                if let a = systemAnchors.onBuffer(hostTime: hostTime, count: out.count) { try session.addAnchor(track: "system", sampleIndex: a.sampleIndex, hostTime: hostTime) }
                pendingSys.append(out)
                levels.systemDB = PCM.dbfs(rms: PCM.rms(out))
            }
            try session.append(track: track, samples: PCM.toInt16(out))
            let now = monotonicSeconds()
            if now - lastLevelsAt > 0.05 { lastLevelsAt = now; onEvent(.levels(levels)) }
            runSilenceDetector()
        } catch {
            onEvent(.error("\(track): \(error)"))
        }
    }

    /// Feeds the shared detector aligned frames; a track not captured counts as silence.
    private func runSilenceDetector() {
        let n = silence.config.frameSamples
        let sysOn = sysConverter != nil
        let zeros = [Float](repeating: 0, count: n)
        while pendingMic.count >= n && (!sysOn || pendingSys.count >= n) {
            let m = pendingMic.pop(n)
            let s = sysOn ? pendingSys.pop(n) : zeros
            if let e = silence.process(mic: m, system: s) { onEvent(.silence(e, secondsUntilStop: silence.secondsUntilStop)) }
        }
    }

    /// "Keep recording" on the 14-minute warning.
    public func keepRecording() {
        work.async { [weak self] in
            guard let self, let e = self.silence.keepRecording() else { return }
            self.onEvent(.silence(e, secondsUntilStop: nil))
        }
    }

    private func teardownDevices() {
        checkpointTimer?.cancel(); checkpointTimer = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        probeTap?.stop(); probeTap = nil
        systemTap?.stop(); systemTap = nil
        routeMonitor = nil
    }

    /// Stops capture, drains the converters so each track's last samples reach disk, and
    /// seals. `trimAt` (seconds) comes from an auto-stop; nil keeps everything.
    public func stop(reason: String, trimAt: Double? = nil) throws -> RecordingSession.SealReport {
        teardownDevices()
        return try work.sync {
            if let c = micConverter { let tail = try c.flush(); if !tail.isEmpty { try session.append(track: "mic", samples: PCM.toInt16(tail)) } }
            if let c = sysConverter { let tail = try c.flush(); if !tail.isEmpty { try session.append(track: "system", samples: PCM.toInt16(tail)) } }
            return try session.sealAll(reason: reason, trimAt: trimAt)
        }
    }

    /// The `willSleep` path: seal first (local only, no network, no waiting on the capture
    /// queue), then release the devices. Samples arriving after the seal are dropped.
    public func sealForSleep() throws -> RecordingSession.SealReport {
        let report = try session.sealAll(reason: "will_sleep")
        DispatchQueue.global(qos: .userInitiated).async { [self] in teardownDevices() }
        return report
    }
}

/// Microphone and system-audio permission state, read without prompting.
public enum CapturePermissions {
    public static var microphone: AVAuthorizationStatus { AVCaptureDevice.authorizationStatus(for: .audio) }

    public static func requestMicrophone() async -> Bool { await AVCaptureDevice.requestAccess(for: .audio) }
}
