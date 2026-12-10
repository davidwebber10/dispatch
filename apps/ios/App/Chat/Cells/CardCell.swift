import UIKit
import DispatchKit

/// The thread card (screen 2: a glyph on `accentSoft`, the label, the state line, a caret) and the
/// report or notice card of a thread (the same head, then the body as Markdown). A long report folds
/// (`ReportFold`, the web `WorkCard`): closed, its head and the first line of its body; a tap on the head
/// opens it to the whole body and an "Open thread" button.
final class CardCell: TranscriptCell {
    private let card = UIControl()
    private let glyph = UIView()
    private let glyphIcon = UIImageView()
    private let title = UILabel()
    private let pulse = UIView()
    private let subtitle = UILabel()
    private let go = UIImageView(image: IconName.caretRight.image.withRenderingMode(.alwaysTemplate))
    private let preview = UILabel()
    private let body = BlocksView()
    private let openThread = UIButton(type: .system)
    /// The head of a long report for VoiceOver: one button over the head and the preview (it takes no touches).
    private let head = FoldRowElement()
    /// The row and the open state that the caret shows: a change of the same row turns it with a short move.
    private var shown: (i: Int, open: Bool)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        card.backgroundColor = Theme.Color.surface
        card.layer.cornerRadius = Theme.Metric.cardRadius
        card.layer.cornerCurve = .continuous
        card.layer.borderWidth = Theme.Metric.hairline
        card.layer.borderColor = Theme.Color.hair.cgColor
        glyph.backgroundColor = Theme.Color.accentSoft
        glyph.layer.cornerRadius = Theme.Metric.cardGlyphRadius
        glyph.layer.cornerCurve = .continuous
        glyph.isUserInteractionEnabled = false
        glyphIcon.tintColor = Theme.Color.accent
        glyphIcon.contentMode = .scaleAspectFit
        title.font = Theme.Font.cardTitle()
        title.adjustsFontForContentSizeCategory = true
        title.textColor = Theme.Color.text
        subtitle.font = Theme.Font.cardSub()
        subtitle.adjustsFontForContentSizeCategory = true
        subtitle.textColor = Theme.Color.sec
        preview.font = Theme.Font.cardPreview()
        preview.adjustsFontForContentSizeCategory = true
        preview.textColor = Theme.Color.sec
        preview.numberOfLines = Theme.Metric.cardPreviewLines
        preview.lineBreakMode = .byTruncatingTail
        pulse.backgroundColor = Theme.Color.accent
        pulse.layer.cornerRadius = Theme.Metric.pulse / 2
        pulse.layer.borderColor = Theme.Color.accentSoft.cgColor
        go.tintColor = Theme.Color.faint
        go.contentMode = .scaleAspectFit
        var c = UIButton.Configuration.plain()
        c.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: Theme.Metric.cardButtonPaddingH, bottom: 0, trailing: Theme.Metric.cardButtonPaddingH)
        c.baseForegroundColor = Theme.Color.sec
        c.attributedTitle = AttributedString("Open thread", attributes: AttributeContainer([.font: Theme.Font.cardButton()]))
        openThread.configuration = c
        openThread.layer.cornerRadius = Theme.Metric.cardButtonRadius
        openThread.layer.cornerCurve = .continuous
        openThread.layer.borderWidth = Theme.Metric.hairline
        openThread.layer.borderColor = Theme.Color.hair2.cgColor
        openThread.accessibilityIdentifier = "report-open-thread"
        openThread.addAction(UIAction { [weak self] _ in self?.openTheThread() }, for: .primaryActionTriggered)
        for v in [glyph, title, pulse, subtitle, go, preview, body, openThread, head] as [UIView] {
            card.addSubview(v)
            if v !== body && v !== openThread { v.isUserInteractionEnabled = false }
        }
        glyph.addSubview(glyphIcon)
        contentView.addSubview(card)
        card.addTarget(self, action: #selector(touchedUp(_:event:)), for: .touchUpInside)
        head.isAccessibilityElement = true
        head.accessibilityIdentifier = "report-card"
        head.accessibilityTraits = .button
        head.onActivate = { [weak self] in self?.toggle() ?? false }
        // The halo of the pulse (`box-shadow: 0 0 0 3px accentSoft`), outside the dot.
        let halo = CALayer()
        halo.backgroundColor = Theme.Color.accentSoft.cgColor
        halo.cornerRadius = Theme.Metric.pulse / 2 + Theme.Metric.pulseHalo
        halo.frame = CGRect(x: -Theme.Metric.pulseHalo, y: -Theme.Metric.pulseHalo, width: Theme.Metric.pulse + Theme.Metric.pulseHalo * 2, height: Theme.Metric.pulse + Theme.Metric.pulseHalo * 2)
        pulse.layer.insertSublayer(halo, at: 0)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        shown = nil
    }

    /// A tap on the card: a long report opens or closes when the tap is on its head (or its preview); a short report and a
    /// thread card open the thread.
    @objc private func touchedUp(_ sender: UIControl, event: UIEvent) {
        let y = event.allTouches?.first?.location(in: card).y ?? 0
        tapped(atY: y)
    }

    /// `y`: the place of the tap in the card. Tests call it.
    func tapped(atY y: CGFloat) {
        guard case .card(let c) = rowLayout.body else { return }
        switch (c.kind, c.fold) {
        case (.started(let s), _):
            guard let id = s.agentId else { return }
            actions?.openThread(terminalId: id, projectId: s.projectId)
        case (.work(let w), .none):
            guard let id = w.terminalId else { return }
            actions?.openThread(terminalId: id, projectId: nil)
        case (.work, _):
            if y < c.toggleBottom { _ = toggle() }
        }
    }

    @discardableResult private func toggle() -> Bool {
        guard case .card(let c) = rowLayout.body, case .work(let w) = c.kind, c.fold != .none else { return false }
        actions?.toggleReport(w)
        return actions != nil
    }

    private func openTheThread() {
        guard case .card(let c) = rowLayout.body, case .work(let w) = c.kind, let id = w.terminalId else { return }
        actions?.openThread(terminalId: id, projectId: nil)
    }

    // For the tests.
    var previewForTests: String? { preview.isHidden ? nil : preview.text }
    var showsOpenThreadForTests: Bool { !openThread.isHidden }
    var headForTests: UIView { head }
    var caretTransformForTests: CGAffineTransform { go.transform }

    override func apply(_ layout: RowLayout) {
        guard case .card(let c) = layout.body else { return }
        glyphIcon.image = c.icon.image
        title.text = c.title
        title.numberOfLines = c.titleHeight == nil ? 1 : 0
        subtitle.text = c.subtitle
        pulse.isHidden = !c.pulse
        let started: Bool = { if case .started = c.kind { true } else { false } }()
        go.isHidden = !started && c.fold == .none
        card.isEnabled = true
        card.accessibilityTraits = started ? .button : []
        if let b = c.body { body.isHidden = false; body.frame = CGRect(origin: c.bodyOrigin, size: CGSize(width: b.blocks.first?.frame.width ?? 0, height: b.height)); body.configure(b, actions: actions) }
        else { body.isHidden = true }
        preview.text = c.preview
        preview.isHidden = c.preview == nil
        openThread.isHidden = c.buttonFrame == nil
        card.isAccessibilityElement = false
        // A long report: one button for VoiceOver over its head; the labels under it are not read on their own.
        let folds = c.fold != .none
        head.isHidden = !folds
        for v in [title, subtitle, preview] as [UIView] { v.isAccessibilityElement = !folds && v !== preview }
        if case .work(let w) = c.kind, folds {
            head.accessibilityLabel = [c.title, c.subtitle, c.fold == .closed ? c.preview : nil].compactMap { $0 }.joined(separator: ", ")
            head.accessibilityValue = c.fold == .open ? "expanded" : "collapsed"
            head.accessibilityHint = c.fold == .open ? "Closes the report." : "Opens the whole report."
            // The caret points right when closed and down when open; a change of the same row turns it.
            let open = c.fold == .open
            let turned = open ? CGAffineTransform(rotationAngle: .pi / 2) : .identity
            if let s = shown, s.i == w.i, s.open != open, !Motion.reduce {
                UIView.animate(withDuration: 0.15) { self.go.transform = turned }
            } else {
                go.layer.removeAllAnimations()
                go.transform = turned
            }
            shown = (w.i, open)
        } else {
            go.layer.removeAllAnimations()
            go.transform = .identity
            shown = nil
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard case .card(let c) = rowLayout.body else { return }
        card.frame = c.cardFrame.offsetBy(dx: inset, dy: 0)
        let pad = Theme.Metric.cardPaddingH, top = Theme.Metric.cardPaddingV, g = Theme.Metric.cardGlyph
        let titleH = c.titleHeight ?? ceil(title.font.lineHeight)
        let head = max(g, titleH + Theme.Metric.cardSubTop + ceil(subtitle.font.lineHeight))
        glyph.frame = CGRect(x: pad, y: top + (head - g) / 2, width: g, height: g)
        let gi = Theme.Metric.cardGlyphIcon
        glyphIcon.frame = CGRect(x: (g - gi) / 2, y: (g - gi) / 2, width: gi, height: gi)
        let goSize = Theme.Metric.cardGo
        // Bounds and centre, not frame: the caret turns.
        go.bounds = CGRect(x: 0, y: 0, width: goSize, height: goSize)
        go.center = CGPoint(x: card.bounds.width - pad - goSize / 2, y: top + head / 2)
        let textX = glyph.frame.maxX + Theme.Metric.cardGap
        let textW = (go.isHidden ? card.bounds.width - pad : card.bounds.width - pad - goSize - Theme.Metric.cardGap) - textX
        let lines = titleH + Theme.Metric.cardSubTop + ceil(subtitle.font.lineHeight)
        let ty = top + (head - lines) / 2
        title.frame = CGRect(x: textX, y: ty, width: textW, height: titleH)
        let sy = title.frame.maxY + Theme.Metric.cardSubTop
        let sh = ceil(subtitle.font.lineHeight)
        var sx = textX
        if !pulse.isHidden {
            pulse.frame = CGRect(x: textX + Theme.Metric.pulseHalo, y: sy + (sh - Theme.Metric.pulse) / 2, width: Theme.Metric.pulse, height: Theme.Metric.pulse)
            sx = pulse.frame.maxX + Theme.Metric.pulseGap
        }
        subtitle.frame = CGRect(x: sx, y: sy, width: textX + textW - sx, height: sh)
        preview.frame = c.previewFrame
        if let b = c.buttonFrame { openThread.frame = b }
        self.head.frame = CGRect(x: 0, y: 0, width: card.bounds.width, height: c.toggleBottom)
    }
}

/// A centred day label ("TODAY"), or one quiet line at the leading edge (a note, "recalled 4+2").
final class DayLabelCell: TranscriptCell {
    private let label = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.addSubview(label)
    }

    override func apply(_ layout: RowLayout) {
        switch layout.body {
        case .day(let text):
            let font = Theme.Font.dayLabel()
            label.attributedText = NSAttributedString(string: text.uppercased(), attributes: [.font: font, .foregroundColor: Theme.Color.dim,
                                                                                               .kern: Theme.Text.dayLabel.kern(for: font)])
            label.textAlignment = .center
            label.accessibilityTraits = .header
        case .quiet(let text):
            label.attributedText = NSAttributedString(string: text, attributes: [.font: Theme.Font.foldMeta(), .foregroundColor: Theme.Color.dim])
            label.textAlignment = .natural
            label.lineBreakMode = .byTruncatingTail
            label.accessibilityTraits = .staticText
        default:
            label.attributedText = nil
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        label.frame = CGRect(x: inset, y: 0, width: bounds.width - inset * 2, height: bounds.height)
    }
}
