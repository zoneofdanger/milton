import Accelerate
import Foundation

/// Noise-floor-relative silence auto-stop shared by both tracks.
///
/// A 20 ms frame is active on a track when its energy is at least `marginDB` (9 dB) above that
/// track's adaptive noise floor and above `absoluteGateDBFS` (-70 dBFS); activity needs
/// `minActiveFrames` (3) within `activityWindow` frames (300 ms), which rejects clicks. Steady
/// noise (fan, HVAC, speakerphone hiss) sits at the floor and never counts, so a high floor
/// still auto-stops. After `timeout - warningLead` (14 min) with neither track active the
/// detector warns; activity or "Keep recording" cancels the warning; at `timeout` (15 min) it
/// stops and returns one tail-trim time for both tracks (last activity + `tailPad`, 2 s).
/// `maxDuration` (4 h) is the hard cap the server also enforces.
public struct SilenceDetector: Sendable {
    public struct Config: Sendable {
        public var frameSamples = 320 // 20 ms at 16 kHz
        public var timeout: Double = 15 * 60
        public var warningLead: Double = 60
        public var marginDB: Double = 9
        public var absoluteGateDBFS: Double = -70
        public var floorRiseDBPerSecond: Double = 0.5
        public var floorFallAlpha: Double = 0.2
        public var minActiveFrames = 3
        public var activityWindow = 15 // 300 ms
        public var tailPad: Double = 2
        public var maxDuration: Double = RecordingLimits.maxRecordingSeconds
        public init() {}
    }

    public enum Event: Equatable, Sendable {
        case warningStarted(at: Double)
        case warningCancelled(at: Double)
        case autoStop(at: Double, trimAt: Double)
        case capReached(at: Double)
    }

    public enum State: Equatable, Sendable { case recording, warning, stopped }

    public let config: Config
    public private(set) var state: State = .recording
    public private(set) var frameIndex = 0
    public private(set) var lastActivity: Double = 0
    public private(set) var floors: [Double?] = [nil, nil]
    /// The last `activityWindow` loud/quiet flags per track, as a ring.
    private var ring: [[Bool]]
    private var ringPos = [0, 0]
    private var recentActive = [0, 0]

    public init(config: Config = Config()) {
        self.config = config
        ring = [[Bool](repeating: false, count: config.activityWindow), [Bool](repeating: false, count: config.activityWindow)]
    }

    public var now: Double { Double(frameIndex * config.frameSamples) / PCM.sampleRate }

    /// Seconds until auto-stop while warning (for the pill's countdown bar).
    public var secondsUntilStop: Double? {
        state == .warning ? max(0, config.timeout - (now - lastActivity)) : nil
    }

    static func frameDB(_ f: UnsafeBufferPointer<Float>) -> Double {
        guard let base = f.baseAddress, !f.isEmpty else { return -120 }
        var ms: Float = 0
        vDSP_measqv(base, 1, &ms, vDSP_Length(f.count))
        return ms <= 0 ? -120 : max(-120, 10 * log10(Double(ms)))
    }

    private mutating func trackActive(_ t: Int, _ db: Double) -> Bool {
        let frameSec = Double(config.frameSamples) / PCM.sampleRate
        let floor = floors[t] ?? db
        let loud = db >= floor + config.marginDB && db >= config.absoluteGateDBFS
        // The floor falls quickly toward quieter frames and rises slowly, so speech cannot
        // drag it up fast.
        floors[t] = db < floor ? floor + config.floorFallAlpha * (db - floor)
            : min(db, floor + config.floorRiseDBPerSecond * frameSec)
        let p = ringPos[t]
        if ring[t][p] { recentActive[t] -= 1 }
        ring[t][p] = loud
        if loud { recentActive[t] += 1 }
        ringPos[t] = (p + 1) % config.activityWindow
        return recentActive[t] >= config.minActiveFrames
    }

    /// Feeds one aligned 20 ms frame from each track; returns an event when the state changes.
    public mutating func process(mic: UnsafeBufferPointer<Float>, system: UnsafeBufferPointer<Float>) -> Event? {
        guard state != .stopped else { return nil }
        let a0 = trackActive(0, Self.frameDB(mic))
        let a1 = trackActive(1, Self.frameDB(system))
        frameIndex += 1
        let t = now
        if a0 || a1 { lastActivity = t }
        if t >= config.maxDuration { state = .stopped; return .capReached(at: t) }
        let silent = t - lastActivity
        switch state {
        case .recording where silent >= config.timeout - config.warningLead:
            state = .warning
            return .warningStarted(at: t)
        case .warning where silent < config.timeout - config.warningLead:
            state = .recording
            return .warningCancelled(at: t)
        case .warning where silent >= config.timeout:
            state = .stopped
            return .autoStop(at: t, trimAt: min(t, lastActivity + config.tailPad))
        default:
            return nil
        }
    }

    public mutating func process(mic: [Float], system: [Float]) -> Event? {
        mic.withUnsafeBufferPointer { m in system.withUnsafeBufferPointer { s in process(mic: m, system: s) } }
    }

    /// "Keep recording" on the warning: counts as activity now, so the recording runs another
    /// full timeout and a later auto-stop keeps audio up to this point.
    public mutating func keepRecording() -> Event? {
        guard state == .warning else { return nil }
        lastActivity = now
        state = .recording
        return .warningCancelled(at: now)
    }
}
