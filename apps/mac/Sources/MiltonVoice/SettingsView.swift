import AppKit
import MiltonVoiceCore
import SwiftUI

/// Account, sync folder, recording defaults, AI access and quota. What each action came to
/// is shown beside its control, kept in the model (`AppModel.perform`) so closing the window
/// while one runs, or the sign-out it ran, loses nothing: a failure that finishes with the
/// window closed is listed in the menu too.
struct SettingsView: View {
    @Bindable var model: AppModel
    /// Where an action's result is shown: beside the control that ran it.
    private enum Slot: String { case account, transcripts, recordings }
    private func note(_ slot: Slot) -> ActionResult? { model.notes["settings:\(slot.rawValue)"] }
    private var busy: Bool { model.isBusy("settings") }

    /// Runs one action at a time and keeps what it came to in its slot.
    private func run(_ slot: Slot, _ action: @escaping @MainActor () async -> ActionResult) {
        guard !busy else { return }
        let model = model
        model.perform("settings:\(slot.rawValue)", title: "Settings", stillShown: { model.settingsOpen }, action)
    }

    private func signIn() { model.signInPressed() }

    var body: some View {
        Form {
            Section("Account") {
                if let who = model.signedIn {
                    LabeledContent("Signed in", value: model.accountKey == nil ? "\(who) (not yet confirmed by Milton)" : who)
                    // Signs out the sign-in shown when pressed, never a newer one.
                    Button("Sign out", role: .destructive) {
                        let generation = model.authGeneration
                        run(.account) { await model.signOut(generation: generation) }
                    }
                    .disabled(busy)
                } else {
                    // Never disabled while a sign-in waits on the browser: another click starts
                    // over, and only the newest attempt's result is shown.
                    Button("Sign in with Milton…", action: signIn)
                }
                ActionNote(result: note(.account))
            }
            Section("Transcripts") {
                LabeledContent("Folder") { Text(model.transcriptsFolder.path).font(Theme.mono(11)).lineLimit(1).truncationMode(.middle) }
                HStack {
                    Button("Choose…", action: chooseFolder)
                    Button("Open") { let folder = model.transcriptsFolder; run(.transcripts) { await model.openTranscriptsFolder(folder) } }
                    Button("Sync Now") { let account = model.accountKey; run(.transcripts) { await model.syncNowPressed(account: account) } }
                        .disabled(model.accountKey == nil || busy)
                }
                ActionNote(result: note(.transcripts))
                Text("Your edits are never overwritten: an update to a file you changed is saved beside it as .conflict-….md.")
                    .font(.caption).foregroundStyle(Theme.muted)
            }
            if let s = model.settings {
                Section("Recordings") {
                    // A change is made for the account shown when it is made.
                    Picker("Keep audio", selection: Binding(get: { s.defaultAudioRetention }, set: { value in
                        let account = model.accountKey
                        run(.recordings) { await model.update(SettingsChange(defaultAudioRetention: value), account: account) }
                    })) {
                        Text("Keep").tag("keep")
                        Text("30 days").tag("30d")
                        Text("Delete after transcription").tag("delete_after_stt")
                    }
                    Toggle("Let my AIs read transcripts through MCP", isOn: Binding(get: { s.mcpTranscriptsEnabled }, set: { value in
                        let account = model.accountKey
                        run(.recordings) { await model.update(SettingsChange(mcpTranscriptsEnabled: value), account: account) }
                    }))
                    LabeledContent("This period") {
                        Text("\(s.quota.usedSeconds / 60) of \(s.quota.allowedSeconds / 60) min used, \(s.quota.remainingSeconds / 60) left")
                            .font(Theme.mono(11))
                    }
                    ActionNote(result: note(.recordings))
                }
                .disabled(busy)
            } else if model.accountKey != nil, let failed = note(.recordings) {
                Section("Recordings") { ActionNote(result: failed) }
            }
            ForEach(model.notices, id: \.self) { Text($0).font(.caption).foregroundStyle(Theme.stampRed) }
        }
        .formStyle(.grouped)
        .frame(width: 520)
        .onAppear { model.settingsOpen = true }
        .onDisappear { model.settingsOpen = false }
        .task(id: model.accountKey) {
            model.setNote("settings:transcripts", nil) // about the previous account's sync
            let result = await model.loadSettings()
            guard !Task.isCancelled else { return } // the account changed meanwhile: its own task says
            model.setNote("settings:recordings", result.failed ? result : nil)
        }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.directoryURL = model.transcriptsFolder
        if panel.runModal() == .OK, let url = panel.url { run(.transcripts) { await model.chooseTranscriptsFolder(url) } }
    }
}
