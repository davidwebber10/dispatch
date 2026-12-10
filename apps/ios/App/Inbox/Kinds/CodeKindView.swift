import SwiftUI
import DispatchKit

/// `code`: the transcript's code block, with its language and Copy.
struct CodeKindView: View {
    let drop: InboxDrop

    var body: some View {
        if let text = drop.text, !text.isEmpty {
            CodeBlockBox(language: drop.language ?? "code", text: text)
        } else {
            ItemHint(text: "This item has no code.")
        }
    }
}
