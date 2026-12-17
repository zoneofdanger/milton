import AppKit
import MiltonVoiceCore
import SwiftUI

/// Account, sync folder, recording defaults, AI access and quota. What each action came to
/// is shown beside its control.
struct SettingsView: View {
    @Bindable var model: AppModel
    /// Where an action's result is shown: beside the control that ran it.
    private enum Slot { case account, transcripts, recordings }
    @State private var notes: [Slot: ActionResult] = [:]
    @State private var busy = false

    /// Runs one action at a time and keeps what it came to in its slot.
    private func run(_ slot: Slot, _ action: @escaping () async -> ActionResult) {
        busy = true
        notes[slot] = nil
        Task {
            notes[slot] = await action()
            busy = false
        }
    }

    @State private var signInAttempt = 0

    private func signIn() {
        signInAttempt += 1
        let attempt = signInAttempt
        notes[.account] = .done("Finish signing in in your browser.")
        Task {
            let result = await model.signInWithBrowser()
            if attempt == signInAttempt { notes[.account] = result }
        }
    }

    var body: some View {
        Form {
            Section("Account") {
                if let who = model.signedIn {
                    LabeledContent("Signed in", value: model.accountKey == nil ? "\(who) (not yet confirmed by Milton)" : who)
                    Button("Sign out", role: .destructive) { run(.account) { await model.signOut() } }.disabled(busy)
                } else {
                    // Never disabled while a sign-in waits on the browser: another click starts
                    // over, and only the newest attempt's result is shown.
                    Button("Sign in with Milton…", action: signIn)
                }
                ActionNote(result: notes[.account])
            }
            Section("Transcripts") {
                LabeledContent("Folder") { Text(model.transcriptsFolder.path).font(Theme.mono(11)).lineLimit(1).truncationMode(.middle) }
                HStack {
                    Button("Choose…", action: chooseFolder)
                    Button("Open") { run(.transcripts) { await model.openTranscriptsFolder() } }
                    Button("Sync Now") { run(.transcripts) { await model.syncNowPressed() } }
                        .disabled(model.accountKey == nil || busy)
                }
                ActionNote(result: notes[.transcripts])
                Text("Your edits are never overwritten: an update to a file you changed is saved beside it as .conflict-….md.")
                    .font(.caption).foregroundStyle(Theme.muted)
            }
            if let s = model.settings {
                Section("Recordings") {
                    Picker("Keep audio", selection: Binding(get: { s.defaultAudioRetention }, set: { value in
                        run(.recordings) { await model.update(SettingsChange(defaultAudioRetention: value)) }
                    })) {
                        Text("Keep").tag("keep")
                        Text("30 days").tag("30d")
                        Text("Delete after transcription").tag("delete_after_stt")
                    }
                    Toggle("Let my AIs read transcripts through MCP", isOn: Binding(get: { s.mcpTranscriptsEnabled }, set: { value in
                        run(.recordings) { await model.update(SettingsChange(mcpTranscriptsEnabled: value)) }
                    }))
                    LabeledContent("This period") {
                        Text("\(s.quota.usedSeconds / 60) of \(s.quota.allowedSeconds / 60) min used, \(s.quota.remainingSeconds / 60) left")
                            .font(Theme.mono(11))
                    }
                    ActionNote(result: notes[.recordings])
                }
                .disabled(busy)
            } else if model.accountKey != nil, let failed = notes[.recordings] {
                Section("Recordings") { ActionNote(result: failed) }
            }
            ForEach(model.notices, id: \.self) { Text($0).font(.caption).foregroundStyle(Theme.stampRed) }
        }
        .formStyle(.grouped)
        .frame(width: 520)
        .task(id: model.accountKey) {
            notes[.transcripts] = nil // about the previous account's sync
            let result = await model.loadSettings()
            notes[.recordings] = result.failed ? result : nil
        }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.directoryURL = model.transcriptsFolder
        if panel.runModal() == .OK, let url = panel.url { model.transcriptsFolder = url }
    }
}
