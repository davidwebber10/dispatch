import SwiftUI
import UIKit

// The values of the composer, the plus menu, the attachments and the model sheet (`mockups/ios-chat/index.html`,
// `.comp`, `.cbtn`, `.pill`, `.voice`, `.send`, `.atts`, `.att`, `.menu`, `.sheet`, `.li`, `.sw`) that Theme.swift
// does not have. They are in the Theme namespace, so a view still takes each value from Theme.

extension Theme.Color {
    /// `.cbtn`: white at 7%.
    static let composerButton = UIColor(white: 1, alpha: 0.07)
    /// `.comp` inner top highlight: white at 7%.
    static let composerHighlight = UIColor(white: 1, alpha: 0.07)
    /// `.comp` shadow 0 18 40: black at 55%.
    static let composerShadow = UIColor(white: 0, alpha: 0.55)
    /// `.att.file`: white at 5%.
    static let fileChip = UIColor(white: 1, alpha: 0.05)
    /// `.att u`: #3a3a40 with a ring of 2 in #1e1e22.
    static let removeBadge = UIColor(hex: 0x3A3A40)
    static let removeRing = UIColor(hex: 0x1E1E22)
    /// `.menu` shadow 0 22 60: black at 60%.
    static let menuShadow = UIColor(white: 0, alpha: 0.60)
    /// `.seg`: white at 5.5%.
    static let segmentedBg = UIColor(white: 1, alpha: 0.055)
    /// `.seg span.on` shadow 0 2 6: black at 30%.
    static let segOnShadow = UIColor(white: 0, alpha: 0.30)
    /// `.sw::after`: the knob of a switch.
    static let knob = UIColor(white: 1, alpha: 1)
}

extension Theme.Text {
    /// `.comp .ph`: 17, tracking -0.012 em, line 1.35.
    static let composerText = Theme.TextStyle(size: 17, weight: .regular, line: 1.35, tracking: -0.012)
    /// `.pill`: 14 medium, tracking -0.01 em.
    static let modelPillTracked = Theme.TextStyle(size: 14, weight: .medium, tracking: -0.01)
    /// The line over the text (a refusal, a saved change): 13.
    static let composerNotice = Theme.TextStyle(size: 13, weight: .regular)
    /// `.att.file`: the name, 14 medium.
    static let fileName = Theme.TextStyle(size: 14, weight: .medium)
    /// `.menu div`: 17, tracking -0.012 em.
    static let menuRowTracked = Theme.TextStyle(size: 17, weight: .regular, tracking: -0.012)
    /// `.li .n`: 16.5 medium, tracking -0.015 em; `.li .n small`: 13.
    static let listNameTracked = Theme.TextStyle(size: 16.5, weight: .medium, tracking: -0.015)
    static let listSub = Theme.TextStyle(size: 13, weight: .regular)
    /// `.li .u`: 13 medium mono, tracking -0.02 em.
    static let usageTracked = Theme.TextStyle(size: 13, weight: .medium, mono: true, tracking: -0.02)
    /// `.lab`: 11 medium mono, upper case, tracking 0.1 em.
    static let sectionLabelTracked = Theme.TextStyle(size: 11, weight: .medium, mono: true, upperCase: true, tracking: 0.1)
    /// The dictation row: the time (15 medium mono) and the state or the error (15).
    static let dictationTime = Theme.TextStyle(size: 15, weight: .medium, mono: true)
    static let dictationStatus = Theme.TextStyle(size: 15, weight: .regular, line: 1.35)
}

extension Theme.Metric {
    /// `.comp .ph`: padding 1 0 14 (the gap under the text).
    static let composerTextTop: CGFloat = 1
    static let composerTextBottom: CGFloat = 14
    /// The text grows from 1 line to this many lines, then it scrolls.
    static let composerMaxLines = 6
    /// `.comp .row`: gap 8; `.cbtn.plus`: margin-left -8.
    static let composerRowGap: CGFloat = 8
    static let plusLead: CGFloat = -8
    /// `.cbtn .i`, `.send .i`: 19.
    static let composerIcon: CGFloat = 19
    /// `.pill`: padding 0 13, gap 7, the caret 12.
    static let pillPaddingH: CGFloat = 13
    static let pillGap: CGFloat = 7
    static let pillCaret: CGFloat = 12
    /// The project chip: height 30, padding 0 10, icon 14, the x 11.
    static let projectChipHeight: CGFloat = 30
    static let projectChipPaddingH: CGFloat = 10
    static let projectChipIcon: CGFloat = 14
    static let projectChipX: CGFloat = 11
    /// `.comp` shadow 0 18 40.
    static let composerShadowRadius: CGFloat = 20
    static let composerShadowY: CGFloat = 18
    /// The gap between the composer and the keyboard.
    static let composerKeyboardGap: CGFloat = 8
    /// The gap of the notice over the text.
    static let composerNoticeBottom: CGFloat = 8

    /// `.menu`: padding 6; the icons 21; shadow 0 22 60; the gap over the composer.
    static let attachMenuPadding: CGFloat = 6
    static let attachMenuIcon: CGFloat = 21
    static let attachMenuShadowRadius: CGFloat = 30
    static let attachMenuShadowY: CGFloat = 22
    static let attachMenuGap: CGFloat = 17
    static let attachMenuLeading: CGFloat = 2
    /// The list of projects in the menu: at most this tall.
    static let projectListMax: CGFloat = 320

    /// `.atts`: gap 9, padding-bottom 12. `.att.file`: padding 0 14 0 11, gap 10, the icon 22.
    static let attachmentGap: CGFloat = 9
    static let attachmentsBottom: CGFloat = 12
    static let fileChipLeading: CGFloat = 11
    static let fileChipTrailing: CGFloat = 14
    static let fileChipGap: CGFloat = 10
    static let composerFileChipIcon: CGFloat = 22
    static let fileSizeTop: CGFloat = 2
    /// `.att u`: top and right -6, the x 10, the ring 2.
    static let removeOffset: CGFloat = 6
    static let removeIcon: CGFloat = 10
    static let removeRing: CGFloat = 2

    /// `.li .ck`: width 22, the check 18. `.li`: gap 12. `.li .u i`: padding 0 3.
    static let checkColumn: CGFloat = 22
    static let checkIcon: CGFloat = 18
    static let listRowGap: CGFloat = 12
    static let usageDotPadding: CGFloat = 3
    /// The fast mode row: the icon 19, margin-top 14. `.sw`: 51 by 31.
    static let fastIcon: CGFloat = 19
    static let fastRowTop: CGFloat = 14
    static let switchWidth: CGFloat = 51
    static let switchHeight: CGFloat = 31
    /// `.seg span.on` shadow 0 2 6.
    static let segOnShadowRadius: CGFloat = 3
    static let segOnShadowY: CGFloat = 2
    /// The sheet is at most this part of the screen; more scrolls.
    static let sheetMaxFraction: CGFloat = 0.9
    /// A file chip is at most this wide; a long name is cut in the middle.
    static let composerFileChipMaxWidth: CGFloat = 220
    /// The remove badge takes a tap this far outside its circle.
    static let removeHitSlop: CGFloat = 6

    /// The dictation row: the gap 10, the red dot 8, the pills' padding 0 12; the level meter: bars 3 wide with a
    /// gap of 2, at most 18 tall.
    static let dictationGap: CGFloat = 10
    static let dictationDot: CGFloat = 8
    static let dictationPillPaddingH: CGFloat = 12
    static let meterBarWidth: CGFloat = 3
    static let meterBarGap: CGFloat = 2
    static let meterHeight: CGFloat = 18
    /// A button that cannot be used now (the microphone during a voice call) shows at this opacity.
    static let disabledOpacity: CGFloat = 0.4
}
