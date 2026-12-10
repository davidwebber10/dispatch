import SwiftUI
import UIKit

// The values of an Inbox item's page (screen 6, `.det`, `.cmd`, `.copy`, `.cwd` of mockups/ios-chat/index.html)
// and of Send a secret, that Theme.swift does not have. Each name starts with "item" or is new, so no other file
// declares it.

extension Theme.Color {
    /// `.copy`: white at 7%.
    static let itemCopyFill = UIColor(white: 1, alpha: 0.07)
    /// A hidden character's mark and the warning line of a command (review G8): the warn colour.
    static let itemHiddenMark = Theme.Color.amber
    /// The pager of images: black.
    static let itemPagerBg = UIColor(white: 0, alpha: 1)
}

extension Theme.Text {
    /// `.det h1`: 27 bold, line 1.15, tracking -0.032 em.
    static let itemTitle = Theme.TextStyle(size: 27, weight: .bold, line: 1.15, tracking: -0.032)
    /// `.det .note`: 16.5, line 1.45, tracking -0.012 em.
    static let itemNote = Theme.TextStyle(size: 16.5, weight: .regular, line: 1.45, tracking: -0.012)
    /// `.copy`: 500 14px.
    static let itemCopy = Theme.TextStyle(size: 14, weight: .medium)
    /// The body text of a card, a step and a plain line: 16, line 1.45.
    static let itemBody = Theme.TextStyle(size: 16, weight: .regular, line: 1.45)
    /// Plain text of a `text` item: mono 13.5, line 1.5 (the web's `pre`).
    static let itemMono = Theme.TextStyle(size: 13.5, weight: .regular, mono: true, line: 1.5)
    /// The host of a link: 15.5 semibold.
    static let itemHost = Theme.TextStyle(size: 15.5, weight: .semibold)
    /// A secret's ID after Send: mono 34 bold, tracking 0.18 em (the web's 30px, letter-spacing 6px).
    static let itemSecretId = Theme.TextStyle(size: 34, weight: .bold, mono: true, tracking: 0.18)
    /// A field label of Send a secret.
    static let itemLabel = Theme.TextStyle(size: 13, weight: .semibold)
    /// A field of Send a secret.
    static let itemField = Theme.TextStyle(size: 16.5, weight: .regular)
    /// A quiet line (the scope, "One use. Gone after 24 hours.").
    static let itemHint = Theme.TextStyle(size: 13, weight: .regular, line: 1.45)
    /// A number of a step.
    static let itemStepNumber = Theme.TextStyle(size: 13, weight: .bold)
    /// A button with a label ("Open", "Show", "Send").
    static let itemButton = Theme.TextStyle(size: 15, weight: .semibold)
}

extension Theme.Metric {
    /// `.det`: padding 12 20, gap 16.
    static let itemTop: CGFloat = 12
    static let itemGap: CGFloat = 16
    /// `.det .from`: icon 15, gap 8.
    static let itemFromIcon: CGFloat = 15
    static let itemFromGap: CGFloat = 8
    /// `.cwd`: padding 0 4.
    static let itemCwdInset: CGFloat = 4
    /// `.cmd`: the gap between the cards (the `.det` gap) and inside a card.
    static let itemCardGap: CGFloat = 12
    /// `.copy`: padding 0 13, icon 16, gap 7.
    static let itemCopyPaddingH: CGFloat = 13
    static let itemCopyIcon: CGFloat = 16
    static let itemCopyGap: CGFloat = 7
    /// How long "Copied" stays (the plan: 2 s).
    static let itemCopiedSeconds: Double = 2
    /// A text item's box: higher than this, it scrolls inside itself (the web's `pre` has a max height too).
    static let itemTextMaxHeight: CGFloat = 520
    /// A table item's box: higher than this, it scrolls inside itself (the web's table box: max-height 300).
    static let itemTableMaxHeight: CGFloat = 300
    /// A step's number: a circle of 26.
    static let itemStepCircle: CGFloat = 26
    /// An image tile of the grid: 2 columns, a gap of 8, radius 14.
    static let itemThumbGap: CGFloat = 8
    /// A field of Send a secret: height 50, radius 14.
    static let itemFieldHeight: CGFloat = 50
    static let itemFieldRadius: CGFloat = 14
    /// A row of the files list.
    static let itemFileIcon: CGFloat = 22
    /// The time that a shown secret stays on screen.
    static let itemSecretSeconds: Double = 30
    /// The time that a copied secret stays on the pasteboard.
    static let itemSecretPasteSeconds: Double = 60
    /// Send a secret: the typed value stays this long while the app is in the background (time to copy a second part
    /// from a password manager), then it goes.
    static let itemSecretFieldBackgroundSeconds: Double = 60
    /// The line "This item is no longer in the Inbox." stays this long.
    static let itemNoticeSeconds: Double = 4
}
