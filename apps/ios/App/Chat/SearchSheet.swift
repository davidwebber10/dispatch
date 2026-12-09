import SwiftUI
import DispatchKit

/// Search in Chat: a field, and the hits of `GET /api/endless/search` 300 ms after the last key. A hit shows
/// its snippet (the words found on `accentSoft`), its kind and its date. A tap closes the sheet and opens
/// Chat at that row.
struct SearchSheet: View {
    let chat: ChatAPI?
    let onPick: (SearchHit) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var hits: [SearchHit] = []
    @State private var status: String?

    static let limit = 30

    var body: some View {
        NavigationStack {
            List(hits, id: \.i) { hit in
                Button {
                    dismiss()
                    onPick(hit)
                } label: { row(hit) }
                .accessibilityIdentifier("search-hit")
                .listRowBackground(Theme.Color.sheet.swiftUI)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.Color.sheet.swiftUI)
            .overlay { if let status { Text(status).themeText(Theme.Text.searchMeta).foregroundStyle(Theme.Color.sec.swiftUI) } }
            .navigationTitle("Search")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search Chat")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
        }
        .preferredColorScheme(.dark)
        .task(id: query) { await search(query) }
    }

    private func search(_ q: String) async {
        let q = q.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { hits = []; status = nil; return }
        try? await Task.sleep(for: .milliseconds(300))          // 300 ms after the last key: a new key cancels this task
        guard !Task.isCancelled else { return }
        guard let chat else { status = "Not connected to the Mac."; return }
        do {
            let found = try await chat.search(q, limit: Self.limit)
            guard !Task.isCancelled else { return }
            hits = found
            status = found.isEmpty ? "No results." : nil
        } catch is CancellationError {
        } catch {
            status = "Search did not work. Try again."
        }
    }

    private func row(_ hit: SearchHit) -> some View {
        VStack(alignment: .leading, spacing: Theme.Metric.foldMetaTop) {
            snippet(hit.snippet)
                .themeText(Theme.Text.searchSnippet)
                .foregroundStyle(Theme.Color.body.swiftUI)
                .themeLineLimit(3)
            Text("\(Self.kindText(hit.kind)) · \(Self.dateText(hit.createdAt))")
                .themeText(Theme.Text.searchMeta)
                .foregroundStyle(Theme.Color.dim.swiftUI)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func snippet(_ s: String) -> Text {
        var out = AttributedString()
        for p in SearchSnippet.parts(s) {
            var a = AttributedString(p.text)
            if p.hit {
                a.backgroundColor = Theme.Color.accentSoft.swiftUI
                a.foregroundColor = Theme.Color.text.swiftUI
            }
            out += a
        }
        return Text(out)
    }

    static func kindText(_ k: RowKind) -> String {
        switch k {
        case .user: "You"
        case .unii: "Chat"
        case .tool: "Tool call"
        case .echo: "Tool result"
        default: "Chat"
        }
    }

    static func dateText(_ ms: Int64) -> String {
        Date(timeIntervalSince1970: TimeInterval(ms) / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}
