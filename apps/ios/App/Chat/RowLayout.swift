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

    /// The height of the second line: the meta text, or the badge with its padding.
    static var secondLine: CGFloat {
        ceil(max(Theme.Font.foldMeta().lineHeight, Theme.Font.chip().lineHeight + Theme.Metric.warnBadgePaddingV * 2))
    }
    /// The first line: 22 pt at the default text size (the line height of `foldLine`), scaled with Dynamic Type.
    static var lineHeight: CGFloat {
        let font = Theme.Font.foldLine()
        return ceil(max(font.lineHeight, font.pointSize * (Theme.Text.foldLine.line ?? 1)))
    }
    static var height: CGFloat { Theme.Metric.foldPaddingV * 2 + lineHeight + Theme.Metric.foldMetaTop + secondLine }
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

    static func make(callID: String?, view: CallView, rail: RailPart) -> StepLayout {
        let font = Theme.Font.stepTitle()
        let title = NSMutableAttributedString()
        if let server = view.server {
            let regular = Theme.Text.stepServer.font()
            title.append(NSAttributedString(string: "\(server) \u{00B7} ", attributes: [.font: regular, .foregroundColor: Theme.Color.dim]))
        }
        title.append(NSAttributedString(string: view.title, attributes: [.font: font, .foregroundColor: Theme.Color.body, .kern: -0.01 * font.pointSize]))
        let summary = view.error ?? view.summary
        // One line: the first line of a summary that has more (a command of many lines).
        let line = summary.map { s in s.split(whereSeparator: \.isNewline).first.map(String.init) ?? s }
        return StepLayout(callID: callID, view: view, rail: rail, title: title, summary: line.map { String($0.prefix(400)) })
    }
}
