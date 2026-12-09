import UIKit
import DispatchKit

/// The plan of a TodoWrite call (TodoView.tsx): one row for each entry with its state icon, done entries
/// quiet and struck through, the entry in progress in semibold. "No items." for an empty list.
struct TodoLayout: @unchecked Sendable {
    struct Row { var entry: TodoEntry; var text: NSAttributedString; var frame: CGRect }
    var rows: [Row]
    var height: CGFloat

    static let iconSize: CGFloat = 14
    static let iconGap: CGFloat = 8
    static let rowGap: CGFloat = 4

    static func make(_ entries: [TodoEntry], width: CGFloat, measurer: RowMeasurer) -> TodoLayout {
        let m = Theme.Metric.self
        let font = Theme.Font.shelfTodo()
        let x = m.shelfTextPaddingH + iconSize + iconGap
        let w = max(1, width - x - m.shelfTextPaddingH)
        guard !entries.isEmpty else {
            let s = NSAttributedString(string: "No items.", attributes: [.font: font, .foregroundColor: Theme.Color.dim])
            let h = measurer.height(of: s, width: w)
            return TodoLayout(rows: [Row(entry: TodoEntry(text: "No items.", status: .pending), text: s, frame: CGRect(x: m.shelfTextPaddingH, y: m.shelfTextPaddingV, width: w, height: h))],
                              height: h + m.shelfTextPaddingV * 2)
        }
        var y = m.shelfTextPaddingV
        var rows: [Row] = []
        for e in entries {
            var attrs: [NSAttributedString.Key: Any] = [.font: e.status == .in_progress ? Theme.Font.shelfTodoActive() : font,
                                                        .foregroundColor: e.status == .completed ? Theme.Color.dim : Theme.Color.text]
            if e.status == .completed { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            let s = NSAttributedString(string: e.text, attributes: attrs)
            let h = max(ceil(font.lineHeight), measurer.height(of: s, width: w))
            if !rows.isEmpty { y += rowGap }
            rows.append(Row(entry: e, text: s, frame: CGRect(x: x, y: y, width: w, height: h)))
            y += h
        }
        return TodoLayout(rows: rows, height: y + m.shelfTextPaddingV)
    }
}

final class TodoBlockView: UIView {
    private var labels: [UILabel] = []
    private var icons: [UIImageView] = []

    func show(_ t: TodoLayout, empty: Bool) {
        while labels.count < t.rows.count {
            let l = UILabel(); l.numberOfLines = 0; addSubview(l); labels.append(l)
            let i = UIImageView(); i.contentMode = .scaleAspectFit; addSubview(i); icons.append(i)
        }
        for (k, l) in labels.enumerated() {
            let on = k < t.rows.count
            l.isHidden = !on
            icons[k].isHidden = !on || empty
            guard on else { continue }
            let r = t.rows[k]
            l.attributedText = r.text
            l.frame = r.frame
            let (icon, tint): (IconName, UIColor) = switch r.entry.status {
            case .completed: (.checkCircleFill, Theme.Color.green)
            case .in_progress: (.arrowClockwise, Theme.Color.accent)
            case .pending: (.circle, Theme.Color.dim)
            }
            icons[k].image = icon.image
            icons[k].tintColor = tint
            let s = TodoLayout.iconSize
            icons[k].frame = CGRect(x: r.frame.minX - TodoLayout.iconGap - s, y: r.frame.minY + (ceil(Theme.Font.shelfTodo().lineHeight) - s) / 2, width: s, height: s)
        }
    }
}
