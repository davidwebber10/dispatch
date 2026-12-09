import SwiftUI
import UIKit

// The values of the Threads sheet (`mockups/ios-chat/index.html`, `.th`, `.sheet h2`, `.lab`) that Theme.swift
// does not have yet, in the Theme namespace.

extension Theme.Text {
    /// `.sheet h2`: 24 bold, tracking -0.03 em.
    static let sheetTitleTracked = Theme.TextStyle(size: 24, weight: .bold, tracking: -0.03)
    /// `.th h4`: 16 semibold, tracking -0.016 em.
    static let threadTitleTracked = Theme.TextStyle(size: 16, weight: .semibold, tracking: -0.016)
    /// `.th p`: 13.5, line 1.35.
    static let threadSubLined = Theme.TextStyle(size: 13.5, weight: .regular, line: 1.35)
}

extension Theme.Metric {
    /// `.glyph .i`: 20.
    static let threadGlyphIcon: CGFloat = 20
    /// The bell's touch area (44) around its 20 pt icon; the outset keeps the icon at the row's padding.
    static let bellHit: CGFloat = 44
    static let bellHitOutset: CGFloat = 12
    /// The "Archive" button that a swipe shows.
    static let archiveWidth: CGFloat = 96
    /// `.sheet h2` margin-bottom 18; `.lab` margin 20 4 9.
    static let sheetTitleBottom: CGFloat = 18
    static let sectionLabelSide: CGFloat = 4
    /// The highest part of the screen that the sheet takes.
    static let threadsSheetMax: CGFloat = 0.82
}
