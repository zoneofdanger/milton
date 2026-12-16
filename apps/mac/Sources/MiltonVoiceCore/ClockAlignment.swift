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

extension AnchorTimeline {
    /// The inverse of `hostSeconds(at:)`: the (fractional) sample index heard at host time
    /// `host`, within the last span that started by then, extrapolated with its nearest slope.
    public func sample(atHost host: Double) -> Double {
        guard !spans.isEmpty else { return host * PCM.sampleRate }
        var anchors = spans[0]
        for s in spans where s[0].hostSeconds <= host { anchors = s }
        guard anchors.count > 1 else {
            let a = anchors[0]
            return Double(a.sampleIndex) + (host - a.hostSeconds) * PCM.sampleRate
        }
        var lo = 0, hi = anchors.count - 1
        if host <= anchors[0].hostSeconds {
            hi = 1
        } else if host >= anchors[hi].hostSeconds {
            lo = hi - 1
        } else {
            while hi - lo > 1 {
                let mid = (lo + hi) / 2
                if anchors[mid].hostSeconds <= host { lo = mid } else { hi = mid }
            }
        }
        let a = anchors[lo], b = anchors[hi]
        let dh = b.hostSeconds - a.hostSeconds
        guard dh > 0 else { return Double(a.sampleIndex) + (host - a.hostSeconds) * PCM.sampleRate }
        return Double(a.sampleIndex) + (host - a.hostSeconds) * Double(b.sampleIndex - a.sampleIndex) / dh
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

    /// Anchors the next buffer whatever the interval: a new device means a new clock.
    public mutating func anchorNext() { nextAnchorAt = samples }

    /// Measured clock rate against the host clock, in ppm (positive: the device runs fast).
    public var measuredPPM: Double? {
        guard let f = anchors.first, let l = anchors.last, l.sampleIndex > f.sampleIndex else { return nil }
        let deviceSec = Double(l.sampleIndex - f.sampleIndex) / PCM.sampleRate
        return (deviceSec / (l.hostSeconds - f.hostSeconds) - 1) * 1e6
    }
}

/// The voice API's `time_anchors`: `{track_ms, wall_time}`, at most 2,000 (api.ts), inside a
/// request body the server caps at 65,536 bytes.
public struct TimeAnchor: Codable, Sendable, Equatable {
    public var trackMs: Int
    public var wallTime: String
    public init(trackMs: Int, wallTime: String) { self.trackMs = trackMs; self.wallTime = wallTime }

    public static let maxCount = 2_000

    /// Maps mic-track anchors, sorted by sample, to wall-clock time through the recording's
    /// start pair (host time and wall time read together). Not thinned:
    /// `CreateRecordingRequest.fitted` thins them to fit the body.
    public static func from(anchors: [ClockAnchor], startHostSeconds: Double, startWall: Date) -> [TimeAnchor] {
        anchors.sorted { $0.sampleIndex < $1.sampleIndex }.map { a in
            let wall = startWall.addingTimeInterval(a.hostSeconds - startHostSeconds)
            let ms = Int((Double(a.sampleIndex) / PCM.sampleRate * 1000).rounded())
            return TimeAnchor(trackMs: min(max(ms, 0), Int(RecordingLimits.maxRecordingSeconds * 1000)),
                              wallTime: ISO8601.string(wall))
        }
    }

    /// Indexes (in sample order) thinning must keep: the first, the last, and the anchors on
    /// either side of each route change, where the clock is discontinuous.
    public static func mustKeep(_ anchors: [ClockAnchor], discontinuities: [Int64]) -> Set<Int> {
        let sorted = anchors.sorted { $0.sampleIndex < $1.sampleIndex }
        guard !sorted.isEmpty else { return [] }
        var keep: Set<Int> = [0, sorted.count - 1]
        for cut in discontinuities {
            guard let after = sorted.firstIndex(where: { $0.sampleIndex >= cut }) else { continue }
            keep.insert(after)
            if after > 0 { keep.insert(after - 1) }
        }
        return keep
    }
}

extension CreateRecordingRequest {
    /// Well under the server's 65,536-byte request body limit.
    public static let maxBodyBytes = 56 * 1024

    /// This request with `timeAnchors` thinned evenly (keeping the `keep` indexes) until there
    /// are at most 2,000 and the whole JSON body, as sent, is at most `maxBytes`.
    public func fitted(timeAnchors anchors: [TimeAnchor], keep: Set<Int>, maxBytes: Int = maxBodyBytes) throws -> CreateRecordingRequest {
        var out = self
        guard !anchors.isEmpty else { out.timeAnchors = nil; return out }
        var stride = max(1, Int((Double(anchors.count) / Double(TimeAnchor.maxCount)).rounded(.up)))
        while true {
            let picked = anchors.indices.filter { $0 % stride == 0 || keep.contains($0) || $0 == anchors.count - 1 }
            out.timeAnchors = picked.map { anchors[$0] }
            let bytes = try VoiceAPIClient.encoder.encode(out).count
            let fits = picked.count <= TimeAnchor.maxCount && bytes <= maxBytes
            if fits || picked.count <= max(keep.count, 2) { return out }
            stride += max(1, stride / 4)
        }
    }
}

/// Server limits the app must stay inside (packages/voice types.ts).
public enum RecordingLimits {
    public static let maxRecordingSeconds: Double = 4 * 3600
    /// 4 hours of 16 kHz samples: 230,400,000 per track.
    public static let maxTrackFrames: Int64 = 4 * 3600 * 16_000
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
