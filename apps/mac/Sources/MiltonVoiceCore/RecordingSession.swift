import AppKit
import CryptoKit
import Foundation

/// Writes a recording's tracks into rolling CAF segments and keeps the journal in step.
///
/// Durability order (what recovery relies on):
///  1. a segment row is inserted as `open` before its file is created;
///  2. `frames_durable` advances only after the file was F_FULLFSYNCed (a lower bound on the
///     frames on disk);
///  3. a segment is `sealed` with its SHA-256 only after seal() patched the header and synced.
public final class RecordingSession: @unchecked Sendable {
    public let id: String
    public let captureMode: CaptureMode
    public let directory: URL
    public let journal: RecoveryJournal
    public let segmentFrames: Int64
    public var writeGranularity = 0
    public var interWriteDelayMicros: UInt32 = 0
    private var writers: [String: CAFSegmentWriter] = [:]
    private var rowIDs: [String: Int64] = [:]
    private var seqs: [String: Int64] = [:]
    private var totals: [String: Int64] = [:]
    private let lock = NSLock()
    private var _sealed = false
    public var sealed: Bool { lock.lock(); defer { lock.unlock() }; return _sealed }
    public var tracks: [String] { captureMode.tracks }

    public init(journal: RecoveryJournal, id: String = UUID().uuidString.lowercased(), captureMode: CaptureMode = .dualTrack,
                recordedAt: Date = Date(), startHostSeconds: Double = HostClock.seconds(HostClock.now),
                retention: AudioRetention? = nil, segmentSeconds: Double = 30) throws {
        self.id = id
        self.captureMode = captureMode
        self.journal = journal
        directory = journal.recordingDirectory(id)
        segmentFrames = Int64(segmentSeconds * PCM.sampleRate)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try journal.insertRecording(id: id, captureMode: captureMode, recordedAt: recordedAt, startHostSeconds: startHostSeconds, retention: retention)
        for t in captureMode.tracks { seqs[t] = -1; totals[t] = 0 }
    }

    public func frames(_ track: String) -> Int64 { lock.lock(); defer { lock.unlock() }; return totals[track] ?? 0 }

    private func openNext(_ track: String) throws -> CAFSegmentWriter {
        let seq = seqs[track]! + 1
        seqs[track] = seq
        let url = directory.appendingPathComponent("\(track)-\(String(format: "%05d", seq)).caf")
        let row = try journal.run("INSERT INTO segments(recording_id, track, seq, path, start_sample, state) VALUES(?,?,?,?,?, 'open')",
                                  [.text(id), .text(track), .int(seq), .text(url.path), .int(totals[track]!)])
        let w = try CAFSegmentWriter(url: url)
        w.writeGranularity = writeGranularity
        w.interWriteDelayMicros = interWriteDelayMicros
        writers[track] = w
        rowIDs[track] = row
        return w
    }

    private func sealCurrent(_ track: String) throws {
        guard let w = writers[track], !w.sealed else { return }
        try w.seal()
        let sha = try FileDigest.sha256Hex(w.url)
        try journal.run("UPDATE segments SET state='sealed', frames_durable=?, frames_final=?, sha256=? WHERE id=?",
                        [.int(w.framesWritten), .int(w.framesWritten), .text(sha), .int(rowIDs[track]!)])
        writers[track] = nil
    }

    /// Appends samples to a track. After the session is sealed (stop, sleep) samples are
    /// dropped rather than written, so a late capture buffer can never reopen a recording.
    public func append(track: String, samples: [Int16]) throws {
        lock.lock(); defer { lock.unlock() }
        guard !_sealed, totals[track] != nil else { return }
        var rest = samples[...]
        while !rest.isEmpty {
            let w = try writers[track] ?? openNext(track)
            let take = min(Int(segmentFrames - w.framesWritten), rest.count)
            try w.append(rest.prefix(take))
            totals[track]! += Int64(take)
            rest = rest.dropFirst(take)
            if w.framesWritten >= segmentFrames { try sealCurrent(track) }
        }
    }

    /// Periodic durability point (the app calls it about once a second).
    public func checkpoint() throws {
        lock.lock(); defer { lock.unlock() }
        for (t, w) in writers where !w.sealed {
            try w.flushDurably()
            try journal.run("UPDATE segments SET frames_durable=? WHERE id=?", [.int(w.framesWritten), .int(rowIDs[t]!)])
        }
    }

    public func addAnchor(track: String, sampleIndex: Int64, hostTime: UInt64) throws {
        try journal.run("INSERT INTO anchors(recording_id, track, sample_index, host_time) VALUES(?,?,?,?)",
                        [.text(id), .text(track), .int(sampleIndex), .int(Int64(bitPattern: hostTime))])
    }

    public func addRouteChange(hostTime: UInt64, kind: String, detail: String) throws {
        lock.lock()
        let mic = totals["mic"], sys = totals["system"]
        lock.unlock()
        try journal.run("INSERT INTO route_changes(recording_id, host_time, mic_sample, system_sample, kind, detail) VALUES(?,?,?,?,?,?)",
                        [.text(id), .int(Int64(bitPattern: hostTime)), mic.map { .int($0) } ?? .null, sys.map { .int($0) } ?? .null,
                         .text(kind), .text(detail)])
    }

    public struct SealReport: Sendable {
        public var seconds: Double
        public var segmentsSealed: Int
        public var fullFsyncs: Int
        public var framesPerTrack: [String: Int64]
    }

    /// Local-only seal: F_FULLFSYNC, patch the CAF headers, commit the journal. Makes no
    /// network call, so it is safe inside `willSleep`. Idempotent.
    @discardableResult
    public func sealAll(reason: String, trimAt: Double? = nil) throws -> SealReport {
        let t0 = monotonicSeconds()
        lock.lock(); defer { lock.unlock() }
        if _sealed { return SealReport(seconds: 0, segmentsSealed: 0, fullFsyncs: 0, framesPerTrack: totals) }
        var n = 0, fs = 0
        for t in captureMode.tracks {
            if let w = writers[t] { try sealCurrent(t); n += 1; fs += w.fullFsyncCount }
        }
        try journal.transaction {
            if let trimAt { try journal.setTrim(id, at: trimAt) }
            try journal.setState(id, .sealed, reason: reason)
        }
        _sealed = true
        return SealReport(seconds: monotonicSeconds() - t0, segmentsSealed: n, fullFsyncs: fs, framesPerTrack: totals)
    }
}

/// Finds recordings left `recording` (crash, SIGKILL, power loss) and makes them whole.
public enum CrashRecovery {
    public struct Report: Sendable {
        public var recordingID: String
        public var segmentsChecked = 0
        public var segmentsRecovered = 0
        public var tornBytesDropped: Int64 = 0
        public var framesPerTrack: [String: Int64] = [:]
        public var sealedChecksumFailures = 0
        public var lostBelowDurableMark: Int64 = 0
    }

    /// Call at launch and on wake, before any new recording starts.
    public static func recoverAll(_ journal: RecoveryJournal) throws -> [Report] {
        try journal.recordings(in: [.recording]).map { try recover(journal, $0.id) }
    }

    public static func recover(_ journal: RecoveryJournal, _ id: String) throws -> Report {
        var r = Report(recordingID: id)
        for s in try journal.segments(id) {
            r.segmentsChecked += 1
            let url = URL(fileURLWithPath: s.path)
            if s.state == "sealed" {
                if try FileDigest.sha256Hex(url) != s.sha256 { r.sealedChecksumFailures += 1 }
                r.framesPerTrack[s.track, default: 0] += s.framesFinal ?? 0
                continue
            }
            guard s.state == "open" else { continue }
            var frames: Int64 = 0
            let exists = FileManager.default.fileExists(atPath: s.path)
            if exists {
                let res = try CAFSegment.recover(url)
                frames = res.frames
                r.tornBytesDropped += res.tornBytesDropped
            }
            if frames < s.framesDurable { r.lostBelowDurableMark += s.framesDurable - frames }
            let sha = exists ? try FileDigest.sha256Hex(url) : ""
            try journal.run("UPDATE segments SET state='recovered', frames_final=?, sha256=? WHERE id=?", [.int(frames), .text(sha), .int(s.id)])
            r.segmentsRecovered += 1
            r.framesPerTrack[s.track, default: 0] += frames
        }
        try journal.setState(id, .sealed, reason: "crash_recovery")
        return r
    }
}

/// Encodes each track's sealed or recovered segments, trimmed to the recording's trim time,
/// into 16 kHz mono FLAC with Core Audio, proves the decode sample-identical (by PCM SHA-256,
/// streamed) and records the upload row with the file's size, SHA-256 and CRC32C.
public enum Packager {
    public struct TrackResult: Sendable, Equatable {
        public var track: String
        public var samples: Int64
        public var bytes: Int64
        public var crc32c: String
        public var sha256: String
    }

    @discardableResult
    public static func encode(_ journal: RecoveryJournal, _ id: String) throws -> [TrackResult] {
        guard let rec = try journal.recording(id) else { throw VoiceError.verification("unknown recording") }
        let segs = try journal.segments(id)
        let maxFrames = rec.trimAt.map { Int64(($0 * PCM.sampleRate).rounded()) }
        var results: [TrackResult] = []
        var tracks = rec.captureMode.tracks
        // A system track that never delivered a sample (the tap failed to start) uploads as
        // mic only: dual_track must send both tracks, each with samples.
        let frameCounts = Dictionary(grouping: segs, by: \.track).mapValues { $0.reduce(Int64(0)) { $0 + ($1.framesFinal ?? 0) } }
        if frameCounts.values.reduce(0, +) == 0 {
            // Nothing was captured on any track: no audio to keep, so the recording closes.
            try journal.setState(id, .discarded, reason: "no_audio")
            throw VoiceError.verification("no audio recorded")
        }
        if rec.captureMode == .dualTrack, (frameCounts["system"] ?? 0) == 0 {
            tracks = ["mic"]
            try journal.run("UPDATE recordings SET capture_mode='mic_only' WHERE id=?", [.text(id)])
        }
        for track in tracks {
            let flac = rec.directory.appendingPathComponent("\(track).flac")
            let encoder = try FLACCodec.Encoder(url: flac)
            var source = SHA256()
            var remaining = maxFrames ?? Int64.max
            for s in segs where s.track == track && (s.state == "sealed" || s.state == "recovered") && remaining > 0 {
                guard FileManager.default.fileExists(atPath: s.path) else { continue }
                try CAFSegment.forEachChunk(URL(fileURLWithPath: s.path), maxFrames: remaining) { chunk in
                    try encoder.write(chunk)
                    source.update(data: PCM.littleEndianBytes(chunk[...]))
                    remaining -= Int64(chunk.count)
                }
            }
            let written = encoder.samplesWritten
            encoder.finish()
            guard written > 0 else {
                try? FileManager.default.removeItem(at: flac)
                throw VoiceError.verification("no \(track) audio recorded")
            }
            let decoded = try FLACCodec.decodedPCMDigest(flac)
            guard decoded.samples == written, decoded.sha256 == FileDigest.hex(source.finalize()) else {
                throw VoiceError.verification("FLAC round trip mismatch on \(track)")
            }
            guard let si = try FLACCodec.parseStreamInfo(flac), si.isVoiceFormat, si.totalSamples == written else {
                throw VoiceError.verification("FLAC STREAMINFO is not 16 kHz mono 16-bit on \(track)")
            }
            let d = try FileDigest.fileDigests(flac)
            guard d.bytes >= RecordingLimits.minTrackBytes, d.bytes <= RecordingLimits.maxTrackBytes else {
                throw VoiceError.verification("\(track) FLAC size \(d.bytes) outside the server's bounds")
            }
            try journal.run("""
              INSERT OR REPLACE INTO uploads(recording_id, track, flac_path, flac_bytes, flac_sha256, crc32c, state)
              VALUES(?,?,?,?,?,?, 'pending')
              """, [.text(id), .text(track), .text(flac.path), .int(d.bytes), .text(d.sha256), .text(d.crc32c)])
            results.append(TrackResult(track: track, samples: written, bytes: d.bytes, crc32c: d.crc32c, sha256: d.sha256))
        }
        try journal.setState(id, .encoded)
        return results
    }
}

/// Seals the active recording on `NSWorkspace.willSleepNotification` (local only: no network
/// call, synchronous on the posting thread) and asks for recovery and upload on
/// `didWakeNotification`.
public final class SleepSealController: @unchecked Sendable {
    private var tokens: [NSObjectProtocol] = []
    private let center: NotificationCenter

    public init(center: NotificationCenter = NSWorkspace.shared.notificationCenter,
                onWillSleep: @escaping @Sendable () -> Void,
                onWake: @escaping @Sendable () -> Void) {
        self.center = center
        tokens.append(center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: nil) { _ in onWillSleep() })
        tokens.append(center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: nil) { _ in onWake() })
    }

    deinit { tokens.forEach(center.removeObserver) }
}
