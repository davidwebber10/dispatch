import SwiftUI
import DispatchKit

/// `table` (web.js `TableBlock`): CSV text, or the drop's .csv or .json file, as a table of 50 rows and 50 columns at
/// most (the kit cuts it), "+N more rows", Copy of the raw text (1 MB at most), and the source file's row under it
/// (Share and, for a passive type, Quick Look), so the rest of a large table is reachable. A text larger than 2 MB
/// shows as text. The parse and the measure run off the main thread.
struct TableKindView: View {
    let drop: InboxDrop
    let files: InboxFileLoader
    @State private var shown: Shown = .loading

    enum Shown: Equatable {
        case loading, failed, tooLarge
        case table(TableData, copy: String?)
        case text(String)
    }

    private var source: InboxFile? { InboxItem.tableSource(drop) }
    private var isJSON: Bool {
        guard let f = source, (drop.text ?? "").isEmpty else { return false }
        return f.name.lowercased().hasSuffix(".json") || f.type == "application/json"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            switch shown {
            case .loading:
                ItemHint(text: "Loading the table…")
            case .failed:
                ItemHint(text: "Could not read the table.")
            case .tooLarge:
                ItemHint(text: "This table is too large to show here. Open the file below.")
            case .text(let t):
                SelectableTextBox(text: t)
            case .table(let table, let copy):
                InboxTableBox(table: table)
                HStack(spacing: Theme.Metric.itemCardGap) {
                    ItemHint(text: table.more > 0 ? "+\(table.more.formatted()) more rows" : "\(table.rows.count) \(table.rows.count == 1 ? "row" : "rows")")
                        .accessibilityIdentifier("item-table-count")
                    if let copy { CopyPill(text: copy, label: isJSON ? "Copy JSON" : "Copy CSV", accessibilityName: "Copy table") }
                }
            }
            if let f = source {
                FilesKindView(drop: InboxDrop(id: drop.id, threadId: nil, threadTitle: nil, projectId: nil, projectName: nil, title: drop.title, note: nil,
                                              kind: .files, createdAt: drop.createdAt, read: true, files: [f], text: nil, url: nil, commands: nil,
                                              cwd: nil, language: nil, steps: nil, secret: nil), files: files)
            }
        }
        .task(id: drop.id) { await load() }
    }

    private func load() async {
        if let text = drop.text, !text.isEmpty {
            if InboxItem.tableTooLarge(bytes: text.utf8.count) { shown = .text(text); return }
            let t = await Built.make { InboxItem.table(csv: text) }.value
            shown = t.map { .table($0, copy: InboxItem.tableCopyText(text)) } ?? .failed
            return
        }
        guard let f = source else { shown = .failed; return }
        if InboxItem.tableTooLarge(bytes: f.size) { shown = .tooLarge; return }
        do {
            let url = try await files.file(dropId: drop.id, f)
            let json = isJSON
            shown = await Built.make { () -> Shown in
                guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return .failed }
                if InboxItem.tableTooLarge(bytes: data.count) { return .tooLarge }
                let text = String(decoding: data, as: UTF8.self)
                let t = json ? InboxItem.table(json: data) : InboxItem.table(csv: text)
                return t.map { .table($0, copy: InboxItem.tableCopyText(text)) } ?? .failed
            }.value
        } catch { shown = .failed }
    }
}
