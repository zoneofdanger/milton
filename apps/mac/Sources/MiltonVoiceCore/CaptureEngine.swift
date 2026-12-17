import AudioToolbox
@preconcurrency import AVFoundation
import CoreAudio
import Darwin
import Foundation
import os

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
    /// The output device the aggregate is built on (its clock): the default system output
    /// when the tap was made.
    public let outputUID: String
    private let queue = DispatchQueue(label: "com.meetmilton.voice.tap-io", qos: .userInteractive)
    /// Each IO cycle's samples, copied off the IO buffer, with its host time; nil when they
    /// could not be copied (no memory for the copy): those samples are lost.
    public var onBuffer: (@Sendable (AVAudioPCMBuffer?, UInt64) -> Void)?

    public enum Mode { case globalExcluding([AudioObjectID]), onlyProcesses([AudioObjectID]) }

    /// Creates the tap and its aggregate device; on any error both are destroyed again.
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
        var aggID = AudioObjectID(kAudioObjectUnknown)
        var boundUID = ""
        func cleanUp() {
            if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID) }
            if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
        }
        do {
            try CA.check(AudioHardwareCreateProcessTap(desc, &tap), "AudioHardwareCreateProcessTap")
            let outputID = try CA.defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice)
            guard let outputUID = CA.string(outputID, kAudioDevicePropertyDeviceUID) else { throw VoiceError.audio("no output device UID") }
            boundUID = outputUID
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
            try CA.check(AudioHardwareCreateAggregateDevice(agg as CFDictionary, &aggID), "AudioHardwareCreateAggregateDevice")
            var asbd = try CA.tapFormat(tap)
            guard let f = AVAudioFormat(streamDescription: &asbd) else { throw VoiceError.audio("unsupported tap format") }
            format = f
        } catch {
            cleanUp()
            throw error
        }
        tapID = tap
        aggregateID = aggID
        outputUID = boundUID
    }

    public func start() throws {
        let fmt = format
        try CA.check(AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, queue) { [weak self] _, inInput, inInputTime, _, _ in
            guard let self, let cb = self.onBuffer else { return }
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInput))
            guard let first = abl.first, first.mDataByteSize > 0 else { return }
            let frames = AVAudioFrameCount(first.mDataByteSize / fmt.streamDescription.pointee.mBytesPerFrame)
            // Copy out of the IO buffer; conversion and disk writes happen off the IO thread.
            guard let copy = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: frames) else { return cb(nil, inInputTime.pointee.mHostTime) }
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
                            (kAudioHardwarePropertyDefaultOutputDevice, "default_output_changed"),
                            (kAudioHardwarePropertyDefaultSystemOutputDevice, "default_system_output_changed")] {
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

/// A FIFO of 16 kHz samples handed to the silence detector in 20 ms frames, bounded so a
/// track whose partner stalls never grows without limit (the oldest samples go first).
struct FrameFIFO {
    private var buffer: [Float] = []
    private var head = 0
    var count: Int { buffer.count - head }
    /// Appends, then drops the oldest beyond `cap`; returns how many were dropped.
    @discardableResult
    mutating func append(_ x: [Float], cap: Int = .max) -> Int {
        buffer += x
        let over = count - cap
        if over > 0 { head += over }
        compact()
        return max(over, 0)
    }
    mutating func pop(_ n: Int) -> [Float] {
        let out = Array(buffer[head..<head + n])
        head += n
        compact()
        return out
    }
    private mutating func compact() {
        if head > 16_000 { buffer.removeFirst(head); head = 0 }
    }
}

// MARK: - Capture engine

/// mic (AVAudioEngine input, voice processing explicitly off) plus system audio (a process
/// tap excluding this app) -> AVAudioConverter -> 16 kHz mono -> rolling CAF segments and the
/// journal, with 10 s clock anchors, route-change discontinuities, the shared silence
/// auto-stop, a wall-clock 4-hour cap and the system-audio permission detector.
///
/// Threads: every device and engine change (start, stop, the sleep seal, a configuration
/// change, ending the probe) runs on the serial `lifecycle` queue; every sample is copied out
/// of its device buffer inside the callback and then converted, detected and written on the
/// serial `work` queue, which alone owns the converters, detectors and FIFOs.
/// Hardware-bound apart from the ingest and sleep-seal path: exercised by hand, not by
/// `swift test` (docs/mac.md lists what is unverified).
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
        /// Capture could not go on (a write, the journal, a conversion or a device rebuild
        /// failed): the inputs stop, what was written is kept and the recording is marked
        /// `damaged`. Sent once.
        case failed(String)
    }

    /// 30 s of samples: the most either silence FIFO holds while its partner stalls.
    public static let fifoCapSamples = 30 * 16_000
    /// After this much one-sided backlog the stalled track counts as silence.
    static let stallSamples = 2 * 16_000
    /// Seconds of one track's audio that may wait on the capture queue. A healthy writer is
    /// well under a second behind (the checkpoint's F_FULLFSYNC runs once a second); ten
    /// seconds behind, storage is not keeping up with real time, so capture stops visibly
    /// rather than holding ever more undurable audio in memory (about 3.8 MB a track at
    /// 48 kHz stereo Float32 at this limit).
    static let maxPendingSeconds = 10.0

    public let session: RecordingSession
    private let engine = AVAudioEngine()
    private let lifecycle = DispatchQueue(label: "com.meetmilton.voice.capture-lifecycle")
    private let work = DispatchQueue(label: "com.meetmilton.voice.capture")
    // Owned by `lifecycle`.
    private var systemTap: ProcessTapCapture?
    private var probeTap: ProcessTapCapture?
    private var probeNode: AVAudioSourceNode?
    private var routeMonitor: RouteChangeMonitor?
    private var micTapInstalled = false
    private var engineRunning = false
    private var stopped = false
    // Owned by `work`.
    private var micConverter: TrackConverter?
    private var sysConverter: TrackConverter?
    private var micAnchors = ClockAnchorTracker()
    private var systemAnchors = ClockAnchorTracker()
    private var permission = SystemAudioPermissionDetector()
    private var silence = SilenceDetector()
    private var levels = Levels()
    private var pendingMic = FrameFIFO()
    private var pendingSys = FrameFIFO()
    private var lastLevelsAt = 0.0
    private var startedAt: Double?
    private var capSignalled = false
    private var checkpointTimer: DispatchSourceTimer?
    /// Set when a write or conversion failed: nothing more is written, since a partial write
    /// could shift every later sample.
    private var writeFailed = false
    // Shared by every queue.
    /// Why capture failed, once it has.
    private let failure = OSAllocatedUnfairLock<String?>(initialState: nil)
    /// Seconds of each track's audio handed to `work` and not yet written.
    private let pending = OSAllocatedUnfairLock<[String: Double]>(initialState: [:])
    private let onEvent: @Sendable (Event) -> Void

    public init(session: RecordingSession, onEvent: @escaping @Sendable (Event) -> Void) {
        self.session = session
        self.onEvent = onEvent
    }

    public func start(runPermissionProbe: Bool = true) throws {
        try lifecycle.sync {
            do { try startLocked(runPermissionProbe: runPermissionProbe) } catch {
                teardownLocked()
                throw error
            }
        }
    }

    private func startLocked(runPermissionProbe: Bool) throws {
        // A sleep seal (or a failure) that stopped this capture before its start reached the
        // device queue: no device starts after it.
        guard !stopped else { throw VoiceError.audio("capture was stopped before its devices started") }
        let captureSystem = session.captureMode == .dualTrack
        routeMonitor = RouteChangeMonitor(engine: engine) { [weak self] kind, _, _ in
            guard let self else { return }
            self.onEvent(.routeChange(kind))
            self.lifecycle.async { self.respondLocked(to: kind) }
        }
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(false) // voice processing explicitly off
        let fmt = input.outputFormat(forBus: 0)
        let conv = try TrackConverter(inputFormat: fmt)
        work.sync { install(conv, on: "mic") }
        installMicTapLocked(format: fmt)
        let probing = captureSystem && runPermissionProbe
        // The mixer joins the graph before start; the probe's tone joins it only once the
        // muted probe tap is listening, so the tone is never heard.
        if probing { _ = engine.mainMixerNode }
        engine.prepare()
        try engine.start()
        engineRunning = true

        var probeRunning = false
        if captureSystem {
            let me = CA.processObject(for: getpid())
            let tap = try ProcessTapCapture(mode: .globalExcluding(me.map { [$0] } ?? []), name: "system")
            let sc = try TrackConverter(inputFormat: tap.format)
            work.sync { install(sc, on: "system") }
            tap.onBuffer = { [weak self] buf, host in self?.enqueueSystem(buf, hostTime: host) }
            try tap.start()
            systemTap = tap
            if probing, let me {
                do {
                    let probe = try ProcessTapCapture(mode: .onlyProcesses([me]), muteWhenTapped: true, name: "probe")
                    // The probe's samples are never recorded: one it could not copy is skipped.
                    probe.onBuffer = { [weak self] buf, host in if let buf { self?.enqueue(track: Self.probeTrack, buf, hostTime: host) } }
                    try probe.start()
                    probeTap = probe
                    try attachToneLocked()
                    probeRunning = true
                    // Never longer than the detector's window and a margin.
                    let window = work.sync { permission.window }
                    lifecycle.asyncAfter(deadline: .now() + window + 2) { [weak self] in self?.stopProbeLocked() }
                } catch {
                    stopProbeLocked()
                }
            }
        }
        let started = monotonicSeconds()
        work.sync {
            if !probeRunning { permission.probeAvailable = false }
            startedAt = started
        }
        // Durability point and the wall-clock cap, about once a second.
        let timer = DispatchSource.makeTimerSource(queue: work)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in self?.tick() }
        timer.resume()
        checkpointTimer = timer
    }

    private func installMicTapLocked(format: AVAudioFormat) {
        engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buf, when in
            // The engine reuses its buffer after this returns: copy the samples now.
            guard let self else { return }
            guard let copy = PCM.copy(buf) else { return self.failCapture("mic: no memory to copy a buffer") }
            self.enqueue(track: "mic", copy, hostTime: when.hostTime)
        }
        micTapInstalled = true
    }

    /// A quiet 440 Hz tone (about -40 dBFS) from this process, heard only by the private,
    /// muted probe tap.
    private func attachToneLocked() throws {
        final class Phase: @unchecked Sendable { var value: Float = 0 }
        let phase = Phase()
        let src = AVAudioSourceNode { _, _, frameCount, abl -> OSStatus in
            let buffers = UnsafeMutableAudioBufferListPointer(abl)
            for f in 0..<Int(frameCount) {
                let v = 0.01 * sin(phase.value)
                phase.value += 2 * .pi * 440 / 48_000
                if phase.value > 2 * .pi { phase.value -= 2 * .pi }
                for b in buffers { b.mData!.assumingMemoryBound(to: Float.self)[f] = v }
            }
            return noErr
        }
        guard let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1) else { throw VoiceError.audio("tone format") }
        probeNode = src
        engine.attach(src)
        engine.connect(src, to: engine.mainMixerNode, format: fmt)
    }

    /// Ends the probe: the tone first, then the tap that mutes it. Idempotent.
    private func stopProbeLocked() {
        if let n = probeNode {
            engine.disconnectNodeOutput(n)
            engine.detach(n)
            probeNode = nil
        }
        probeTap?.stop()
        probeTap = nil
    }

    /// What a route change asks of capture.
    enum RouteResponse: Equatable { case none, rebuildMic, rebuildSystem }

    /// An engine configuration change rebuilds the mic. A default-output change rebuilds the
    /// system tap when it records system audio and the output its aggregate device is built
    /// on is no longer the default system output (headphones plugged in or removed), since
    /// the aggregate stays bound to the device it was made with.
    static func response(to kind: String, capturesSystem: Bool, tapOutputUID: String?, currentOutputUID: String?) -> RouteResponse {
        switch kind {
        case "engine_configuration_change": return .rebuildMic
        case "default_output_changed", "default_system_output_changed":
            guard capturesSystem, let tapOutputUID, currentOutputUID != tapOutputUID else { return .none }
            return .rebuildSystem
        default: return .none
        }
    }

    private func respondLocked(to kind: String) {
        let current = (try? CA.defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice))
            .flatMap { CA.string($0, kAudioDevicePropertyDeviceUID) }
        switch Self.response(to: kind, capturesSystem: systemTap != nil, tapOutputUID: systemTap?.outputUID, currentOutputUID: current) {
        case .none: break
        case .rebuildMic: rebuildMicLocked(kind: kind)
        case .rebuildSystem: rebuildSystemLocked(kind: kind)
        }
    }

    /// The default output changed under the system tap: the old tap and its aggregate go
    /// (AudioDeviceStop returns once its IOProc has finished), the old converter's tail is
    /// written, the new clock's start journaled there, and a tap on the new output with a
    /// converter for its format comes in, its first buffer anchoring the new clock. If that
    /// fails, capture fails visibly.
    private func rebuildSystemLocked(kind: String) {
        guard !stopped, !session.sealed, failure.withLock({ $0 }) == nil, let old = systemTap else { return }
        old.stop()
        systemTap = nil
        do {
            let me = CA.processObject(for: getpid())
            let tap = try ProcessTapCapture(mode: .globalExcluding(me.map { [$0] } ?? []), name: "system")
            let sc = try TrackConverter(inputFormat: tap.format)
            work.sync { switchConverter("system", to: sc, kind: kind) }
            tap.onBuffer = { [weak self] buf, host in self?.enqueueSystem(buf, hostTime: host) }
            try tap.start()
            systemTap = tap
        } catch {
            failCapture("system audio: rebuilding after an output change failed: \(error)")
        }
    }

    /// `AVAudioEngineConfigurationChange` (a new input device or format): the old tap and
    /// converter go (its tail written, the new clock's start journaled there), a converter
    /// for the new hardware format and a new tap come in, the next mic buffer anchors the new
    /// clock, and the engine starts again.
    private func rebuildMicLocked(kind: String) {
        guard !stopped, !session.sealed, failure.withLock({ $0 }) == nil else { return }
        if micTapInstalled { engine.inputNode.removeTap(onBus: 0); micTapInstalled = false }
        engine.stop()
        engineRunning = false
        let fmt = engine.inputNode.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0, fmt.channelCount > 0 else { failCapture("mic: no input device after the change"); return }
        do {
            let conv = try TrackConverter(inputFormat: fmt)
            work.sync { switchConverter("mic", to: conv, kind: kind) }
            installMicTapLocked(format: fmt)
            engine.prepare()
            try engine.start()
            engineRunning = true
        } catch {
            failCapture("mic: restart after a device change failed: \(error)")
        }
    }

    // MARK: Samples (work queue)

    /// A system tap buffer, or capture fails when its samples could not be copied.
    private func enqueueSystem(_ buf: AVAudioPCMBuffer?, hostTime: UInt64) {
        guard let buf else { return failCapture("system: no memory to copy a buffer") }
        enqueue(track: "system", buf, hostTime: hostTime)
    }

    /// Hands a copied buffer to `work` unless that track already has `maxPendingSeconds`
    /// waiting there; then capture fails visibly instead of queueing without limit.
    private func enqueue(track: String, _ buf: AVAudioPCMBuffer, hostTime: UInt64) {
        guard failure.withLock({ $0 }) == nil, !session.isInterrupted else { return }
        let seconds = buf.format.sampleRate > 0 ? Double(buf.frameLength) / buf.format.sampleRate : 0
        let admitted = pending.withLock { p -> Bool in
            let waiting = p[track, default: 0]
            guard waiting + seconds <= Self.maxPendingSeconds else { return false }
            p[track] = waiting + seconds
            return true
        }
        guard admitted else {
            return failCapture("\(track): storage fell \(Int(Self.maxPendingSeconds)) s behind the recording")
        }
        work.async { [self] in
            ingest(track: track, buf, hostTime: hostTime)
            pending.withLock { $0[track, default: 0] -= seconds }
        }
    }

    private func ingest(track: String, _ buf: AVAudioPCMBuffer, hostTime: UInt64) {
        guard !session.sealed, !session.isInterrupted, !writeFailed else { return }
        if track == Self.probeTrack || track == "system" { feedPermission(probe: track == Self.probeTrack, buf) }
        guard track != Self.probeTrack else { return }
        do {
            guard let conv = track == "mic" ? micConverter : sysConverter else { throw VoiceError.audio("no converter") }
            // Where this buffer's first frame lands on the track (`nextInputSample`), not how
            // much the converter has emitted, which lags by what it holds back; a buffer that
            // emits nothing still anchors its own time.
            let at = conv.nextInputSample
            let out = try conv.convert(buf)
            if track == "mic" {
                if let a = micAnchors.onBuffer(at: at, hostTime: hostTime) { session.addAnchor(track: "mic", sampleIndex: a.sampleIndex, hostTime: hostTime) }
            } else if let a = systemAnchors.onBuffer(at: at, hostTime: hostTime) {
                session.addAnchor(track: "system", sampleIndex: a.sampleIndex, hostTime: hostTime)
            }
            guard !out.isEmpty else { return }
            if track == "mic" {
                pendingMic.append(out, cap: Self.fifoCapSamples)
                levels.micDB = PCM.dbfs(rms: PCM.rms(out))
            } else {
                pendingSys.append(out, cap: Self.fifoCapSamples)
                levels.systemDB = PCM.dbfs(rms: PCM.rms(out))
            }
            try session.append(track: track, samples: PCM.toInt16(out))
            let now = monotonicSeconds()
            if now - lastLevelsAt > 0.05 { lastLevelsAt = now; onEvent(.levels(levels)) }
            runSilenceDetector()
        } catch {
            writeFailed = true
            failCapture("\(track): \(error)")
        }
    }

    /// The permission probe's buffers share the capture queue (and its bound) with the tracks
    /// but are never written: they only feed the detector.
    static let probeTrack = "probe"

    /// Feeds one system-track or probe buffer to the permission detector (work queue). Either
    /// feed can decide the verdict (the probe's can, when the system track reached its window
    /// first), so a change after either is published here, once, and a decided verdict ends
    /// the probe.
    private func feedPermission(probe: Bool, _ buf: AVAudioPCMBuffer) {
        guard let ch = buf.floatChannelData else { return }
        let before = permission.verdict
        let samples = UnsafeBufferPointer(start: ch[0], count: Int(buf.frameLength))
        if probe {
            permission.feedProbe(samples, sampleRate: buf.format.sampleRate)
        } else {
            permission.feedMain(samples, sampleRate: buf.format.sampleRate)
        }
        guard permission.verdict != before else { return }
        onEvent(.permission(permission.verdict))
        lifecycle.async { [weak self] in self?.stopProbeLocked() }
    }

    /// Stops capture for good after a failure, from any queue: the event goes out once, the
    /// inputs stop, and on `work`, after what it already holds, the recording ends `damaged`.
    /// The app calls it for a start that failed (`waitUntilEnded` then waits for that end).
    public func failCapture(_ reason: String) {
        let first = failure.withLock { f -> Bool in
            guard f == nil else { return false }
            f = reason
            return true
        }
        guard first else { return }
        onEvent(.failed(reason))
        lifecycle.async { [self] in teardownLocked() }
        work.async { [self] in _ = try? endLocked(reason: "capture_failed", trimAt: nil) }
    }

    /// Feeds the shared detector aligned frames; a track not captured, or stalled while the
    /// other has 2 s waiting, counts as silence.
    private func runSilenceDetector() {
        let n = silence.config.frameSamples
        let sysOn = sysConverter != nil
        let zeros = [Float](repeating: 0, count: n)
        while true {
            let micReady = pendingMic.count >= n, sysReady = sysOn && pendingSys.count >= n
            let micStalled = !micReady && pendingSys.count >= Self.stallSamples
            let sysStalled = !sysReady && (!sysOn || pendingMic.count >= Self.stallSamples)
            guard (micReady || micStalled) && (sysReady || sysStalled), micReady || sysReady else { break }
            let m = micReady ? pendingMic.pop(n) : zeros
            let s = sysReady ? pendingSys.pop(n) : zeros
            if let e = silence.process(mic: m, system: s) {
                if case .capReached = e { if capSignalled { continue }; capSignalled = true }
                onEvent(.silence(e, secondsUntilStop: silence.secondsUntilStop))
            }
        }
    }

    /// Once a second: the durability point, and the 4-hour cap by the clock and by samples,
    /// which hold even when a stalled track keeps the detector from advancing.
    private func tick() {
        guard !writeFailed, failure.withLock({ $0 }) == nil, !session.isInterrupted else { return }
        do { try session.checkpoint() } catch {
            writeFailed = true
            return failCapture("checkpoint: \(error)")
        }
        guard !capSignalled, let t0 = startedAt else { return }
        let cap = silence.config.maxDuration
        let frames = session.tracks.map { session.frames($0) }.max() ?? 0
        if monotonicSeconds() - t0 >= cap || frames >= Int64(cap * PCM.sampleRate) {
            capSignalled = true
            onEvent(.silence(.capReached(at: cap), secondsUntilStop: nil))
        }
    }

    /// The converter's held-back tail, written to its track (work queue).
    private func drainConverter(_ track: String) {
        guard !writeFailed, let c = track == "mic" ? micConverter : sysConverter else { return }
        do {
            let tail = try c.flush()
            guard !tail.isEmpty else { return }
            try session.append(track: track, samples: PCM.toInt16(tail))
            // The silence detector's clock counts the same samples the recording does.
            if track == "mic" { pendingMic.append(tail, cap: Self.fifoCapSamples) } else { pendingSys.append(tail, cap: Self.fifoCapSamples) }
        } catch {
            writeFailed = true
            failCapture("\(track) flush: \(error)")
        }
    }

    /// A device restart on `track` (work queue, after every buffer of the old device): the
    /// old converter's tail is written, the new clock's start journaled exactly where its
    /// first sample will land, and the new converter takes over, its first buffer anchoring.
    private func switchConverter(_ track: String, to conv: TrackConverter, kind: String) {
        drainConverter(track)
        if !writeFailed {
            do { try session.addDiscontinuity(track: track, kind: kind, detail: "\(conv.inputFormat)", hostTime: HostClock.now) } catch {
                writeFailed = true
                failCapture("\(track): journaling a device change: \(error)")
            }
        }
        install(conv, on: track)
        if track == "mic" { micAnchors.anchorNext() } else { systemAnchors.anchorNext() }
    }

    /// Makes `conv` the track's converter (work queue), its output starting at the track's
    /// sample count now: after the previous converter's tail, if there was one.
    private func install(_ conv: TrackConverter, on track: String) {
        conv.firstOutputSample = session.frames(track)
        if track == "mic" { micConverter = conv } else { sysConverter = conv }
    }

    /// Ends the recording (work queue): the converters' tails written, then sealed; or, once
    /// capture has failed, sealed as far as the disk allows and marked `damaged`, so nothing
    /// presents it as whole. Idempotent.
    private func endLocked(reason: String, trimAt: Double?) throws -> RecordingSession.SealReport {
        drainConverter("mic")
        drainConverter("system")
        return try sealLocked(reason: reason, trimAt: trimAt)
    }

    /// Seals, or after a failure ends the recording damaged. Safe off the work queue (the
    /// session locks itself).
    private func sealLocked(reason: String, trimAt: Double?) throws -> RecordingSession.SealReport {
        if let why = failure.withLock({ $0 }) { return try session.fail(reason: "capture_failed", error: why) }
        return try session.sealAll(reason: reason, trimAt: trimAt)
    }

    /// "Keep recording" on the 14-minute warning.
    public func keepRecording() {
        work.async { [weak self] in
            guard let self, let e = self.silence.keepRecording() else { return }
            self.onEvent(.silence(e, secondsUntilStop: nil))
        }
    }

    // MARK: Stopping

    /// Stops every input (lifecycle queue). AudioDeviceStop returns once the IOProc has
    /// finished, and removing the tap ends mic callbacks, so nothing new is queued after.
    private func teardownLocked() {
        stopped = true
        checkpointTimer?.cancel(); checkpointTimer = nil
        stopProbeLocked()
        if micTapInstalled { engine.inputNode.removeTap(onBus: 0); micTapInstalled = false }
        if engineRunning { engine.stop(); engineRunning = false }
        systemTap?.stop(); systemTap = nil
        routeMonitor = nil
    }

    /// Stops capture, drains the converters so each track's last samples reach disk, and
    /// seals. `trimAt` (seconds) comes from an auto-stop or the cap; nil keeps everything up
    /// to the 4-hour limit.
    public func stop(reason: String, trimAt: Double? = nil) throws -> RecordingSession.SealReport {
        lifecycle.sync { teardownLocked() }
        return try work.sync { try endLocked(reason: reason, trimAt: trimAt) }
    }

    /// The `willSleep` path, local only (no network call): stop the inputs, then, on the
    /// capture queue behind what it already holds, flush the converters' tails and seal with
    /// F_FULLFSYNC. Sealed as whole only when all of that finished within its budget.
    /// Otherwise the recording is interrupted (`RecordingSession.interrupt`, which takes no
    /// lock a stalled write may hold and does no disk work) and this returns at once: the
    /// write in progress finishes, nothing more is written, and the end already queued seals
    /// what is on disk and marks the recording damaged (`sleep_interrupted`). If even that
    /// never runs (the process dies first), the recording is still `recording` at the next
    /// launch, and crash recovery holds it damaged too, never as whole.
    ///
    /// The budgets: this runs inside `NSWorkspace.willSleepNotification` on the main thread.
    /// macOS documents no deadline for that notification; the one it documents for sleep is
    /// IOKit's: a client that does not acknowledge `kIOMessageSystemWillSleep` delays sleep by
    /// at most 30 s, and then the Mac sleeps anyway (Apple QA1340). So 0.2 s to stop the
    /// inputs (removing a tap and stopping a device return within milliseconds) and 2 s to
    /// drain and seal stay far inside that. The queue normally finishes in milliseconds; 2 s
    /// covers a checkpoint's and the seal's F_FULLFSYNCs on a slow or busy disk, and a queue
    /// busy longer than that is stuck, not draining. Every wait here is bounded: this method
    /// returns within about `stopBudget + budget` whatever the disk does.
    ///
    /// Inputs that do not stop in time (the device queue is busy: a start still bringing the
    /// devices up, or a rebuild) cut the recording short, but not what was already captured:
    /// the capture queue still gets its budget to write everything it holds and the
    /// converters' tails, then marks the recording interrupted and ends it damaged; a buffer
    /// arriving after that is dropped. Only if that too runs out of time is it interrupted at
    /// once as above.
    public func sealForSleep(stopBudget: Double = 0.2, budget: Double = 2) throws -> RecordingSession.SealReport {
        let t0 = monotonicSeconds()
        let inputsStopped = DispatchSemaphore(value: 0)
        lifecycle.async { [self] in teardownLocked(); inputsStopped.signal() }
        let cutShort: String? = inputsStopped.wait(timeout: .now() + stopBudget) == .success
            ? nil : "the Mac went to sleep before capture had stopped"
        final class Outcome: @unchecked Sendable { var result: Result<RecordingSession.SealReport, Error>? }
        let outcome = Outcome()
        let ended = DispatchSemaphore(value: 0)
        work.async { [self] in
            outcome.result = Result {
                if let cutShort { // everything captured so far written first, then cut short
                    drainConverter("mic")
                    drainConverter("system")
                    session.interrupt(reason: Self.sleepInterrupted, error: cutShort)
                }
                return try endLocked(reason: "will_sleep", trimAt: nil)
            }
            ended.signal()
        }
        // The semaphore orders the write of `outcome` before this read.
        guard ended.wait(timeout: .now() + budget) == .success, let result = outcome.result else {
            return interruptForSleep(cutShort ?? "the Mac went to sleep before the last audio was written", since: t0)
        }
        var report = try result.get()
        report.interrupted = cutShort
        return report
    }

    /// Cuts the recording short without waiting on the capture queue or the session's lock,
    /// and queues its end there (a second end behind one already queued changes nothing).
    private func interruptForSleep(_ why: String, since t0: Double) -> RecordingSession.SealReport {
        session.interrupt(reason: Self.sleepInterrupted, error: why)
        work.async { [self] in _ = try? endLocked(reason: "will_sleep", trimAt: nil) }
        return RecordingSession.SealReport(seconds: monotonicSeconds() - t0, segmentsSealed: 0, fullFsyncs: 0,
                                           framesPerTrack: [:], interrupted: why)
    }

    /// Blocks until the capture queue has run everything given to it, the end an interrupted
    /// sleep seal queued included. Never call it on a thread with a deadline.
    public func waitUntilEnded() { work.sync {} }

    /// The sealed reason of a recording the Mac's sleep cut short.
    public static let sleepInterrupted = "sleep_interrupted"

    // MARK: Tests

    // Reached only through `@testable import` by the tests, which build in debug: never in a
    // release build.
    #if DEBUG
    /// Converters for the given formats, without touching a device. `probe`: the permission
    /// probe counts as running, so its buffers (`deliverForTesting(track: "probe", …)`) decide.
    func prepareForTesting(micFormat: AVAudioFormat, systemFormat: AVAudioFormat?, probe: Bool = false) throws {
        let mic = try TrackConverter(inputFormat: micFormat)
        let sys = try systemFormat.map { try TrackConverter(inputFormat: $0) }
        work.sync {
            install(mic, on: "mic")
            if let sys { install(sys, on: "system") }
            permission.probeAvailable = probe
        }
    }

    /// Hands a buffer to the capture queue exactly as a device callback does.
    func deliverForTesting(track: String, _ buf: AVAudioPCMBuffer, hostTime: UInt64) {
        guard let copy = PCM.copy(buf) else { return }
        enqueue(track: track, copy, hostTime: hostTime)
    }

    /// A device restart on `track` with a new converter, as a route change runs it once the
    /// old device has stopped.
    func restartForTesting(track: String, format: AVAudioFormat) throws {
        let conv = try TrackConverter(inputFormat: format)
        work.sync { switchConverter(track, to: conv, kind: "test") }
    }

    /// Waits until the capture queue has handled everything given to it so far.
    func drainForTesting() { work.sync {} }

    /// Holds the capture queue, as storage that stops keeping up does; call the result to let
    /// it go on.
    func stallWorkForTesting() -> () -> Void {
        work.suspend()
        return { self.work.resume() }
    }

    /// Holds the device queue, as a start still bringing the devices up does; call the result
    /// to let it go on.
    func stallLifecycleForTesting() -> () -> Void {
        lifecycle.suspend()
        return { self.lifecycle.resume() }
    }
    #endif
}

/// Microphone and system-audio permission state, read without prompting.
public enum CapturePermissions {
    public static var microphone: AVAuthorizationStatus { AVCaptureDevice.authorizationStatus(for: .audio) }

    public static func requestMicrophone() async -> Bool { await AVCaptureDevice.requestAccess(for: .audio) }
}
