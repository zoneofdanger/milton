import AppKit
import MiltonVoiceCore
import SwiftUI

/// The menu bar dropdown: start or stop, capture mode, permission health, upload and quota
/// status, recordings held on this Mac with their actions, five recent recordings, and the ways out (library, folder, settings, quit).
struct MenuBarView: View {
    @Bindable var model: AppModel
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettingsScene

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: model.toggleRecording) {
                HStack {
                    Circle().fill(model.isRecording ? Theme.stampRed : Theme.muted).frame(width: 8, height: 8)
                    Text(model.isRecording ? "Stop recording" : model.isStarting ? "Starting…" : "Start recording").fontWeight(.medium)
                    Spacer()
                    if let start = model.recordingStartedAt, model.isRecording {
                        TimelineView(.periodic(from: .now, by: 1)) { ctx in
                            Text(clock(ctx.date.timeIntervalSince(start))).font(Theme.mono(11)).foregroundStyle(Theme.muted)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
            .keyboardShortcut("r")
            .disabled(model.isStarting || model.isQuitting || model.store == nil)

            if let why = model.unavailable {
                Text(why).font(.caption).foregroundStyle(Theme.stampRed)
                    .padding(8).frame(maxWidth: .infinity, alignment: .leading).background(Theme.sheetBar)
            }

            Picker("Capture", selection: $model.captureMode) {
                Text("Dual track").tag(CaptureMode.dualTrack)
                Text("Mic only").tag(CaptureMode.micOnly)
            }
            .pickerStyle(.segmented)
            .disabled(model.isRecording || model.isStarting)
            .labelsHidden()

            if let problem = model.permissionProblem {
                banner(problem, action: "Open System Settings", model.openPrivacySettings)
            }
            if model.signedIn == nil {
                banner("Sign in to upload and sync transcripts.", action: "Settings…") { openSettings() }
            }

            HStack {
                Text(model.statusLine).font(Theme.mono(11)).foregroundStyle(Theme.muted)
                Spacer()
                if let q = model.settings?.quota {
                    Text("\(q.remainingSeconds / 60) min left").font(Theme.mono(11)).foregroundStyle(Theme.muted)
                }
            }
            if model.askToAddUnowned {
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(model.unowned.count) recording(s) were made on this Mac while signed out. Add them to this account to upload them?")
                        .font(.caption)
                    HStack {
                        // The answer covers the recordings the question listed, for the account
                        // shown, both taken when it is pressed.
                        Button("Add to this account") { answerUnowned(add: true) }
                            .font(.caption.weight(.semibold)).foregroundStyle(Theme.stampRed)
                        Button("Not now") { answerUnowned(add: false) }
                            .font(.caption)
                    }
                    .disabled(model.isBusy("unowned"))
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.sheetBar)
            }
            // Outside the question, which an answer (or an account switch) takes away.
            ActionNote(result: model.notes["unowned"])
            ForEach(model.outcomes) { OutcomeRow(model: model, outcome: $0) }
            ForEach(model.stillOnMilton) { StillOnMiltonRow(model: model, item: $0) }
            ForEach(model.cleanup + model.attention + model.unowned, id: \.id) { r in
                // Its state (the Discard question and what it acts on) belongs to the account
                // shown: discarded when that changes.
                HeldRecordingRow(model: model, recording: r).id(model.accountKey)
            }
            if !model.otherAccount.isEmpty {
                Text(model.accountKey == nil ? "\(model.otherAccount.count) recording(s) wait on this Mac for their Milton account: sign in to upload."
                    : "\(model.otherAccount.count) recording(s) from another account wait on this Mac.")
                    .font(.caption).foregroundStyle(Theme.muted)
            }
            ForEach(model.notices, id: \.self) { Text($0).font(.caption).foregroundStyle(Theme.stampRed).lineLimit(3) }

            Divider()
            Text("Recent").font(.caption).foregroundStyle(Theme.muted)
            if model.recent.isEmpty {
                Text(model.accountKey == nil ? "Sign in to see your recordings" : "No recordings yet")
                    .font(.caption).foregroundStyle(Theme.muted)
            }
            ForEach(model.recent) { r in
                Button {
                    model.libraryOpenRequest = r.id // opens on this recording, not just the window
                    openWindow(id: "library")
                    NSApp.activate(ignoringOtherApps: true)
                } label: {
                    HStack {
                        Text(r.title ?? "Untitled recording").lineLimit(1)
                        Spacer()
                        Text(r.status ?? "").font(Theme.mono(10)).foregroundStyle(Theme.muted)
                    }
                }
                .buttonStyle(.plain)
            }

            Divider()
            Button("Open Library") { openWindow(id: "library"); NSApp.activate(ignoringOtherApps: true) }
                .keyboardShortcut("l")
            Button("Open ~/Transcripts") {
                let folder = model.transcriptsFolder
                model.perform("folder", title: "Open ~/Transcripts") { await model.openTranscriptsFolder(folder) }
            }
            ActionNote(result: model.notes["folder"])
            Button("Settings…") { openSettings() }.keyboardShortcut(",")
            Button("Quit Milton Voice") { model.quit() }
            .keyboardShortcut("q")
            .disabled(model.isQuitting)
        }
        .buttonStyle(.plain)
        .padding(14)
        .frame(width: 300)
        .background(Theme.surface)
        .foregroundStyle(Theme.ink)
        .task {
            await model.refreshLocal()
            await model.refreshSettingsIfStale()
        }
    }

    private func answerUnowned(add: Bool) {
        let model = model, ids = model.unowned.map(\.id), account = model.accountKey
        model.perform("unowned", title: "Recordings made while signed out") {
            await model.answerUnowned(add: add, ids: ids, question: true, account: account)
        }
    }

    /// Opens Settings in front: SwiftUI's own action (since macOS 14 the
    /// `showSettingsWindow:` selector only logs "Please use SettingsLink"), after activating
    /// the app, which as a menu bar app is not active, so the window does not open behind
    /// the app in front.
    private func openSettings() {
        NSApp.activate(ignoringOtherApps: true)
        openSettingsScene()
    }

    private func banner(_ text: String, action: String, _ run: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(text).font(.caption)
            Button(action, action: run).font(.caption.weight(.semibold)).foregroundStyle(Theme.stampRed)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sheetBar)
    }
}
