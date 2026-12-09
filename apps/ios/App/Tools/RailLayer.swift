import UIKit
import DispatchKit

/// The rail of an open fold (screen 15): a line of 1.5 pt in `rail` at x 29.25 that joins the icon of each step
/// to the next one. A step row draws its part: up from the top of its icon box, down from its bottom, or both
/// (`railGap` 0: the mockup's `.strip::before` is one line behind the boxes). The line never crosses an icon, and a
/// fold of one step has no line (the web client's G strip).
final class RailLayer: CALayer {
    private var parts: [CALayer] = []

    override init() {
        super.init()
        isOpaque = false
    }

    override init(layer: Any) { super.init(layer: layer) }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The segments of a step row of this height, in the row's coordinates. The icon box (24 pt) is centred, or at
    /// `iconCenterY` (a stacked row at the accessibility sizes has its icon at its first line).
    static func segments(for part: RailPart, height: CGFloat, iconCenterY: CGFloat? = nil) -> [CGRect] {
        let m = Theme.Metric.self
        let x = m.railX - m.railWidth / 2
        let boxTop = (iconCenterY ?? height / 2) - m.stepIconBoxHeight / 2
        let up = CGRect(x: x, y: 0, width: m.railWidth, height: max(0, boxTop - m.railGap))
        let downY = boxTop + m.stepIconBoxHeight + m.railGap
        let down = CGRect(x: x, y: downY, width: m.railWidth, height: max(0, height - downY))
        switch part {
        case .none: return []
        case .above: return [up]
        case .below: return [down]
        case .both: return [up, down]
        }
    }

    /// The segment through a shelf: the whole height.
    static func through(height: CGFloat) -> [CGRect] {
        let m = Theme.Metric.self
        return [CGRect(x: m.railX - m.railWidth / 2, y: 0, width: m.railWidth, height: height)]
    }

    /// Draws these segments (no animation).
    func show(_ frames: [CGRect]) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        while parts.count < frames.count {
            let l = CALayer()
            l.backgroundColor = Theme.Color.rail.cgColor
            l.cornerRadius = Theme.Metric.railWidth / 2
            addSublayer(l)
            parts.append(l)
        }
        for (k, l) in parts.enumerated() {
            l.isHidden = k >= frames.count
            if k < frames.count { l.frame = frames[k] }
        }
        CATransaction.commit()
    }

    var frames: [CGRect] { parts.filter { !$0.isHidden }.map(\.frame) }
}
