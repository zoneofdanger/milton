// Test helper for CrashRecoveryTests, never bundled into the app: writes a dual-track
// recording of the deterministic test signal into 2 s segments, checkpointing, until the
// test SIGKILLs it. Usage: MiltonVoiceCrashWriter <journal-dir> <recording-id>
import Foundation
import MiltonVoiceCore
import MiltonVoiceTestSupport

let args = CommandLine.arguments
guard args.count == 3 else {
    FileHandle.standardError.write(Data("usage: MiltonVoiceCrashWriter <journal-dir> <recording-id>\n".utf8))
    exit(64)
}
do {
    let journal = try RecoveryJournal(directory: URL(fileURLWithPath: args[1]))
    let session = try RecordingSession(journal: journal, id: args[2], captureMode: .dualTrack, segmentSeconds: 2)
    // An odd write size with a pause between writes, so the kill can land mid-frame. Debug
    // builds only (as the tests run): a release build has no such controls.
    #if DEBUG
    session.writeGranularity = 1001
    session.interWriteDelayMicros = 1_500
    #endif
    var index: Int64 = 0
    var iteration = 0
    print("READY"); fflush(stdout)
    while true {
        for track in session.tracks {
            try session.append(track: track, samples: TestSignal.block(track: track, from: index, count: 1600))
        }
        if iteration % 10 == 0 {
            // One host time for both tracks: they share a clock here, so packaging (which maps
            // the system track onto the mic's timeline) must leave the signal untouched.
            let host = HostClock.now
            for track in session.tracks { try session.addAnchor(track: track, sampleIndex: index, hostTime: host) }
        }
        index += 1600
        iteration += 1
        if iteration % 4 == 0 { try session.checkpoint() }
        usleep(2_000)
    }
} catch {
    FileHandle.standardError.write(Data("crash writer: \(error)\n".utf8))
    exit(1)
}
