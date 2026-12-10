import UIKit
import DispatchKit

/// The owner's message: a bubble at the right whose small corner is at the bottom trailing side, the
/// project name over it, the voice icon, and image tiles and file chips. For VoiceOver the row is one element,
/// "You: <text>", with each link and each file as an action (a send that waits shows its own buttons: `PendingBubbleCell`).
class UserBubbleCell: TranscriptCell {
    private let project = UILabel()
    private let media = MediaStripView()
    private let bubble = BubbleView()
    private let text = TranscriptTextView()
    private let voice = UIImageView(image: IconName.waveformFill.image)

    override init(frame: CGRect) {
        super.init(frame: frame)
        project.font = Theme.Font.meta()
        project.adjustsFontForContentSizeCategory = true
        project.textColor = Theme.Color.dim
        project.textAlignment = .right
        voice.tintColor = Theme.Color.bubbleInk.withAlphaComponent(0.72)
        // On the green bubble a link is the text's colour with a line under it, and the selection is the same colour.
        text.linkTextAttributes = [.foregroundColor: Theme.Color.bubbleInk, .underlineStyle: NSUnderlineStyle.single.rawValue]
        text.tintColor = Theme.Color.bubbleInk
        voice.contentMode = .scaleAspectFit
        voice.isAccessibilityElement = false
        for v in [project, media, bubble] { contentView.addSubview(v) }
        bubble.addSubview(voice)
        bubble.addSubview(text)
        text.spokenPrefix = "You: "
        isAccessibilityElement = true
    }

    override var accessibilityLabel: String? {
        get { ([text.accessibilityLabel ?? "You:"] + (media.isHidden ? [] : media.spokenItems)).joined(separator: ", ") }
        set {}
    }
    override var accessibilityHint: String? { get { text.accessibilityHint } set {} }
    override var accessibilityTraits: UIAccessibilityTraits { get { .staticText } set {} }
    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
        get { (text.accessibilityCustomActions ?? []) + (media.isHidden ? [] : media.openActions) }
        set {}
    }

    override func apply(_ layout: RowLayout) {
        guard case .user(let u) = layout.body else { return }
        project.text = u.project
        project.isHidden = u.project == nil
        media.configure(u.media, actions: actions)
        media.isHidden = u.media == nil
        bubble.isHidden = u.bubbleFrame.isEmpty
        if text.attributedText != u.text { text.attributedText = u.text }
        voice.isHidden = !u.voice
        text.accessibilityHint = u.voice ? "Voice message" : nil
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard case .user(let u) = rowLayout.body else { return }
        project.frame = u.projectFrame.offsetBy(dx: inset, dy: 0)
        if let m = u.media { media.frame = CGRect(origin: CGPoint(x: inset + u.mediaOrigin.x, y: u.mediaOrigin.y), size: CGSize(width: bounds.width - inset * 2 - u.mediaOrigin.x, height: m.size.height)) }
        bubble.frame = u.bubbleFrame.offsetBy(dx: inset, dy: 0)
        text.frame = u.textFrame
        let icon = Theme.Metric.bubbleVoiceIcon
        let lineH = (u.text.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)?.maximumLineHeight ?? icon
        voice.frame = CGRect(x: Theme.Metric.bubblePaddingH, y: Theme.Metric.bubblePaddingV + (lineH - icon) / 2, width: icon, height: icon)
    }
}

/// The bubble: `raised`, a hair line inside, radius 22 with the bottom trailing corner 7.
final class BubbleView: UIView {
    private let shape = CAShapeLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        shape.fillColor = Theme.Color.bubble.cgColor
        shape.strokeColor = nil                  // a filled bubble has no line
        layer.addSublayer(shape)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        shape.frame = bounds
        // The line is inside the box (`box-shadow: inset 0 0 0 1px`).
        shape.path = Self.path(bounds.insetBy(dx: Theme.Metric.hairline / 2, dy: Theme.Metric.hairline / 2),
                               radius: Theme.Metric.bubbleRadius - Theme.Metric.hairline / 2, tail: Theme.Metric.bubbleTailRadius - Theme.Metric.hairline / 2).cgPath
        CATransaction.commit()
    }

    /// A rounded box whose bottom trailing corner has the small radius.
    static func path(_ r: CGRect, radius: CGFloat, tail: CGFloat) -> UIBezierPath {
        let big = min(radius, r.height / 2, r.width / 2), small = min(tail, big)
        let p = UIBezierPath()
        p.move(to: CGPoint(x: r.minX + big, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX - big, y: r.minY))
        p.addArc(withCenter: CGPoint(x: r.maxX - big, y: r.minY + big), radius: big, startAngle: -.pi / 2, endAngle: 0, clockwise: true)
        p.addLine(to: CGPoint(x: r.maxX, y: r.maxY - small))
        p.addArc(withCenter: CGPoint(x: r.maxX - small, y: r.maxY - small), radius: small, startAngle: 0, endAngle: .pi / 2, clockwise: true)
        p.addLine(to: CGPoint(x: r.minX + big, y: r.maxY))
        p.addArc(withCenter: CGPoint(x: r.minX + big, y: r.maxY - big), radius: big, startAngle: .pi / 2, endAngle: .pi, clockwise: true)
        p.addLine(to: CGPoint(x: r.minX, y: r.minY + big))
        p.addArc(withCenter: CGPoint(x: r.minX + big, y: r.minY + big), radius: big, startAngle: .pi, endAngle: 3 * .pi / 2, clockwise: true)
        p.close()
        return p
    }
}
