import MiltonVoiceCore
import SwiftUI

/// One recording held on this Mac for the person (paused over quota, upload stopped, damaged
/// by a crash, or deleted on Milton), with what it waits for and what they can do: its upload
/// action when one can succeed (`Recording.uploadAction`), Reveal Audio, and Discard after a
/// confirmation. A recording
/// made while signed out offers "Add to this account" instead of Retry. One whose discard
/// could not delete every file says why and offers Delete again. What each action came to is
/// shown under the row, and its buttons are off while one runs; both are kept in the model
/// (`AppModel.perform`), so a result whose action removed the row is listed instead.
struct HeldRecordingRow: View {
    @Bindable var model: AppModel
    let recording: RecoveryJournal.Recording
    /// Another account's recording: shown, never uploaded here.
    var otherAccount = false
    /// Made while signed out: it uploads only once the person adds it to an account.
    var unowned: Bool { recording.accountKey == nil }
    /// Discarded or deleted, or uploaded (Milton accepted it), with files left that could not
    /// be removed yet.
    var pendingCleanup: Bool { recording.state == .discarding || recording.state == .finalized }
    /// Still `recording` with no writer in this copy: a crash left it open and no recovery
    /// pass has held it yet (or one could not). Reveal Audio and Discard are offered.
    var leftOpen: Bool { model.leftOpen.contains(recording.id) }
    /// Being recorded or saved by this copy now: nothing to do until its writer is done.
    var live: Bool { recording.state == .recording && !leftOpen }
    /// What the Discard question acts on, fixed when the person chose Discard… and shown by
    /// the question until they answer it: the recording (by its local id), the account shown
    /// and whether Delete everywhere is offered, with the words that went with them.
    @State private var discardTarget: DiscardTarget?
    struct DiscardTarget {
        let localID: String
        let account: String?
        let deleteEverywhere: Bool
        let message: String
    }
    /// What the last action on this row came to.
    private var note: ActionResult? { model.notes[recording.id] }
    private var busy: Bool { model.isBusy(recording.id) }

    /// Runs one action at a time; the model keeps what it came to. Each caller takes what its
    /// action acts on (the local id, the account shown) when it is pressed.
    private func run(_ action: @escaping @MainActor () async -> ActionResult) {
        model.perform(on: recording, action)
    }

    var body: some View {
        if pendingCleanup { cleanupRow } else { heldRow }
    }

    private var cleanupRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(recording.title ?? "Recording").lineLimit(1)
            Text(AppModel.status(recording)).font(.caption).foregroundStyle(Theme.stampRed).lineLimit(3)
            HStack(spacing: 10) {
                Button(recording.state == .finalized ? "Remove again" : "Delete again") { let id = recording.id; run { await model.discard(id) } }
                Button("Reveal Audio") { let id = recording.id; run { await model.revealAudio(id) } }
            }
            .font(.caption.weight(.semibold))
            .controlSize(.small)
            .disabled(busy)
            ActionNote(result: note)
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
                : unowned ? "Recorded while signed out: add it to your account to upload it." : AppModel.status(recording, leftOpen: leftOpen))
                .font(.caption).foregroundStyle(otherAccount || unowned ? Theme.muted : Theme.stampRed).lineLimit(3)
            HStack(spacing: 10) {
                if recording.state == .recording {
                    // Being recorded or saved, or left open for the next recovery pass to hold:
                    // nothing to upload yet.
                } else if unowned {
                    Button("Add to this account") {
                        let id = recording.id, account = model.accountKey
                        run { await model.answerUnowned(add: true, ids: [id], question: false, account: account) }
                    }
                    .disabled(model.accountKey == nil)
                } else if !otherAccount, let action = recording.uploadAction {
                    Button(action.label) { let id = recording.id, account = model.accountKey; run { await model.retry(id, account: account) } }
                }
                Button("Reveal Audio") { let id = recording.id; run { await model.revealAudio(id) } }
                Spacer()
                if !live {
                    Button("Discard…", role: .destructive) {
                        discardTarget = DiscardTarget(localID: recording.id, account: model.accountKey,
                                                      deleteEverywhere: canDeleteEverywhere, message: discardMessage)
                    }
                }
            }
            .font(.caption.weight(.semibold))
            .controlSize(.small)
            .disabled(busy)
            ActionNote(result: note)
        }
        .confirmationDialog("Discard this recording's audio from this Mac?",
                            isPresented: Binding(get: { discardTarget != nil }, set: { if !$0 { discardTarget = nil } }),
                            presenting: discardTarget) { target in
            Button("Discard", role: .destructive) { run { await model.discard(target.localID) } }
            if target.deleteEverywhere {
                Button("Delete everywhere", role: .destructive) {
                    run { await model.deleteHeld(target.localID, account: target.account) }
                }
            }
        } message: { target in
            Text(target.message)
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
        case .gone where recording.holdReason == .noLocalAudio:
            "Neither Milton nor this Mac has this audio any more. Discarding removes it from this list."
        case .gone: "Milton no longer has this audio. Discarding deletes the only copy."
        case .mayHave where canDeleteEverywhere:
            "Milton may have this audio too. Discard removes only this Mac's copy; Delete everywhere also removes it from Milton."
        case .mayHave: "Milton may have this audio too. Discard removes only this Mac's copy."
        }
    }
}

/// A recording the person chose to delete everywhere that Milton has not confirmed deleting
/// (`LocalStore.StillOnMilton`: in flight, cut off by a quit or crash, failed, or stopped by
/// an account change): why, Delete on Milton again (as the account it was chosen for), and
/// Dismiss, which stops listing it (Milton keeps it if it was not deleted).
struct StillOnMiltonRow: View {
    @Bindable var model: AppModel
    let item: LocalStore.StillOnMilton
    private var key: String { "milton:\(item.serverID)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(item.title ?? "Recording").lineLimit(1)
                Spacer()
                Text(item.recordedAt.flatMap(ISO8601.date)?.formatted(date: .abbreviated, time: .shortened) ?? "")
                    .font(Theme.mono(10)).foregroundStyle(Theme.muted)
            }
            Text("Delete everywhere is not confirmed on Milton (\(item.reason)).")
                .font(.caption).foregroundStyle(Theme.stampRed).lineLimit(3)
            HStack(spacing: 10) {
                Button("Delete on Milton again") {
                    let serverID = item.serverID, model = model, item = item
                    model.perform(key, title: item.title ?? "Recording", stillShown: {
                        model.stillOnMilton.contains { $0.serverID == serverID }
                    }) { await model.deleteOnMiltonAgain(item) }
                }
                Spacer()
                Button("Dismiss") { model.perform(key, title: item.title ?? "Recording") { await model.dismissStillOnMilton(item.serverID) } }
            }
            .font(.caption.weight(.semibold))
            .controlSize(.small)
            .disabled(model.isBusy(key))
            ActionNote(result: model.notes[key])
        }
    }
}

/// A note of a Delete everywhere Milton has not confirmed that cannot be read
/// (`LocalStore.UnreadableStillOnMilton`): its account and details are lost, so it names the
/// recording by id for the person to check on Milton, with Dismiss.
struct UnreadableStillOnMiltonRow: View {
    @Bindable var model: AppModel
    let item: LocalStore.UnreadableStillOnMilton
    private var key: String { "milton:\(item.serverID)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("A Delete everywhere may not be confirmed on Milton, but this Mac's note of it cannot be read (recording "
                + "\(item.serverID)). Check your recordings on Milton, then Dismiss.")
                .font(.caption).foregroundStyle(Theme.stampRed).lineLimit(4)
            Button("Dismiss") { model.perform(key, title: "Recording") { await model.dismissStillOnMilton(item.serverID) } }
                .font(.caption.weight(.semibold))
                .controlSize(.small)
                .disabled(model.isBusy(key))
            ActionNote(result: model.notes[key])
        }
    }
}

/// What an action came to after the row or detail it was pressed in went away
/// (`AppModel.outcomes`), until the person dismisses it.
struct OutcomeRow: View {
    @Bindable var model: AppModel
    let outcome: AppModel.Outcome

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(outcome.title).lineLimit(1)
                Spacer()
                Button("Dismiss") { model.dismissOutcome(outcome.id) }.font(.caption.weight(.semibold)).controlSize(.small)
            }
            ActionNote(result: outcome.result)
        }
    }
}
