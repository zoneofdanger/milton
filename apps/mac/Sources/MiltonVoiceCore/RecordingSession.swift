import AppKit
import CryptoKit
import Foundation
import os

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
    /// Internal: written from the capture queue; the app reaches the journal through `LocalStore`.
    let journal: RecoveryJournal
    public let segmentFrames: Int64
    #if DEBUG
    /// Crash tests only, never in a release build: passed to each segment writer
    /// (`CAFSegmentWriter.writeGranularity`, `interWriteDelayMicros`).
    public var writeGranularity = 0
    public var interWriteDelayMicros: UInt32 = 0
    #endif
    private var writers: [String: CAFSegmentWriter] = [:]
    private var rowIDs: [String: Int64] = [:]
    private var seqs: [String: Int64] = [:]
    private var totals: [String: Int64] = [:]
    /// Clock anchors not yet in the journal (under `lock`): each checkpoint commits them in its
    /// one transaction, and the end of the recording commits the rest. Nothing reads anchors
    /// before the recording ends (only packaging does, never under a live writer), and a crash
    /// loses at most the last second's, which the next anchor or the nearest slope covers.
    private var pendingAnchors: [(track: String, sampleIndex: Int64, hostTime: UInt64)] = []
    /// Held across each append, checkpoint and seal, disk writes and syncs included.
    private let lock = NSLock()
    /// Readable without `lock`, so a caller on a deadline never waits on a stalled write.
    private let closed = OSAllocatedUnfairLock(initialState: false)
    private var _sealed: Bool {
        get { closed.withLock { $0 } }
        set { closed.withLock { $0 = newValue } }
    }
    public var sealed: Bool { _sealed }
    /// Why the recording was cut short, set without `lock` (`interrupt`): a write or
    /// checkpoint that holds the lock finishes, and from then on nothing more is written and
    /// the seal marks the recording damaged.
    public struct Interruption: Sendable, Equatable {
        public var reason: SealedReason
        public var error: String
    }
    private let interruption = OSAllocatedUnfairLock<Interruption?>(initialState: nil)
    /// How the recording ended (under `lock`), set by the first `fail` or `sealAll` to finish:
    /// every later call returns this same report, or throws this same error (never reporting
    /// a recording that was not saved as sealed), and touches no file and no journal row. A
    /// failed capture ends twice (the end the failure queues, then the person's Stop), and by
    /// the second the person may already have chosen Upload anyway, so the recording is
    /// `sealed` again and being packaged: a second end must not mark it damaged.
    private var ended: Result<SealReport, Error>?
    public var tracks: [String] { captureMode.tracks }

    public init(journal: RecoveryJournal, id: String = UUID().uuidString.lowercased(), captureMode: CaptureMode = .dualTrack,
                recordedAt: Date = Date(), retention: AudioRetention? = nil, segmentSeconds: Double = 30, accountKey: String? = nil) throws {
        self.id = id
        self.captureMode = captureMode
        self.journal = journal
        directory = journal.recordingDirectory(id)
        segmentFrames = Int64(segmentSeconds * PCM.sampleRate)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try journal.insertRecording(id: id, captureMode: captureMode, recordedAt: recordedAt, retention: retention, accountKey: accountKey)
        journal.beginWriting(id)
        for t in captureMode.tracks { seqs[t] = -1; totals[t] = 0 }
    }

    /// A session released unsealed (its process lives on) writes nothing more.
    deinit { journal.endWriting(id) }

    public func frames(_ track: String) -> Int64 { lock.lock(); defer { lock.unlock() }; return totals[track] ?? 0 }

    private func openNext(_ track: String) throws -> CAFSegmentWriter {
        let seq = seqs[track]! + 1
        seqs[track] = seq
        let url = directory.appendingPathComponent("\(track)-\(String(format: "%05d", seq)).caf")
        let row = try journal.run("INSERT INTO segments(recording_id, track, seq, path, start_sample, state) VALUES(?,?,?,?,?, 'open')",
                                  [.text(id), .text(track), .int(seq), .text(url.path), .int(totals[track]!)])
        let w = try CAFSegmentWriter(url: url)
        #if DEBUG
        w.writeGranularity = writeGranularity
        w.interWriteDelayMicros = interWriteDelayMicros
        #endif
        writers[track] = w
        rowIDs[track] = row
        return w
    }

    /// Seals the track's open segment and journals it sealed. A writer already sealed is
    /// still journaled: its seal may have succeeded while the journal write after it failed,
    /// and a segment left `open` in the journal is one packaging would not read.
    private func sealCurrent(_ track: String) throws {
        guard let w = writers[track] else { return }
        try w.seal() // idempotent
        let sha = try FileDigest.sha256Hex(smallFile: w.url)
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
        while !rest.isEmpty, !isInterrupted {
            // A full segment whose journal write failed last time: journaled first.
            if writers[track]?.sealed == true { try sealCurrent(track) }
            let w = try writers[track] ?? openNext(track)
            let take = min(Int(segmentFrames - w.framesWritten), rest.count)
            let before = w.framesWritten
            do { try w.append(rest.prefix(take)) } catch {
                // Part of it may be on disk: the track counts what the file holds.
                totals[track]! += w.framesWritten - before
                throw error
            }
            totals[track]! += Int64(take)
            rest = rest.dropFirst(take)
            if w.framesWritten >= segmentFrames { try sealCurrent(track) }
        }
    }

    /// Periodic durability point (the app calls it about once a second): every open file is
    /// F_FULLFSYNCed first, then all their durable frame counts are committed in one journal
    /// transaction (one sync per tick, not one per track). Nothing is appended meanwhile
    /// (`lock`), so each count is what its file held when it was synced, and a crash before
    /// the commit leaves the journal at the previous, lower counts.
    public func checkpoint() throws {
        lock.lock(); defer { lock.unlock() }
        // Once the recording has ended its exclusion is released and packaging may be reading
        // it: a writer whose seal failed is left as it is, for recovery to measure.
        guard ended == nil, !isInterrupted else { return }
        let open = writers.filter { !$0.value.sealed }
        guard !open.isEmpty || !pendingAnchors.isEmpty else { return }
        for w in open.values { try w.flushDurably() }
        try journal.transaction {
            try insertAnchorsLocked()
            for (t, w) in open {
                try journal.run("UPDATE segments SET frames_durable=? WHERE id=?", [.int(w.framesWritten), .int(rowIDs[t]!)])
            }
        }
        pendingAnchors.removeAll()
    }

    /// Notes a clock anchor; the next checkpoint (or the end) journals it. Not a journal
    /// write of its own: a full-sync commit per anchor on the capture queue would buy nothing
    /// the once-a-second checkpoint does not. Ignored once the recording has ended.
    public func addAnchor(track: String, sampleIndex: Int64, hostTime: UInt64) {
        lock.lock(); defer { lock.unlock() }
        guard ended == nil else { return }
        pendingAnchors.append((track, sampleIndex, hostTime))
    }

    /// Inserts the pending anchors; the caller holds a journal transaction and clears them
    /// once it commits.
    private func insertAnchorsLocked() throws {
        for a in pendingAnchors {
            try journal.run("INSERT INTO anchors(recording_id, track, sample_index, host_time) VALUES(?,?,?,?)",
                            [.text(id), .text(a.track), .int(a.sampleIndex), .int(Int64(bitPattern: a.hostTime))])
        }
    }

    /// At the end of the recording, the anchors no checkpoint journaled. Best effort: an
    /// anchor that cannot be journaled costs alignment precision, never audio, so it never
    /// fails a seal.
    private func journalPendingAnchorsLocked() {
        guard !pendingAnchors.isEmpty, (try? journal.transaction { try insertAnchorsLocked() }) != nil else { return }
        pendingAnchors.removeAll()
    }

    /// A new device clock starts on `track` with its next sample: journaled at the track's
    /// sample count now, so the caller (the capture queue, once the old converter's tail is
    /// written) names exactly where the new clock begins.
    public func addDiscontinuity(track: String, kind: String, detail: String, hostTime: UInt64) throws {
        lock.lock(); defer { lock.unlock() }
        guard ended == nil else { return } // a rebuild finishing after the end journals nothing
        let at = totals[track] ?? 0
        try journal.run("INSERT INTO route_changes(recording_id, host_time, mic_sample, system_sample, kind, detail) VALUES(?,?,?,?,?,?)",
                        [.text(id), .int(Int64(bitPattern: hostTime)), track == "mic" ? .int(at) : .null,
                         track == "system" ? .int(at) : .null, .text(kind), .text(detail)])
    }

    public struct SealReport: Sendable {
        public var seconds: Double
        public var segmentsSealed: Int
        public var fullFsyncs: Int
        public var framesPerTrack: [String: Int64]
        /// Set when the seal could not finish in time and the recording was interrupted
        /// instead (`CaptureEngine.sealForSleep`): it ends damaged once its writer is free.
        public var interrupted: String? = nil
    }

    /// Cuts the recording short without waiting for `lock`, which a stalled write or
    /// checkpoint may hold: a write in progress finishes, nothing more is written or
    /// checkpointed, and the seal that follows marks the recording damaged with this reason.
    /// Takes no lock but its own and does no disk work, so it is safe on a deadline. The first
    /// reason given is kept.
    public func interrupt(reason: SealedReason, error: String) {
        interruption.withLock { if $0 == nil { $0 = Interruption(reason: reason, error: error) } }
    }

    public var isInterrupted: Bool { interruption.withLock { $0 != nil } }

    /// Ends a recording whose capture failed: each open segment sealed as far as the disk
    /// allows, nothing more accepted, and the recording marked `damaged` (unless it has
    /// already moved past `sealed`), so it is never packaged as whole. Once per session: a
    /// recording that already ended (`ended`) is left as it is.
    @discardableResult
    public func fail(reason: SealedReason, error: String) throws -> SealReport {
        let t0 = monotonicSeconds()
        lock.lock(); defer { lock.unlock() }
        if let ended { return try ended.get() }
        defer { journal.endWriting(id) } // nothing is written after this, sealed or not
        var n = 0, fs = 0
        for t in captureMode.tracks {
            if let w = writers[t], (try? sealCurrent(t)) != nil { n += 1; fs += w.fullFsyncCount }
        }
        _sealed = true
        journalPendingAnchorsLocked()
        let result = Result {
            try markDamagedLocked(reason: reason, error: error)
            return SealReport(seconds: monotonicSeconds() - t0, segmentsSealed: n, fullFsyncs: fs, framesPerTrack: totals)
        }
        ended = result
        return try result.get()
    }

    private func markDamagedLocked(reason: SealedReason, error: String) throws {
        try journal.run("""
          UPDATE recordings SET state='damaged', sealed_reason=?, last_error=?, updated_at=?
          WHERE id=? AND state IN ('recording','sealed')
          """, [.text(reason.rawValue), .text(error), .real(Date().timeIntervalSince1970), .text(id)])
    }

    /// Local-only seal: F_FULLFSYNC, patch the CAF headers, commit the journal. Makes no
    /// network call. A recording interrupted meanwhile (`interrupt`) is ended damaged instead,
    /// never sealed as whole. Once per session, as `fail`.
    @discardableResult
    public func sealAll(reason: SealedReason, trimAt: Double? = nil) throws -> SealReport {
        if let i = interruption.withLock({ $0 }) { return try fail(reason: i.reason, error: i.error) }
        let t0 = monotonicSeconds()
        lock.lock(); defer { lock.unlock() }
        // Whether or not the seal succeeds, nothing is written after it.
        defer {
            _sealed = true
            journal.endWriting(id)
        }
        if let ended { return try ended.get() }
        var n = 0, fs = 0
        do {
            for t in captureMode.tracks {
                if let w = writers[t] { try sealCurrent(t); n += 1; fs += w.fullFsyncCount }
            }
            journalPendingAnchorsLocked()
            if let i = interruption.withLock({ $0 }) { // interrupted while those seals ran
                try markDamagedLocked(reason: i.reason, error: i.error)
            } else {
                try journal.transaction {
                    if let trimAt { try journal.setTrim(id, at: trimAt) }
                    try journal.setState(id, .sealed, from: [.recording], reason: reason)
                }
            }
        } catch {
            // Never sealed as whole: held damaged (cut short) for Upload anyway or Discard. If
            // the journal refuses even that, it stays `recording` and recovery holds it.
            ended = .failure(error)
            journalPendingAnchorsLocked()
            try? markDamagedLocked(reason: .sealFailed, error: "saving it failed: \(error)")
            throw error
        }
        let report = SealReport(seconds: monotonicSeconds() - t0, segmentsSealed: n, fullFsyncs: fs, framesPerTrack: totals)
        ended = .success(report)
        return report
    }
}

/// Finds recordings left `recording` (a crash, SIGKILL, a power cut, or a sleep seal that
/// could not finish) and holds each one `damaged` with every file exactly as found: it was
/// never sealed, so it was cut short at a moment nothing recorded, and is never presented as
/// whole. The person's Upload anyway (`acceptDamage`) recovers and seals what is there.
public enum CrashRecovery {
    public struct Report: Sendable {
        public var recordingID: String
        public var segmentsChecked = 0
        public var segmentsRecovered = 0
        public var tornBytesDropped: Int64 = 0
        public var framesPerTrack: [String: Int64] = [:]
        public var sealedChecksumFailures = 0
        public var missingSegments = 0
        public var lostBelowDurableMark: Int64 = 0
        /// Segments whose file is there but cannot be read as audio: it cannot be opened,
        /// read or hashed (permissions, an I/O error, a folder in its place), or an open one
        /// has bytes but not this writer's header. What it holds may be audio.
        public var unreadableSegments = 0
        /// A segment was missing, changed or unreadable, or held fewer frames than the
        /// journal had made durable: the recording is `damaged` and nothing uploads or
        /// deletes it on its own.
        public var damaged: Bool {
            sealedChecksumFailures > 0 || missingSegments > 0 || lostBelowDurableMark > 0 || unreadableSegments > 0
        }
        /// Set by `recoverAll` when this recording could not even be held (the journal
        /// refused the change), with why: it stays `recording`, listed for the person with
        /// Reveal Audio and Discard, and the next pass checks it again.
        public var failure: String?
    }

    /// Call at launch and on wake, before any new recording starts. A recording this process
    /// is still writing or sealing is not left open and is skipped (`recover` refuses it), as
    /// is one another pass held meanwhile. It hashes every segment, so it runs on `FileWork`
    /// and stops at the next segment once `cancel` is set (`CancellationError`). One
    /// recording that cannot be held (its journal change refused) never stops the others: it
    /// is reported with its `failure` and left `recording` for the next pass. Throws only when
    /// cancelled or when the recordings left open cannot even be listed.
    public static func recoverAll(_ journal: RecoveryJournal, cancel: Cancellation) throws -> [Report] {
        var out: [Report] = []
        for r in try journal.recordings(in: [.recording]) {
            do { out.append(try recover(journal, r.id, cancel: cancel)) } catch VoiceError.stateChanged { continue } catch VoiceError.stillBeingSaved {
                continue
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                var failed = Report(recordingID: r.id)
                failed.failure = LocalStore.describe(error)
                out.append(failed)
            }
        }
        return out
    }

    /// Whether these segments provably hold no audio, so closing their recording loses
    /// nothing. Each must be counted by the journal as holding no durable and no final frame,
    /// and its file must be provably absent (`FileProbe`: the system said there is no such
    /// file, and no checksum is recorded for it: a sealed file that vanished cannot be proved
    /// to have been empty) or a regular file no longer than the 68-byte header.
    /// The writer writes a segment's header first and its samples only after it, from byte
    /// 68 on, so a file of 68 bytes or fewer (none, part of a header, or a whole one, damaged
    /// or not) holds no sample: there is no byte where one could be. Anything else is audio
    /// or damage, never emptiness: one byte past the header, a path that cannot be looked at
    /// (it may hold a file), something other than a file in its place, or a frame the journal
    /// counted.
    public static func provenEmpty(_ segs: [RecoveryJournal.SegmentRow]) -> Bool {
        segs.allSatisfy { s in
            guard s.framesDurable == 0, (s.framesFinal ?? 0) == 0 else { return false }
            let found: stat?
            do { found = try FileProbe.status(s.path) } catch { return false } // could not find out
            guard let st = found else { return (s.sha256 ?? "").isEmpty }
            return st.st_mode & S_IFMT == S_IFREG && Int64(st.st_size) <= CAFSegmentWriter.headerBytes
        }
    }

    /// Checks every segment first without changing a file, then holds the recording as
    /// `damaged` (`interrupted`, or `crash_recovery` with what is missing or changed), its
    /// files untouched. With `acceptDamage` (the person chose to upload what is there) the
    /// open segments are recovered (torn trailing frames dropped, headers patched) and it is
    /// sealed. `cancel` is checked before each segment and while one is hashed; a cancelled
    /// check changes nothing in the journal.
    public static func recover(_ journal: RecoveryJournal, _ id: String, acceptDamage: Bool = false, cancel: Cancellation) throws -> Report {
        // Every path that recovers a recording (launch, wake, Upload anyway) comes through
        // here: never while this process may still write to it.
        try journal.requireNoWriter(id)
        var r = Report(recordingID: id)
        let segs = try journal.segments(id)
        var problems: [String] = []
        for s in segs {
            try cancel.check()
            r.segmentsChecked += 1
            let url = URL(fileURLWithPath: s.path)
            // Only files are read in here, never the journal, so a journal error can never be
            // taken for damage; cancellation goes straight out.
            do {
                // Absent only when the system says there is no such file (`FileProbe`).
                let exists = try FileProbe.exists(s.path)
                switch s.state {
                case "sealed", "recovered":
                    if !exists {
                        r.missingSegments += 1
                        problems.append("\(url.lastPathComponent) missing")
                    } else if try FileDigest.sha256Hex(url, cancel: cancel) != s.sha256 {
                        r.sealedChecksumFailures += 1
                        problems.append("\(url.lastPathComponent) changed")
                    }
                case "open":
                    // An open row whose file never appeared lost nothing unless frames were durable.
                    let found = exists ? try CAFSegment.inspect(url) : nil
                    if let found, !found.headerValid, found.tornBytesDropped > CAFSegmentWriter.headerBytes {
                        // Bytes past a header this writer did not write (`inspect` counts the
                        // whole file): damage, never "no frames". The file is kept as found.
                        r.unreadableSegments += 1
                        problems.append("\(url.lastPathComponent) cannot be read as audio (its header is damaged)")
                    }
                    let frames = found.map { $0.headerValid ? $0.frames : 0 } ?? 0
                    if !exists && s.framesDurable > 0 {
                        r.missingSegments += 1
                        problems.append("\(url.lastPathComponent) missing")
                    }
                    if frames < s.framesDurable {
                        r.lostBelowDurableMark += s.framesDurable - frames
                        if exists { problems.append("\(url.lastPathComponent) short of its durable frames") }
                    }
                default: continue
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // A file that is there (or may be) but cannot be looked at, opened, read or
                // hashed: damage like any other, kept exactly as found, and never "missing" or
                // "no frames". The system's reason goes to the person.
                r.unreadableSegments += 1
                problems.append("\(url.lastPathComponent) cannot be read (\(LocalStore.describe(error)))")
            }
        }
        if !acceptDamage && r.unreadableSegments == 0 && provenEmpty(segs) {
            // Nothing was ever written (stopped while its devices were starting): nothing to
            // hold, so it is sealed and packaging closes it as holding no audio.
            try journal.setState(id, .sealed, from: [.recording], reason: .crashRecovery)
            return r
        }
        if acceptDamage && r.unreadableSegments > 0 {
            // Upload anyway cannot send what it cannot read, and uploading the rest would let
            // finalize delete this file with the folder: the recording stays held, files as
            // found, saying why. Reveal Audio shows the file; Discard is the person's to choose.
            let why = problems.joined(separator: "; ") + ". It cannot be uploaded; Reveal Audio shows its files"
            try? journal.setError(id, why, whileIn: [.damaged])
            throw VoiceError.verification(why)
        }
        if !acceptDamage {
            if r.damaged {
                try journal.setState(id, .damaged, from: [.recording], reason: .crashRecovery, error: problems.joined(separator: "; "))
            } else {
                try journal.setState(id, .damaged, from: [.recording], reason: .interrupted,
                                     error: "Milton Voice or the Mac stopped during the recording")
            }
            return r
        }
        for s in segs {
            let url = URL(fileURLWithPath: s.path)
            if s.state == "sealed" || s.state == "recovered" {
                r.framesPerTrack[s.track, default: 0] += s.framesFinal ?? 0
                continue
            }
            guard s.state == "open" else { continue }
            try cancel.check()
            var frames: Int64 = 0
            // Proven absent, or it throws: a file that may be there is never recovered as empty.
            let exists = try FileProbe.exists(s.path)
            if exists {
                let res = try CAFSegment.recover(url)
                frames = res.frames
                r.tornBytesDropped += res.tornBytesDropped
            }
            let sha = exists ? try FileDigest.sha256Hex(url, cancel: cancel) : ""
            try journal.run("UPDATE segments SET state='recovered', frames_final=?, sha256=? WHERE id=?", [.int(frames), .text(sha), .int(s.id)])
            r.segmentsRecovered += 1
            r.framesPerTrack[s.track, default: 0] += frames
        }
        try journal.setState(id, .sealed, from: [.recording, .damaged], reason: acceptDamage && r.damaged ? .damageAccepted : .crashRecovery)
        return r
    }
}

/// Reads one track's segments in order as one stream of samples, each segment at its own
/// place on the track: it covers `startSample` up to the next segment's `startSample` (or its
/// journaled frames, when fewer), and never more. A segment that starts past where the previous
/// one ended (a missing segment, in a recording whose damage the person accepted) is preceded
/// by silence, so the track keeps its timeline. A file holding more than its place (a segment
/// changed after it was sealed, its damage accepted) gives only its first samples, so nothing
/// after it moves later; one holding less is followed by silence to its place's end.
final class TrackReader {
    struct Source {
        var url: URL
        var startSample: Int64
        /// The frames the journal holds for it; nil reads it to its end (capped by the next).
        var frames: Int64?
    }
    private var sources: [Source]
    private var position: Int64 = 0
    private var silence: Int64 = 0
    private var fh: FileHandle?
    /// Samples the open source may still give, and where its place ends (`Int64.max`: the
    /// last source, with no journaled length, read to its end).
    private var left: Int64 = 0
    private var placeEnd: Int64 = 0

    /// `sources` in the journal's order (by sequence number, which is start order).
    init(_ sources: [Source]) { self.sources = sources }
    deinit { try? fh?.close() }

    /// Up to `n` samples; empty at the end of the track.
    func read(_ n: Int) throws -> [Int16] {
        while true {
            if silence > 0 {
                let k = min(Int64(n), silence)
                silence -= k
                position += k
                return [Int16](repeating: 0, count: Int(k))
            }
            if fh == nil {
                guard let next = sources.first else { return [] }
                if next.startSample > position { silence = next.startSample - position; continue }
                sources.removeFirst()
                var end = next.frames.map { next.startSample + $0 } ?? Int64.max
                // The next source that starts later (an empty one may share this start).
                if let following = sources.first(where: { $0.startSample > next.startSample }) { end = min(end, following.startSample) }
                guard end > position else { continue } // its whole place is already read
                let h = try FileHandle(forReadingFrom: next.url)
                let skip = position - next.startSample // 0 unless the journal overlaps two places
                try h.seek(toOffset: UInt64(CAFSegmentWriter.headerBytes + skip * Int64(CAFSegmentWriter.bytesPerFrame)))
                fh = h
                left = end - position
                placeEnd = end
            }
            if left > 0, let d = try fh?.read(upToCount: Int(min(Int64(n), left)) * 2), d.count >= 2 {
                let out = PCM.samples(fromLittleEndian: d)
                position += Int64(out.count)
                left -= Int64(out.count)
                return out
            }
            try? fh?.close()
            fh = nil
            left = 0
            // A file that ran short of its place: silence to the place's end.
            if placeEnd != Int64.max, placeEnd > position { silence = placeEnd - position }
        }
    }
}

/// Checks every sealed or recovered segment against its journaled SHA-256, then encodes each
/// track, trimmed to the recording's trim time and never past 4 hours, into 16 kHz mono FLAC with Core Audio, proves the decode
/// sample-identical (by PCM SHA-256, streamed), makes the FLAC durable (F_FULLFSYNC) and only
/// then records the upload row with the file's size, SHA-256 and CRC32C. A dual-track
/// recording with clock anchors on both tracks has both tracks laid on one common timeline
/// (`ClockLayout`): the mic's, with silence where the mic was restarted after a route change,
/// and the system track mapped onto it (start offset, drift and its own gaps as silence).
public enum Packager {
    public struct TrackResult: Sendable, Equatable {
        public var track: String
        public var samples: Int64
        public var bytes: Int64
        public var crc32c: String
        public var sha256: String
    }

    /// `cancel` is checked between segments and between every piece encoded, decoded or
    /// hashed, so a Discard during packaging waits for none of it; a cancelled encode removes
    /// its partial FLAC and leaves the recording sealed.
    @discardableResult
    public static func encode(_ journal: RecoveryJournal, _ id: String, cancel: Cancellation) throws -> [TrackResult] {
        guard let rec = try journal.recording(id) else { throw VoiceError.verification("unknown recording") }
        try journal.requireNoWriter(id) // every upload starts here: never under a live writer
        let segs = try journal.segments(id)
        // The trim time counts mic samples.
        let trimFrames = rec.trimAt.map { Int64(($0 * PCM.sampleRate).rounded()) }
        var results: [TrackResult] = []
        var tracks = rec.captureMode.tracks
        let frameCounts = Dictionary(grouping: segs, by: \.track).mapValues { $0.reduce(Int64(0)) { $0 + ($1.framesFinal ?? 0) } }
        func holdUnreadable(_ why: String) throws -> Never {
            try journal.setState(id, .damaged, from: [.sealed], reason: .packaging, error: why)
            throw VoiceError.verification(why)
        }
        // What the person accepted with Upload anyway (`damage_accepted`): a segment whose
        // audio is gone is gone, so it is never a reason to hold the recording again. Holding
        // it would only loop, since the next Upload anyway finds the same loss.
        let accepted = rec.sealedReason == .damageAccepted
        /// Whether `s` gives this recording no audio to send: provably empty (`provenEmpty`),
        /// or, once the damage is accepted, a sealed or recovered segment whose place on its
        /// track holds no frame (recovery found none in its file, or it was sealed empty) or
        /// whose file is provably gone or no longer than its header. A file that cannot be
        /// looked at is never nothing: it is held below, kept as found.
        func holdsNothing(_ s: RecoveryJournal.SegmentRow) -> Bool {
            if CrashRecovery.provenEmpty([s]) { return true }
            guard accepted, s.state == "sealed" || s.state == "recovered" else { return false }
            if (s.framesFinal ?? 0) == 0 { return true }
            let found: stat?
            do { found = try FileProbe.status(s.path) } catch { return false } // could not find out
            guard let st = found else { return true } // provably gone
            return st.st_mode & S_IFMT == S_IFREG && Int64(st.st_size) <= CAFSegmentWriter.headerBytes
        }
        func segments(of track: String) -> [RecoveryJournal.SegmentRow] { segs.filter { $0.track == track } }
        // Only sealed and recovered segments are read below: one still `open` in the journal
        // would be left out of the FLAC unmarked. Unless it provably holds nothing, the
        // recording is held; Upload anyway recovers it first.
        let unsealed = segs.filter { $0.state == "open" }
        if !unsealed.isEmpty, !CrashRecovery.provenEmpty(unsealed) {
            try holdUnreadable(unsealed.map { URL(fileURLWithPath: $0.path).lastPathComponent + " was never sealed" }.joined(separator: "; "))
        }
        // What audio each track has is decided once, from everything there is, proved FLACs
        // first. A track this recording already has a proved FLAC for (an earlier pass encoded
        // and verified it, then stopped before the recording became `encoded`) keeps that file
        // and has audio: it was made from segments that all checked out then, so encoding again
        // could only give the same audio or, with segments lost since, less. Its segments are
        // not needed.
        var proved: [String: TrackResult] = [:]
        let rows = try journal.uploads(id)
        for track in tracks {
            try cancel.check()
            if let row = rows.first(where: { $0.track == track }), let kept = try provedFLAC(row, cancel: cancel) { proved[track] = kept }
        }
        // A track with no proved FLAC and no segment holding anything has no audio: it goes as
        // silence below. No frame counted is not "no audio": a track whose files are not
        // provably empty is held damaged, files kept, since finalize would delete the folder.
        let empty = Set(tracks.filter { proved[$0] == nil && segments(of: $0).allSatisfy(holdsNothing) })
        if empty.count == tracks.count {
            // No track has any audio (nothing was captured, or all of it is lost and the
            // person accepted that): nothing to keep or send, so the recording closes, once
            // its folder proves that too (`finishDiscard`; otherwise it is held damaged).
            try journal.discard(id, reason: .noAudio)
            throw VoiceError.verification(Self.noAudio)
        }
        for track in tracks where proved[track] == nil && !empty.contains(track) && (frameCounts[track] ?? 0) == 0 {
            try holdUnreadable("its \(track) audio cannot be read, though its files are not empty or frames were saved")
        }
        // A system track that never saved a sample (the tap failed to start) uploads as mic
        // only: dual_track must send both tracks, each with samples. One whose audio is lost
        // and accepted goes as silence instead, below.
        if rec.captureMode == .dualTrack, empty.contains("system"), CrashRecovery.provenEmpty(segments(of: "system")) {
            tracks = ["mic"]
            try journal.run("UPDATE recordings SET capture_mode='mic_only' WHERE id=?", [.text(id)])
        }
        // Every source segment must be on disk with the SHA-256 the journal recorded: a missing
        // or changed one would encode into a shorter FLAC that still decodes and round-trips.
        // Only a recording whose damage the person accepted encodes what is there.
        var problems: [String] = []
        var unreadable: [String] = []
        var present: [Int64: Bool] = [:]
        for s in segs where (s.state == "sealed" || s.state == "recovered") && proved[s.track] == nil {
            let url = URL(fileURLWithPath: s.path)
            try cancel.check()
            do {
                // Missing only when the system says there is no such file (`FileProbe`).
                let exists = try FileProbe.exists(s.path)
                present[s.id] = exists
                // A recovered row whose file never appeared and held no durable frame lost nothing.
                if !exists && (s.framesFinal ?? 0) == 0 && (s.sha256 ?? "").isEmpty { continue }
                if !exists {
                    problems.append("\(url.lastPathComponent) missing")
                } else if try FileDigest.sha256Hex(url, cancel: cancel) != s.sha256 {
                    problems.append("\(url.lastPathComponent) changed")
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                unreadable.append("\(url.lastPathComponent) cannot be read (\(LocalStore.describe(error)))")
            }
        }
        // A file there that cannot be read is never encoded around, even once the person
        // accepted the damage: finalize would delete it with the folder. Held, kept as found,
        // with the system's reason, for Reveal Audio, Upload anyway (once readable) or Discard.
        if !unreadable.isEmpty { try holdUnreadable(unreadable.joined(separator: "; ")) }
        if !problems.isEmpty && rec.sealedReason != .damageAccepted {
            let why = problems.joined(separator: "; ")
            try journal.setState(id, .damaged, from: [.sealed], reason: .packaging, error: why)
            throw VoiceError.verification("segments missing or changed: \(why)")
        }
        var alignment: (reference: ClockLayout, system: [ClockPiece])?
        if tracks == ["mic", "system"] {
            let mic = try journal.anchors(id, track: "mic"), sys = try journal.anchors(id, track: "system")
            if !mic.isEmpty && !sys.isEmpty {
                alignment = (ClockLayout(ClockPiece.pieces(AnchorTimeline(mic, discontinuities: try journal.discontinuities(id, track: "mic")))),
                             ClockPiece.pieces(AnchorTimeline(sys, discontinuities: try journal.discontinuities(id, track: "system"))))
            }
        }
        // Every track stops at 4 hours of the timeline it is sent on, the server's limit, trim
        // or not; a trim names a mic sample, which the common timeline may have moved later.
        let trimmed = trimFrames.map { alignment?.reference.outputIndex(ofSample: $0) ?? $0 }
        let maxFrames = min(trimmed ?? RecordingLimits.maxTrackFrames, RecordingLimits.maxTrackFrames)
        // A track left with no audio at all (every segment of it lost in a recording whose
        // damage the person accepted, or none ever saved on a mic) is sent as silence as long
        // as the other track, so the other party's audio still uploads and the transcript has
        // no speech on this one (the server takes a silent track: it finds no speech in it and
        // transcribes the other).
        var silent: [String] = []
        for track in tracks {
            try cancel.check()
            if let kept = proved[track] { results.append(kept); continue }
            if empty.contains(track) { silent.append(track); continue }
            do { results.append(try produce(track, silence: nil)) } catch is NoSamples {
                guard accepted else { throw VoiceError.verification("no \(track) audio recorded") }
                silent.append(track)
            }
        }
        if !silent.isEmpty {
            // Silence as long as the longest track sent, a proved FLAC included. No audio on
            // any track: nothing to send. (That closed the recording above; this is only a
            // file changing under packaging meanwhile.)
            guard let length = results.map(\.samples).max(), length > 0 else { throw VoiceError.verification(Self.noAudio) }
            for track in silent { results.append(try produce(track, silence: length)) }
            results.sort { a, b in tracks.firstIndex(of: a.track)! < tracks.firstIndex(of: b.track)! }
        }
        try journal.setState(id, .encoded, from: [.sealed])
        return results

        /// Encodes `track` (or `silence` samples of silence) to its FLAC and journals the proof.
        func produce(_ track: String, silence: Int64?) throws -> TrackResult {
            // Under names no file has: packaging never removes or replaces a file it did not
            // make in this pass. An earlier pass's unproved FLAC or partial, or a FLAC changed
            // since it was proved, may hold audio no segment still has; it stays until Milton
            // accepts the recording or the person discards it, which remove the whole folder.
            // (The `.flac` ending is how Core Audio picks the file type.)
            var flac: URL, partial: URL
            var n = 1
            repeat {
                let base = n == 1 ? track : "\(track)-\(n)"
                flac = rec.directory.appendingPathComponent("\(base).flac")
                partial = rec.directory.appendingPathComponent("\(base).encoding.flac")
                n += 1
            } while try FileProbe.exists(flac.path) || FileProbe.exists(partial.path)
            // Journaled before the file exists, so Reveal and Discard know it even if encoding
            // fails halfway (Discard also sweeps the folder, `partial` included); its size and
            // digests are filled in once it is proved. No proved FLAC has this row (above).
            try journal.run("""
              INSERT OR REPLACE INTO uploads(recording_id, track, flac_path, flac_bytes, flac_sha256, crc32c, state)
              VALUES(?,?,?,0,'','','pending')
              """, [.text(id), .text(track), .text(flac.path)])
            let result: TrackResult
            do {
                result = try encodeTrack(track, to: partial, silence: silence)
                try Durable.place(partial, at: flac)
            } catch {
                try? FileManager.default.removeItem(at: partial) // this pass's own, never proved
                throw error
            }
            try journal.run("""
              UPDATE uploads SET flac_bytes=?, flac_sha256=?, crc32c=? WHERE recording_id=? AND track=?
              """, [.int(result.bytes), .text(result.sha256), .text(result.crc32c), .text(id), .text(track)])
            return result
        }

        func encodeTrack(_ track: String, to flac: URL, silence: Int64?) throws -> TrackResult {
            let encoder = try FLACCodec.Encoder(url: flac)
            var source = SHA256()
            let reader = TrackReader(segs.filter { $0.track == track && present[$0.id] == true }
                .map { TrackReader.Source(url: URL(fileURLWithPath: $0.path), startSample: $0.startSample, frames: $0.framesFinal) })
            let emit: ([Int16]) throws -> Void = { chunk in
                try cancel.check()
                try encoder.write(chunk)
                source.update(data: PCM.littleEndianBytes(chunk[...]))
            }
            if var left = silence {
                while left > 0 {
                    let n = min(left, 65_536)
                    try emit([Int16](repeating: 0, count: Int(n)))
                    left -= n
                }
            } else if track == "system", let alignment {
                try align(reader, reference: alignment.reference, track: alignment.system, maxFrames: maxFrames, emit)
            } else if let alignment {
                try layOut(reader, alignment.reference, maxFrames: maxFrames, emit)
            } else {
                var remaining = maxFrames
                while remaining > 0 {
                    let chunk = try reader.read(Int(min(65_536, remaining)))
                    if chunk.isEmpty { break }
                    try emit(chunk)
                    remaining -= Int64(chunk.count)
                }
            }
            // A track shorter than one of the encoder's blocks is padded with silence at its end
            // to one block (`FLACCodec.blockFrames`): otherwise its FLAC holds no audio frame at all.
            if encoder.samplesWritten > 0, encoder.samplesWritten < FLACCodec.blockFrames {
                try emit([Int16](repeating: 0, count: Int(FLACCodec.blockFrames - encoder.samplesWritten)))
            }
            let written = encoder.samplesWritten
            encoder.finish()
            guard written > 0 else { throw NoSamples() }
            let decoded = try FLACCodec.decodedPCMDigest(flac, cancel: cancel)
            guard decoded.samples == written, decoded.sha256 == FileDigest.hex(source.finalize()) else {
                throw VoiceError.verification("FLAC round trip mismatch on \(track)")
            }
            guard let si = try FLACCodec.parseStreamInfo(flac), si.isVoiceFormat, si.totalSamples == written else {
                throw VoiceError.verification("FLAC STREAMINFO is not 16 kHz mono 16-bit on \(track)")
            }
            let d = try FileDigest.fileDigests(flac, cancel: cancel)
            guard d.bytes >= RecordingLimits.minTrackBytes, d.bytes <= RecordingLimits.maxTrackBytes else {
                throw VoiceError.verification("\(track) FLAC size \(d.bytes) outside the server's bounds")
            }
            try Durable.fullSync(flac)
            return TrackResult(track: track, samples: written, bytes: d.bytes, crc32c: d.crc32c, sha256: d.sha256)
        }
    }

    /// A track that gave no sample to encode.
    struct NoSamples: Error {}

    /// Why packaging closed a recording (`VoiceError.verification`): no track has any audio.
    public static let noAudio = "no audio recorded"

    /// The FLAC `row` names, when it is the one an earlier pass proved: its journaled size,
    /// SHA-256 and CRC32C (written only after the proof) match the file, and it is the voice
    /// format. Nil when no proof was journaled, the file is absent, or it differs; a file that
    /// cannot be read throws, since "could not find out" is never "not proved", and a proved
    /// file is never encoded over.
    static func provedFLAC(_ row: RecoveryJournal.UploadRow, cancel: Cancellation) throws -> TrackResult? {
        guard row.flacBytes > 0, !row.sha256.isEmpty, !row.crc32c.isEmpty, try FileProbe.exists(row.flacPath) else { return nil }
        let url = URL(fileURLWithPath: row.flacPath)
        let d = try FileDigest.fileDigests(url, cancel: cancel)
        guard d.bytes == row.flacBytes, d.sha256 == row.sha256, d.crc32c == row.crc32c,
              let si = try FLACCodec.parseStreamInfo(url), si.isVoiceFormat else { return nil }
        return TrackResult(track: row.track, samples: si.totalSamples, bytes: d.bytes, crc32c: d.crc32c, sha256: d.sha256)
    }

    /// Streams `reader` (the mic track) onto the common timeline: each stretch on one device
    /// clock where `layout` places it, and silence for the time the mic was not capturing
    /// between them (a device restart after a route change).
    static func layOut(_ reader: TrackReader, _ layout: ClockLayout, maxFrames: Int64, _ emit: ([Int16]) throws -> Void) throws {
        var t: Int64 = 0
        for (j, piece) in layout.pieces.enumerated() {
            var want = min(piece.end.map { $0 - piece.start } ?? .max, maxFrames - t)
            while want > 0 {
                let chunk = try reader.read(Int(min(65_536, want)))
                if chunk.isEmpty { return } // the end of the track
                try emit(chunk)
                want -= Int64(chunk.count)
                t += Int64(chunk.count)
            }
            guard j + 1 < layout.pieces.count else { return }
            var gap = min(layout.outputStart[j + 1] - t, maxFrames - t)
            while gap > 0 {
                let n = min(gap, 65_536)
                try emit([Int16](repeating: 0, count: Int(n)))
                gap -= n
                t += n
            }
            if t >= maxFrames { return }
        }
    }

    /// Streams `reader` (the system track) onto the common timeline: output sample k is the
    /// track's sample heard at the host time of timeline sample k, within the stretch on one
    /// device clock that covers that time (a dropped or repeated sample where the clocks
    /// drift). Before the track started, and while its device was restarting, it is silence;
    /// it ends where the track's audio does. A mapping never resamples across two stretches
    /// and never steps back: a 1 s block takes the fast linear path only when it lies in one
    /// stretch of both tracks, and otherwise maps sample by sample.
    static func align(_ reader: TrackReader, reference: ClockLayout, track: [ClockPiece], maxFrames: Int64,
                      block: Int64 = 16_000, _ emit: ([Int16]) throws -> Void) throws {
        var buffer: [Int16] = []
        var bufStart: Int64 = 0
        var exhausted = false
        var last: Int64 = 0
        /// Sample `idx` of the track, reading forward only; nil past its end.
        func fetch(_ wanted: Int64) throws -> Int16? {
            let idx = max(wanted, last)
            last = idx
            if idx - bufStart > 131_072 { // drop what lies behind, in large steps
                let drop = Int(min(idx - bufStart, Int64(buffer.count)))
                buffer.removeFirst(drop)
                bufStart += Int64(drop)
            }
            while bufStart + Int64(buffer.count) <= idx && !exhausted {
                if buffer.isEmpty && bufStart < idx {
                    let skipped = try reader.read(Int(min(idx - bufStart, 65_536)))
                    if skipped.isEmpty { exhausted = true } else { bufStart += Int64(skipped.count) }
                } else {
                    let more = try reader.read(65_536)
                    if more.isEmpty { exhausted = true } else { buffer += more }
                }
            }
            return idx < bufStart + Int64(buffer.count) ? buffer[Int(idx - bufStart)] : nil
        }
        /// The stretch of the track heard at host time `h`, if any.
        func piece(at h: Double) -> Int? {
            guard let i = track.lastIndex(where: { $0.startHost <= h }) else { return nil }
            return track[i].endHost.map { h < $0 } ?? true ? i : nil
        }
        var k: Int64 = 0
        while k < maxFrames {
            let k1 = min(k + block, maxFrames)
            let len = Int(k1 - k)
            var out: [Int16] = []
            out.reserveCapacity(len)
            let h0 = reference.host(at: k), hLast = reference.host(at: k1 - 1)
            if reference.region(of: k) == reference.region(of: k1 - 1), let p = piece(at: h0), piece(at: hLast) == p {
                let s0 = track[p].index(atHost: h0), sLast = track[p].index(atHost: hLast)
                for i in 0..<len {
                    let idx = len == 1 ? s0 : s0 + Int64(i) * (sLast - s0) / Int64(len - 1)
                    guard let v = try fetch(idx) else { break }
                    out.append(v)
                }
            } else {
                for i in 0..<len {
                    let h = reference.host(at: k + Int64(i))
                    if let p = piece(at: h) {
                        guard let v = try fetch(track[p].index(atHost: h)) else { break }
                        out.append(v)
                    } else {
                        out.append(0) // before the track started, or while its device restarted
                    }
                }
            }
            if !out.isEmpty { try emit(out) }
            if out.count < len { return }
            k = k1
        }
    }
}

/// One stretch of a track on one device clock: samples `start..<end` (`end` nil: to the end of
/// the track), mapped to host time by that clock's anchors and moved by `shift` seconds so it
/// starts exactly where the previous stretch ended unless it truly started later.
struct ClockPiece {
    var start: Int64
    var end: Int64?
    var line: AnchorTimeline
    var shift: Double = 0

    /// A stretch that starts at least this much later than the previous one ended is a real
    /// gap (the device was restarting), filled with silence; anything less is the two clocks'
    /// disagreement, closed. Anchors are buffer timestamps (well under 1 ms) and a device's
    /// drift over a 10 s anchor interval stays near 1 ms (100 ppm), while restarting a device
    /// takes tens of milliseconds or more.
    static let gapTolerance = 0.010

    func host(at sample: Double) -> Double { line.hostSeconds(at: sample) + shift }
    var startHost: Double { host(at: Double(start)) }
    var endHost: Double? { end.map { host(at: Double($0)) } }
    /// The sample heard at host time `h`, kept within this stretch.
    func index(atHost h: Double) -> Int64 {
        let s = Int64(line.sample(atHost: h - shift).rounded())
        return Swift.min(Swift.max(s, start), (end ?? .max) - 1)
    }

    /// A track's stretches, split where a route change gave it a new clock (each new clock's
    /// first anchor starts one), in host order, none starting before the previous one ended.
    static func pieces(_ timeline: AnchorTimeline) -> [ClockPiece] {
        let spans = timeline.spans
        var out: [ClockPiece] = []
        for (i, span) in spans.enumerated() {
            var p = ClockPiece(start: i == 0 ? 0 : span[0].sampleIndex,
                               end: i + 1 < spans.count ? spans[i + 1][0].sampleIndex : nil,
                               line: AnchorTimeline(span))
            if let prevEnd = out.last?.endHost, p.startHost - prevEnd < gapTolerance {
                p.shift = prevEnd - p.startHost
            }
            out.append(p)
        }
        return out
    }
}

/// The common timeline of a dual-track recording: the reference (mic) track's stretches in
/// order, each followed by silence for the time until the next one started.
struct ClockLayout {
    let pieces: [ClockPiece]
    /// The timeline sample where each stretch starts.
    let outputStart: [Int64]

    init(_ pieces: [ClockPiece]) {
        self.pieces = pieces
        var starts: [Int64] = []
        var t: Int64 = 0
        for (j, p) in pieces.enumerated() {
            starts.append(t)
            guard let end = p.end else { break }
            let gap = j + 1 < pieces.count ? pieces[j + 1].startHost - p.host(at: Double(end)) : 0
            t += end - p.start + Swift.max(0, Int64((gap * PCM.sampleRate).rounded()))
        }
        outputStart = starts
    }

    /// The stretch timeline sample `t` falls in (or follows), and whether it is in the
    /// silence after that stretch.
    func region(of t: Int64) -> (piece: Int, silence: Bool) {
        let j = outputStart.lastIndex { $0 <= t } ?? 0
        let p = pieces[j]
        return (j, p.end.map { t - outputStart[j] >= $0 - p.start } ?? false)
    }

    /// The host time of timeline sample `t`: the reference's own clock within a stretch, and
    /// the nominal rate through the silence after it.
    func host(at t: Int64) -> Double {
        let (j, silence) = region(of: t)
        let p = pieces[j], local = t - outputStart[j]
        guard silence, let end = p.end else { return p.host(at: Double(p.start + local)) }
        return p.host(at: Double(end)) + Double(local - (end - p.start)) / PCM.sampleRate
    }

    /// Where the reference's own sample `s` lands on the timeline.
    func outputIndex(ofSample s: Int64) -> Int64 {
        let j = pieces.lastIndex { $0.start <= s } ?? 0
        return outputStart[j] + (s - pieces[j].start)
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

/// Ending the app (Quit, logout, restart or shutdown, which all reach
/// `applicationShouldTerminate`) while a recording may still be open: the app waits for its
/// capture to stop and seal, within a budget, then lets the system go. The app delegate
/// turns `.later` into `.terminateLater` and `reply` into `reply(toApplicationShouldTerminate:)`.
public enum QuitSeal {
    public enum Reply: Equatable, Sendable { case now, later }

    /// 5 s: the sleep seal's own budgets (0.2 s to stop the inputs, 2 s to write what is
    /// queued and seal) with room for the journal commit and a slow disk's full fsync. Chosen
    /// here, not given by macOS: a logout, restart or shutdown waits on it, so it stays
    /// short. A seal still running after it is left to the recovery hold at next launch.
    public static let budget: TimeInterval = 5

    /// With nothing to seal, the app may end now. Otherwise `seal` runs and `reply` is called
    /// exactly once on the main actor: `true` when the seal finished within `budget`, `false`
    /// when the budget ran out first (the app should end anyway; the seal is not awaited).
    @MainActor
    public static func shouldTerminate(sealing: Bool, budget: TimeInterval = QuitSeal.budget,
                                       seal: @escaping @Sendable () async -> Void,
                                       reply: @escaping @MainActor @Sendable (_ sealed: Bool) -> Void) -> Reply {
        guard sealing else { return .now }
        let once = OSAllocatedUnfairLock(initialState: false)
        let answer: @Sendable (Bool) -> Void = { sealed in
            guard once.withLock({ (done: inout Bool) -> Bool in defer { done = true }; return !done }) else { return }
            Task { @MainActor in reply(sealed) }
        }
        Task.detached {
            await seal()
            answer(true)
        }
        Task.detached {
            try? await Task.sleep(nanoseconds: UInt64(budget * 1_000_000_000))
            answer(false)
        }
        return .later
    }
}
