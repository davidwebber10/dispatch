import SwiftUI
import DispatchKit

/// `doc`: the Markdown through the transcript's renderer (`MarkdownRenderer`, measured off the main thread), and Copy.
struct DocKindView: View {
    let drop: InboxDrop

    var body: some View {
        if let text = drop.text, !text.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
                MarkdownBox(markdown: text)
                CopyPill(text: text, label: "Copy text")
            }
        } else {
            ItemHint(text: "This item has no text.")
        }
    }
}
