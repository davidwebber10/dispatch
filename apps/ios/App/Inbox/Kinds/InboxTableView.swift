import SwiftUI
import UIKit
import DispatchKit

// The table of an Inbox item (review G6). The transcript's `TableBlockView` draws every cell into one view as large
// as the table (about 110 MB of backing store for 12 columns by 50 rows); a table here can have 51 columns of 260
// points. This view has a canvas only as large as its visible box, and it draws only the rows and columns that are
// in it. The header stays at the top while the rows scroll (web.js: `position: sticky`).

/// Column widths and the row height, measured off the main thread from the cut `TableData` of the kit.
struct InboxTableLayout: Sendable {
    let headers: [String]
    let rows: [[String]]
    /// The left edge of each column, and its width.
    let columnX: [CGFloat]
    let columns: [CGFloat]
    let rowHeight: CGFloat

    var contentWidth: CGFloat { (columnX.last ?? 0) + (columns.last ?? 0) }
    /// The header and the rows, with a hairline between two rows.
    var contentHeight: CGFloat { CGFloat(rows.count + 1) * rowHeight + CGFloat(rows.count) * Theme.Metric.hairline }

    static func make(_ t: TableData) -> InboxTableLayout {
        let head: [NSAttributedString.Key: Any] = [.font: Theme.Font.tableHeader()]
        let cell: [NSAttributedString.Key: Any] = [.font: Theme.Font.tableCell()]
        let pad = Theme.Metric.tableCellPaddingH * 2
        var widths = t.headers.map { min(Theme.Metric.tableColumnMax, ceil(($0 as NSString).size(withAttributes: head).width) + pad) }
        for r in t.rows {
            for (c, text) in r.enumerated() where c < widths.count && widths[c] < Theme.Metric.tableColumnMax {
                widths[c] = min(Theme.Metric.tableColumnMax, max(widths[c], ceil((text as NSString).size(withAttributes: cell).width) + pad))
            }
        }
        var x: [CGFloat] = [], at: CGFloat = 0
        for w in widths { x.append(at); at += w }
        let line = max(Theme.Font.tableHeader().lineHeight, Theme.Font.tableCell().lineHeight)
        return InboxTableLayout(headers: t.headers, rows: t.rows, columnX: x, columns: widths,
                                rowHeight: ceil(line) + Theme.Metric.tableCellPaddingV * 2)
    }

    /// The columns that meet the range of x.
    func columns(in minX: CGFloat, _ maxX: CGFloat) -> Range<Int> {
        guard !columns.isEmpty else { return 0..<0 }
        var lo = 0
        while lo < columns.count - 1 && columnX[lo] + columns[lo] <= minX { lo += 1 }
        var hi = lo
        while hi < columns.count && columnX[hi] < maxX { hi += 1 }
        return lo..<max(hi, lo)
    }
}

/// The table in a box of `surface` with the radius and the hairline of the transcript's table. It scrolls both ways
/// inside a height of `itemTableMaxHeight` at most (the web's 300 px box).
struct InboxTableBox: View {
    let table: TableData
    @State private var layout: Built<InboxTableLayout>?

    var body: some View {
        Group {
            if let l = layout?.value {
                Rep(layout: l).frame(height: min(l.contentHeight, Theme.Metric.itemTableMaxHeight))
            } else {
                ItemPlaceholder()
            }
        }
        .frame(maxWidth: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.Metric.tableRadius, style: .continuous).fill(Theme.Color.surface.swiftUI))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Metric.tableRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Metric.tableRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: Theme.Metric.hairline))
        .task(id: table) {
            let t = table
            layout = await Built.make { InboxTableLayout.make(t) }
        }
    }

    private struct Rep: UIViewRepresentable {
        let layout: InboxTableLayout
        func makeUIView(context: Context) -> InboxTableScroll { InboxTableScroll() }
        func updateUIView(_ v: InboxTableScroll, context: Context) { v.show(layout) }
    }
}

/// The scroll view; its canvas follows the visible box.
final class InboxTableScroll: UIScrollView {
    private let canvas = Canvas()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        showsHorizontalScrollIndicator = false
        indicatorStyle = .white
        alwaysBounceVertical = false
        canvas.backgroundColor = .clear
        canvas.contentMode = .redraw
        addSubview(canvas)
        accessibilityIdentifier = "item-table"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The frame of the canvas (the visible box): a test reads it.
    var canvasFrame: CGRect { canvas.frame }

    func show(_ layout: InboxTableLayout) {
        guard canvas.layout?.headers != layout.headers || canvas.layout?.rows != layout.rows || canvas.layout?.columns != layout.columns else { return }
        canvas.layout = layout
        contentSize = CGSize(width: layout.contentWidth, height: layout.contentHeight)
        contentOffset = .zero
        accessibilityElements = nil
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let box = CGRect(origin: contentOffset, size: bounds.size)
        if canvas.frame != box {
            canvas.frame = box
            canvas.setNeedsDisplay()
        }
    }

    // One accessibility element for each row (the header first): its cells, joined.
    override var accessibilityElements: [Any]? {
        get {
            if let e = super.accessibilityElements { return e }
            guard let l = canvas.layout else { return nil }
            let lines = [l.headers] + l.rows
            let e: [UIAccessibilityElement] = lines.enumerated().map { k, row in
                let a = UIAccessibilityElement(accessibilityContainer: self)
                a.accessibilityLabel = row.joined(separator: ", ")
                a.accessibilityTraits = k == 0 ? .header : .staticText
                a.accessibilityFrameInContainerSpace = CGRect(x: 0, y: CGFloat(k) * (l.rowHeight + Theme.Metric.hairline), width: l.contentWidth, height: l.rowHeight)
                return a
            }
            super.accessibilityElements = e
            return e
        }
        set { super.accessibilityElements = newValue }
    }

    /// Draws what is in its frame (the visible box, in the scroll view's content): the rows that meet it, then the
    /// header over them at the top.
    final class Canvas: UIView {
        var layout: InboxTableLayout?

        override func draw(_ rect: CGRect) {
            guard let l = layout else { return }
            let origin = frame.origin
            let head: [NSAttributedString.Key: Any] = [.font: Theme.Font.tableHeader(), .foregroundColor: Theme.Color.sec, .paragraphStyle: Self.tail]
            let cell: [NSAttributedString.Key: Any] = [.font: Theme.Font.tableCell(), .foregroundColor: Theme.Color.body, .paragraphStyle: Self.tail]
            let cols = l.columns(in: origin.x, origin.x + bounds.width)
            let step = l.rowHeight + Theme.Metric.hairline
            let first = max(0, Int(floor((origin.y - l.rowHeight) / step)))
            let last = min(l.rows.count - 1, Int(ceil((origin.y + bounds.height) / step)))
            if first <= last {
                for k in first...last {
                    let y = l.rowHeight + CGFloat(k) * step - origin.y
                    Theme.Color.hair.setFill()
                    UIRectFill(CGRect(x: 0, y: y, width: bounds.width, height: Theme.Metric.hairline))
                    drawRow(l.rows[k], y: y + Theme.Metric.hairline, cols: cols, l: l, attrs: cell)
                }
            }
            // The header stays at the top.
            Theme.Color.surface.setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: bounds.width, height: l.rowHeight))
            drawRow(l.headers, y: 0, cols: cols, l: l, attrs: head)
            Theme.Color.hair.setFill()
            UIRectFill(CGRect(x: 0, y: l.rowHeight, width: bounds.width, height: Theme.Metric.hairline))
        }

        private func drawRow(_ row: [String], y: CGFloat, cols: Range<Int>, l: InboxTableLayout, attrs: [NSAttributedString.Key: Any]) {
            for c in cols {
                let text = c < row.count ? row[c] : ""
                guard !text.isEmpty else { continue }
                let box = CGRect(x: l.columnX[c] - frame.origin.x + Theme.Metric.tableCellPaddingH, y: y + Theme.Metric.tableCellPaddingV,
                                 width: l.columns[c] - Theme.Metric.tableCellPaddingH * 2, height: l.rowHeight - Theme.Metric.tableCellPaddingV * 2)
                (text as NSString).draw(with: box, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attrs, context: nil)
            }
        }

        private static let tail: NSParagraphStyle = {
            let p = NSMutableParagraphStyle()
            p.lineBreakMode = .byTruncatingTail
            return p
        }()
    }
}
