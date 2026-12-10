import SwiftUI
import UIKit

/// All colours, type and sizes of the app, copied from `mockups/ios-chat/index.html`.
/// A view takes each value from here and has no literal colour. Version 1.0 is dark only.
enum Theme {
    enum Color {
        static let bg = UIColor(hex: 0x09090B)
        static let surface = UIColor(hex: 0x131315)
        static let raised = UIColor(hex: 0x1A1A1D)
        static let raised2 = UIColor(hex: 0x222226)
        static let hair = UIColor(white: 1, alpha: 0.07)
        static let hair2 = UIColor(white: 1, alpha: 0.11)
        static let text = UIColor(hex: 0xEFEFF2)
        static let body = UIColor(hex: 0xD6D6DB)
        static let sec = UIColor(hex: 0x8E8E96)
        /// The quiet meta text: 4.5:1 or more on the page, the sheets, a raised field, the composer and a list on a
        /// sheet (final review R8d: it was #5F5F67, 2.6:1 to 3.1:1). With Increase Contrast, `body`.
        static let dim = UIColor { $0.accessibilityContrast == .high ? UIColor(hex: 0xD6D6DB) : UIColor(hex: 0x85858D) }
        static let faint = UIColor(hex: 0x3C3C43)
        static let accent = UIColor(hex: 0x6FB4C0)
        static let accentInk = UIColor(hex: 0x06262B)
        static let accentSoft = UIColor(hex: 0x6FB4C0, alpha: 0.13)
        static let accentLine = UIColor(hex: 0x6FB4C0, alpha: 0.32)
        static let red = UIColor(hex: 0xF0616D)
        static let amber = UIColor(hex: 0xE8B04B)
        static let green = UIColor(hex: 0x3ECF6A)
        /// The owner's message: the web's accent bubble (`--color-accent`) and its text (`--color-on-accent`), 8.1:1.
        static let bubble = UIColor(hex: 0x3ECF6A)
        static let bubbleInk = UIColor(hex: 0x08240F)
        static let addText = UIColor(hex: 0x9FD8AE)
        static let warnBg = UIColor(hex: 0xE8B04B, alpha: 0.13)
        static let diffAddBg = UIColor(hex: 0x3ECF6A, alpha: 0.10)
        static let diffAddText = UIColor(hex: 0xBDE6C8)
        static let diffDelBg = UIColor(hex: 0xF0616D, alpha: 0.10)
        static let diffDelText = UIColor(hex: 0xF0AEB3)
        static let sheet = UIColor(hex: 0x151517)
        /// The composer's glass; draw it over a blur of `Metric.composerBlur`.
        static let composer = UIColor(hex: 0x1E1E22, alpha: 0.82)
        static let menu = UIColor(hex: 0x26262B, alpha: 0.90)
        static let scrim = UIColor(white: 0, alpha: 0.42)
        static let segOn = UIColor(hex: 0x2C2C31)
        static let rail = UIColor(hex: 0x68686F, alpha: 0.60)
        static let openRow = UIColor(white: 1, alpha: 0.035)
        static let listBg = UIColor(white: 1, alpha: 0.04)
        static let syntaxKeyword = UIColor(hex: 0xC678DD)
        static let syntaxString = UIColor(hex: 0x98C379)
        static let markTop = UIColor(hex: 0x8FD0DB)
        static let markBottom = UIColor(hex: 0x4A8E9A)
        /// The scan box of the pairing screen: a radial gradient from `scanInner` (at 50% 40%) to `scanOuter`.
        static let scanInner = UIColor(hex: 0x1C1C20)
        static let scanOuter = UIColor(hex: 0x0D0D10)
        /// The glow under the mark (`accent` at 30%).
        static let markGlow = UIColor(hex: 0x6FB4C0, alpha: 0.30)
        /// The grabber of a sheet (white 20%).
        static let grabber = UIColor(white: 1, alpha: 0.20)
        /// The shadow over a sheet (black 60%).
        static let sheetShadow = UIColor(white: 0, alpha: 0.60)
        /// The state tile of the Connection sheet and the halo of the status dot.
        static let greenSoft = UIColor(hex: 0x3ECF6A, alpha: 0.12)
        static let greenHalo = UIColor(hex: 0x3ECF6A, alpha: 0.14)
        static let amberHalo = UIColor(hex: 0xE8B04B, alpha: 0.14)
        static let redSoft = UIColor(hex: 0xF0616D, alpha: 0.12)
        static let redHalo = UIColor(hex: 0xF0616D, alpha: 0.14)
    }

    /// One text style of the mockup. `line` is a multiple of the size; `tracking` is in em.
    struct TextStyle: Sendable, Equatable {
        var size: CGFloat
        var weight: UIFont.Weight
        var mono: Bool = false
        var line: CGFloat? = nil
        var upperCase: Bool = false
        var tracking: CGFloat = 0

        /// The font at this size, scaled with Dynamic Type.
        func font(compatibleWith traits: UITraitCollection? = nil) -> UIFont {
            let base = mono ? UIFont.monospacedSystemFont(ofSize: size, weight: weight) : UIFont.systemFont(ofSize: size, weight: weight)
            return UIFontMetrics.default.scaledFont(for: base, compatibleWith: traits)
        }
        /// The line height in points at the scaled size, or nil for the font's own.
        func lineHeight(for font: UIFont) -> CGFloat? { line.map { $0 * font.pointSize } }
        /// The tracking in points at the scaled size.
        func kern(for font: UIFont) -> CGFloat { tracking * font.pointSize }
        var swiftUI: SwiftUI.Font { SwiftUI.Font(font()) }
    }

    enum Text {
        static let reply = TextStyle(size: 17, weight: .regular, line: 1.5)
        static let bubble = TextStyle(size: 17, weight: .regular, line: 1.38)
        static let replyBold = TextStyle(size: 17, weight: .semibold)
        static let inlineCode = TextStyle(size: 14.5, weight: .regular, mono: true)
        static let code = TextStyle(size: 14, weight: .regular, mono: true, line: 1.55)
        static let codeHeader = TextStyle(size: 11.5, weight: .medium, mono: true, upperCase: true)
        static let dayLabel = TextStyle(size: 11, weight: .medium, mono: true, upperCase: true, tracking: 0.09)
        static let status = TextStyle(size: 15, weight: .medium, tracking: -0.01)
        static let badge = TextStyle(size: 11.5, weight: .bold)
        static let listNumber = TextStyle(size: 13, weight: .medium, mono: true)
        static let foldLine = TextStyle(size: 15.5, weight: .regular, line: 22/15.5)
        static let foldLineLive = TextStyle(size: 15.5, weight: .medium, line: 22/15.5)
        static let foldMeta = TextStyle(size: 12, weight: .regular, mono: true)
        static let stepTitle = TextStyle(size: 14.5, weight: .medium)
        /// The tool server before the action of an MCP step (`.tt small`: 400 14.5px, `dim`).
        static let stepServer = TextStyle(size: 14.5, weight: .regular)
        static let stepArgs = TextStyle(size: 12.5, weight: .regular, mono: true)
        static let chip = TextStyle(size: 12, weight: .medium, mono: true)
        static let shelfTab = TextStyle(size: 13, weight: .regular)
        static let shelfTabOn = TextStyle(size: 13, weight: .semibold)
        static let shelfText = TextStyle(size: 12.5, weight: .regular, mono: true, line: 1.6)
        static let diffHeader = TextStyle(size: 12, weight: .regular, mono: true)
        /// The plan of a TodoWrite shelf (TodoView.tsx: 12.5, the entry in progress semibold).
        static let shelfTodo = TextStyle(size: 12.5, weight: .regular)
        static let shelfTodoActive = TextStyle(size: 12.5, weight: .semibold)
        /// The facts of a web shelf (WebView.tsx): the URL (500 12 mono), the query (500 12.5), the prompt (12).
        static let shelfURL = TextStyle(size: 12, weight: .medium, mono: true)
        static let shelfQuery = TextStyle(size: 12.5, weight: .medium)
        static let shelfPrompt = TextStyle(size: 12, weight: .regular)
        /// "View file" in the tabs of a shelf (`.shelf .tabs a`: 500 13px).
        static let shelfViewFile = TextStyle(size: 13, weight: .medium)
        /// A hit of Chat search: the snippet and the line under it (the kind and the date).
        static let searchSnippet = TextStyle(size: 15, weight: .regular)
        static let searchMeta = TextStyle(size: 12, weight: .regular)
        /// "Back to latest" over the composer while Chat shows a window of a search jump.
        static let latestPill = TextStyle(size: 14, weight: .medium)
        static let placeholder = TextStyle(size: 17, weight: .regular)
        static let modelPill = TextStyle(size: 14, weight: .medium)
        static let sheetTitle = TextStyle(size: 24, weight: .bold)
        static let sectionLabel = TextStyle(size: 11, weight: .medium, mono: true, upperCase: true, tracking: 0.1)
        static let segment = TextStyle(size: 15, weight: .medium)
        static let listName = TextStyle(size: 16.5, weight: .medium)
        static let usage = TextStyle(size: 13, weight: .medium, mono: true)
        static let bigTitle = TextStyle(size: 34, weight: .bold)
        static let filterChip = TextStyle(size: 14.5, weight: .medium)
        static let inboxTitle = TextStyle(size: 16.5, weight: .semibold)
        static let inboxTitleRead = TextStyle(size: 16.5, weight: .medium)
        static let preview = TextStyle(size: 14.5, weight: .regular)
        static let meta = TextStyle(size: 12, weight: .regular, mono: true)
        /// A line under a server's name that is not its address ("Not paired", the update hint), and "Reply to" of
        /// the unsent-reply sheet: the text font at the caption size.
        static let serverNote = TextStyle(size: 13, weight: .regular)
        static let detailTitle = TextStyle(size: 27, weight: .bold, line: 1.15)
        static let fromLine = TextStyle(size: 13, weight: .regular, mono: true)
        static let note = TextStyle(size: 16.5, weight: .regular, line: 1.45)
        static let command = TextStyle(size: 14.5, weight: .regular, mono: true)
        static let cwd = TextStyle(size: 12.5, weight: .regular, mono: true)
        static let voiceState = TextStyle(size: 28, weight: .semibold)
        static let voiceSub = TextStyle(size: 16, weight: .regular, line: 1.45)
        static let voiceMeta = TextStyle(size: 11, weight: .medium, mono: true, upperCase: true)
        static let threadTitle = TextStyle(size: 16, weight: .semibold)
        static let threadSub = TextStyle(size: 13.5, weight: .regular)
        static let cardTitle = TextStyle(size: 15.5, weight: .semibold)
        static let cardSub = TextStyle(size: 13.5, weight: .regular)
        /// The first line of a folded report under its head (`sec`, at most 2 lines), and "Open thread" of an open one.
        static let cardPreview = TextStyle(size: 13.5, weight: .regular)
        static let cardButton = TextStyle(size: 13.5, weight: .medium)
        static let pairTitle = TextStyle(size: 30, weight: .bold, line: 1.12, tracking: -0.035)
        /// The line under the title of the pairing screen (`.pair>p`: 16.5, line 1.45, tracking -0.01 em).
        static let pairText = TextStyle(size: 16.5, weight: .regular, line: 1.45, tracking: -0.01)
        /// The line under "Connected" (`.stat p`: 14.5).
        static let statSub = TextStyle(size: 14.5, weight: .regular)
        static let pairHint = TextStyle(size: 12, weight: .medium, mono: true, tracking: 0.05)
        static let link = TextStyle(size: 16.5, weight: .medium, tracking: -0.012)
        static let kvLabel = TextStyle(size: 16, weight: .regular, tracking: -0.012)
        static let kvValue = TextStyle(size: 14, weight: .regular, mono: true)
        static let statTitle = TextStyle(size: 21, weight: .bold, tracking: -0.03)
        static let fab = TextStyle(size: 16.5, weight: .semibold)
        static let menuRow = TextStyle(size: 17, weight: .regular)
        /// A Markdown table: the header row and the cells.
        static let tableHeader = TextStyle(size: 14.5, weight: .semibold)
        static let tableCell = TextStyle(size: 14.5, weight: .regular)
        /// The name on a file chip of a message.
        static let fileChip = TextStyle(size: 14, weight: .medium)
        /// "Copy" in the header of a code block (`.pre header span`: 500 13px sans).
        static let codeCopy = TextStyle(size: 13, weight: .medium)
    }

    enum Font {
        static func reply() -> UIFont { Text.reply.font() }
        static func bubble() -> UIFont { Text.bubble.font() }
        static func replyBold() -> UIFont { Text.replyBold.font() }
        static func inlineCode() -> UIFont { Text.inlineCode.font() }
        static func code() -> UIFont { Text.code.font() }
        static func codeHeader() -> UIFont { Text.codeHeader.font() }
        static func dayLabel() -> UIFont { Text.dayLabel.font() }
        static func status() -> UIFont { Text.status.font() }
        static func badge() -> UIFont { Text.badge.font() }
        static func listNumber() -> UIFont { Text.listNumber.font() }
        static func foldLine() -> UIFont { Text.foldLine.font() }
        static func foldLineLive() -> UIFont { Text.foldLineLive.font() }
        static func foldMeta() -> UIFont { Text.foldMeta.font() }
        static func stepTitle() -> UIFont { Text.stepTitle.font() }
        static func stepArgs() -> UIFont { Text.stepArgs.font() }
        static func chip() -> UIFont { Text.chip.font() }
        static func shelfTab() -> UIFont { Text.shelfTab.font() }
        static func shelfTabOn() -> UIFont { Text.shelfTabOn.font() }
        static func shelfText() -> UIFont { Text.shelfText.font() }
        static func diffHeader() -> UIFont { Text.diffHeader.font() }
        static func shelfTodo() -> UIFont { Text.shelfTodo.font() }
        static func shelfTodoActive() -> UIFont { Text.shelfTodoActive.font() }
        static func shelfURL() -> UIFont { Text.shelfURL.font() }
        static func shelfQuery() -> UIFont { Text.shelfQuery.font() }
        static func shelfPrompt() -> UIFont { Text.shelfPrompt.font() }
        static func shelfViewFile() -> UIFont { Text.shelfViewFile.font() }
        static func latestPill() -> UIFont { Text.latestPill.font() }
        static func placeholder() -> UIFont { Text.placeholder.font() }
        static func modelPill() -> UIFont { Text.modelPill.font() }
        static func sheetTitle() -> UIFont { Text.sheetTitle.font() }
        static func sectionLabel() -> UIFont { Text.sectionLabel.font() }
        static func segment() -> UIFont { Text.segment.font() }
        static func listName() -> UIFont { Text.listName.font() }
        static func usage() -> UIFont { Text.usage.font() }
        static func bigTitle() -> UIFont { Text.bigTitle.font() }
        static func filterChip() -> UIFont { Text.filterChip.font() }
        static func inboxTitle() -> UIFont { Text.inboxTitle.font() }
        static func inboxTitleRead() -> UIFont { Text.inboxTitleRead.font() }
        static func preview() -> UIFont { Text.preview.font() }
        static func meta() -> UIFont { Text.meta.font() }
        static func detailTitle() -> UIFont { Text.detailTitle.font() }
        static func fromLine() -> UIFont { Text.fromLine.font() }
        static func note() -> UIFont { Text.note.font() }
        static func command() -> UIFont { Text.command.font() }
        static func cwd() -> UIFont { Text.cwd.font() }
        static func voiceState() -> UIFont { Text.voiceState.font() }
        static func voiceSub() -> UIFont { Text.voiceSub.font() }
        static func voiceMeta() -> UIFont { Text.voiceMeta.font() }
        static func threadTitle() -> UIFont { Text.threadTitle.font() }
        static func threadSub() -> UIFont { Text.threadSub.font() }
        static func cardTitle() -> UIFont { Text.cardTitle.font() }
        static func cardSub() -> UIFont { Text.cardSub.font() }
        static func cardPreview() -> UIFont { Text.cardPreview.font() }
        static func cardButton() -> UIFont { Text.cardButton.font() }
        static func pairTitle() -> UIFont { Text.pairTitle.font() }
        static func pairHint() -> UIFont { Text.pairHint.font() }
        static func link() -> UIFont { Text.link.font() }
        static func kvLabel() -> UIFont { Text.kvLabel.font() }
        static func kvValue() -> UIFont { Text.kvValue.font() }
        static func statTitle() -> UIFont { Text.statTitle.font() }
        static func fab() -> UIFont { Text.fab.font() }
        static func menuRow() -> UIFont { Text.menuRow.font() }
        static func tableHeader() -> UIFont { Text.tableHeader.font() }
        static func tableCell() -> UIFont { Text.tableCell.font() }
        static func fileChip() -> UIFont { Text.fileChip.font() }
        static func codeCopy() -> UIFont { Text.codeCopy.font() }
    }

    enum Metric {
        // Top bar
        static let topBarHeight: CGFloat = 52
        static let topBarLeading: CGFloat = 20
        static let topBarTrailing: CGFloat = 16
        static let statusDot: CGFloat = 8
        static let statusDotHalo: CGFloat = 4
        static let roundButton: CGFloat = 42
        static let roundButtonIcon: CGFloat = 21
        /// An icon in a system menu (the Chat menu, a context menu, a bar button): the system draws a menu image at the
        /// image's own size, and the icon assets are 256 pt vectors.
        static let menuIcon: CGFloat = 20
        static let badgeMin: CGFloat = 19

        // Transcript
        static let sidePadding: CGFloat = 20
        static let rowGap: CGFloat = 20
        static let paragraphGap: CGFloat = 11
        /// A fraction of the transcript width.
        static let bubbleMaxWidth: CGFloat = 0.82
        static let bubblePaddingV: CGFloat = 11
        static let bubblePaddingH: CGFloat = 16
        static let bubbleRadius: CGFloat = 22
        /// The bottom trailing corner of the owner's bubble.
        static let bubbleTailRadius: CGFloat = 7
        static let cardRadius: CGFloat = 18
        static let cardPaddingV: CGFloat = 14
        static let cardPaddingH: CGFloat = 16
        static let cardGlyph: CGFloat = 38
        static let cardGlyphRadius: CGFloat = 11
        static let codeRadius: CGFloat = 14
        static let codePaddingV: CGFloat = 12
        static let codePaddingH: CGFloat = 14
        static let inlineCodeRadius: CGFloat = 6
        static let caretWidth: CGFloat = 9
        static let caretHeight: CGFloat = 19
        static let caretRadius: CGFloat = 2
        static let listNumberWidth: CGFloat = 24
        /// The gap between two list items (`.ai ol` gap 7).
        static let listItemGap: CGFloat = 7
        /// The top of the transcript under the top bar (`.tx` padding-top), and the fade there (`.tfade`).
        static let transcriptTop: CGFloat = 6
        static let transcriptFade: CGFloat = 54
        /// The space under the last row.
        static let transcriptBottom: CGFloat = 16
        /// The round button that goes back to the newest row sits this far over the composer.
        static let latestButtonGap: CGFloat = 12
        static let latestPillHeight: CGFloat = 36
        /// "Try again" of the thread page that did not load: a touch of 44 pt.
        static let tryAgainHeight: CGFloat = 44
        static let latestPillPaddingH: CGFloat = 16
        /// A fold row reaches 4 pt into the gap above and below it (`.fold` margin -4px).
        static let foldOutset: CGFloat = 4
        /// An image of a message: a tile of this size, and the gap between tiles and chips.
        static let mediaTile: CGFloat = 120
        static let mediaTileRadius: CGFloat = 14
        static let mediaGap: CGFloat = 8
        static let fileChipHeight: CGFloat = 40
        static let fileChipRadius: CGFloat = 12
        static let fileChipPaddingH: CGFloat = 12
        static let fileChipIcon: CGFloat = 17
        static let fileChipMaxWidth: CGFloat = 240
        /// The project name over a bubble, and its gap.
        static let bubbleMetaGap: CGFloat = 5
        /// The voice icon in a bubble, and its gap to the text.
        static let bubbleVoiceIcon: CGFloat = 16
        static let bubbleVoiceGap: CGFloat = 6
        // Code block (`.pre`): header padding 9 12 9 14, the copy icon 15, gap 6
        static let codeHeaderPaddingV: CGFloat = 9
        static let codeHeaderTrailing: CGFloat = 12
        static let codeCopyIcon: CGFloat = 15
        static let codeCopyGap: CGFloat = 6
        // Table
        static let tableCellPaddingV: CGFloat = 8
        static let tableCellPaddingH: CGFloat = 12
        static let tableColumnMax: CGFloat = 260
        static let tableRadius: CGFloat = 14
        // Card (`.card`): columns 38, flexible, auto; gap 13; pulse 7 (halo 3); go icon 16
        static let cardGap: CGFloat = 13
        static let cardGlyphIcon: CGFloat = 20
        static let cardSubTop: CGFloat = 2
        static let pulse: CGFloat = 7
        static let pulseHalo: CGFloat = 3
        static let pulseGap: CGFloat = 7
        static let cardGo: CGFloat = 16
        static let cardBodyTop: CGFloat = 10
        /// A long report (`ReportFold`): the gap over its preview, the most lines of the preview, and its "Open thread"
        /// button (quiet, bordered, a touch of 44 pt at least).
        static let cardPreviewTop: CGFloat = 6
        static let cardPreviewLines = 2
        static let cardButtonTop: CGFloat = 12
        static let cardButtonHeight: CGFloat = 44
        static let cardButtonPaddingH: CGFloat = 14
        static let cardButtonRadius: CGFloat = 10
        /// The hair line of a rule and the border of a box.
        static let hairline: CGFloat = 1

        // Fold row: columns 20, flexible, 12
        static let foldIconColumn: CGFloat = 20
        static let foldCaretColumn: CGFloat = 12
        static let foldGap: CGFloat = 11
        static let foldPaddingV: CGFloat = 7
        static let foldPaddingH: CGFloat = 20
        static let foldIcon: CGFloat = 19
        static let foldCaret: CGFloat = 12
        static let spinner: CGFloat = 17
        static let spinnerRing: CGFloat = 2
        static let foldMetaTop: CGFloat = 5
        static let foldMetaGap: CGFloat = 10
        static let kindIcon: CGFloat = 13
        static let kindIconGap: CGFloat = 6
        static let warnBadgePaddingV: CGFloat = 1
        static let warnBadgePaddingH: CGFloat = 8
        static let warnBadgeRadius: CGFloat = 9
        /// The fade at each end of a Marquee line (spec and Marquee.tsx; G11).
        static let marqueeFade: CGFloat = 22

        // Step row
        static let stepRowHeight: CGFloat = 38
        static let stepSidePadding: CGFloat = 20
        static let stepGap: CGFloat = 10
        static let stepIconBoxWidth: CGFloat = 20
        static let stepIconBoxHeight: CGFloat = 24
        static let stepIcon: CGFloat = 16
        /// The ring in the icon box of a step that runs (the web client's spinner at 80% of the icon).
        static let stepSpinner: CGFloat = 13
        static let railX: CGFloat = 29.25
        static let railWidth: CGFloat = 1.5
        static let railGap: CGFloat = 0            // the line meets the icon box (review D11c)
        /// A fraction of the row width.
        static let stepTitleMax: CGFloat = 0.6
        static let chipGap: CGFloat = 8
        /// The steps of an open fold start 12 pt into the gap under the fold row (`.strip` margin-top -12),
        /// with 2 pt of padding over the first step and under the last one.
        static let stripPull: CGFloat = 12
        static let stripPadding: CGFloat = 2

        // Shelf
        static let shelfTop: CGFloat = 2
        static let shelfTrailing: CGFloat = 20
        static let shelfBottom: CGFloat = 8
        static let shelfLeading: CGFloat = 49
        static let shelfRadius: CGFloat = 12
        static let shelfMaxHeight: CGFloat = 360
        static let shelfTabPaddingV: CGFloat = 6
        static let shelfTabPaddingH: CGFloat = 13
        static let shelfTabRadius: CGFloat = 8
        static let shelfTextPaddingV: CGFloat = 11
        static let shelfTextPaddingH: CGFloat = 13
        static let diffHeaderTop: CGFloat = 9
        static let diffHeaderH: CGFloat = 13
        static let diffHeaderBottom: CGFloat = 7
        /// The tab bar (`.shelf .tabs`: padding 6 8 0, gap 2) and "View file" (icon 14, gap 5).
        static let shelfTabBarTop: CGFloat = 6
        static let shelfTabBarLeading: CGFloat = 8
        static let shelfTabGap: CGFloat = 2
        static let shelfViewFileIcon: CGFloat = 14
        static let shelfViewFileGap: CGFloat = 5
        /// The gap between the facts of a web or query shelf (WebView.tsx gap 8).
        static let shelfFactGap: CGFloat = 8

        // Composer
        static let composerInset: CGFloat = 12
        static let composerBottom: CGFloat = 30
        static let composerRadius: CGFloat = 28
        static let composerPaddingTop: CGFloat = 14
        static let composerPaddingTrailing: CGFloat = 10
        static let composerPaddingBottom: CGFloat = 10
        static let composerPaddingLeading: CGFloat = 18
        static let composerBlur: CGFloat = 30
        static let composerButton: CGFloat = 36
        static let stopIcon: CGFloat = 15
        static let voiceIcon: CGFloat = 20
        static let modelPillHeight: CGFloat = 36
        static let attachmentHeight: CGFloat = 58
        static let attachmentRadius: CGFloat = 13
        static let attachmentRemove: CGFloat = 20
        static let attachMenuWidth: CGFloat = 236
        static let attachMenuRadius: CGFloat = 20
        static let attachMenuRowV: CGFloat = 13
        static let attachMenuRowH: CGFloat = 14

        // Sheets
        static let sheetTopRadius: CGFloat = 34
        static let sheetPaddingTop: CGFloat = 10
        static let sheetPaddingH: CGFloat = 20
        static let sheetPaddingBottom: CGFloat = 40
        static let grabberWidth: CGFloat = 38
        static let grabberHeight: CGFloat = 5
        static let sectionLabelTop: CGFloat = 20
        static let sectionLabelH: CGFloat = 4
        static let sectionLabelBottom: CGFloat = 9
        static let segmentedRadius: CGFloat = 13
        static let segmentedPadding: CGFloat = 3
        static let segmentHeight: CGFloat = 36
        static let segmentRadius: CGFloat = 10
        static let listRadius: CGFloat = 16
        static let listRowV: CGFloat = 14
        static let listRowH: CGFloat = 16
        static let listRowMinHeight: CGFloat = 54

        // Inbox: row columns 44, flexible, auto
        static let filterChipHeight: CGFloat = 34
        static let filterChipRadius: CGFloat = 17
        static let inboxTile: CGFloat = 44
        static let inboxTileRadius: CGFloat = 13
        static let inboxGap: CGFloat = 14
        static let inboxRowPadding: CGFloat = 15
        static let unreadDot: CGFloat = 9
        static let sendSecretHeight: CGFloat = 54
        static let sendSecretRadius: CGFloat = 27
        static let copyPillHeight: CGFloat = 36
        static let copyPillRadius: CGFloat = 18
        static let commandCardRadius: CGFloat = 16
        static let commandCardTop: CGFloat = 14
        static let commandCardTrailing: CGFloat = 12
        static let commandCardBottom: CGFloat = 14
        static let commandCardLeading: CGFloat = 16

        // Voice
        static let orb: CGFloat = 176
        static let orbBox: CGFloat = 236
        static let orbRingInsets: [CGFloat] = [0, -34, -70]
        static let voiceControl: CGFloat = 66
        static let voiceEndControl: CGFloat = 78
        static let voiceControlGap: CGFloat = 26
        static let voiceBottom: CGFloat = 58

        // Threads: row columns 38, flexible, auto
        static let threadLead: CGFloat = 38
        static let threadGap: CGFloat = 13
        static let threadRowV: CGFloat = 13
        static let threadRowH: CGFloat = 16
        static let threadBell: CGFloat = 20

        // Pairing
        static let mark: CGFloat = 64
        static let markRadius: CGFloat = 19
        static let scanBox: CGFloat = 268
        static let scanBoxRadius: CGFloat = 34
        static let cornerLength: CGFloat = 44
        static let cornerWidth: CGFloat = 3.5
        static let pairLinkBottom: CGFloat = 52

        // Connection
        static let stateTile: CGFloat = 52
        static let stateTileRadius: CGFloat = 16
        static let stateTileIcon: CGFloat = 27
        static let stateTileGap: CGFloat = 14
        static let statusDotGap: CGFloat = 9

        /// The status bar of the mockups (`.sb`). A screen that draws under it places its top from here.
        static let statusBarHeight: CGFloat = 58
        static let sheetGrabberBottom: CGFloat = 18
        static let stateSubTop: CGFloat = 2
        /// `.sheet` box-shadow 0 -20px 60px.
        static let sheetShadowRadius: CGFloat = 30
        static let sheetShadowY: CGFloat = 20
        /// A drag down of this many points closes a sheet.
        static let sheetCloseDrag: CGFloat = 100

        // Pairing (the rest of `.pair`)
        static let pairTop: CGFloat = 34
        static let pairSide: CGFloat = 30
        static let markIcon: CGFloat = 34
        static let markGlowRadius: CGFloat = 34
        static let markGlowY: CGFloat = 14
        static let pairTitleTop: CGFloat = 26
        static let pairTextTop: CGFloat = 10
        static let pairTextMaxWidth: CGFloat = 300
        static let scanTop: CGFloat = 34
        static let cornerInset: CGFloat = 22
        static let cornerRadius: CGFloat = 16
        static let scanIcon: CGFloat = 92
        static let hintTop: CGFloat = 22
        static let fieldHeight: CGFloat = 52
        static let fieldRadius: CGFloat = 14
    }
}

extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }
    /// "#RRGGBB" in sRGB, with no alpha.
    var hex: String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        getRed(&r, green: &g, blue: &b, alpha: &a)
        func byte(_ v: CGFloat) -> Int { Int((min(max(v, 0), 1) * 255).rounded()) }
        return String(format: "#%02X%02X%02X", byte(r), byte(g), byte(b))
    }
    var alpha: CGFloat {
        var a: CGFloat = 0
        getRed(nil, green: nil, blue: nil, alpha: &a)
        return a
    }
    /// The SwiftUI colour of a theme colour.
    var swiftUI: SwiftUI.Color { SwiftUI.Color(uiColor: self) }
}
