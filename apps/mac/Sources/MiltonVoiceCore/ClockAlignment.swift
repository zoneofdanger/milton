import Darwin
import Foundation
import os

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

/// Emits an anchor every `interval` seconds of a track's samples, stamped with the input
/// buffer's `mHostTime`. It keeps no count of its own: the caller passes the track sample
/// where the buffer's first input frame lands (`TrackConverter.nextInputSample`, counted from
/// where that converter took the track over, so a previous converter's tail moves it exactly
/// as it moves the recording).
public struct ClockAnchorTracker: Sendable {
    public var interval: Double
    private var nextAnchorAt: Int64 = 0
    public init(interval: Double = 10) { self.interval = interval }

    /// Call for each input buffer whose first frame lands on the track's sample `sampleIndex`
    /// and was captured at `hostTime`. Returns an anchor when one is due.
    public mutating func onBuffer(at sampleIndex: Int64, hostTime: UInt64) -> ClockAnchor? {
        guard sampleIndex >= nextAnchorAt else { return nil }
        nextAnchorAt = sampleIndex + Int64(interval * PCM.sampleRate)
        return ClockAnchor(sampleIndex: sampleIndex, hostSeconds: HostClock.seconds(hostTime))
    }

    /// Anchors the next buffer whatever the interval: a new device means a new clock.
    public mutating func anchorNext() { nextAnchorAt = 0 }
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

/// ISO 8601 times as the voice API writes them, with or without fractional seconds. The two
/// formatters are made once and shared: making one per call was most of the cost of drawing
/// the library list, which reads a date per row on every render. A formatter is not
/// `Sendable`, so each is used only under its lock.
public enum ISO8601 {
    private static let fractional = OSAllocatedUnfairLock(uncheckedState: formatter([.withInternetDateTime, .withFractionalSeconds]))
    private static let whole = OSAllocatedUnfairLock(uncheckedState: formatter([.withInternetDateTime]))

    private static func formatter(_ options: ISO8601DateFormatter.Options) -> ISO8601DateFormatter {
        let f = ISO8601DateFormatter()
        f.formatOptions = options
        return f
    }

    public static func string(_ d: Date) -> String {
        fractional.withLockUnchecked { $0.string(from: d) }
    }
    public static func date(_ s: String) -> Date? {
        fractional.withLockUnchecked { $0.date(from: s) } ?? whole.withLockUnchecked { $0.date(from: s) }
    }
}
