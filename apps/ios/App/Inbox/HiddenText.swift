import SwiftUI
import DispatchKit

/// A command, a link or a file name, with each hidden character as a visible `<U+202E>` mark in the warn colour and
/// each newline as a visible line-break mark with the next line indented (review G8). Copy never uses this text.
struct HiddenText: View {
    let text: String
    let color: UIColor

    var body: some View {
        Text(HiddenText.attributed(text, color: color))
    }

    static func attributed(_ text: String, color: UIColor) -> AttributedString {
        var out = AttributedString()
        for piece in InboxHidden.pieces(text) {
            var a: AttributedString
            switch piece {
            case .text(let s):
                a = AttributedString(s); a.foregroundColor = SwiftUI.Color(color)
            case .mark(let m):
                a = AttributedString(m); a.foregroundColor = Theme.Color.itemHiddenMark.swiftUI
            case .lineBreak:
                a = AttributedString(InboxHidden.lineBreakMark); a.foregroundColor = Theme.Color.itemHiddenMark.swiftUI
                var rest = AttributedString("\n" + InboxHidden.lineBreakIndent); rest.foregroundColor = SwiftUI.Color(color)
                a.append(rest)
            }
            out.append(a)
        }
        return out
    }
}

/// "This command has hidden characters. Read it before you run it." above a command's card.
struct HiddenWarning: View {
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Metric.itemCardGap) {
            IconView(.warningCircle, size: Theme.Metric.itemCopyIcon).foregroundStyle(Theme.Color.itemHiddenMark.swiftUI)
            Text(InboxHidden.warning).themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.itemHiddenMark.swiftUI)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("item-hidden-warning")
    }
}

/// "+N more" after a list that was cut (`InboxItem.cut`).
struct MoreLine: View {
    let more: Int
    var body: some View {
        if more > 0 { ItemHint(text: InboxItem.moreText(more)).accessibilityIdentifier("item-more") }
    }
}
