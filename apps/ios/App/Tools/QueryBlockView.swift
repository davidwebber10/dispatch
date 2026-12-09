import UIKit
import DispatchKit

/// The shelf of a call with a `query`, `sql` or `statement` (QueryView.tsx): the statement as a code
/// block, then the result as a table (200 rows at most, then "+N more rows"), or its text.
enum QueryBlock {
    static func blocks(sql: String, table: TableData?, raw: String, width: CGFloat) -> BlocksLayout {
        let measurer = RowSizer.measurer
        var extra: [BlocksLayout.Prepared] = [.code(CodeLayout.make(language: "sql", raw: clipForShelf(sql, limit: WebFacts.markdownLimit).text, measurer: measurer))]
        var tail: [NSAttributedString] = []
        if let table {
            extra.append(.table(TableLayout.make(headers: table.headers, rows: table.rows, measurer: measurer)))
            if table.more > 0 {
                tail.append(NSAttributedString(string: "+\(table.more.formatted()) more rows", attributes: [.font: Theme.Font.shelfPrompt(), .foregroundColor: Theme.Color.dim]))
            }
        } else if !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            extra.append(.code(CodeLayout.make(language: nil, raw: clipForShelf(raw, limit: WebFacts.markdownLimit).text, measurer: measurer)))
        }
        return ShelfBlocks.layout(head: [], markdown: nil, extra: extra, tail: tail, width: width)
    }
}
