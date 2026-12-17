import Accelerate
@preconcurrency import AVFoundation
import CryptoKit
import Foundation

/// Errors raised by the core. Messages never carry tokens or transcript text.
public enum VoiceError: Error, CustomStringConvertible, Equatable {
    case audio(String), io(String), sqlite(String), http(String), verification(String), auth(String), accountChanged
    /// The voice API refused the signed-in credential (revoked, or not a voice credential),
    /// and the app signed it out: the plain reason, for the person.
    case signedOut(String)
    /// The journal at this path has a schema another build wrote: it was left untouched.
    case journalFromAnotherBuild(String)
    /// This recording was no longer in a state the change expected (Discard, Delete or
    /// another step moved it meanwhile), so nothing was changed.
    case stateChanged(String)
    /// This process is still writing or sealing the recording (a stalled write after an
    /// interrupted sleep seal, or a stop still sealing): nothing may recover, encode or
    /// upload it until its writer has finished.
    case stillBeingSaved(String)
    /// The transcripts folder is on a volume that cannot swap files atomically or rename
    /// without replacing (`TranscriptSyncEngine.checkFolder`): sync writes nothing there.
    case transcriptsFolderUnsupported
    /// A close no one asked for (not `SealedReason.personAsked`) was refused: the recording's
    /// folder may still hold audio (the file named), so it is held damaged, files untouched.
    case keptHoldingAudio(String)
    public var description: String {
        switch self {
        case .audio(let s): "audio: \(s)"
        case .io(let s): "io: \(s)"
        case .sqlite(let s): "sqlite: \(s)"
        case .http(let s): "http: \(s)"
        case .verification(let s): "verification: \(s)"
        case .auth(let s): "auth: \(s)"
        case .accountChanged: "the Milton account signed in changed, so nothing was sent for it"
        case .signedOut(let s): s
        case .stateChanged(let id): "recording \(id) changed meanwhile"
        case .stillBeingSaved: "this recording is still being saved on this Mac; try again in a moment"
        case .transcriptsFolderUnsupported:
            "Milton Voice cannot keep transcripts in this folder. Choose a folder on this Mac's disk."
        case .keptHoldingAudio(let file):
            "Milton Voice was about to remove it as holding no audio, but \(file) may hold audio, so every file is kept as found"
        case .journalFromAnotherBuild(let path):
            "The recording journal at \(path) was written by a different build of Milton Voice. It was left exactly as it is; "
                + "move its folder aside to start a new one."
        }
    }

    /// No usable sign-in: none, expired, or refused by the voice API. Nothing was sent that
    /// changed anything, and a later sign-in to the same account carries on.
    public var isSignIn: Bool {
        switch self {
        case .auth, .signedOut: true
        default: false
        }
    }
}

/// 16 kHz mono 16-bit PCM: the format every track is kept and uploaded in (as FLAC).
public enum PCM {
    /// A copy of a device buffer's samples, made inside the callback that lends it; nil
    /// when it cannot be copied whole (no memory, or a buffer without its samples), for the
    /// caller to fail capture rather than record a gap or silence in its place.
    public static func copy(_ buf: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let out = AVAudioPCMBuffer(pcmFormat: buf.format, frameCapacity: max(buf.frameLength, 1)) else { return nil }
        out.frameLength = buf.frameLength
        let src = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buf.audioBufferList))
        let dst = UnsafeMutableAudioBufferListPointer(out.mutableAudioBufferList)
        guard src.count == dst.count else { return nil }
        // Each destination buffer holds exactly `frameLength` frames; a source holding fewer
        // bytes than that would leave the rest as silence.
        for (i, b) in src.enumerated() {
            guard let from = b.mData, let to = dst[i].mData, b.mDataByteSize >= dst[i].mDataByteSize else { return nil }
            memcpy(to, from, Int(dst[i].mDataByteSize))
        }
        return out
    }

    public static let sampleRate: Double = 16_000
    public static let bytesPerSample = 2

    public static func rms(_ x: UnsafeBufferPointer<Float>) -> Double {
        guard let base = x.baseAddress, !x.isEmpty else { return 0 }
        var ms: Float = 0
        vDSP_measqv(base, 1, &ms, vDSP_Length(x.count))
        return sqrt(Double(ms))
    }

    public static func rms(_ x: [Float]) -> Double { x.withUnsafeBufferPointer { rms($0) } }

    public static func peak(_ x: [Float]) -> Float {
        guard !x.isEmpty else { return 0 }
        var m: Float = 0
        x.withUnsafeBufferPointer { vDSP_maxmgv($0.baseAddress!, 1, &m, vDSP_Length(x.count)) }
        return m
    }

    public static func dbfs(rms: Double) -> Double { 20 * log10(max(rms, 1e-10)) }

    public static func toInt16(_ x: [Float]) -> [Int16] {
        x.map { Int16(max(-32768, min(32767, ($0 * 32767).rounded()))) }
    }

    public static func fromInt16(_ x: [Int16]) -> [Float] { x.map { Float($0) / 32767 } }

    /// Little-endian bytes of 16-bit samples, as CAF segments and FLAC input hold them.
    /// (A plain copy on this little-endian Mac: a 4-hour track streams through here.)
    public static func littleEndianBytes(_ samples: ArraySlice<Int16>) -> Data {
        #if _endian(little)
        return samples.withUnsafeBufferPointer { Data(buffer: $0) }
        #else
        var d = Data(count: samples.count * 2)
        d.withUnsafeMutableBytes { raw in
            let out = raw.bindMemory(to: UInt16.self)
            for (i, s) in samples.enumerated() { out[i] = UInt16(bitPattern: s).littleEndian }
        }
        return d
        #endif
    }

    public static func samples(fromLittleEndian d: Data) -> [Int16] {
        let n = d.count / 2
        guard n > 0 else { return [] }
        #if _endian(little)
        return [Int16](unsafeUninitializedCapacity: n) { out, count in
            d.withUnsafeBytes { raw in _ = memcpy(out.baseAddress!, raw.baseAddress!, n * 2) }
            count = n
        }
        #else
        return d.withUnsafeBytes { raw in
            let b = raw.bindMemory(to: UInt8.self)
            return (0..<n).map { i in Int16(bitPattern: UInt16(b[2 * i]) | (UInt16(b[2 * i + 1]) << 8)) }
        }
        #endif
    }
}

/// Native capture format -> AVAudioConverter -> 16 kHz mono Float32, streaming. The live
/// engine and the tests share it, so the conversion that ships is the one that is tested.
public final class TrackConverter: @unchecked Sendable {
    public let inputFormat: AVAudioFormat
    public let outputFormat: AVAudioFormat
    private let converter: AVAudioConverter
    /// Input frames given to `convert` so far.
    public private(set) var inputFrames: Int64 = 0
    /// The track sample this converter's first output lands on, set by its owner when it
    /// takes the track over (after the previous converter's tail).
    public var firstOutputSample: Int64 = 0

    /// The track sample where the next input buffer's first frame lands, whatever the
    /// converter has emitted so far. Its sample-rate converter is primed with no latency
    /// (output sample 0 is input frame 0; measured: an impulse at input frame i comes out at
    /// exactly i × 16 kHz / input rate) and only holds back the frames it still needs to look
    /// ahead at (about 11 samples at 48 kHz, 12 at 44.1 kHz), so input frame i is output sample
    /// i × 16 kHz / input rate from where it started. Counting output instead would place
    /// each buffer that much late, by an amount that differs between the two tracks' rates.
    public var nextInputSample: Int64 {
        firstOutputSample + Int64((Double(inputFrames) * outputFormat.sampleRate / inputFormat.sampleRate).rounded())
    }

    public init(inputFormat: AVAudioFormat) throws {
        self.inputFormat = inputFormat
        outputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: PCM.sampleRate, channels: 1, interleaved: false)!
        guard let c = AVAudioConverter(from: inputFormat, to: outputFormat) else {
            throw VoiceError.audio("AVAudioConverter cannot convert \(inputFormat) to 16 kHz mono")
        }
        c.downmix = true
        c.sampleRateConverterQuality = AVAudioQuality.high.rawValue
        converter = c
    }

    /// Converts one buffer, keeping the converter's state between calls.
    public func convert(_ buffer: AVAudioPCMBuffer) throws -> [Float] {
        let ratio = outputFormat.sampleRate / inputFormat.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        // No buffer to convert into: this input's samples cannot be kept, so capture fails
        // (and the recording is held damaged) rather than record a gap unmarked.
        guard let out = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else {
            throw VoiceError.audio("no memory for a conversion buffer")
        }
        final class Feed: @unchecked Sendable { var given = false }
        let feed = Feed()
        var err: NSError?
        let status = converter.convert(to: out, error: &err) { _, inputStatus in
            if feed.given { inputStatus.pointee = .noDataNow; return nil }
            feed.given = true
            inputStatus.pointee = .haveData
            return buffer
        }
        if status == .error { throw VoiceError.audio("convert failed: \(err?.localizedDescription ?? "?")") }
        inputFrames += Int64(buffer.frameLength)
        return Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
    }

    /// End of stream: drains the samples the sample-rate converter still holds (its filter's
    /// look-ahead, measured at about 11 samples, 0.7 ms, at 48 to 16 kHz). Without it every
    /// track loses its tail at stop.
    public func flush() throws -> [Float] {
        var all: [Float] = []
        while true {
            // As in `convert`: a tail that cannot be drained fails, never ends the track short.
            guard let out = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: 4096) else {
                throw VoiceError.audio("no memory for a conversion buffer")
            }
            var err: NSError?
            let status = converter.convert(to: out, error: &err) { _, inputStatus in
                inputStatus.pointee = .endOfStream
                return nil
            }
            if status == .error { throw VoiceError.audio("flush failed: \(err?.localizedDescription ?? "?")") }
            all += Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
            if status == .endOfStream || out.frameLength == 0 { break }
        }
        return all
    }
}

/// CRC32C (Castagnoli), slicing-by-8. Cloud Storage reports it as base64 of the big-endian
/// 4 bytes, which is what `x-goog-hash: crc32c=` and the voice API's `crc32c` carry.
public struct CRC32C: Sendable {
    private static let tables: [[UInt32]] = {
        var t = [[UInt32]](repeating: [UInt32](repeating: 0, count: 256), count: 8)
        for i in 0..<256 {
            var c = UInt32(i)
            for _ in 0..<8 { c = (c & 1) != 0 ? (c >> 1) ^ 0x82F6_3B78 : c >> 1 }
            t[0][i] = c
        }
        for i in 0..<256 { for k in 1..<8 { t[k][i] = (t[k - 1][i] >> 8) ^ t[0][Int(t[k - 1][i] & 0xFF)] } }
        return t.map { $0 }
    }()
    private static let flat: [UInt32] = tables.flatMap { $0 }

    public private(set) var value: UInt32 = 0
    private var crc: UInt32 = 0xFFFF_FFFF
    public init() {}

    public mutating func update(_ data: Data) {
        data.withUnsafeBytes { update(UnsafeRawBufferPointer($0)) }
    }

    public mutating func update(_ raw: UnsafeRawBufferPointer) {
        var c = crc
        let n = raw.count
        Self.flat.withUnsafeBufferPointer { t in
            var i = 0
            while i + 8 <= n {
                let lo = UInt32(raw[i]) | UInt32(raw[i + 1]) << 8 | UInt32(raw[i + 2]) << 16 | UInt32(raw[i + 3]) << 24
                let x = c ^ lo
                c = t[7 * 256 + Int(x & 0xFF)] ^ t[6 * 256 + Int((x >> 8) & 0xFF)]
                    ^ t[5 * 256 + Int((x >> 16) & 0xFF)] ^ t[4 * 256 + Int(x >> 24)]
                    ^ t[3 * 256 + Int(raw[i + 4])] ^ t[2 * 256 + Int(raw[i + 5])]
                    ^ t[1 * 256 + Int(raw[i + 6])] ^ t[Int(raw[i + 7])]
                i += 8
            }
            while i < n { c = (c >> 8) ^ t[Int((c ^ UInt32(raw[i])) & 0xFF)]; i += 1 }
        }
        crc = c
        value = ~c
    }

    public static func checksum(_ data: Data) -> UInt32 { var c = CRC32C(); c.update(data); return c.value }
    public static func base64(_ v: UInt32) -> String { withUnsafeBytes(of: v.bigEndian) { Data($0) }.base64EncodedString() }
}

/// SHA-256 and CRC32C of files, read in 1 MiB pieces so a 4-hour track never sits in memory.
public enum FileDigest {
    public static func hex(_ d: some Sequence<UInt8>) -> String { d.map { String(format: "%02x", $0) }.joined() }
    public static func sha256Hex(_ d: Data) -> String { hex(SHA256.hash(data: d)) }

    /// Long file work: `cancel` (from `FileWork.run`) is required and checked between 1 MiB
    /// pieces, so a FLAC or a recording's segments are never hashed past a Discard.
    public static func sha256Hex(_ url: URL, cancel: Cancellation) throws -> String { try digests(url, cancel: cancel, crc32c: false).sha256 }

    /// The SHA-256 and size without the CRC32C, for checks that compare only those.
    /// `cancel` is checked between 1 MiB pieces.
    public static func sha256AndSize(_ url: URL, cancel: Cancellation) throws -> (sha256: String, bytes: Int64) {
        let d = try digests(url, cancel: cancel, crc32c: false)
        return (d.sha256, d.bytes)
    }

    /// With the CRC32C storage checks an upload by. `cancel` is checked between 1 MiB pieces.
    public static func fileDigests(_ url: URL, cancel: Cancellation) throws -> (sha256: String, crc32c: String, bytes: Int64) {
        try digests(url, cancel: cancel, crc32c: true)
    }

    /// One small file, hashed where it is with no way to stop: a single segment as it is
    /// sealed on the capture queue (30 s of 16 kHz 16-bit audio, about 1 MB) or one transcript
    /// on the sync engine's queue. Anything longer, or a run over many files, is long file work
    /// and takes a token (`sha256Hex(_:cancel:)`).
    public static func sha256Hex(smallFile url: URL) throws -> String { try digests(url, cancel: nil, crc32c: false).sha256 }

    /// The CRC32C (a software loop over every byte) only when asked: only a FLAC's record for
    /// storage needs it (`fileDigests`); segments and other checks do without, and get "".
    private static func digests(_ url: URL, cancel: Cancellation?, crc32c: Bool) throws -> (sha256: String, crc32c: String, bytes: Int64) {
        let fh = try FileHandle(forReadingFrom: url)
        defer { try? fh.close() }
        var sha = SHA256()
        var crc = crc32c ? CRC32C() : nil
        var bytes: Int64 = 0
        while let chunk = try fh.read(upToCount: 1 << 20), !chunk.isEmpty {
            try cancel?.check()
            sha.update(data: chunk)
            crc?.update(chunk)
            bytes += Int64(chunk.count)
        }
        return (hex(sha.finalize()), crc.map { CRC32C.base64($0.value) } ?? "", bytes)
    }
}

public func monotonicSeconds() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }
