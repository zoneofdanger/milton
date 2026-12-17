import Foundation

/// A random-access deterministic signal for tests and the crash-test helper: sample i of a
/// track is a pure function of (track, i), so a recovered file can be checked sample by
/// sample without keeping a copy. Never linked into the app.
public enum TestSignal {
    public static func sample(track: String, index: Int64) -> Int16 {
        var z = UInt64(bitPattern: index) &* 2 &+ (track == "mic" ? 0 : 1) &+ 0x5EED
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        z ^= z >> 31
        return Int16(truncatingIfNeeded: z)
    }

    public static func block(track: String, from: Int64, count: Int) -> [Int16] {
        (0..<count).map { sample(track: track, index: from + Int64($0)) }
    }

    public static func matches(track: String, _ s: [Int16], from: Int64 = 0) -> Bool {
        for (i, v) in s.enumerated() where v != sample(track: track, index: from + Int64(i)) { return false }
        return true
    }
}
