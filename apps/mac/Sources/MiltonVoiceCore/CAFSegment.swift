import Darwin
import Foundation

/// Rolling `.caf` segment writer for 16 kHz mono Int16 little-endian LPCM.
///
/// Written by hand (not ExtAudioFile) so the on-disk layout is known exactly: the data chunk
/// is created with size -1 ("extends to end of file", legal for the last chunk per the CAF
/// spec), so a file cut off by SIGKILL or power loss is still a valid CAF up to its last whole
/// frame. `seal()` patches the real size and F_FULLFSYNCs.
public final class CAFSegmentWriter {
    public static let headerBytes: Int64 = 68
    public static let dataSizeOffset: off_t = 56
    public static let bytesPerFrame = 2

    public let url: URL
    private var fd: Int32
    public private(set) var framesWritten: Int64 = 0
    public private(set) var sealed = false
    #if DEBUG
    /// Crash tests only, never in a release build: splits each append into write() calls of
    /// this many bytes (an odd number, so a SIGKILL can leave a torn trailing frame). 0 means
    /// one write per append.
    public var writeGranularity = 0
    /// Crash tests only: a pause between granular writes so a SIGKILL can land mid-frame.
    public var interWriteDelayMicros: UInt32 = 0
    #endif
    public private(set) var fullFsyncCount = 0

    public init(url: URL) throws {
        self.url = url
        // A new file only: a segment's path is never in use, and a writer never truncates a
        // file that may hold audio.
        fd = open(url.path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw VoiceError.io("open \(url.lastPathComponent): \(String(cString: strerror(errno)))") }
        try writeAll(Data(Self.header(dataChunkSize: -1)))
    }

    public static func header(dataChunkSize: Int64) -> [UInt8] {
        var h = [UInt8]()
        func u16(_ v: UInt16) { h += [UInt8(v >> 8), UInt8(v & 0xFF)] }
        func u32(_ v: UInt32) { for s in stride(from: 24, through: 0, by: -8) { h.append(UInt8((v >> UInt32(s)) & 0xFF)) } }
        func u64(_ v: UInt64) { for s in stride(from: 56, through: 0, by: -8) { h.append(UInt8((v >> UInt64(s)) & 0xFF)) } }
        func fourcc(_ s: String) { h += Array(s.utf8) }
        fourcc("caff"); u16(1); u16(0)
        fourcc("desc"); u64(32)
        u64(PCM.sampleRate.bitPattern)
        fourcc("lpcm")
        u32(2) // kCAFLinearPCMFormatFlagIsLittleEndian (signed integer)
        u32(2); u32(1); u32(1); u32(16) // bytes/packet, frames/packet, channels, bits
        fourcc("data"); u64(UInt64(bitPattern: dataChunkSize))
        u32(0) // mEditCount
        precondition(Int64(h.count) == headerBytes)
        return h
    }

    private func writeAll(_ bytes: Data) throws {
        try bytes.withUnsafeBytes { raw in
            #if DEBUG
            var off = 0
            let step = writeGranularity > 0 ? writeGranularity : raw.count
            while off < raw.count {
                let n = min(step, raw.count - off)
                try Durable.writeFully(fd, raw.baseAddress! + off, n)
                off += n
                if interWriteDelayMicros > 0 && off < raw.count { usleep(interWriteDelayMicros) }
            }
            #else
            try Durable.writeFully(fd, raw.baseAddress!, raw.count)
            #endif
        }
    }

    /// Appends whole frames. A write that fails partway (a full disk) may have put some of
    /// them down: the count is then taken from the file itself (`measureAfterFailedWrite`),
    /// so the seal patches, and the journal records, exactly the frames the file holds.
    public func append(_ samples: ArraySlice<Int16>) throws {
        precondition(!sealed, "append after seal")
        if lengthUnknown { throw VoiceError.io("\(url.lastPathComponent): an earlier write failed") }
        do { try writeAll(PCM.littleEndianBytes(samples)) } catch {
            measureAfterFailedWrite()
            throw error
        }
        framesWritten += Int64(samples.count)
    }

    /// Set when a failed write left a file whose length could not be measured: the seal then
    /// refuses, so the segment stays `open` in the journal and crash recovery, which measures
    /// the file, decides its frames.
    public private(set) var lengthUnknown = false

    /// After a failed write: the whole frames on disk become the count, a torn trailing
    /// frame (half a sample, never audio) is cut off, and the next write goes after them.
    private func measureAfterFailedWrite() {
        var st = stat()
        guard fstat(fd, &st) == 0 else { lengthUnknown = true; return }
        let frames = max(0, (Int64(st.st_size) - Self.headerBytes) / Int64(Self.bytesPerFrame))
        let end = Self.headerBytes + frames * Int64(Self.bytesPerFrame)
        guard Int64(st.st_size) >= Self.headerBytes, ftruncate(fd, end) == 0, lseek(fd, end, SEEK_SET) == end else {
            lengthUnknown = true
            return
        }
        framesWritten = frames
    }

    public func append(_ samples: [Int16]) throws { try append(samples[...]) }

    /// Durable flush. macOS fsync() does not flush the drive cache; F_FULLFSYNC does.
    public func flushDurably() throws {
        if fcntl(fd, F_FULLFSYNC) != 0 {
            guard fsync(fd) == 0 else { throw VoiceError.io("fsync failed") }
        }
        fullFsyncCount += 1
    }

    /// Patches the data chunk size, flushes to stable storage and closes. Idempotent.
    public func seal() throws {
        if sealed { return }
        if lengthUnknown { throw VoiceError.io("\(url.lastPathComponent): a write failed and its length could not be measured") }
        try Self.patchDataSize(fd: fd, frames: framesWritten)
        try flushDurably()
        close(fd)
        fd = -1
        sealed = true
    }

    static func patchDataSize(fd: Int32, frames: Int64) throws {
        var be = (4 + frames * Int64(bytesPerFrame)).bigEndian
        let w = withUnsafeBytes(of: &be) { pwrite(fd, $0.baseAddress!, 8, dataSizeOffset) }
        guard w == 8 else { throw VoiceError.io("pwrite data size failed") }
    }

    deinit { if fd >= 0 { close(fd) } }
}

public struct CAFRecoveryResult: Sendable, Equatable {
    public var frames: Int64
    public var tornBytesDropped: Int64
    public var wasUnsealed: Bool
    public var headerValid: Bool
}

/// POSIX helpers for durable writes.
public enum Durable {
    /// Writes all `count` bytes, continuing after a short write and retrying EINTR, so a
    /// partial write never shifts the samples that follow.
    static func writeFully(_ fd: Int32, _ base: UnsafeRawPointer, _ count: Int) throws {
        var done = 0
        while done < count {
            let w = Darwin.write(fd, base + done, count - done)
            if w < 0 {
                if errno == EINTR { continue }
                throw VoiceError.io("write: \(String(cString: strerror(errno)))")
            }
            guard w > 0 else { throw VoiceError.io("write returned 0") }
            done += w
        }
    }

    /// Puts `file` in place of `target` in one step (`rename`, which replaces it atomically, so
    /// at every moment one whole file or the other is there) and makes the change durable by
    /// syncing their folder. Both must be in the same folder.
    public static func replace(_ target: URL, with file: URL) throws {
        guard rename(file.path, target.path) == 0 else {
            throw VoiceError.io("rename \(file.lastPathComponent): \(String(cString: strerror(errno)))")
        }
        let folder = target.deletingLastPathComponent()
        let fd = open(folder.path, O_RDONLY | O_CLOEXEC)
        guard fd >= 0 else { throw VoiceError.io("open \(folder.lastPathComponent): \(String(cString: strerror(errno)))") }
        defer { close(fd) }
        if fcntl(fd, F_FULLFSYNC) != 0 {
            guard fsync(fd) == 0 else { throw VoiceError.io("fsync \(folder.lastPathComponent) failed") }
        }
    }

    /// F_FULLFSYNC (falling back to fsync) on a file that is already written and closed.
    public static func fullSync(_ url: URL) throws {
        let fd = open(url.path, O_RDWR | O_CLOEXEC)
        guard fd >= 0 else { throw VoiceError.io("open \(url.lastPathComponent): \(String(cString: strerror(errno)))") }
        defer { close(fd) }
        if fcntl(fd, F_FULLFSYNC) != 0 {
            guard fsync(fd) == 0 else { throw VoiceError.io("fsync \(url.lastPathComponent) failed") }
        }
    }
}

public enum CAFSegment {
    /// What a segment holds, read only: whole frames, a torn trailing frame's bytes, whether
    /// its header is this writer's and whether its size was ever patched.
    /// A file that cannot be opened or read, or is not a regular file, throws with the
    /// system's reason: that is damage to the caller, never a file holding nothing.
    public static func inspect(_ url: URL) throws -> CAFRecoveryResult {
        let fd = open(url.path, O_RDONLY | O_CLOEXEC)
        guard fd >= 0 else { throw io("open", url) }
        defer { close(fd) }
        return try inspect(fd: fd, url)
    }

    private static func io(_ what: String, _ url: URL, _ code: Int32 = errno) -> VoiceError {
        VoiceError.io("\(what) \(url.lastPathComponent): \(String(cString: strerror(code)))")
    }

    private static func inspect(fd: Int32, _ url: URL) throws -> CAFRecoveryResult {
        var st = stat()
        guard fstat(fd, &st) == 0 else { throw io("fstat", url) }
        guard st.st_mode & S_IFMT == S_IFREG else { throw VoiceError.io("\(url.lastPathComponent) is not a file") }
        guard lseek(fd, 0, SEEK_SET) == 0 else { throw io("lseek", url) }
        let len = Int64(st.st_size)
        var head = [UInt8](repeating: 0, count: Int(CAFSegmentWriter.headerBytes))
        let r = read(fd, &head, head.count)
        guard r >= 0 else { throw io("read", url) }
        let expected = CAFSegmentWriter.header(dataChunkSize: -1)
        // Everything but the data size field (bytes 56..<64) must match.
        let headerValid = r == head.count && head[0..<56] == expected[0..<56] && head[64..<68] == expected[64..<68]
        guard headerValid else {
            return CAFRecoveryResult(frames: 0, tornBytesDropped: max(len, 0), wasUnsealed: true, headerValid: false)
        }
        let size = head[56..<64].reduce(Int64(0)) { ($0 << 8) | Int64($1) }
        let payload = len - CAFSegmentWriter.headerBytes
        let frames = payload / Int64(CAFSegmentWriter.bytesPerFrame)
        let torn = payload - frames * Int64(CAFSegmentWriter.bytesPerFrame)
        let unsealed = size == -1 || size != 4 + payload
        return CAFRecoveryResult(frames: frames, tornBytesDropped: torn, wasUnsealed: unsealed, headerValid: true)
    }

    /// Makes a possibly torn segment a valid sealed CAF holding every whole frame that reached
    /// the file: drops a partial trailing frame, patches the data size, F_FULLFSYNCs.
    public static func recover(_ url: URL) throws -> CAFRecoveryResult {
        let fd = open(url.path, O_RDWR | O_CLOEXEC)
        guard fd >= 0 else { throw io("open", url) }
        defer { close(fd) }
        let r = try inspect(fd: fd, url)
        guard r.headerValid else { return r }
        let frames = r.frames, torn = r.tornBytesDropped, unsealed = r.wasUnsealed
        if torn > 0 {
            guard ftruncate(fd, CAFSegmentWriter.headerBytes + frames * 2) == 0 else { throw VoiceError.io("ftruncate") }
        }
        if unsealed || torn > 0 { try CAFSegmentWriter.patchDataSize(fd: fd, frames: frames) }
        // The caller journals the segment as recovered next, so the file must be on the disk
        // as it reads now: synced whether or not this call changed it, since a header that
        // reads as sealed may be an earlier repair whose sync failed and is still only in the
        // cache. One that cannot be synced throws, as `CAFSegmentWriter.flushDurably` does.
        if fcntl(fd, F_FULLFSYNC) != 0 {
            guard fsync(fd) == 0 else { throw io("fsync", url) }
        }
        return CAFRecoveryResult(frames: frames, tornBytesDropped: torn, wasUnsealed: unsealed, headerValid: true)
    }
}
