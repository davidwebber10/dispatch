import UIKit

/// The ring of a fold that runs: 17 pt, a ring of 2 pt, an arc in `accent` that turns on a faint track.
final class SpinnerView: UIView {
    private let track = CAShapeLayer()
    private let arc = CAShapeLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        for (l, color) in [(track, Theme.Color.hair2), (arc, Theme.Color.accent)] {
            l.fillColor = UIColor.clear.cgColor
            l.strokeColor = color.cgColor
            l.lineWidth = Theme.Metric.spinnerRing
            l.lineCap = .round
            layer.addSublayer(l)
        }
        arc.strokeEnd = 0.28
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let r = (min(bounds.width, bounds.height) - Theme.Metric.spinnerRing) / 2
        let path = UIBezierPath(arcCenter: CGPoint(x: bounds.midX, y: bounds.midY), radius: r, startAngle: -.pi / 2, endAngle: 1.5 * .pi, clockwise: true).cgPath
        for l in [track, arc] { l.frame = bounds; l.path = path }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil && !isHidden { start() }
    }

    override var isHidden: Bool { didSet { if isHidden { arc.removeAllAnimations() } else if window != nil { start() } } }

    /// The arc turns; with Reduce Motion (read here, at each start) it fades in and out in place.
    private func start() {
        guard arc.animation(forKey: "turn") == nil else { return }
        let a: CABasicAnimation
        if Motion.reduce {
            a = CABasicAnimation(keyPath: "opacity")
            a.fromValue = 1
            a.toValue = 0.3
            a.duration = 0.9
            a.autoreverses = true
        } else {
            a = CABasicAnimation(keyPath: "transform.rotation.z")
            a.fromValue = 0
            a.toValue = 2 * Double.pi
            a.duration = 0.9
        }
        a.repeatCount = .infinity
        a.isRemovedOnCompletion = false
        arc.add(a, forKey: "turn")
    }

    /// The motion now: "turn" or "fade" (tests read it).
    var motionForTests: String? { (arc.animation(forKey: "turn") as? CABasicAnimation).map { $0.keyPath == "opacity" ? "fade" : "turn" } }
}
