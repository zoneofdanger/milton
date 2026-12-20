// swift-tools-version: 6.0
// Milton Voice for macOS: records a call (mic and system audio), keeps it durable on
// disk, uploads it to the voice API and syncs transcripts to ~/Transcripts.
// Apple system frameworks and sqlite3 only; no third-party packages (docs/mac.md).
import PackageDescription

let package = Package(
    name: "MiltonVoice",
    platforms: [.macOS("14.2")],
    products: [
        .executable(name: "MiltonVoice", targets: ["MiltonVoice"]),
        .library(name: "MiltonVoiceCore", targets: ["MiltonVoiceCore"]),
    ],
    targets: [
        // Capture, journal, FLAC, auth, API, upload and sync: everything testable headlessly.
        .target(
            name: "MiltonVoiceCore",
            linkerSettings: [
                .linkedFramework("AVFoundation"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("AudioToolbox"),
                .linkedFramework("Accelerate"),
                .linkedFramework("AppKit"),
                .linkedFramework("Network"),
                .linkedFramework("Security"),
                .linkedLibrary("sqlite3"),
            ]
        ),
        // The menu bar app (SwiftUI + AppKit). scripts/bundle-app.sh wraps it in a .app.
        .executableTarget(
            name: "MiltonVoice",
            dependencies: ["MiltonVoiceCore"]
        ),
        // Test helper only, never bundled: writes a recording until the crash test SIGKILLs it.
        .executableTarget(
            name: "MiltonVoiceCrashWriter",
            dependencies: ["MiltonVoiceCore", "MiltonVoiceTestSupport"]
        ),
        // What the tests and the crash writer share (the deterministic test signal): never
        // linked into the app.
        .target(
            name: "MiltonVoiceTestSupport",
            path: "Tests/MiltonVoiceTestSupport"
        ),
        // The core's tests, and the app's `AppModel` on the same fakes (`@testable import
        // MiltonVoice`, the executable target, in AppModelTests.swift).
        .testTarget(
            name: "MiltonVoiceCoreTests",
            dependencies: ["MiltonVoiceCore", "MiltonVoice", "MiltonVoiceCrashWriter", "MiltonVoiceTestSupport"]
        ),
    ]
)
