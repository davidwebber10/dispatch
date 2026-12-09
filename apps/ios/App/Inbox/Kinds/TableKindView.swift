import SwiftUI
import DispatchKit

/// `table`: CSV text (or the drop's .csv or .json file) through the transcript's table view: the first 50 rows
/// (the web's own number), "+N more rows", and Copy CSV. The parse and the measure run off the main thread.
struct TableKindView: View {
    let drop: InboxDrop
    let files: InboxFileLoader
    @State private var table: TableData?
    @State private var failed = false

    private var source: InboxFile? {
        drop.files.first { f in
            let n = f.name.lowercased()
            return n.hasSuffix(".csv") || n.hasSuffix(".json") || f.type == "text/csv" || f.type == "application/json"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            if let table {
                TableBox(table: table)
                HStack(spacing: Theme.Metric.itemCardGap) {
                    ItemHint(text: table.more > 0 ? "+\(table.more.formatted()) more rows" : "\(table.rows.count) \(table.rows.count == 1 ? "row" : "rows")")
                        .accessibilityIdentifier("item-table-count")
                    if let text = drop.text, !text.isEmpty { CopyPill(text: text, label: "Copy CSV") }
                }
            } else {
                ItemHint(text: failed ? "Could not read the table." : "Loading the table…")
            }
        }
        .task(id: drop.id) { await load() }
    }

    private func load() async {
        if let text = drop.text, !text.isEmpty {
            table = await Built.make { InboxItem.table(csv: text) }.value
            failed = table == nil
            return
        }
        guard let f = source else { failed = true; return }
        do {
            let url = try await files.file(dropId: drop.id, f)
            let json = f.name.lowercased().hasSuffix(".json") || f.type == "application/json"
            table = await Built.make { () -> TableData? in
                guard let data = try? Data(contentsOf: url) else { return nil }
                return json ? InboxItem.table(json: data) : InboxItem.table(csv: String(decoding: data, as: UTF8.self))
            }.value
            failed = table == nil
        } catch { failed = true }
    }
}
