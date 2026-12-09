import UIKit
import DispatchKit

/// What a step row shows besides its layout: it depends on the open state and the clock.
struct StepRowState: Equatable {
    var open: Bool
    /// The text in place of the chips while the call runs: the seconds that the app saw, or "running".
    var runningText: String?
}

/// One call of an open fold (screen 15): the icon of its kind on the rail, the title, the summary in mono,
/// and the chips at the right. A tap opens its shelf. 38 pt high, so a fold of 200 steps reuses cells.
/// For VoiceOver it is one button.
final class StepRowCell: TranscriptCell {
    var onToggle: (() -> Void)?

    private let rail = RailLayer()
    private let iconBox = UIView()
    private let icon = UIImageView()
    private let spinner = SpinnerView()
    private let title = UILabel()
    private let summary = UILabel()
    private var chips: [UILabel] = []
    let element = FoldRowElement()
    private(set) var state: StepRowState?

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.layer.addSublayer(rail)
        iconBox.backgroundColor = Theme.Color.bg
        iconBox.isUserInteractionEnabled = false
        icon.contentMode = .scaleAspectFit
        icon.tintColor = Theme.Color.sec
        iconBox.addSubview(icon)
        iconBox.addSubview(spinner)
        title.lineBreakMode = .byTruncatingTail
        summary.font = Theme.Font.stepArgs()
        summary.adjustsFontForContentSizeCategory = true
        summary.textColor = Theme.Color.dim
        summary.lineBreakMode = .byTruncatingTail
        for v in [iconBox, title, summary] as [UIView] { contentView.addSubview(v) }
        contentView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))

        element.isUserInteractionEnabled = false
        element.isAccessibilityElement = true
        element.accessibilityIdentifier = "step-row"
        element.accessibilityTraits = .button
        element.onActivate = { [weak self] in self?.onToggle?(); return self?.onToggle != nil }
        contentView.addSubview(element)
        isAccessibilityElement = false
    }

    @objc private func tapped() { onToggle?() }

    override func prepareForReuse() {
        super.prepareForReuse()
        onToggle = nil
        state = nil
    }

    private var step: StepLayout? { if case .step(let s) = rowLayout.body { s } else { nil } }

    override func apply(_ layout: RowLayout) {
        guard case .step(let s) = layout.body else { return }
        let v = s.view
        let running = v.state == .running
        spinner.isHidden = !running
        icon.isHidden = running
        icon.image = v.icon.image
        title.attributedText = s.title
        summary.text = s.summary
        rail.show(RailLayer.segments(for: s.rail, height: s.height, iconCenterY: s.iconCenterY))
        title.numberOfLines = s.stacked == nil ? 1 : 0
        setChips(running ? [] : v.chips.map { ($0.text, Self.color($0.tone)) })
        state = nil
    }

    /// `muted` is `dim`, `ok` is `sec`, `add` is `addText`, `del` and `err` are `red`, `warn` is `amber`.
    static func color(_ tone: ChipTone) -> UIColor {
        switch tone {
        case .muted: Theme.Color.dim
        case .ok: Theme.Color.sec
        case .add: Theme.Color.addText
        case .del, .err: Theme.Color.red
        case .warn: Theme.Color.amber
        }
    }

    private func setChips(_ items: [(String, UIColor)]) {
        while chips.count < items.count {
            let l = UILabel()
            l.font = Theme.Font.chip()
            l.adjustsFontForContentSizeCategory = true
            contentView.insertSubview(l, belowSubview: element)
            chips.append(l)
        }
        for (k, l) in chips.enumerated() {
            l.isHidden = k >= items.count
            if k < items.count { l.text = items[k].0; l.textColor = items[k].1 }
        }
        setNeedsLayout()
    }

    /// The open state and the running time; the same state again does nothing.
    func show(_ s: StepRowState) {
        guard s != state, let step else { return }
        state = s
        contentView.backgroundColor = s.open ? Theme.Color.openRow : .clear
        let titleColor = s.open ? Theme.Color.text : Theme.Color.body
        if step.view.server == nil {
            title.textColor = titleColor
        } else if let t = title.attributedText?.mutableCopy() as? NSMutableAttributedString {
            // Only the action takes the colour; the server stays `dim`.
            t.addAttribute(.foregroundColor, value: titleColor, range: NSRange(location: t.length - (step.view.title as NSString).length, length: (step.view.title as NSString).length))
            title.attributedText = t
        }
        if step.view.state == .running { setChips([(s.runningText ?? "running", Theme.Color.dim)]) }
        let chipText = chipTexts.joined(separator: " ")
        element.accessibilityLabel = [step.view.server.map { "\($0): \(step.view.title)" } ?? step.view.title, step.summary, chipText.isEmpty ? nil : chipText]
            .compactMap { $0 }.joined(separator: ", ")
        element.accessibilityValue = step.callID == nil ? nil : (s.open ? "expanded" : "collapsed")
        element.accessibilityTraits = step.callID == nil ? .staticText : .button
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let m = Theme.Metric.self
        element.frame = contentView.bounds
        rail.frame = contentView.bounds
        let h = bounds.height
        iconBox.frame = CGRect(x: m.stepSidePadding, y: (step?.iconCenterY ?? h / 2) - m.stepIconBoxHeight / 2, width: m.stepIconBoxWidth, height: m.stepIconBoxHeight)
        icon.frame = CGRect(x: (m.stepIconBoxWidth - m.stepIcon) / 2, y: (m.stepIconBoxHeight - m.stepIcon) / 2, width: m.stepIcon, height: m.stepIcon)
        let sp = m.stepSpinner
        spinner.frame = CGRect(x: (m.stepIconBoxWidth - sp) / 2, y: (m.stepIconBoxHeight - sp) / 2, width: sp, height: sp)

        if let stacked = step?.stacked {
            layoutStacked(stacked)
            return
        }
        // The chips from the right edge; the title (60% of the row at most); the summary takes the rest.
        var right = bounds.width - m.stepSidePadding
        for l in chips.reversed() where !l.isHidden {
            let w = ceil(l.sizeThatFits(CGSize(width: 400, height: h)).width)
            right -= w
            l.frame = CGRect(x: right, y: 0, width: w, height: h)
            right -= m.chipGap
        }
        if chips.contains(where: { !$0.isHidden }) { right += m.chipGap - m.stepGap }
        let x = iconBox.frame.maxX + m.stepGap
        // At the accessibility sizes the title is not held to 60%: it fits on the line (StepLayout measured it), else it is stacked.
        let share = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? 1 : m.stepTitleMax
        let maxTitle = min((bounds.width - m.stepSidePadding * 2) * share, max(0, right - x))
        let tw = min(maxTitle, ceil(title.sizeThatFits(CGSize(width: 2_000, height: h)).width))
        title.frame = CGRect(x: x, y: 0, width: tw, height: h)
        let sx = title.frame.maxX + m.stepGap
        summary.frame = CGRect(x: sx, y: 0, width: max(0, right - sx), height: h)
        summary.isHidden = summary.frame.width < 12
    }

    /// A stacked row (the accessibility sizes): the title at the full width on its lines, then the chips and the summary
    /// on the line under it. Only the mono summary can be cut.
    private func layoutStacked(_ st: StepLayout.Stacked) {
        let m = Theme.Metric.self
        let x = iconBox.frame.maxX + m.stepGap
        let width = max(0, bounds.width - m.stepSidePadding - x)
        title.frame = CGRect(x: x, y: StepLayout.stackPadding, width: width, height: st.titleHeight)
        let y = title.frame.maxY + StepLayout.stackGap
        var cx = x
        for l in chips where !l.isHidden {
            let w = ceil(l.sizeThatFits(CGSize(width: 400, height: st.chipLine)).width)
            l.frame = CGRect(x: cx, y: y, width: min(w, max(0, x + width - cx)), height: st.chipLine)
            cx += w + m.chipGap
        }
        let sx = cx == x ? x : cx - m.chipGap + m.stepGap
        summary.frame = CGRect(x: sx, y: y, width: max(0, x + width - sx), height: st.chipLine)
        summary.isHidden = summary.frame.width < 12
    }

    // For the tests.
    var titleFrame: CGRect { title.frame }
    var chipFrames: [CGRect] { chips.filter { !$0.isHidden }.map(\.frame) }
    var titleText: String { title.attributedText?.string ?? "" }
    var chipTexts: [String] { chips.filter { !$0.isHidden }.compactMap(\.text) }
    var chipColors: [UIColor] { chips.filter { !$0.isHidden }.compactMap(\.textColor) }
    var railFrames: [CGRect] { rail.frames }
}
