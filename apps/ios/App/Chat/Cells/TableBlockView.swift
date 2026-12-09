import UIKit

/// A Markdown table in a box that scrolls sideways. The header row is in `sec`.
final class TableBlockView: UIView {
    private let scroll = UIScrollView()
    private let grid = TableGridView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.Color.surface
        layer.cornerRadius = Theme.Metric.tableRadius
        layer.cornerCurve = .continuous
        layer.borderWidth = Theme.Metric.hairline
        layer.borderColor = Theme.Color.hair.cgColor
        clipsToBounds = true
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.addSubview(grid)
        addSubview(scroll)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The table as VoiceOver reads it in its row (the grid's label).
    var spoken: String? { grid.accessibilityLabel }

    func configure(_ table: TableLayout) {
        grid.table = table
        scroll.contentOffset = .zero
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        let w = max(bounds.width, grid.table?.contentWidth ?? 0)
        grid.frame = CGRect(x: 0, y: 0, width: w, height: bounds.height)
        scroll.contentSize = grid.frame.size
    }
}

/// The cells of a table, drawn as text in one view (no label for each cell): fast to reuse.
final class TableGridView: UIView {
    var table: TableLayout? { didSet { setNeedsDisplay(); updateAccessibility() } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentMode = .redraw
        isAccessibilityElement = true
        accessibilityTraits = .staticText
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func updateAccessibility() {
        guard let t = table else { accessibilityLabel = nil; return }
        accessibilityLabel = ([t.headers] + t.rows).map { $0.joined(separator: ", ") }.joined(separator: "; ")
    }

    override func draw(_ rect: CGRect) {
        guard let t = table else { return }
        let head: [NSAttributedString.Key: Any] = [.font: Theme.Font.tableHeader(), .foregroundColor: Theme.Color.sec]
        let cell: [NSAttributedString.Key: Any] = [.font: Theme.Font.tableCell(), .foregroundColor: Theme.Color.body]
        var y: CGFloat = 0
        let lines = [(t.headers, head)] + t.rows.map { ($0, cell) }
        for (k, (row, attrs)) in lines.enumerated() {
            if k > 0 {
                Theme.Color.hair.setFill()
                UIRectFill(CGRect(x: 0, y: y, width: bounds.width, height: Theme.Metric.hairline))
                y += Theme.Metric.hairline
            }
            var x: CGFloat = 0
            for (c, w) in t.columns.enumerated() {
                let text = c < row.count ? row[c] : ""
                let box = CGRect(x: x + Theme.Metric.tableCellPaddingH, y: y + Theme.Metric.tableCellPaddingV,
                                 width: w - Theme.Metric.tableCellPaddingH * 2, height: t.rowHeight - Theme.Metric.tableCellPaddingV * 2)
                let style = NSMutableParagraphStyle()
                style.lineBreakMode = .byTruncatingTail
                var a = attrs
                a[.paragraphStyle] = style
                (text as NSString).draw(with: box, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: a, context: nil)
                x += w
            }
            y += t.rowHeight
        }
    }
}
