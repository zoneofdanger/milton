import AppKit
import MiltonVoiceCore
import SwiftUI

/// Milton Voice: a menu bar app (LSUIElement), with the library window, the settings window
/// and the floating recording pill.
@main
struct MiltonVoiceApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model: AppModel

    init() {
        // One copy per user: a second would run crash recovery on the first's live recording.
        // A lock that could not be taken at all opens nothing (AppModel needs a held one).
        let lock: Result<InstanceLock, Error>
        do {
            guard let held = try InstanceLock.acquire(directory: try RecoveryJournal.defaultDirectory()) else {
                NSRunningApplication.runningApplications(withBundleIdentifier: "com.meetmilton.voice")
                    .first { $0 != NSRunningApplication.current }?.activate()
                exit(0)
            }
            lock = .success(held)
        } catch { lock = .failure(error) }
        let m = AppModel(instance: lock)
        m.pill = FloatingPillController(model: m)
        AppDelegate.model = m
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

/// Quit, logout, restart and shutdown all ask here. While a recording is open or sealing,
/// the app waits for its seal (`QuitSeal`, at most `QuitSeal.budget`) and then lets the
/// system go, so a normal logout seals the recording instead of leaving it cut short.
final class AppDelegate: NSObject, NSApplicationDelegate {
    @MainActor static var model: AppModel?
    @MainActor private var waiting = false

    @MainActor
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // A second request while waiting (Quit clicked again, or a logout meanwhile) is
        // answered by the reply already pending.
        if waiting { return .terminateLater }
        guard let model = Self.model else { return .terminateNow }
        let reply = QuitSeal.shouldTerminate(sealing: model.hasCaptureToSeal, seal: { await model.sealBeforeQuit() }) { _ in
            // Sealed, or the budget ran out: either way the app ends, and a recording still
            // sealing is held by crash recovery at next launch.
            sender.reply(toApplicationShouldTerminate: true)
        }
        if reply == .now { return .terminateNow }
        waiting = true
        return .terminateLater
    }
}
