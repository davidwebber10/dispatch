import SwiftUI
import DispatchKit

/// `steps`: a numbered list; a step with a command has the command's card and its Copy. At most
/// `InboxItem.stepsMax` steps, then "+N more". A plain stack, not a lazy one: in a `LazyVStack` the Copy pill lost its "Copied" state (InboxDetailUITests.testCopyOnACommand); the cut bounds the work.
struct StepsKindView: View {
    let drop: InboxDrop

    var body: some View {
        let steps = drop.steps ?? []
        let cut = InboxItem.cut(steps, max: InboxItem.stepsMax)
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            if steps.isEmpty { ItemHint(text: "This item has no steps.") }
            ForEach(Array(cut.shown.enumerated()), id: \.offset) { k, step in
                HStack(alignment: .top, spacing: Theme.Metric.itemCardGap) {
                    Text("\(k + 1)")
                        .themeText(Theme.Text.itemStepNumber)
                        .foregroundStyle(Theme.Color.accent.swiftUI)
                        .frame(width: Theme.Metric.itemStepCircle, height: Theme.Metric.itemStepCircle)
                        .background(Circle().fill(Theme.Color.accentSoft.swiftUI))
                        .accessibilityLabel("Step \(k + 1)")
                    VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
                        Text(step.text)
                            .themeText(Theme.Text.itemBody)
                            .foregroundStyle(Theme.Color.text.swiftUI)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 2)
                        if let c = step.command, !c.isEmpty { CommandCard(command: c) }
                    }
                }
                .accessibilityElement(children: .contain)
            }
            MoreLine(more: cut.more)
        }
    }
}
