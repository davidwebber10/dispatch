import SwiftUI
import DispatchKit

/// One row of the Inbox (screen 5, `.r`): the kind tile, the title, the preview, "<project> · <thread>", the time and the unread dot.
struct InboxRow: View {
    let drop: InboxDrop
    let now: Date

    var body: some View {
        HStack(alignment: .center, spacing: Theme.Metric.inboxGap) {
            tile
            VStack(alignment: .leading, spacing: 0) {
                Text(drop.title)
                    .themeText(drop.read ? Theme.Text.inboxTitleReadTracked : Theme.Text.inboxTitleTracked)
                    .foregroundStyle((drop.read ? Theme.Color.body : Theme.Color.text).swiftUI)
                    .themeLineLimit(1)
                Text(InboxPreview.line(drop))
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .themeLineLimit(1)
                    .padding(.top, Theme.Metric.previewTop)
                if !meta.isEmpty {
                    Text(meta)
                        .themeText(Theme.Text.meta)
                        .foregroundStyle(Theme.Color.dim.swiftUI)
                        .themeLineLimit(1)
                        .padding(.top, Theme.Metric.metaTop)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .trailing, spacing: Theme.Metric.timeDotGap) {
                Text(InboxPreview.time(drop.createdAt, now: now, calendar: .current))
                    .themeText(Theme.Text.inboxTime)
                    .foregroundStyle(Theme.Color.dim.swiftUI)
                if !drop.read {
                    Circle().fill(Theme.Color.accent.swiftUI)
                        .frame(width: Theme.Metric.unreadDot, height: Theme.Metric.unreadDot)
                        .accessibilityHidden(true)
                }
            }
        }
        .padding(.vertical, Theme.Metric.inboxRowPadding)
        .contentShape(Rectangle())
    }

    /// "<project> · <thread>", with the parts that the drop has.
    var meta: String { [drop.projectName, drop.threadTitle].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ") }

    private var tile: some View {
        IconView(InboxPreview.icon(drop.kind), size: Theme.Metric.inboxTileIcon)
            .foregroundStyle((drop.read ? Theme.Color.body : Theme.Color.accent).swiftUI)
            .frame(width: Theme.Metric.inboxTile, height: Theme.Metric.inboxTile)
            .background(RoundedRectangle(cornerRadius: Theme.Metric.inboxTileRadius, style: .continuous)
                .fill((drop.read ? Theme.Color.glass : Theme.Color.accentSoft).swiftUI))
    }
}
