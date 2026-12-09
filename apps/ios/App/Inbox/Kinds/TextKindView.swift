import SwiftUI
import DispatchKit

/// `text` (and a kind this app does not know): plain text that the owner can select, and Copy.
struct TextKindView: View {
    let drop: InboxDrop

    var body: some View {
        if let text = drop.text, !text.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
                SelectableTextBox(text: text)
                CopyPill(text: text)
            }
        } else {
            ItemHint(text: "This item has no text.")
        }
    }
}
