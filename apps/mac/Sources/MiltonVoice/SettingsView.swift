import AppKit
import MiltonVoiceCore
import SwiftUI

/// Account, sync folder, recording defaults, AI access and quota.
struct SettingsView: View {
    @Bindable var model: AppModel
    @State private var key = ""

    var body: some View {
        Form {
            Section("Account") {
                if let who = model.signedIn {
                    LabeledContent("Signed in", value: model.accountKey == nil ? "\(who) (not yet confirmed by Milton)" : who)
                    Button("Sign out", role: .destructive) { model.signOut() }
                } else {
                    Button("Sign in with Milton…") { model.signInWithBrowser() }
                    HStack {
                        SecureField("Or paste a Read and write connection key (mk_…)", text: $key)
                        Button("Use key") { model.signIn(connectionKey: key); key = "" }.disabled(!key.hasPrefix("mk_"))
                    }
                }
            }
            Section("Transcripts") {
                LabeledContent("Folder") { Text(model.transcriptsFolder.path).font(Theme.mono(11)).lineLimit(1).truncationMode(.middle) }
                HStack {
                    Button("Choose…", action: chooseFolder)
                    Button("Open") { model.openTranscriptsFolder() }
                    Button("Sync Now") { Task { await model.syncNow(retryParked: true) } }.disabled(model.signedIn == nil)
                }
                Text("Your edits are never overwritten: an update to a file you changed is saved beside it as .conflict-….md.")
                    .font(.caption).foregroundStyle(Theme.muted)
            }
            if let s = model.settings {
                Section("Recordings") {
                    Picker("Keep audio", selection: Binding(get: { s.defaultAudioRetention }, set: { model.update(SettingsChange(defaultAudioRetention: $0)) })) {
                        Text("Keep").tag("keep")
                        Text("30 days").tag("30d")
                        Text("Delete after transcription").tag("delete_after_stt")
                    }
                    Toggle("Let my AIs read transcripts through MCP", isOn: Binding(
                        get: { s.mcpTranscriptsEnabled }, set: { model.update(SettingsChange(mcpTranscriptsEnabled: $0)) }))
                    LabeledContent("This period") {
                        Text("\(s.quota.usedSeconds / 60) of \(s.quota.allowedSeconds / 60) min used, \(s.quota.remainingSeconds / 60) left")
                            .font(Theme.mono(11))
                    }
                }
            }
            if let e = model.lastError {
                Text(e).font(.caption).foregroundStyle(Theme.stampRed)
            }
        }
        .formStyle(.grouped)
        .frame(width: 520)
        .task { await model.loadSettings() }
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
