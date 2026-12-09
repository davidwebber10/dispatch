import QuartzCore
import UIKit

/// Counts display frames while it runs, and the long ones.
/// A frame is long when (timestamp - previous timestamp) > 2 * (targetTimestamp - timestamp).
/// `start()` resumes counting (it does not reset); a gap while stopped is not a frame. The first frame after
/// `start()` counts in `total` (Task 18: the live bubble may draw in it) but cannot be long.
@MainActor
final class FrameMeter {
    private(set) var total = 0, long = 0
    private(set) var worstMs = 0.0
    /// Called on `stop()` and every 60 counted frames (the spike updates its label from it).
    var onChange: (() -> Void)?

    private var link: CADisplayLink?
    private var previous: CFTimeInterval?

    var summary: String { String(format: "long=%d total=%d worst=%.1f", long, total, worstMs) }

    func start() {
        guard link == nil else { return }
        previous = nil
        let proxy = DisplayLinkProxy()
        proxy.meter = self
        let link = CADisplayLink(target: proxy, selector: #selector(DisplayLinkProxy.tick(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func stop() {
        link?.invalidate()
        link = nil
        previous = nil
        onChange?()
    }

    func reset() {
        total = 0; long = 0; worstMs = 0
    }

    fileprivate func tick(_ link: CADisplayLink) {
        // Each frame counts, the first one after `start()` too; only a frame with one before it can be long.
        total += 1
        if let previous {
            let gap = link.timestamp - previous
            let interval = link.targetTimestamp - link.timestamp
            if gap > 2 * interval { long += 1 }
            worstMs = max(worstMs, gap * 1000)
        }
        if total % 60 == 0 { onChange?() }
        previous = link.timestamp
    }
}

/// CADisplayLink keeps its target strongly; the proxy keeps the meter weakly.
/// The link is added to the main run loop, so the proxy is main-actor isolated.
@MainActor
private final class DisplayLinkProxy: NSObject {
    weak var meter: FrameMeter?

    @objc func tick(_ link: CADisplayLink) {
        meter?.tick(link)
    }
}
