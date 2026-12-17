import AppKit
import MiltonVoiceCore
import SwiftUI

/// The library: recordings on the left (search and a status filter, queried from the journal
/// a page at a time), one recording on the right with its TL;DR, summary, speakers and
/// verbatim transcript.
struct LibraryWindowView: View {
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

    enum Filter: String, CaseIterable, Identifiable {
        case all = "All", ready = "Ready", processing = "Processing", paused = "Paused"
        var id: String { rawValue }
        var statuses: [String]? {
            switch self {
            case .all: nil
            case .ready: ["ready", "transcript_ready"]
            case .processing: ["uploading", "transcribing", "summarizing"]
            case .paused: ["quota_paused"]
            }
        }
    }

    private struct Query: Equatable { var search: String; var filter: Filter; var limit: Int; var revision: Int }

    private func reload() async {
        (rows, total) = await model.libraryPage(titleContains: search, statuses: filter.statuses, limit: limit)
        await followSelection()
    }

    /// Keeps the open recording in step with the journal: a newer version reloads its detail,
    /// and one deleted (here, on the web or by another sync) or gone with an account switch
    /// is closed.
    private func followSelection() async {
        guard let id = selection else { selectedVersion = nil; return }
        let v = await model.libraryVersion(id)
        guard id == selection else { return } // the person chose another meanwhile
        if let v { selectedVersion = v } else {
            selection = nil
            selectedVersion = nil
        }
    }

    var body: some View {
        NavigationSplitView {
            List(selection: $selection) {
                if !model.cleanup.isEmpty || !model.attention.isEmpty || !model.unowned.isEmpty || !model.otherAccount.isEmpty {
                    Section("On this Mac") {
                        ForEach(model.cleanup + model.attention + model.unowned, id: \.id) { HeldRecordingRow(model: model, recording: $0) }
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
                RecordingDetailView(model: model, id: id, version: selectedVersion).id(id)
            } else {
                Text("Choose a recording").foregroundStyle(Theme.muted)
            }
        }
        .background(Theme.ground)
        .frame(minWidth: 760, minHeight: 480)
        .task { await model.refreshLocal() }
        .task(id: Query(search: search, filter: filter, limit: limit, revision: model.libraryRevision)) { await reload() }
        .task(id: selection) { await followSelection() }
        .onChange(of: search) { limit = Self.pageSize }
        .onChange(of: filter) { limit = Self.pageSize }
    }
}

struct RecordingDetailView: View {
    @Bindable var model: AppModel
    let id: String
    /// The version the journal holds; a new one (a sync brought a change) reloads the detail.
    let version: Int64?
    @State private var detail: RecordingDetail?
    @State private var names: [String: String] = [:]
    @State private var confirmDelete = false
    @State private var loading = true
    /// What the last Retry on Milton's copy came to.
    @State private var retryNote: String?
    /// The transcript file sync wrote for it, if it is in the transcripts folder.
    @State private var file: URL?

    var held: RecoveryJournal.Recording? { model.attention.first { $0.serverID == id } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if loading { ProgressView() }
                if let d = detail {
                    Text(d.title ?? "Untitled recording").font(.title2.weight(.semibold))
                    HStack(spacing: 12) {
                        Text(ISO8601.date(d.recordedAt)?.formatted(date: .long, time: .shortened) ?? d.recordedAt)
                        if let ms = d.durationMs { Text(clock(Double(ms) / 1000)) }
                        Text(d.status)
                    }
                    .font(Theme.mono(11)).foregroundStyle(Theme.muted)
                    actions(d)
                    if let note = retryNote { Text(note).font(.caption).foregroundStyle(Theme.muted) }
                    if let tldr = d.summary?.tldr {
                        section("TL;DR") { Text(tldr) }
                    }
                    if let md = d.summary?.markdown {
                        section("Summary") { Text(Self.inertMarkdown(md)).textSelection(.enabled) }
                    }
                    section("Speakers") { speakers(d) }
                    section("Transcript") { transcript(d) }
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Theme.surface)
        .foregroundStyle(Theme.ink)
        .task(id: version) { await load() }
        .confirmationDialog("Delete this recording everywhere?", isPresented: $confirmDelete) {
            Button("Delete", role: .destructive) { Task { await model.delete(id); detail = nil } }
        } message: {
            Text("Its transcript, summary and audio are removed from Milton and this Mac. Your own edits in ~/Transcripts stay.")
        }
    }

    private func load() async {
        loading = true
        detail = await model.detail(id)
        file = await model.fileURL(id)
        names = Dictionary(uniqueKeysWithValues: (detail?.speakers ?? []).map { ($0.id, $0.displayName ?? "") })
        loading = false
    }

    @ViewBuilder private func actions(_ d: RecordingDetail) -> some View {
        HStack {
            Button("Copy Markdown") { Task { await model.copyMarkdown(id) } }.disabled(file == nil)
            Button("Reveal in Finder") { Task { await model.revealInFinder(id) } }.disabled(file == nil)
            Button("Re-summarize") { Task { await model.resummarize(id); await load() } }
                .disabled(!(d.status == "ready" || d.status == "summary_failed"))
            if let h = held {
                Button(AppModel.retryLabel(h)) { model.retry(h.id) }
            } else if d.status == "failed" || d.status == "quota_paused" {
                Button("Retry") { Task { retryNote = await model.retryOnServer(id); await load() } }
            }
            Spacer()
            Button("Delete…", role: .destructive) { confirmDelete = true }
        }
        .controlSize(.small)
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
            Text(title.uppercased()).font(Theme.mono(10, weight: .semibold)).foregroundStyle(Theme.muted)
                .padding(.horizontal, 6).padding(.vertical, 2).background(Theme.sheetBar)
            content()
        }
    }

    @ViewBuilder private func speakers(_ d: RecordingDetail) -> some View {
        ForEach(d.speakers) { s in
            HStack(alignment: .firstTextBaseline) {
                Text(s.role == "self" ? "You" : s.name).frame(width: 110, alignment: .leading)
                TextField("Name", text: Binding(get: { names[s.id] ?? "" }, set: { names[s.id] = $0 }))
                    .textFieldStyle(.roundedBorder).frame(maxWidth: 180)
                    .onSubmit { Task { await model.rename(recording: id, speaker: s.id, to: (names[s.id] ?? "").isEmpty ? nil : names[s.id]); await load() } }
                if let suggested = s.suggestedName, s.displayName == nil {
                    Button("Accept \"\(suggested)\"") {
                        Task { await model.rename(recording: id, speaker: s.id, to: suggested); await load() }
                    }
                    .controlSize(.small)
                    .help(s.suggestionEvidence.map { "Heard: \($0)" } ?? "")
                    if let ev = s.suggestionEvidence { Text("“\(ev)”").font(.caption).foregroundStyle(Theme.muted).lineLimit(1) }
                }
            }
        }
    }

    @ViewBuilder private func transcript(_ d: RecordingDetail) -> some View {
        let names = Dictionary(uniqueKeysWithValues: d.speakers.map { ($0.id, $0.role == "self" ? "You" : $0.name) })
        LazyVStack(alignment: .leading, spacing: 4) {
            ForEach(d.segments, id: \.seq) { seg in
                (Text("[\(clock(Double(seg.startMs) / 1000))] ").font(Theme.mono(11)).foregroundColor(Theme.muted)
                    + Text("\(seg.speakerId.flatMap { names[$0] } ?? "Speaker"): ").bold()
                    + Text(seg.text))
                    .textSelection(.enabled)
            }
        }
    }
}
