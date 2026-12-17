import AppKit
import MiltonVoiceCore
import SwiftUI

/// The library window. Everything it shows and holds of an account (the list, the open
/// recording, the search, typed speaker names) is `LibraryContent`'s state, which belongs to
/// the account shown: it is made afresh, and the previous one discarded with any load it was
/// running, whenever `AppModel.accountKey` changes, a sign-out to no account included.
struct LibraryWindowView: View {
    @Bindable var model: AppModel

    var body: some View {
        LibraryContent(model: model)
            .id(model.accountKey)
            .task { await model.refreshLocal() }
            .onAppear { model.libraryOpen = true }
            .onDisappear { // the window closed: nothing in it is shown
                model.libraryOpen = false
                model.displayedDetail = nil
            }
    }
}

/// The library for one account: recordings on the left (search and a status filter, queried
/// from the journal a page at a time), one recording on the right with its TL;DR, summary,
/// speakers and verbatim transcript.
private struct LibraryContent: View {
    @Bindable var model: AppModel
    @State private var selection: String?
    @State private var search = ""
    @State private var filter = Filter.all
    @State private var limit = Self.pageSize
    @State private var rows: [RecoveryJournal.LibraryRow] = []
    @State private var total = 0
    /// The selected recording's version (`AppModel.libraryVersion`): its detail reloads when
    /// a sync changes it.
    @State private var selectedVersion: Int64?

    /// Rows loaded at a time: a list this long draws at once, and Show more loads the next
    /// page, so a long history never hides recordings past a fixed cap.
    static let pageSize = 200

    typealias Filter = LocalStore.LibraryFilter

    private struct Query: Equatable { var search: String; var filter: Filter; var limit: Int; var revision: Int }

    private func reload() async {
        (rows, total) = await model.libraryPage(titleContains: search, filter: filter, limit: limit)
        await followSelection()
    }

    /// Keeps the open recording in step with the journal: a newer version reloads its detail,
    /// and one deleted (here, on the web or by another sync) is closed. One that cannot be
    /// read stays open as it is: only within this account, since an account change discards
    /// this whole view (`LibraryWindowView`).
    private func followSelection() async {
        guard let id = selection else { selectedVersion = nil; return }
        let v: Int64?
        do { v = try await model.libraryVersion(id) } catch { return } // not read: kept open as it is
        guard id == selection else { return } // the person chose another meanwhile
        if let v { selectedVersion = v } else {
            selection = nil
            selectedVersion = nil
        }
    }

    var body: some View {
        NavigationSplitView {
            List(selection: $selection) {
                if !model.onThisMac.isEmpty || !model.otherAccount.isEmpty || !model.stillOnMilton.isEmpty
                    || !model.outcomes.isEmpty {
                    Section("On this Mac") {
                        ForEach(model.outcomes) { OutcomeRow(model: model, outcome: $0) }
                        ForEach(model.stillOnMilton) { StillOnMiltonRow(model: model, item: $0) }
                        ForEach(model.onThisMac, id: \.id) { HeldRecordingRow(model: model, recording: $0) }
                        ForEach(model.otherAccount, id: \.id) { HeldRecordingRow(model: model, recording: $0, otherAccount: true) }
                    }
                }
                Section("Recordings") {
                    if model.accountKey == nil {
                        Text("Sign in with Milton, and once Milton confirms the account its recordings are listed here.")
                            .font(.caption).foregroundStyle(Theme.muted)
                    }
                    ForEach(rows) { r in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(r.title ?? "Untitled recording").lineLimit(1).foregroundStyle(Theme.ink)
                            HStack {
                                Text(r.recordedAt.flatMap(ISO8601.date)?.formatted(date: .abbreviated, time: .shortened) ?? "")
                                Spacer()
                                Text(r.status ?? "").font(Theme.mono(10))
                            }
                            .font(.caption).foregroundStyle(Theme.muted)
                        }
                        .tag(r.id)
                    }
                    if rows.count < total {
                        Button("Show more (\(total - rows.count) older)") { limit += Self.pageSize }
                            .buttonStyle(.link)
                    }
                }
            }
            .searchable(text: $search, placement: .sidebar, prompt: "Search titles")
            .toolbar {
                Picker("Show", selection: $filter) { ForEach(Filter.allCases) { Text($0.rawValue).tag($0) } }
            }
            .navigationSplitViewColumnWidth(min: 240, ideal: 280)
        } detail: {
            if let id = selection {
                RecordingDetailView(model: model, id: id, version: selectedVersion) { if selection == id { selection = nil } }.id(id)
            } else {
                Text("Choose a recording").foregroundStyle(Theme.muted)
            }
        }
        .background(Theme.ground)
        .frame(minWidth: 760, minHeight: 480)
        .task(id: Query(search: search, filter: filter, limit: limit, revision: model.libraryRevision)) { await reload() }
        .task(id: selection) { await followSelection() }
        .onChange(of: selection, initial: true) { model.displayedDetail = selection }
        .task(id: model.libraryOpenRequest) {
            // A recent recording chosen in the menu: open it here.
            guard let id = model.libraryOpenRequest else { return }
            model.libraryOpenRequest = nil
            search = ""
            filter = .all
            selection = id
        }
        .onChange(of: search) { limit = Self.pageSize }
        .onChange(of: filter) { limit = Self.pageSize }
    }
}

struct RecordingDetailView: View {
    @Bindable var model: AppModel
    let id: String
    /// The version the journal holds; a new one (a sync brought a change) reloads the detail.
    let version: Int64?
    /// Closes the detail: called once Delete has removed the recording.
    let onDeleted: () -> Void
    @State private var detail: RecordingDetail?
    /// Why the detail could not be loaded: shown in place of it.
    @State private var loadError: String?
    /// Speaker names the person submitted and Milton does not hold yet, by speaker: kept
    /// across reloads until Milton's name for that speaker is what they submitted. What they
    /// are still typing is each field's own (`SpeakerNameField`), so a keystroke redraws that
    /// field, not this whole detail and its transcript.
    @State private var submitted: [String: String] = [:]
    /// The summary's Markdown and its parsed text, parsed when a load brings a new summary,
    /// not on every redraw.
    @State private var summary: (markdown: String, text: AttributedString)?
    /// What Delete acts on, fixed when the person chose Delete… and shown by the question
    /// until they answer it: nothing about it is looked up again when they confirm.
    @State private var deleteTarget: DeleteTarget?
    struct DeleteTarget {
        /// The account shown: only it may delete the recording.
        let account: String?
        /// This Mac's recording behind it, if it held one: named by its local id, which a new
        /// server id given to it meanwhile does not change.
        let localID: String?
        /// The server id shown.
        let serverID: String
    }
    @State private var loading = true
    /// One load runs at a time (`requestLoad`): the one running, cancelled when this detail
    /// leaves the screen (another recording, the window closed, an account change), and the
    /// load asked for while it ran, which follows it.
    @State private var loader: Task<Void, Never>?
    @State private var nextLoad: LoadRequest?
    /// The transcript file sync wrote for it, if it is in the transcripts folder.
    @State private var file: URL?

    /// Where the model keeps what this detail's actions came to (`AppModel.perform`): the
    /// action row's under `key`, each speaker's rename under `key:<speaker>`. A failure
    /// whose detail is no longer the one on screen (another selected, the window closed, it
    /// was deleted, or an account switch) is also listed under On this Mac and in the menu.
    private var key: String { "detail:\(id)" }
    private var busy: Bool { model.isBusy(key) }

    /// This account's local recording behind it, while it is not yet safely on Milton.
    var held: RecoveryJournal.Recording? { (model.attention + model.waiting).first { $0.serverID == id } }

    /// Runs one action at a time; what it came to goes beside the action row.
    private func run(_ key: String? = nil, then: (@MainActor (ActionResult) -> Void)? = nil,
                     _ action: @escaping @MainActor () async -> ActionResult) {
        let id = id, model = model
        model.perform(key ?? self.key, title: detail?.title ?? "Untitled recording", account: model.accountKey,
                      // Its detail is the one on screen now: not merely still in the library.
                      stillShown: { model.displayedDetail == id }, then: then, action)
    }

    /// Runs an action that changes the recording on Milton, then shows the change with one
    /// load: it asks for the version the action's sync brought (`AppModel.Changed`), which the
    /// load a version change starts asks for too, so whichever runs first satisfies both. An
    /// action that succeeded with no version to wait for (its sync did not go through, or it
    /// syncs later) loads once whatever is shown; one that failed changed nothing.
    private func change(_ key: String? = nil, _ action: @escaping @MainActor () async -> AppModel.Changed) {
        let id = id, model = model
        run(key) {
            let changed = await action()
            // Only while this detail is still the one on screen.
            if model.displayedDetail == id {
                if let version = changed.version { requestLoad(.unlessShown(version)) } else if !changed.result.failed { requestLoad(.always) }
            }
            return changed.result
        }
    }

    /// The account is the one shown when the name was given.
    private func rename(_ speaker: String, to name: String?) {
        let id = id, model = model, account = model.accountKey
        change("\(key):\(speaker)") { await model.rename(recording: id, speaker: speaker, to: name, account: account) }
    }

    var body: some View {
        ScrollView {
            // The transcript's rows are this lazy stack's own children, so a call of several
            // thousand turns lays out only the rows on screen; everything above them is one
            // eager block. The 4 + 4 below it makes the 8 a section puts under its title.
            LazyVStack(alignment: .leading, spacing: 4) {
                VStack(alignment: .leading, spacing: 18) {
                    header
                }
                .padding(.bottom, 4)
                if let d = detail {
                    TranscriptRows(names: Dictionary(uniqueKeysWithValues: d.speakers.map { ($0.id, Self.label($0)) }),
                                   segments: d.segments)
                        .equatable()
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Theme.surface)
        .foregroundStyle(Theme.ink)
        // On screen (again): loads unless it already shows the journal's version.
        .onAppear { requestLoad(.unlessShown(version)) }
        .onChange(of: version) { requestLoad(.unlessShown(version)) }
        .onDisappear {
            loader?.cancel()
            loader = nil
            nextLoad = nil
        }
        .confirmationDialog("Delete this recording everywhere?",
                            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
                            presenting: deleteTarget) { target in
            Button("Delete", role: .destructive) {
                // The detail stays until Milton has deleted it; a failure is said beside the
                // actions, or listed under On this Mac if the detail has closed meanwhile.
                let model = model, onDeleted = onDeleted
                run(then: { if $0 == .ok { onDeleted() } }) {
                    if let localID = target.localID {
                        await model.deleteHeld(localID, account: target.account, shownAs: target.serverID)
                    } else { await model.delete(target.serverID, account: target.account) }
                }
            }
        } message: { _ in
            Text("Its transcript, summary and audio are removed from Milton and this Mac. Your own edits in ~/Transcripts stay.")
        }
    }

    /// Everything above the transcript's rows, ending with the Transcript title.
    @ViewBuilder private var header: some View {
        // Only before anything is shown: a reload never moves the header.
        if loading && detail == nil { ProgressView() }
        if let loadError {
            Text(loadError).font(.caption).foregroundStyle(Theme.stampRed)
            Button("Try again") { requestLoad(.always) }.controlSize(.small)
        }
        if let d = detail {
            Text(d.title ?? "Untitled recording").font(.title2.weight(.semibold))
            HStack(spacing: 12) {
                Text(ISO8601.date(d.recordedAt)?.formatted(date: .long, time: .shortened) ?? d.recordedAt)
                if let ms = d.durationMs { Text(clock(Double(ms) / 1000)) }
                Text(d.status)
            }
            .font(Theme.mono(11)).foregroundStyle(Theme.muted)
            actions(d)
            ActionNote(result: model.notes[key])
            if let tldr = d.summary?.tldr {
                section("TL;DR") { Text(tldr) }
            }
            if let summary {
                section("Summary") { Text(summary.text).textSelection(.enabled) }
            }
            section("Speakers") { speakers(d) }
            sectionTitle("Transcript")
        }
    }

    /// A load asked for: `always` (Try again, or an action with no version to wait for, whose
    /// change a load already running may have started before), or `unlessShown` a version
    /// (the journal's or an action's sync's, nil before it is read), which a detail already at
    /// that version or newer satisfies.
    private enum LoadRequest {
        case always
        case unlessShown(Int64?)
    }

    /// Loads the detail, one load at a time. A request made while one runs waits for it and
    /// then loads once more, unless it asked only for a version that load brought; requests
    /// made meanwhile become that one load (`always` wins, else the newest version). The loop
    /// is not one of the view's `task`s, so a version change never cancels a load half-read;
    /// it is cancelled only when this detail leaves the screen (`onDisappear`).
    private func requestLoad(_ request: LoadRequest) {
        if case .always? = nextLoad {} else { nextLoad = request }
        guard loader == nil else { return }
        loader = Task {
            while !Task.isCancelled, let request = nextLoad {
                nextLoad = nil
                // Already showing this version or a newer one (say a reload got there first).
                if case .unlessShown(let version?) = request, let shown = detail?.syncSeq, shown >= version { continue }
                await load()
            }
            // A cancelled loop's place was already given up (`onDisappear`), maybe to a new one.
            if !Task.isCancelled { loader = nil }
        }
    }

    /// One load (`requestLoad` runs them): an answer older than the version shown is dropped,
    /// and so is any answer once the load is cancelled. `AppModel.detail` and `fileURL` only
    /// return what they read (asked as the account shown when called): nothing of it is kept
    /// anywhere but this view.
    private func load() async {
        loading = true
        let answer = await model.detail(id)
        let found = await model.fileURL(id)
        guard !Task.isCancelled else { return } // this detail has left the screen
        loading = false
        switch answer {
        case .success(let d):
            if let shown = detail, d.syncSeq < shown.syncSeq { return } // older than what is shown
            detail = d
            loadError = nil
            if let md = d.summary?.markdown {
                if summary?.markdown != md { summary = (md, Self.inertMarkdown(md)) }
            } else { summary = nil }
            // A submitted name stays until Milton holds it; one Milton now holds is no longer pending.
            for s in d.speakers where submitted[s.id] == (s.displayName ?? "") { submitted[s.id] = nil }
        case .failure(let f):
            // A detail already shown stays; the failure is said above it.
            loadError = f.message
        }
        file = found
    }

    /// What a speaker is called: the name Milton holds when the person set one, else "You"
    /// for the person recorded and Milton's label for anyone else.
    static func label(_ s: Speaker) -> String {
        s.role == "self" && (s.displayName ?? "").isEmpty ? "You" : s.name
    }

    @ViewBuilder private func actions(_ d: RecordingDetail) -> some View {
        HStack {
            // Each action takes what it acts on (this recording's id, this Mac's recording
            // behind it, the account and folder shown) when it is pressed.
            Button("Copy Markdown") { let root = model.transcriptsFolder; run { await model.copyMarkdown(id, root: root) } }
                .disabled(file == nil)
            Button("Reveal in Finder") { let root = model.transcriptsFolder; run { await model.revealInFinder(id, root: root) } }
                .disabled(file == nil)
            Button("Re-summarize") { let account = model.accountKey; change { await model.resummarize(id, account: account) } }
                .disabled(!(d.status == "ready" || d.status == "summary_failed"))
            if let h = held {
                // This Mac's recording behind it decides (`Recording.uploadAction`): none when no
                // upload of it can succeed.
                if let action = h.uploadAction {
                    // Its sync runs after it (`AppModel.retry`): no version to wait for yet.
                    Button(action.label) {
                        let localID = h.id, account = model.accountKey
                        change { AppModel.Changed(result: await model.retry(localID, account: account)) }
                    }
                }
            } else if d.status == "failed" || d.status == "quota_paused" {
                Button("Retry") { let account = model.accountKey; change { await model.retryOnServer(id, account: account) } }
            }
            Spacer()
            Button("Delete…", role: .destructive) { deleteTarget = DeleteTarget(account: model.accountKey, localID: held?.id, serverID: id) }
        }
        .controlSize(.small)
        .disabled(busy)
    }

    /// Inline Markdown from model output with every link removed: text from a transcript or
    /// a summary must not become a clickable URL.
    static func inertMarkdown(_ md: String) -> AttributedString {
        var a = (try? AttributedString(markdown: md, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(md)
        for run in a.runs where run.link != nil || run.imageURL != nil {
            a[run.range].link = nil
            a[run.range].imageURL = nil
        }
        return a
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionTitle(title)
            content()
        }
    }

    private func sectionTitle(_ title: String) -> some View {
        Text(title.uppercased()).font(Theme.mono(10, weight: .semibold)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 6).padding(.vertical, 2).background(Theme.sheetBar)
    }

    @ViewBuilder private func speakers(_ d: RecordingDetail) -> some View {
        ForEach(d.speakers) { s in
            HStack(alignment: .firstTextBaseline) {
                Text(Self.label(s)).frame(width: 110, alignment: .leading)
                SpeakerNameField(shown: submitted[s.id] ?? s.displayName ?? "") { typed in
                    submitted[s.id] = typed
                    rename(s.id, to: typed.isEmpty ? nil : typed)
                }
                if let suggested = s.suggestedName, s.displayName == nil {
                    Button("Accept \"\(suggested)\"") { rename(s.id, to: suggested) }
                    .controlSize(.small)
                    .help(s.suggestionEvidence.map { "Heard: \($0)" } ?? "")
                    if let ev = s.suggestionEvidence { Text("“\(ev)”").font(.caption).foregroundStyle(Theme.muted).lineLimit(1) }
                }
            }
            .disabled(busy)
            ActionNote(result: model.notes["\(key):\(s.id)"])
        }
    }
}

/// The transcript's rows, one per turn. It takes only the speakers' names and the segments,
/// compared before its body runs (`.equatable()`), so a change to the detail's header (a busy
/// flag, a note, a re-read of the journal) neither rebuilds nor diffs its rows. Its body is
/// the `ForEach` itself, so the rows stay the lazy stack's own children and only those on
/// screen are laid out.
private struct TranscriptRows: View, Equatable {
    /// Each speaker's label, by speaker id (`RecordingDetailView.label`).
    let names: [String: String]
    let segments: [Segment]

    var body: some View {
        ForEach(segments, id: \.seq) { seg in
            (Text("[\(clock(Double(seg.startMs) / 1000))] ").font(Theme.mono(11)).foregroundColor(Theme.muted)
                + Text("\(seg.speakerId.flatMap { names[$0] } ?? "Speaker"): ").bold()
                + Text(seg.text))
                .textSelection(.enabled)
        }
    }
}

/// One speaker's name field. What the person is typing is this view's own state, so each
/// keystroke redraws only this field; `shown` (what they last submitted, else Milton's name)
/// is the detail's, and fills the field whenever nothing is being typed.
private struct SpeakerNameField: View {
    let shown: String
    let onSubmit: (String) -> Void
    /// Typed and not submitted yet; nil shows `shown`.
    @State private var typing: String?

    var body: some View {
        TextField("Name", text: Binding(get: { typing ?? shown }, set: { typing = $0 }))
            .textFieldStyle(.roundedBorder).frame(maxWidth: 180)
            .onSubmit {
                let typed = typing ?? shown
                typing = nil
                onSubmit(typed)
            }
    }
}
