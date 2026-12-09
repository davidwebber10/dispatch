import SwiftUI
import UIKit

// The values of the Inbox and the round buttons of the top bar (`mockups/ios-chat/index.html`) that
// Theme.swift does not have yet. They are in the Theme namespace, so a view still takes each value from Theme.

extension Theme.Color {
    /// `.gbtn`, `.k` and `.glyph.d`: white at 5.5%.
    static let glass = UIColor(white: 1, alpha: 0.055)
    /// `.fab`: rgba(30,30,34,.86).
    static let fab = UIColor(hex: 0x1E1E22, alpha: 0.86)
    /// `.fab` shadow: black at 50%.
    static let fabShadow = UIColor(white: 0, alpha: 0.50)
    /// `.chip.on` text: #000.
    static let ink = UIColor(white: 0, alpha: 1)
}

extension Theme.Text {
    /// `.back`: 17 regular, tracking -0.012 em.
    static let back = Theme.TextStyle(size: 17, weight: .regular, tracking: -0.012)
    /// `.chip b`: 12.5 semibold mono.
    static let chipCount = Theme.TextStyle(size: 12.5, weight: .semibold, mono: true)
    /// `.r .x`: the time of an Inbox row, 12.5 regular.
    static let inboxTime = Theme.TextStyle(size: 12.5, weight: .regular)
    /// `.big h1`: the title "Inbox", tracking -0.035 em.
    static let bigTitleTracked = Theme.TextStyle(size: 34, weight: .bold, tracking: -0.035)
    /// `.r h4`, tracking -0.018 em.
    static let inboxTitleTracked = Theme.TextStyle(size: 16.5, weight: .semibold, tracking: -0.018)
    static let inboxTitleReadTracked = Theme.TextStyle(size: 16.5, weight: .medium, tracking: -0.018)
    /// `.fab`, tracking -0.015 em.
    static let fabTracked = Theme.TextStyle(size: 16.5, weight: .semibold, tracking: -0.015)
}

extension Theme.Metric {
    /// `.back`: the caret 20, a gap of 4.
    static let backIcon: CGFloat = 20
    static let backGap: CGFloat = 4
    /// `.tb`: the gap between round buttons.
    static let roundButtonGap: CGFloat = 10
    /// `.badge`: top -3, right -3, padding 0 5, radius 10, a ring of 2.5 in `bg`.
    static let badgeOffset: CGFloat = 3
    static let badgePaddingH: CGFloat = 5
    static let badgeRing: CGFloat = 2.5
    /// `.big`: padding 10 20 4.
    static let bigTitleTop: CGFloat = 10
    static let bigTitleBottom: CGFloat = 4
    /// `.chips`: padding 14 20 6, gap 8; `.chip`: padding 0 15, gap 7.
    static let chipsTop: CGFloat = 14
    static let chipsBottom: CGFloat = 6
    static let chipsGap: CGFloat = 8
    static let filterChipPaddingH: CGFloat = 15
    static let filterChipInnerGap: CGFloat = 7
    /// `.rows`: padding 8 20.
    static let rowsTop: CGFloat = 8
    /// `.k .i`: 22.
    static let inboxTileIcon: CGFloat = 22
    /// `.r p` margin-top 2; `.r .m` margin-top 5; `.r .x` gap 9.
    static let previewTop: CGFloat = 2
    static let metaTop: CGFloat = 5
    static let timeDotGap: CGFloat = 9
    /// `.fab`: left and right 20, bottom 34, icon 20, gap 10; shadow 0 18 40.
    static let fabSide: CGFloat = 20
    static let fabBottom: CGFloat = 34
    static let fabIcon: CGFloat = 20
    static let fabGap: CGFloat = 10
    static let fabShadowRadius: CGFloat = 20
    static let fabShadowY: CGFloat = 18
    /// The fade over the rows above the button (`.fade` height 130).
    static let fabFade: CGFloat = 130
    /// A drag from the left edge of this width goes back.
    static let edgeSwipe: CGFloat = 24
    static let edgeSwipeDistance: CGFloat = 80
}
