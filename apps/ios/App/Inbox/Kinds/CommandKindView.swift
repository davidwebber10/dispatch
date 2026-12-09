import SwiftUI
import DispatchKit

/// `command` (screen 6): the folder (`cwd`), then one card for each command (mono, `accent`) with its Copy pill.
struct CommandKindView: View {
    let drop: InboxDrop

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            if let cwd = drop.cwd, !cwd.isEmpty {
                Text(cwd)
                    .themeText(Theme.Text.cwd)
                    .foregroundStyle(Theme.Color.dim.swiftUI)
                    .padding(.horizontal, Theme.Metric.itemCwdInset)
                    .accessibilityLabel("Folder \(cwd)")
                    .accessibilityIdentifier("item-cwd")
            }
            ForEach(Array(InboxItem.commands(drop).enumerated()), id: \.offset) { k, command in
                CommandCard(command: command, accessibilityName: "Copy command \(k + 1)")
            }
        }
    }
}

/// One command in a card, with its own Copy (also a step's command).
struct CommandCard: View {
    let command: String
    var accessibilityName: String? = nil

    var body: some View {
        ItemCard {
            HStack(alignment: .center, spacing: Theme.Metric.itemCardGap) {
                Text(command)
                    .themeText(Theme.Text.command)
                    .foregroundStyle(Theme.Color.accent.swiftUI)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("item-command")
                CopyPill(text: command, accessibilityName: nil)
            }
        }
    }
}
