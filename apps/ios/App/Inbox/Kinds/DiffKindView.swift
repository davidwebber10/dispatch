import SwiftUI
import DispatchKit

/// `diff`: the text as diff lines (a line that starts with "+" or "-") in the diff view of Task 21, and Copy.
struct DiffKindView: View {
    let drop: InboxDrop
    @State private var lines: [DiffLine]?

    var body: some View {
        let text = drop.text ?? ""
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            if text.isEmpty {
                ItemHint(text: "This item has no diff.")
            } else {
                if let lines { DiffBox(lines: lines) }
                CopyPill(text: text)
            }
        }
        .task(id: text) {
            let t = text
            lines = await Built.make { InboxItem.diffLines(t) }.value
        }
    }
}
