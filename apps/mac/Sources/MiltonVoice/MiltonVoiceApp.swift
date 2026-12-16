import AppKit
import MiltonVoiceCore
import SwiftUI

/// Milton Voice: a menu bar app (LSUIElement), with the library window, the settings window
/// and the floating recording pill.
@main
struct MiltonVoiceApp: App {
    @State private var model: AppModel

    init() {
        // One copy per user: a second would run crash recovery on the first's live recording.
        var lock: InstanceLock?
        if let dir = try? RecoveryJournal.defaultDirectory() {
            do {
                lock = try InstanceLock.acquire(directory: dir)
                if lock == nil {
                    NSRunningApplication.runningApplications(withBundleIdentifier: "com.meetmilton.voice")
                        .first { $0 != NSRunningApplication.current }?.activate()
                    exit(0)
                }
            } catch { lock = nil }
        }
        let m = AppModel(instanceLock: lock)
        m.pill = FloatingPillController(model: m)
        _model = State(initialValue: m)
    }

    var body: some Scene {
        MenuBarExtra {
            MenuBarView(model: model)
        } label: {
            Image(systemName: model.isRecording ? "record.circle.fill" : "waveform")
                .accessibilityLabel(model.isRecording ? "Milton Voice, recording" : "Milton Voice")
        }
        .menuBarExtraStyle(.window)

        Window("Milton Voice Library", id: "library") {
            LibraryWindowView(model: model)
        }
        .keyboardShortcut("l")
        .defaultSize(width: 980, height: 640)

        Settings {
            SettingsView(model: model)
        }
    }
}
