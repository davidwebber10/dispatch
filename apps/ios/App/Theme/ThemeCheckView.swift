#if DEBUG
import SwiftUI
import DispatchKit

/// A DEBUG page (launch argument `-theme-check`) that draws the theme colours, some text
/// styles and each icon, so a screenshot can be compared with the mockups.
struct ThemeCheckView: View {
    private let swatches: [(String, UIColor)] = [
        ("bg", Theme.Color.bg), ("surface", Theme.Color.surface), ("raised", Theme.Color.raised),
        ("raised2", Theme.Color.raised2), ("sheet", Theme.Color.sheet), ("segOn", Theme.Color.segOn),
        ("text", Theme.Color.text), ("body", Theme.Color.body), ("sec", Theme.Color.sec),
        ("dim", Theme.Color.dim), ("faint", Theme.Color.faint), ("accent", Theme.Color.accent),
        ("accentSoft", Theme.Color.accentSoft), ("red", Theme.Color.red), ("amber", Theme.Color.amber),
        ("green", Theme.Color.green),
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Metric.paragraphGap) {
                Text("Today").textCase(.uppercase).font(Theme.Text.dayLabel.swiftUI)
                    .tracking(Theme.Text.dayLabel.tracking * Theme.Text.dayLabel.size)
                    .foregroundStyle(Theme.Color.dim.swiftUI)
                Text("Connect to your Mac").font(Theme.Text.pairTitle.swiftUI).foregroundStyle(Theme.Color.text.swiftUI)
                Text("The reply text of Chat, at 17 points.").font(Theme.Text.reply.swiftUI).foregroundStyle(Theme.Color.body.swiftUI)
                Text("Read  auth/session.ts").font(Theme.Text.foldLine.swiftUI).foregroundStyle(Theme.Color.sec.swiftUI)
                Text("const x = 1").font(Theme.Text.code.swiftUI).foregroundStyle(Theme.Color.body.swiftUI)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 4), spacing: 8) {
                    ForEach(swatches, id: \.0) { name, color in
                        VStack(spacing: 4) {
                            RoundedRectangle(cornerRadius: Theme.Metric.inlineCodeRadius).fill(color.swiftUI)
                                .frame(height: 36)
                                .overlay(RoundedRectangle(cornerRadius: Theme.Metric.inlineCodeRadius).stroke(Theme.Color.hair2.swiftUI))
                            Text(name).font(Theme.Text.meta.swiftUI).foregroundStyle(Theme.Color.sec.swiftUI)
                        }
                    }
                }
                LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 8), spacing: 14) {
                    ForEach(IconName.allCases, id: \.self) { icon in
                        IconView(icon, size: Theme.Metric.roundButtonIcon)
                            .foregroundStyle((icon.rawValue.hasSuffix("-fill") ? Theme.Color.accent : Theme.Color.body).swiftUI)
                    }
                }
            }
            .padding(Theme.Metric.sidePadding)
        }
    }
}
#endif
