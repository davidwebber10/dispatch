import UIKit
import DispatchKit

// What each row of the transcript draws, measured for one width. `RowSizer` makes a `RowLayout` off the
// main thread (TextKit only, no view, no Auto Layout); the controller keeps it by (row id, width,
// content size category); the cell only places its views at the frames it holds.

/// A row, measured. Read-only once made, so it may cross threads.
struct RowLayout: @unchecked Sendable {
    var height: CGFloat
    var body: Body

    enum Body {
        case empty
        /// A centred label ("TODAY").
        case day(String)
        /// One quiet line at the leading edge (a note, "recalled 4+2").
        case quiet(String)
        case user(UserLayout)
        case blocks(BlocksLayout)
        case card(CardLayout)
        /// The reply that streams: its thinking (if any) over the reply text so far.
        case live(LiveLayout)
        /// The row of a run of tool calls (Task 19). Its height does not change between running and done.
        case fold(FoldLayout)
        /// One call of an open fold, on the rail (Task 20); a lone result is a step row with no shelf.
        case step(StepLayout)
        /// The open body of a step: its tabs and its view (Task 21).
        case shelf(ShelfLayout)
    }

    static let empty = RowLayout(height: 0, body: .empty)
}

/// Markdown blocks placed in a column (a reply, the body of a report card, the live bubble).
struct BlocksLayout {
    var blocks: [Placed]
    /// The images and files of a reply, under its text.
    var media: MediaLayout?
    var height: CGFloat

    struct Placed {
        var block: Prepared
        var frame: CGRect
    }

    enum Prepared {
        case text(NSAttributedString)
        case code(CodeLayout)
        case table(TableLayout)
        case rule
    }
}

struct CodeLayout {
    var language: String?
    /// The text that Copy puts on the pasteboard.
    var raw: String
    var text: NSAttributedString
    /// The width of the longest line: the body scrolls sideways when it is wider than the box.
    var textSize: CGSize
    var headerHeight: CGFloat

    /// `highlight`: false for a fence that is not closed yet (plain mono text until it closes).
    static func make(language: String?, raw: String, measurer: RowMeasurer, highlight: Bool = true) -> CodeLayout {
        let text = MarkdownRenderer.highlight(raw, language: highlight ? language : nil)
        return CodeLayout(language: language, raw: raw, text: text, textSize: measurer.unwrapped(text), headerHeight: headerHeightNow)
    }

    /// Plain mono code of a size that the caller counted (the open fence of the live bubble).
    static func plain(language: String?, raw: String, size: CGSize) -> CodeLayout {
        CodeLayout(language: language, raw: raw, text: MarkdownRenderer.highlight(raw, language: nil), textSize: size, headerHeight: headerHeightNow)
    }

    static var headerHeightNow: CGFloat {
        Theme.Metric.codeHeaderPaddingV * 2 + ceil(max(Theme.Font.codeHeader().lineHeight, Theme.Font.codeCopy().lineHeight)) + Theme.Metric.hairline
    }

    var height: CGFloat { headerHeight + Theme.Metric.codePaddingV * 2 + textSize.height }
}

struct TableLayout {
    var headers: [String]
    var rows: [[String]]
    var columns: [CGFloat]
    var rowHeight: CGFloat

    static func make(headers: [String], rows: [[String]], measurer: RowMeasurer) -> TableLayout {
        let count = max(headers.count, rows.map(\.count).max() ?? 0)
        var columns = [CGFloat](repeating: 0, count: count)
        let head = Theme.Font.tableHeader(), cell = Theme.Font.tableCell()
        for (k, h) in headers.enumerated() { columns[k] = max(columns[k], measurer.unwrapped(NSAttributedString(string: h, attributes: [.font: head])).width) }
        for row in rows { for (k, c) in row.enumerated() where k < count { columns[k] = max(columns[k], measurer.unwrapped(NSAttributedString(string: c, attributes: [.font: cell])).width) } }
        columns = columns.map { min(Theme.Metric.tableColumnMax, $0) + Theme.Metric.tableCellPaddingH * 2 }
        let line = ceil(max(head.lineHeight, cell.lineHeight))
        return TableLayout(headers: headers, rows: rows, columns: columns, rowHeight: line + Theme.Metric.tableCellPaddingV * 2)
    }

    var contentWidth: CGFloat { columns.reduce(0, +) }
    var height: CGFloat { rowHeight * CGFloat(rows.count + 1) + Theme.Metric.hairline * CGFloat(rows.count) }
}

/// The images (tiles) and files (chips) of a message.
struct MediaLayout {
    struct Item {
        var name: String
        var isImage: Bool
        var frame: CGRect
    }
    var items: [Item]
    var size: CGSize

    /// Tiles in a row, then chips, each line wrapping at `width`. `trailing`: placed against the right edge (the owner's).
    static func make(images: [String], files: [String], width: CGFloat, trailing: Bool, measurer: RowMeasurer) -> MediaLayout? {
        guard !images.isEmpty || !files.isEmpty else { return nil }
        let gap = Theme.Metric.mediaGap
        var lines: [[(String, Bool, CGSize)]] = [[]]
        var x: CGFloat = 0
        func put(_ name: String, _ image: Bool, _ size: CGSize) {
            if x > 0 && x + size.width > width { lines.append([]); x = 0 }
            lines[lines.count - 1].append((name, image, size))
            x += size.width + gap
        }
        let tile = Theme.Metric.mediaTile
        for name in images { put(name, true, CGSize(width: tile, height: tile)) }
        if !images.isEmpty && !files.isEmpty { lines.append([]); x = 0 }
        let font = Theme.Font.fileChip()
        for name in files {
            let label = measurer.unwrapped(NSAttributedString(string: ConvItems.displayName(media: name), attributes: [.font: font])).width
            let w = min(Theme.Metric.fileChipMaxWidth, Theme.Metric.fileChipPaddingH * 2 + Theme.Metric.fileChipIcon + Theme.Metric.codeCopyGap + label)
            put(name, false, CGSize(width: min(w, width), height: Theme.Metric.fileChipHeight))
        }
        var items: [Item] = []
        var y: CGFloat = 0, maxW: CGFloat = 0
        for line in lines where !line.isEmpty {
            let lineW = line.map(\.2.width).reduce(0, +) + gap * CGFloat(line.count - 1)
            let lineH = line.map(\.2.height).max() ?? 0
            var lx = trailing ? width - lineW : 0
            for (name, image, size) in line {
                items.append(Item(name: name, isImage: image, frame: CGRect(x: lx, y: y, width: size.width, height: size.height)))
                lx += size.width + gap
            }
            maxW = max(maxW, lineW)
            y += lineH + gap
        }
        return MediaLayout(items: items, size: CGSize(width: maxW, height: max(0, y - gap)))
    }
}

/// The owner's message: the project name over it, the media, then the bubble.
struct UserLayout {
    var project: String?
    var projectFrame: CGRect
    var media: MediaLayout?
    var mediaOrigin: CGPoint
    var text: NSAttributedString
    var bubbleFrame: CGRect
    /// The text inside the bubble (bubble coordinates).
    var textFrame: CGRect
    var voice: Bool
}

/// The thread card (a Started thread) and the report or notice card.
struct CardLayout {
    enum Kind { case started(StartedItem), work(WorkItem) }
    var kind: Kind
    var title: String
    var subtitle: String?
    /// The pulse before the subtitle (a thread that runs).
    var pulse: Bool
    var icon: IconName
    var cardFrame: CGRect
    /// The report's body, in card coordinates.
    var body: BlocksLayout?
    var bodyOrigin: CGPoint
    /// The height of a title that wraps (the accessibility text sizes); nil: one line.
    var titleHeight: CGFloat? = nil
    /// A long report or notice (`ReportFold`): closed, it shows its head and `preview`; open, its body and the button.
    var fold: Fold = .none
    /// The first line of a closed long report as plain text, in card coordinates.
    var preview: String? = nil
    var previewFrame: CGRect = .zero
    /// "Open thread" of an open long report that has a thread, in card coordinates.
    var buttonFrame: CGRect? = nil
    /// A tap above this y (card coordinates) opens or closes a long report: its head, and its preview when closed.
    var toggleBottom: CGFloat = 0

    enum Fold: Equatable { case none, closed, open }

    /// The title's height at the accessibility sizes when it does not fit on one line, else nil (no text is measured
    /// at the other sizes). `content`: the width of the card.
    static func titleHeight(_ title: String, content: CGFloat, go: Bool, traits: UITraitCollection? = nil) -> CGFloat? {
        guard (traits ?? .current).preferredContentSizeCategory.isAccessibilityCategory else { return nil }
        let m = Theme.Metric.self
        let width = content - m.cardPaddingH * 2 - m.cardGlyph - m.cardGap - (go ? m.cardGo + m.cardGap : 0)
        let font = Theme.Text.cardTitle.font(compatibleWith: traits)
        let h = ceil((title as NSString).boundingRect(with: CGSize(width: max(1, width), height: 10_000), options: [.usesLineFragmentOrigin, .usesFontLeading],
                                                       attributes: [.font: font], context: nil).height)
        return h > ceil(font.lineHeight) + 1 ? h : nil
    }
}

/// The live bubble: the reply text so far as Markdown blocks (the same blocks as its reply row, so the row
/// that replaces it has the same height), with the thinking text over it in `sec` italics.
struct LiveLayout {
    var thinking: NSAttributedString?
    var thinkingFrame: CGRect
    var blocks: BlocksLayout
    var blocksOrigin: CGPoint
}

/// The fold row: the fold and whether it is open. What it shows (running or done, the time) comes from the
/// controller when the cell is filled, because the turn and the clock are not in the node.
struct FoldLayout {
    var fold: Fold
    var open: Bool
    /// The lines of the second line: 1, but at the accessibility text sizes, where its parts can stack (`lines`).
    var metaLines = 1
    /// The row's height (with `metaLines` lines under the first line).
    var height: CGFloat = FoldLayout.height

    /// The height of the second line: the meta text, or the badge with its padding.
    static var secondLine: CGFloat { secondLine(nil) }
    static func secondLine(_ traits: UITraitCollection?) -> CGFloat {
        ceil(max(Theme.Text.foldMeta.font(compatibleWith: traits).lineHeight,
                 Theme.Text.chip.font(compatibleWith: traits).lineHeight + Theme.Metric.warnBadgePaddingV * 2))
    }
    /// The first line: 22 pt at the default text size (the line height of `foldLine`), scaled with Dynamic Type.
    static var lineHeight: CGFloat { lineHeight(nil) }
    static func lineHeight(_ traits: UITraitCollection?) -> CGFloat {
        let font = Theme.Text.foldLine.font(compatibleWith: traits)
        return ceil(max(font.lineHeight, font.pointSize * (Theme.Text.foldLine.line ?? 1)))
    }
    static var height: CGFloat { height(metaLines: 1) }
    static func height(metaLines: Int, traits: UITraitCollection? = nil) -> CGFloat {
        let n = CGFloat(max(1, metaLines))
        return Theme.Metric.foldPaddingV * 2 + lineHeight(traits) + Theme.Metric.foldMetaTop * n + secondLine(traits) * n
    }

    // MARK: The second line at the accessibility text sizes

    /// The width of the text column: the row less the icon column, the caret column and their gaps.
    static func textWidth(_ width: CGFloat) -> CGFloat {
        let m = Theme.Metric.self
        return max(1, width - m.sidePadding * 2 - m.foldIconColumn - m.foldGap - m.foldCaretColumn)
    }

    /// The parts of the second line on their lines: all on one line when they fit side by side, else each part on a
    /// line of its own (a part wider than the column wraps, and takes the lines it needs). Each entry: the index of
    /// the part, and the first line and the count of lines it takes.
    static func lines(_ widths: [CGFloat], width: CGFloat) -> [(part: Int, line: Int, count: Int)] {
        let gap = Theme.Metric.foldMetaGap
        let total = widths.reduce(0, +) + gap * CGFloat(max(0, widths.count - 1))
        if total <= width + 0.5 { return widths.indices.map { ($0, 0, 1) } }
        var out: [(Int, Int, Int)] = []
        var line = 0
        for (k, w) in widths.enumerated() {
            let n = max(1, Int(ceil((w - 0.5) / width)))
            out.append((k, line, n))
            line += n
        }
        return out
    }

    /// The count of lines that `lines` gives.
    static func lineCount(_ widths: [CGFloat], width: CGFloat) -> Int {
        lines(widths, width: width).map { $0.line + $0.count }.max() ?? 1
    }

    /// The widths of the parts: the badge (with its padding), the meta text, the edit figure, the icons of the kinds.
    static func partWidths(badge: String?, meta: String?, diff: (add: String, del: String)?, kinds: Int, traits: UITraitCollection? = nil) -> [CGFloat] {
        let m = Theme.Metric.self
        let chip = Theme.Text.chip.font(compatibleWith: traits)
        func w(_ s: String, _ f: UIFont) -> CGFloat { ceil((s as NSString).size(withAttributes: [.font: f]).width) }
        var out: [CGFloat] = []
        if let badge { out.append(w(badge, chip) + m.warnBadgePaddingH * 2) }
        if let meta { out.append(w(meta, Theme.Text.foldMeta.font(compatibleWith: traits))) }
        if let diff { out.append(w(diff.add, chip) + m.kindIconGap + w(diff.del, chip)) }
        if kinds > 0 { out.append(CGFloat(kinds) * m.kindIcon + CGFloat(kinds - 1) * m.kindIconGap) }
        return out
    }

    /// The fold row measured for a width. At the default text sizes the second line is one line (no text is
    /// measured). At the accessibility sizes the row takes the lines of the larger of its two forms (it runs, it is
    /// done), so its height does not change when the run ends. A run is at most an hour in the meta text's form.
    static func make(fold: Fold, open: Bool, width: CGFloat, traits: UITraitCollection? = nil) -> FoldLayout {
        guard (traits ?? .current).preferredContentSizeCategory.isAccessibilityCategory else {
            return FoldLayout(fold: fold, open: open, height: height(metaLines: 1, traits: traits))
        }
        let stats = foldStats(fold.calls)
        let badge = failedBadge(stats)
        let diff = stats.diff.map(diffText)
        let column = textWidth(width)
        let running = lineCount(partWidths(badge: badge, meta: liveMeta(stats, seconds: 3_599), diff: nil, kinds: 0, traits: traits), width: column)
        let done = lineCount(partWidths(badge: badge, meta: nil, diff: diff, kinds: kindStack(fold.calls).count, traits: traits), width: column)
        let n = max(running, done)
        return FoldLayout(fold: fold, open: open, metaLines: n, height: height(metaLines: n, traits: traits))
    }
}

/// A step row (screen 15): one call of an open fold, 38 pt high. Whether it is open and the time of a call
/// that runs come from the controller when the cell is filled (they are not in the node).
struct StepLayout {
    /// The id of the call ("chat:t<i>"); nil for a lone result (no shelf, no tap).
    var callID: String?
    var view: CallView
    var rail: RailPart
    /// The title: "<server> · " in `dim` regular before the action of an MCP call.
    var title: NSAttributedString
    /// The summary line: the error line of a failed call, else the summary.
    var summary: String?
    /// The height of the row: `max(38, the scaled line height + 16)` on one line.
    var height: CGFloat = Theme.Metric.stepRowHeight
    /// At the accessibility text sizes, a title that does not fit with the chips takes the full width (it wraps), and
    /// the chips and the summary go on the line under it. Nil: the row is one line.
    var stacked: Stacked?

    struct Stacked: Equatable {
        /// The height of the title (its lines) and of the line of the chips.
        var titleHeight: CGFloat
        var chipLine: CGFloat
    }

    /// The top and the bottom padding of a stacked row, and the gap between its title and its chips.
    static let stackPadding: CGFloat = 8
    static let stackGap: CGFloat = 4

    /// The y of the icon box's centre: the middle of a one-line row, the middle of the first title line of a stacked one.
    var iconCenterY: CGFloat {
        guard stacked != nil else { return height / 2 }
        return Self.stackPadding + Self.lineHeight(title) / 2
    }

    static func lineHeight(_ title: NSAttributedString) -> CGFloat {
        let font = (title.length > 0 ? title.attribute(.font, at: title.length - 1, effectiveRange: nil) as? UIFont : nil) ?? Theme.Font.stepTitle()
        return ceil(font.lineHeight)
    }

    /// The x where the title starts, and the width of the row's text (the row less its side padding and the icon box).
    static func textWidth(_ width: CGFloat) -> CGFloat {
        let m = Theme.Metric.self
        return max(1, width - m.stepSidePadding * 2 - m.stepIconBoxWidth - m.stepGap)
    }

    /// The chips' width, as the cell places them (the gap between two chips, and one gap before the first).
    static func chipsWidth(_ texts: [String], traits: UITraitCollection?) -> CGFloat {
        guard !texts.isEmpty else { return 0 }
        let font = Theme.Text.chip.font(compatibleWith: traits)
        let w = texts.map { ceil(($0 as NSString).size(withAttributes: [.font: font]).width) }.reduce(0, +)
        return w + Theme.Metric.chipGap * CGFloat(texts.count - 1) + Theme.Metric.stepGap
    }

    /// The step row measured for a width (the width of the list). At the default text sizes it measures no text.
    static func make(callID: String?, view: CallView, rail: RailPart, width: CGFloat, traits: UITraitCollection? = nil) -> StepLayout {
        var s = make(callID: callID, view: view, rail: rail, traits: traits)
        let line = lineHeight(s.title)
        s.height = max(Theme.Metric.stepRowHeight, line + 16)
        guard (traits ?? .current).preferredContentSizeCategory.isAccessibilityCategory else { return s }
        let column = textWidth(width)
        let chips = view.state == .running ? ["running"] : view.chips.map(\.text)
        let chipsW = chipsWidth(chips, traits: traits)
        let titleW = ceil(s.title.boundingRect(with: CGSize(width: 10_000, height: 1_000), options: [.usesLineFragmentOrigin], context: nil).width)
        if titleW + chipsW <= column { return s }
        let titleH = ceil(s.title.boundingRect(with: CGSize(width: column, height: 10_000), options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).height)
        let chipLine = ceil(max(Theme.Text.chip.font(compatibleWith: traits).lineHeight, Theme.Text.stepArgs.font(compatibleWith: traits).lineHeight))
        s.stacked = Stacked(titleHeight: max(line, titleH), chipLine: chipLine)
        s.height = stackPadding * 2 + max(line, titleH) + stackGap + chipLine
        return s
    }

    static func make(callID: String?, view: CallView, rail: RailPart, traits: UITraitCollection? = nil) -> StepLayout {
        let font = Theme.Text.stepTitle.font(compatibleWith: traits)
        let title = NSMutableAttributedString()
        if let server = view.server {
            let regular = Theme.Text.stepServer.font(compatibleWith: traits)
            title.append(NSAttributedString(string: "\(server) \u{00B7} ", attributes: [.font: regular, .foregroundColor: Theme.Color.dim]))
        }
        title.append(NSAttributedString(string: view.title, attributes: [.font: font, .foregroundColor: Theme.Color.body, .kern: -0.01 * font.pointSize]))
        let summary = view.error ?? view.summary
        // One line: the first line of a summary that has more (a command of many lines).
        let line = summary.map { s in s.split(whereSeparator: \.isNewline).first.map(String.init) ?? s }
        return StepLayout(callID: callID, view: view, rail: rail, title: title, summary: line.map { String($0.prefix(400)) })
    }
}
