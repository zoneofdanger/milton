@preconcurrency import AVFoundation
import CryptoKit
import Foundation

/// 16 kHz mono 16-bit FLAC through Core Audio's built-in encoder (`kAudioFormatFLAC`); no
/// bundled encoder. The voice API refuses anything else at finalize (422 `invalid_flac`).
public enum FLACCodec {
    public static let int16Format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: PCM.sampleRate, channels: 1, interleaved: true)!

    /// Core Audio's FLAC encoder writes no audio frame for a stream shorter than one block:
    /// 4,607 samples give a 42-byte file (the signature and STREAMINFO only) that no decoder
    /// opens, and 4,608 or more encode and decode whole (measured on macOS 27.2). Packaging
    /// pads a shorter track with silence to this length.
    public static let blockFrames: Int64 = 4_608

    /// Streaming encoder: feed samples in any number of pieces, then `finish()`.
    public final class Encoder {
        private var file: AVAudioFile?
        public private(set) var samplesWritten: Int64 = 0

        /// Writes a new file at `url`. It never deletes anything first: the caller names a path
        /// of its own (packaging encodes beside the FLAC it may replace, never over it).
        public init(url: URL) throws {
            let settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatFLAC,
                AVSampleRateKey: PCM.sampleRate,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitDepthHintKey: 16,
            ]
            file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatInt16, interleaved: true)
        }

        public func write(_ samples: [Int16]) throws {
            guard let file else { throw VoiceError.audio("encoder finished") }
            var i = 0
            while i < samples.count {
                let n = min(65_536, samples.count - i)
                let buf = AVAudioPCMBuffer(pcmFormat: FLACCodec.int16Format, frameCapacity: AVAudioFrameCount(n))!
                buf.frameLength = AVAudioFrameCount(n)
                samples.withUnsafeBufferPointer { src in
                    buf.int16ChannelData![0].update(from: src.baseAddress! + i, count: n)
                }
                try file.write(from: buf)
                i += n
            }
            samplesWritten += Int64(samples.count)
        }

        /// Writes STREAMINFO (sample count, MD5) and closes the file.
        public func finish() {
            if #available(macOS 15.0, *) { file?.close() }
            file = nil // AVAudioFile finalizes the FLAC on release.
        }

        deinit { finish() }
    }

    /// Streams decoded samples in pieces of at most `chunkFrames`.
    public static func forEachDecodedChunk(_ url: URL, chunkFrames: AVAudioFrameCount = 65_536,
                                           _ body: ([Int16]) throws -> Void) throws {
        let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatInt16, interleaved: true)
        guard file.fileFormat.sampleRate == PCM.sampleRate, file.fileFormat.channelCount == 1 else {
            throw VoiceError.audio("unexpected FLAC format \(file.fileFormat)")
        }
        let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: chunkFrames)!
        while file.framePosition < file.length {
            try file.read(into: buf, frameCount: chunkFrames)
            if buf.frameLength == 0 { break }
            try body(Array(UnsafeBufferPointer(start: buf.int16ChannelData![0], count: Int(buf.frameLength))))
        }
    }

    /// SHA-256 of the decoded PCM (little-endian bytes): compared with the source's to prove
    /// an encode lossless without holding either in memory.
    public static func decodedPCMDigest(_ url: URL, cancel: Cancellation) throws -> (sha256: String, samples: Int64) {
        var sha = SHA256()
        var n: Int64 = 0
        try forEachDecodedChunk(url) { s in
            try cancel.check()
            sha.update(data: PCM.littleEndianBytes(s[...]))
            n += Int64(s.count)
        }
        return (FileDigest.hex(sha.finalize()), n)
    }

    /// The FLAC signature and STREAMINFO block: what the voice API's finalize checks.
    public struct StreamInfo: Equatable, Sendable {
        public var sampleRate: Int
        public var channels: Int
        public var bitsPerSample: Int
        public var totalSamples: Int64
        public init(sampleRate: Int, channels: Int, bitsPerSample: Int, totalSamples: Int64) {
            self.sampleRate = sampleRate; self.channels = channels
            self.bitsPerSample = bitsPerSample; self.totalSamples = totalSamples
        }
        /// What the Mac app records and the server accepts.
        public var isVoiceFormat: Bool { sampleRate == 16_000 && channels == 1 && bitsPerSample == 16 && totalSamples > 0 }
    }

    public static func parseStreamInfo(_ d: Data) -> StreamInfo? {
        let b = [UInt8](d.prefix(42))
        guard b.count >= 42, b[0..<4] == [0x66, 0x4C, 0x61, 0x43] /* fLaC */ else { return nil }
        guard b[4] & 0x7F == 0 else { return nil } // first metadata block must be STREAMINFO
        let si = Array(b[8..<42])
        let sr = (Int(si[10]) << 12) | (Int(si[11]) << 4) | (Int(si[12]) >> 4)
        let ch = ((Int(si[12]) >> 1) & 0x07) + 1
        let bps = (((Int(si[12]) & 1) << 4) | (Int(si[13]) >> 4)) + 1
        var total = Int64(si[13] & 0x0F)
        for k in 14..<18 { total = (total << 8) | Int64(si[k]) }
        return StreamInfo(sampleRate: sr, channels: ch, bitsPerSample: bps, totalSamples: total)
    }

    public static func parseStreamInfo(_ url: URL) throws -> StreamInfo? {
        let fh = try FileHandle(forReadingFrom: url)
        defer { try? fh.close() }
        return parseStreamInfo(try fh.read(upToCount: 42) ?? Data())
    }
}
