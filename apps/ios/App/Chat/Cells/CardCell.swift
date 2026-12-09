import UIKit
import DispatchKit

/// The thread card (screen 2: a glyph on `accentSoft`, the label, the state line, a caret) and the
/// report or notice card of a thread (the same head, then the body as Markdown).
final class CardCell: TranscriptCell {
    private let card = UIControl()
    private let glyph = UIView()
    private let glyphIcon = UIImageView()
    private let title = UILabel()
    private let pulse = UIView()
    private let subtitle = UILabel()
    private let go = UIImageView(image: IconName.caretRight.image)
    private let body = BlocksView()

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
        pulse.backgroundColor = Theme.Color.accent
        pulse.layer.cornerRadius = Theme.Metric.pulse / 2
        pulse.layer.borderColor = Theme.Color.accentSoft.cgColor
        go.tintColor = Theme.Color.faint
        go.contentMode = .scaleAspectFit
        for v in [glyph, title, pulse, subtitle, go, body] as [UIView] { card.addSubview(v); if v !== body { v.isUserInteractionEnabled = false } }
        glyph.addSubview(glyphIcon)
        contentView.addSubview(card)
        card.addAction(UIAction { [weak self] _ in self?.tapped() }, for: .primaryActionTriggered)
        // The halo of the pulse (`box-shadow: 0 0 0 3px accentSoft`), outside the dot.
        let halo = CALayer()
        halo.backgroundColor = Theme.Color.accentSoft.cgColor
        halo.cornerRadius = Theme.Metric.pulse / 2 + Theme.Metric.pulseHalo
        halo.frame = CGRect(x: -Theme.Metric.pulseHalo, y: -Theme.Metric.pulseHalo, width: Theme.Metric.pulse + Theme.Metric.pulseHalo * 2, height: Theme.Metric.pulse + Theme.Metric.pulseHalo * 2)
        pulse.layer.insertSublayer(halo, at: 0)
    }

    private func tapped() {
        guard case .card(let c) = rowLayout.body, case .started(let s) = c.kind else { return }
        actions?.openThread(s)
    }

    override func apply(_ layout: RowLayout) {
        guard case .card(let c) = layout.body else { return }
        glyphIcon.image = c.icon.image
        title.text = c.title
        title.numberOfLines = c.titleHeight == nil ? 1 : 0
        subtitle.text = c.subtitle
        pulse.isHidden = !c.pulse
        if case .started = c.kind { go.isHidden = false; card.isEnabled = true; card.accessibilityTraits = .button } else { go.isHidden = true; card.isEnabled = true; card.accessibilityTraits = [] }
        if let b = c.body { body.isHidden = false; body.frame = CGRect(origin: c.bodyOrigin, size: CGSize(width: b.blocks.first?.frame.width ?? 0, height: b.height)); body.configure(b, actions: actions) }
        else { body.isHidden = true }
        card.isAccessibilityElement = false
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
        go.frame = CGRect(x: card.bounds.width - pad - goSize, y: top + (head - goSize) / 2, width: goSize, height: goSize)
        let textX = glyph.frame.maxX + Theme.Metric.cardGap
        let textW = (go.isHidden ? card.bounds.width - pad : go.frame.minX - Theme.Metric.cardGap) - textX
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
