import SwiftUI
import DispatchKit

/// `command` (screen 6): the folder (`cwd`), then one card for each command (mono, `accent`) with its Copy pill.
/// At most `InboxItem.commandsMax` cards, then "+N more". A plain stack, not a lazy one: in a `LazyVStack` the Copy pill lost its "Copied" state (InboxDetailUITests.testCopyOnACommand); the cut bounds the work.
struct CommandKindView: View {
    let drop: InboxDrop

    var body: some View {
        let cut = InboxItem.cut(InboxItem.commands(drop), max: InboxItem.commandsMax)
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            if let cwd = drop.cwd, !cwd.isEmpty {
                Text(cwd)
                    .themeText(Theme.Text.cwd)
                    .foregroundStyle(Theme.Color.dim.swiftUI)
                    .padding(.horizontal, Theme.Metric.itemCwdInset)
                    .accessibilityLabel("Folder \(cwd)")
                    .accessibilityIdentifier("item-cwd")
            }
            ForEach(Array(cut.shown.enumerated()), id: \.offset) { k, command in
                CommandCard(command: command, accessibilityName: "Copy command \(k + 1)")
            }
            MoreLine(more: cut.more)
        }
    }
}

/// One command in a card, with its own Copy (also a step's command). A hidden character shows as a mark, with the
/// warning line above the card; Copy gives the exact text.
struct CommandCard: View {
    let command: String
    var accessibilityName: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            if InboxHidden.has(command) { HiddenWarning() }
            card
        }
    }

    private var card: some View {
        ItemCard {
            HStack(alignment: .center, spacing: Theme.Metric.itemCardGap) {
                HiddenText(text: command, color: Theme.Color.accent)
                    .themeText(Theme.Text.command)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("item-command")
                CopyPill(text: command, accessibilityName: nil)
            }
        }
    }
}
