import UIKit
import DispatchKit

/// What the fold row shows now: it depends on the turn and the clock, so the controller makes it.
struct FoldRowState: Equatable {
    var running: Bool
    /// The live step while it runs, else the settled line.
    var line: String
    /// The meta line while it runs ("34s · 6 steps").
    var meta: String
    var badge: String?
    /// This is the tail fold of a turn that failed: the icon and the badge are red.
    var failedTurn: Bool
    var diff: (add: String, del: String)?
    var kinds: [IconName]
    var open: Bool
    var label: String

    static func == (a: FoldRowState, b: FoldRowState) -> Bool {
        a.running == b.running && a.line == b.line && a.meta == b.meta && a.badge == b.badge && a.failedTurn == b.failedTurn
            && a.diff?.add == b.diff?.add && a.diff?.del == b.diff?.del && a.kinds == b.kinds && a.open == b.open && a.label == b.label
    }

    /// `atTail`: false in a window (a search jump). A fold runs only at the tail: in a window a call's result can come
    /// after the window's last row (review D10f).
    static func make(fold: Fold, stats: FoldStats? = nil, open: Bool, turn: TurnStatus, seconds: Int?, atTail: Bool = true) -> FoldRowState {
        let stats = stats ?? foldStats(fold.calls)
        let running = atTail && foldIsRunning(stats, isTail: fold.isTail, turnRunning: turn == .running)
        let live = foldLiveStep(fold.calls)
        let badge = failedBadge(stats)
        let diff = stats.diff.map(diffText)
        var label = foldAccessibilityLabel(stats, seconds: seconds, liveStep: live, running: running)
        if let badge { label += ", \(badge)" }                     // also while it runs (review D11b)
        if !running, let diff { label += ", \(diff.add) \(diff.del)" }
        return FoldRowState(running: running, line: running ? live : settledLine(stats, seconds: seconds), meta: liveMeta(stats, seconds: seconds),
                            badge: badge, failedTurn: fold.isTail && turn == .failed, diff: diff, kinds: kindStack(fold.calls),
                            open: open, label: label)
    }
}

/// The row of a run of tool calls (screens 12, 13 and 14). The first line is the live step with a spinner
/// while the run goes on, else the settled line with a check; the second line is the meta text while it
/// runs, else the failed badge, the edit figure and the icons of the kinds of work. A tap opens or closes
/// the fold. For VoiceOver it is one button.
final class FoldRowCell: TranscriptCell, UIGestureRecognizerDelegate {
    var onToggle: (() -> Void)?

    private let spinner = SpinnerView()
    private let icon = UIImageView()
    private let line = MarqueeView()
    private let caret = UIImageView()
    private let meta = UILabel()
    private let badge = UILabel()
    private let badgeBack = UIView()
    private let add = UILabel()
    private let del = UILabel()
    private var kindViews: [UIImageView] = []
    private(set) var state: FoldRowState?
    private let element = FoldRowElement()
    /// The row's state as VoiceOver reads it ("expanded" or "collapsed"). Tests read it.
    var stateForTests: String? { element.accessibilityValue }
    /// The colours of the edit figure, the badge's frame when it shows, and the frame of the meta text. Tests read them.
    var diffColorsForTests: (add: UIColor?, del: UIColor?) { (add.textColor, del.textColor) }
    var badgeFrameForTests: CGRect? { badgeBack.isHidden ? nil : badgeBack.frame }
    var metaTextFrameForTests: CGRect { meta.frame }

    override init(frame: CGRect) {
        super.init(frame: frame)
        icon.contentMode = .scaleAspectFit
        caret.image = IconName.caretRight.image.withRenderingMode(.alwaysTemplate)
        caret.tintColor = Theme.Color.dim
        caret.contentMode = .scaleAspectFit
        meta.font = Theme.Font.foldMeta()
        meta.adjustsFontForContentSizeCategory = true
        meta.textColor = Theme.Color.dim
        meta.numberOfLines = 0              // at the accessibility sizes the meta text can take two lines (FoldLayout.lines)
        badgeBack.layer.cornerRadius = Theme.Metric.warnBadgeRadius
        for l in [badge, add, del] { l.font = Theme.Font.chip(); l.adjustsFontForContentSizeCategory = true }
        // "+16 −4" is one green, as `C_ADD` of the web client (review D11a).
        add.textColor = Theme.Color.addText
        del.textColor = Theme.Color.addText
        line.onTap = { [weak self] in self?.onToggle?() }
        for v in [spinner, icon, line, caret, meta, badgeBack, badge, add, del] as [UIView] { contentView.addSubview(v) }
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.delegate = self
        contentView.addGestureRecognizer(tap)

        // A cell reports itself as a cell; the button for VoiceOver (and the UI tests) is a leaf view over
        // the row that takes no touches.
        element.isUserInteractionEnabled = false
        element.isAccessibilityElement = true
        element.accessibilityIdentifier = "fold-row"
        element.accessibilityTraits = .button
        element.onActivate = { [weak self] in self?.onToggle?(); return self?.onToggle != nil }
        // The label has the whole line; "Read the full line" only when the Marquee cuts it on screen (asked when VoiceOver reads it).
        element.cutLine = { [weak self] in self.flatMap { $0.line.isCut ? $0.line.text : nil } }
        contentView.addSubview(element)
        isAccessibilityElement = false
    }

    /// A tap on the line goes through the line (it knows a drag from a tap).
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        !line.frame.contains(touch.location(in: contentView))
    }

    @objc private func tapped() { onToggle?() }


    override func prepareForReuse() {
        super.prepareForReuse()
        onToggle = nil
        state = nil
    }

    /// The text and the state of the row; the same state again does nothing.
    func show(_ s: FoldRowState) {
        guard s != state else { return }
        let old = state
        state = s
        spinner.isHidden = !s.running
        icon.isHidden = s.running
        let (glyph, tint) = s.failedTurn ? (IconName.warningCircleFill, Theme.Color.red) : (IconName.checkCircleFill, Theme.Color.dim)
        icon.image = glyph.image.withRenderingMode(.alwaysTemplate)
        icon.tintColor = tint
        // The meta line changes each second: the Marquee line takes a new font only when the run starts or ends, and a
        // new text only when its text differs (each restarts the line at its start).
        if old?.running != s.running {
            line.font = s.running ? Theme.Font.foldLineLive() : Theme.Font.foldLine()
            line.textColor = s.running ? Theme.Color.text : Theme.Color.sec
        }
        if line.text != s.line { line.text = s.line }
        meta.isHidden = !s.running
        meta.text = s.meta
        // The failed badge shows while the fold runs too, before the meta text (the web client's meta row; review D11b).
        let showBadge = s.badge != nil
        badge.isHidden = !showBadge
        badgeBack.isHidden = !showBadge
        badge.text = s.badge
        badge.textColor = s.failedTurn ? Theme.Color.red : Theme.Color.amber
        badgeBack.backgroundColor = s.failedTurn ? Theme.Color.redSoft : Theme.Color.warnBg
        add.isHidden = s.running || s.diff == nil
        del.isHidden = add.isHidden
        add.text = s.diff?.add
        del.text = s.diff?.del
        if old?.kinds != s.kinds {
            kindViews.forEach { $0.removeFromSuperview() }
            kindViews = s.kinds.map { k in
                let v = UIImageView(image: k.image.withRenderingMode(.alwaysTemplate))
                v.tintColor = Theme.Color.dim
                v.contentMode = .scaleAspectFit
                contentView.addSubview(v)
                return v
            }
        }
        kindViews.forEach { $0.isHidden = s.running }
        element.accessibilityLabel = s.label
        element.accessibilityValue = s.open ? "expanded" : "collapsed"
        let turned = s.open ? CGAffineTransform(rotationAngle: .pi / 2) : .identity
        if old != nil && old?.open != s.open && !Motion.reduce {
            UIView.animate(withDuration: 0.2) { self.caret.transform = turned }
        } else {
            caret.transform = turned
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let m = Theme.Metric.self
        element.frame = contentView.bounds
        let y0 = m.foldPaddingV
        let lineH = FoldLayout.lineHeight
        let x0 = inset
        // The icon column (20), the text, the caret column (12).
        spinner.frame = CGRect(x: x0 + (m.foldIconColumn - m.spinner) / 2, y: y0 + (lineH - m.spinner) / 2, width: m.spinner, height: m.spinner)
        icon.frame = CGRect(x: x0 + (m.foldIconColumn - m.foldIcon) / 2, y: y0 + (lineH - m.foldIcon) / 2, width: m.foldIcon, height: m.foldIcon)
        let textX = x0 + m.foldIconColumn + m.foldGap
        let caretX = bounds.width - inset - m.foldCaretColumn
        caret.bounds = CGRect(x: 0, y: 0, width: m.foldCaret, height: m.foldCaret)
        caret.center = CGPoint(x: caretX + m.foldCaretColumn / 2, y: y0 + lineH / 2)
        line.frame = CGRect(x: textX, y: y0, width: max(0, caretX - m.foldGap - textX), height: lineH)

        let y1 = y0 + lineH + m.foldMetaTop
        let h1 = FoldLayout.secondLine
        // The parts of the second line, side by side; at the accessibility sizes each on its line when they do not fit.
        let s = state
        let parts = FoldLayout.lines(FoldLayout.partWidths(badge: s?.badge, meta: s?.running == true ? s?.meta : nil,
                                                           diff: s?.running == true ? nil : s?.diff, kinds: s?.running == true ? 0 : kindViews.count),
                                     width: traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? caretX - textX : .greatestFiniteMagnitude)
        var k = 0
        var x = textX, lineOfX = 0
        /// The x and the y of the next part (a new line starts at the text's x).
        func place(_ n: Int = 1) -> (x: CGFloat, y: CGFloat, h: CGFloat) {
            let p = k < parts.count ? parts[k] : (part: k, line: lineOfX, count: 1)
            k += 1
            if p.line != lineOfX { x = textX; lineOfX = p.line }
            let y = y1 + CGFloat(p.line) * (h1 + m.foldMetaTop)
            return (x, y, CGFloat(p.count) * h1 + CGFloat(p.count - 1) * m.foldMetaTop)
        }
        if !badge.isHidden {
            let w = ceil(badge.sizeThatFits(CGSize(width: 400, height: h1)).width)
            let p = place()
            badgeBack.frame = CGRect(x: p.x, y: p.y, width: w + m.warnBadgePaddingH * 2, height: h1)
            badge.frame = badgeBack.frame.insetBy(dx: m.warnBadgePaddingH, dy: 0)
            x = badgeBack.frame.maxX + m.foldMetaGap
        }
        if !meta.isHidden {
            let p = place()
            meta.frame = CGRect(x: p.x, y: p.y, width: max(0, caretX - p.x), height: p.h)
        } else {
            meta.frame = CGRect(x: x, y: y1, width: max(0, caretX - x), height: h1)
        }
        if !add.isHidden {
            let p = place()
            x = p.x
            for l in [add, del] {
                let w = ceil(l.sizeThatFits(CGSize(width: 200, height: h1)).width)
                l.frame = CGRect(x: x, y: p.y, width: w, height: h1)
                x += w + m.kindIconGap
            }
            x += m.foldMetaGap - m.kindIconGap
        }
        if !kindViews.isEmpty, kindViews.contains(where: { !$0.isHidden }) {
            let p = place()
            x = p.x
            for v in kindViews {
                v.frame = CGRect(x: x, y: p.y + (h1 - m.kindIcon) / 2, width: m.kindIcon, height: m.kindIcon)
                x += m.kindIcon + m.kindIconGap
            }
        }
    }
}

/// The one VoiceOver element of the fold row: a button that opens or closes the fold.
final class FoldRowElement: UIView {
    var onActivate: (() -> Bool)?
    /// The text of the row's Marquee line when it is cut on screen, else nil.
    var cutLine: (() -> String?)?
    override func accessibilityActivate() -> Bool { onActivate?() ?? false }

    /// "Read the full line" (the line moves, so VoiceOver gets it whole) only while the Marquee cuts its line.
    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
        get {
            guard let text = cutLine?() else { return nil }
            return [UIAccessibilityCustomAction(name: "Read the full line") { _ in
                UIAccessibility.post(notification: .announcement, argument: text)
                return true
            }]
        }
        set {}
    }
}
