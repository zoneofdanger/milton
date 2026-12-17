import MiltonVoiceCore
import SwiftUI

/// One recording held on this Mac for the person (paused over quota, upload stopped, damaged
/// by a crash, or deleted on Milton), with what it waits for and what they can do: Retry (or
/// Upload anyway / Upload again), Reveal Audio, and Discard after a confirmation. A recording
/// made while signed out offers "Add to this account" instead of Retry. One whose discard
/// could not delete every file says why and offers Delete again.
struct HeldRecordingRow: View {
    @Bindable var model: AppModel
    let recording: RecoveryJournal.Recording
    /// Another account's recording: shown, never uploaded here.
    var otherAccount = false
    /// Made while signed out: it uploads only once the person adds it to an account.
    var unowned: Bool { recording.accountKey == nil }
    /// Discarded or deleted, with files left that could not be removed yet.
    var pendingCleanup: Bool { recording.state == .discarding }
    @State private var confirmDiscard = false

    var body: some View {
        if pendingCleanup { cleanupRow } else { heldRow }
    }

    private var cleanupRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(recording.title ?? "Recording").lineLimit(1)
            Text(AppModel.status(recording)).font(.caption).foregroundStyle(Theme.stampRed).lineLimit(3)
            HStack(spacing: 10) {
                Button("Delete again") { model.discard(recording.id) }
                Button("Reveal Audio") { model.revealAudio(recording.id) }
            }
            .font(.caption.weight(.semibold))
            .controlSize(.small)
        }
    }

    private var heldRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(recording.title ?? "Recording").lineLimit(1)
                Spacer()
                Text(ISO8601.date(recording.recordedAt)?.formatted(date: .abbreviated, time: .shortened) ?? "")
                    .font(Theme.mono(10)).foregroundStyle(Theme.muted)
            }
            Text(otherAccount ? (model.accountKey == nil ? "Recorded under a Milton account: sign in to it to upload."
                    : "Recorded under another Milton account: sign in to it to upload.")
                : unowned ? "Recorded while signed out: add it to your account to upload it." : AppModel.status(recording))
                .font(.caption).foregroundStyle(otherAccount || unowned ? Theme.muted : Theme.stampRed).lineLimit(3)
            HStack(spacing: 10) {
                if recording.state == .recording {
                    // Being recorded or saved: nothing to do until its writer is done.
                } else if unowned {
                    Button("Add to this account") { model.answerUnowned(add: true, only: recording.id) }
                        .disabled(model.accountKey == nil)
                } else if !otherAccount {
                    Button(AppModel.retryLabel(recording)) { model.retry(recording.id) }
                }
                Button("Reveal Audio") { model.revealAudio(recording.id) }
                Spacer()
                if recording.state != .recording {
                    Button("Discard…", role: .destructive) { confirmDiscard = true }
                }
            }
            .font(.caption.weight(.semibold))
            .controlSize(.small)
        }
        .confirmationDialog("Discard this recording's audio from this Mac?", isPresented: $confirmDiscard) {
            Button("Discard", role: .destructive) { model.discard(recording.id) }
            if canDeleteEverywhere {
                Button("Delete everywhere", role: .destructive) { Task { await model.delete(recording.serverID) } }
            }
        } message: {
            Text(discardMessage)
        }
    }

    /// Milton may hold a copy, and it is the signed-in account's: Delete everywhere removes it
    /// there too.
    private var canDeleteEverywhere: Bool {
        recording.miltonCopy == .mayHave && !otherAccount && !unowned && model.accountKey != nil
    }

    /// What Discard does to the copies there are (`Recording.miltonCopy`).
    private var discardMessage: String {
        switch recording.miltonCopy {
        case .none: "Milton never received this audio. Discarding deletes the only copy."
        case .gone: "Milton no longer has this audio. Discarding deletes the only copy."
        case .mayHave where canDeleteEverywhere:
            "Milton may have this audio too. Discard removes only this Mac's copy; Delete everywhere also removes it from Milton."
        case .mayHave: "Milton may have this audio too. Discard removes only this Mac's copy."
        }
    }
}
