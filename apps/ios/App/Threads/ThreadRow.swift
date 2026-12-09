import SwiftUI
import DispatchKit

/// One row of the Threads sheet (`.th`): the glyph, the title, the sub line and the bell. A swipe to the
/// left shows "Archive"; a tap on the row opens the thread page.
struct ThreadRow: View {
    let thread: PaneThread
    let bellOn: Bool
    let now: Date
    let onOpen: () -> Void
    let onBell: () -> Void
    let onArchive: () -> Void

    @State private var drag: CGFloat = 0
    @State private var open = false

    var body: some View {
        ZStack(alignment: .trailing) {
            if open || drag < 0 {
                Button(action: { close(); onArchive() }) {
                    Text("Archive")
                        .themeText(Theme.Text.cardTitle)
                        .foregroundStyle(Theme.Color.text.swiftUI)
                        .frame(width: Theme.Metric.archiveWidth)
                        .frame(maxHeight: .infinity)
                        .background(Theme.Color.red.swiftUI)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("archive-\(thread.id)")
            }
            row
                // Opaque, so that "Archive" shows only where the row moved away: the list's colour over the sheet's.
                .background { ZStack { Theme.Color.sheet.swiftUI; Theme.Color.listBg.swiftUI } }
                .offset(x: (open ? -Theme.Metric.archiveWidth : 0) + drag)
                .gesture(DragGesture(minimumDistance: 12)
                    .onChanged { v in if abs(v.translation.width) > abs(v.translation.height) { drag = min(max(v.translation.width, -Theme.Metric.archiveWidth * 1.4), open ? Theme.Metric.archiveWidth : 0) } }
                    .onEnded { v in
                        withAnimation(.snappy(duration: 0.25)) {
                            let x = (open ? -Theme.Metric.archiveWidth : 0) + v.translation.width
                            open = x < -Theme.Metric.archiveWidth / 2
                            drag = 0
                        }
                    })
        }
        .clipped()
        .accessibilityAction(named: "Archive") { onArchive() }
    }

    private func close() { withAnimation(.snappy(duration: 0.25)) { open = false; drag = 0 } }

    private var row: some View {
        HStack(spacing: Theme.Metric.threadGap) {
            glyph
            VStack(alignment: .leading, spacing: Theme.Metric.previewTop) {
                Text(thread.label)
                    .themeText(Theme.Text.threadTitleTracked)
                    .foregroundStyle(Theme.Color.text.swiftUI)
                    .themeLineLimit(1)
                Text(ThreadGroups.subline(thread, now: now))
                    .themeText(Theme.Text.threadSubLined)
                    .foregroundStyle((thread.state == .needs_you ? Theme.Color.amber : Theme.Color.sec).swiftUI)
                    .themeLineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { if open { close() } else { onOpen() } }
            .accessibilityElement(children: .contain)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { onOpen() }
            Button(action: onBell) {
                IconView(bellOn ? .bellFill : .bell, size: Theme.Metric.threadBell)
                    .foregroundStyle((bellOn ? Theme.Color.accent : Theme.Color.faint).swiftUI)
                    .frame(width: Theme.Metric.bellHit, height: Theme.Metric.bellHit)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // The touch area is larger than the icon, but takes no room in the row (`.th` padding 13 16).
            .padding(.trailing, -Theme.Metric.bellHitOutset)
            .padding(.vertical, -Theme.Metric.bellHitOutset)
            .accessibilityLabel(bellOn ? "Bell on" : "Bell off")
            .accessibilityHint("Notify this iPhone when the thread needs you or is done.")
            .accessibilityIdentifier("bell-\(thread.id)")
        }
        .padding(.vertical, Theme.Metric.threadRowV)
        .padding(.horizontal, Theme.Metric.threadRowH)
    }

    private var glyph: some View {
        let (icon, fg, bg): (IconName, UIColor, UIColor) = switch thread.state {
        case .needs_you: (.question, Theme.Color.amber, Theme.Color.warnBg)
        case .working, .queued: (.treeStructure, Theme.Color.accent, Theme.Color.accentSoft)
        case .error: (.warningCircle, Theme.Color.red, Theme.Color.glass)
        default: (.check, Theme.Color.sec, Theme.Color.glass)
        }
        return IconView(icon, size: Theme.Metric.threadGlyphIcon)
            .foregroundStyle(fg.swiftUI)
            .frame(width: Theme.Metric.threadLead, height: Theme.Metric.threadLead)
            .background(RoundedRectangle(cornerRadius: Theme.Metric.cardGlyphRadius, style: .continuous).fill(bg.swiftUI))
            .accessibilityHidden(true)
    }
}
