import Darwin
import Foundation

/// The host clock (`mach_absolute_time`), which every capture buffer's `mHostTime` is on.
public enum HostClock {
    private static let timebase: mach_timebase_info_data_t = {
        var t = mach_timebase_info_data_t()
        mach_timebase_info(&t)
        return t
    }()
    public static func seconds(_ hostTime: UInt64) -> Double {
        Double(hostTime) * Double(timebase.numer) / Double(timebase.denom) / 1e9
    }
    public static func ticks(seconds: Double) -> UInt64 {
        UInt64(seconds * 1e9 * Double(timebase.denom) / Double(timebase.numer))
    }
    public static var now: UInt64 { mach_absolute_time() }
}

/// A (sample index, host time) pair, recorded every 10 s per track from the buffer's `mHostTime`.
public struct ClockAnchor: Sendable, Equatable {
    public var sampleIndex: Int64
    public var hostSeconds: Double
    public init(sampleIndex: Int64, hostSeconds: Double) {
        self.sampleIndex = sampleIndex
        self.hostSeconds = hostSeconds
    }
}

/// Maps a track's sample index to host time by piecewise-linear interpolation between anchors,
/// extrapolating with the nearest segment's slope. Two tracks are aligned by mapping both to
/// host time. A route change (a new device, so a new clock) is a discontinuity: no segment
/// interpolates across it, so drift measured on one device never bends the other's samples.
public struct AnchorTimeline: Sendable {
    public private(set) var spans: [[ClockAnchor]]
    public let discontinuities: [Int64]

    public init(_ anchors: [ClockAnchor], discontinuities: [Int64] = []) {
        let sorted = anchors.sorted { $0.sampleIndex < $1.sampleIndex }
        let cuts = discontinuities.sorted()
        self.discontinuities = cuts
        var spans: [[ClockAnchor]] = [[]]
        var next = 0
        for a in sorted {
            while next < cuts.count, a.sampleIndex >= cuts[next] {
                if !(spans.last?.isEmpty ?? true) { spans.append([]) }
                next += 1
            }
            spans[spans.count - 1].append(a)
        }
        self.spans = spans.filter { !$0.isEmpty }
    }

    public var anchors: [ClockAnchor] { spans.flatMap { $0 } }

    private func span(for sample: Double) -> [ClockAnchor] {
        guard !spans.isEmpty else { return [] }
        // The last span starting at or before the sample, else the first.
        var chosen = spans[0]
        for s in spans where Double(s[0].sampleIndex) <= sample { chosen = s }
        return chosen
    }

    public func hostSeconds(at sample: Double) -> Double {
        let anchors = span(for: sample)
        guard anchors.count > 1 else {
            let a = anchors.first ?? ClockAnchor(sampleIndex: 0, hostSeconds: 0)
            return a.hostSeconds + (sample - Double(a.sampleIndex)) / PCM.sampleRate
        }
        var lo = 0, hi = anchors.count - 1
        if sample <= Double(anchors[0].sampleIndex) {
            hi = 1
        } else if sample >= Double(anchors[hi].sampleIndex) {
            lo = hi - 1
        } else {
            while hi - lo > 1 {
                let mid = (lo + hi) / 2
                if Double(anchors[mid].sampleIndex) <= sample { lo = mid } else { hi = mid }
            }
        }
        let a = anchors[lo], b = anchors[hi]
        let slope = (b.hostSeconds - a.hostSeconds) / Double(b.sampleIndex - a.sampleIndex)
        return a.hostSeconds + (sample - Double(a.sampleIndex)) * slope
    }
}

/// Emits an anchor every `interval` seconds of output samples, stamped with the input
/// buffer's `mHostTime`.
public struct ClockAnchorTracker: Sendable {
    public var interval: Double
    public private(set) var samples: Int64 = 0
    private var nextAnchorAt: Int64 = 0
    public private(set) var anchors: [ClockAnchor] = []
    public init(interval: Double = 10) { self.interval = interval }

    /// Call before appending a converted buffer of `count` 16 kHz samples whose first input
    /// frame was captured at `hostTime`. Returns an anchor when one is due.
    public mutating func onBuffer(hostTime: UInt64, count: Int) -> ClockAnchor? {
        defer { samples += Int64(count) }
        guard samples >= nextAnchorAt else { return nil }
        nextAnchorAt = samples + Int64(interval * PCM.sampleRate)
        let a = ClockAnchor(sampleIndex: samples, hostSeconds: HostClock.seconds(hostTime))
        anchors.append(a)
        return a
    }

    /// Measured clock rate against the host clock, in ppm (positive: the device runs fast).
    public var measuredPPM: Double? {
        guard let f = anchors.first, let l = anchors.last, l.sampleIndex > f.sampleIndex else { return nil }
        let deviceSec = Double(l.sampleIndex - f.sampleIndex) / PCM.sampleRate
        return (deviceSec / (l.hostSeconds - f.hostSeconds) - 1) * 1e6
    }
}

/// The voice API's `time_anchors`: `{track_ms, wall_time}`, at most 2,000 (api.ts).
public struct TimeAnchor: Codable, Sendable, Equatable {
    public var trackMs: Int
    public var wallTime: String
    public init(trackMs: Int, wallTime: String) { self.trackMs = trackMs; self.wallTime = wallTime }

    public static let maxCount = 2_000

    /// Maps mic-track anchors to wall-clock time through the recording's start pair
    /// (host time and wall time read together), thinned evenly to at most `maxCount`.
    public static func from(anchors: [ClockAnchor], startHostSeconds: Double, startWall: Date) -> [TimeAnchor] {
        var picked = anchors.sorted { $0.sampleIndex < $1.sampleIndex }
        if picked.count > maxCount {
            let step = Double(picked.count - 1) / Double(maxCount - 1)
            picked = (0..<maxCount).map { picked[Int((Double($0) * step).rounded())] }
        }
        return picked.map { a in
            let wall = startWall.addingTimeInterval(a.hostSeconds - startHostSeconds)
            let ms = Int((Double(a.sampleIndex) / PCM.sampleRate * 1000).rounded())
            return TimeAnchor(trackMs: min(max(ms, 0), Int(RecordingLimits.maxRecordingSeconds * 1000)),
                              wallTime: ISO8601.string(wall))
        }
    }
}

/// Server limits the app must stay inside (packages/voice types.ts).
public enum RecordingLimits {
    public static let maxRecordingSeconds: Double = 4 * 3600
    /// 1.05 times 4 hours of 16 kHz 16-bit PCM.
    public static let maxTrackBytes: Int64 = Int64((4.0 * 3600 * 16_000 * 2 * 1.05).rounded(.up))
    public static let minTrackBytes: Int64 = 44
}

public enum ISO8601 {
    public static func string(_ d: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: d)
    }
    public static func date(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}
