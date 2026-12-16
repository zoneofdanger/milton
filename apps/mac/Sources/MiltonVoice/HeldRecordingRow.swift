import MiltonVoiceCore
import SwiftUI

/// One recording held on this Mac for the person (paused over quota, upload stopped, damaged
/// by a crash, or deleted on Milton), with what it waits for and what they can do: Retry (or
/// Upload anyway / Upload again), Reveal Audio, and Discard after a confirmation.
struct HeldRecordingRow: View {
    @Bindable var model: AppModel
    let recording: RecoveryJournal.Recording
    /// Another account's recording: shown, never uploaded here.
    var otherAccount = false
    @State private var confirmDiscard = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(recording.title ?? "Recording").lineLimit(1)
                Spacer()
                Text(ISO8601.date(recording.recordedAt)?.formatted(date: .abbreviated, time: .shortened) ?? "")
                    .font(Theme.mono(10)).foregroundStyle(Theme.muted)
            }
            Text(otherAccount ? "Recorded under another Milton account: sign in to it to upload." : AppModel.status(recording))
                .font(.caption).foregroundStyle(otherAccount ? Theme.muted : Theme.stampRed).lineLimit(3)
            HStack(spacing: 10) {
                if !otherAccount { Button(AppModel.retryLabel(recording)) { model.retry(recording.id) } }
                Button("Reveal Audio") { model.revealAudio(recording.id) }
                Spacer()
                Button("Discard…", role: .destructive) { confirmDiscard = true }
            }
            .font(.caption.weight(.semibold))
            .controlSize(.small)
        }
        .confirmationDialog("Discard this recording's audio from this Mac?", isPresented: $confirmDiscard) {
            Button("Discard", role: .destructive) { model.discard(recording.id) }
        } message: {
            Text("Milton never received this audio. Discarding deletes the only copy.")
        }
    }
}
