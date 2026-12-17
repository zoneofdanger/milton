import Foundation
import os

/// Long file work (packaging, crash recovery, file digests) runs here: on a dispatch queue of
/// its own, never on Swift's shared cooperative threads (a 4-hour recording's packaging reads
/// and hashes about a gigabyte, and a stalled disk would hold a shared thread for as long) and
/// never on an actor's queue, so the actor that asked stays free while it runs (Discard reaches
/// the uploader in the middle of packaging).
///
/// Cancelling the awaiting task asks the work to stop (`Cancellation`). The work cannot ignore
/// that silently: every long helper it can call (`FileDigest.sha256Hex(_:cancel:)`,
/// `fileDigests`, `FLACCodec.decodedPCMDigest`, `Packager.encode`, `CrashRecovery.recover`
/// and `recoverAll`, the uploader's intactness checks) takes the token as a required
/// argument and checks it between files and pieces, and once the token is set `run` throws
/// `CancellationError` whatever the work returned, so a caller never takes a cancelled
/// check's answer for a real one.
public enum FileWork {
    /// Concurrent: two recordings may package at once. Its threads are dispatch's, which grow
    /// past a blocked one, unlike the cooperative pool.
    static let queue = DispatchQueue(label: "com.meetmilton.voice.filework", qos: .utility, attributes: .concurrent)

    public static func run<T: Sendable>(_ work: @escaping @Sendable (Cancellation) throws -> T) async throws -> T {
        let token = Cancellation()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { c in
                queue.async {
                    c.resume(with: Result {
                        let result = try work(token)
                        try token.check()
                        return result
                    })
                }
            }
        } onCancel: { token.cancel() }
    }
}

/// A request to stop long file work, checked between pieces of it. In the app only
/// `FileWork.run` makes one (tests make their own).
public final class Cancellation: Sendable {
    private let flag = OSAllocatedUnfairLock(initialState: false)
    init() {}
    public func cancel() { flag.withLock { $0 = true } }
    public var isCancelled: Bool { flag.withLock { $0 } }
    /// Throws `CancellationError` once cancelled.
    public func check() throws { if isCancelled { throw CancellationError() } }
}
