import QuartzCore
import UIKit

/// One `CADisplayLink`: `onFrame` runs once for each display frame while the ticker runs. The transcript
/// uses it to draw the deltas of a reply at most once for each frame.
@MainActor final class FrameTicker {
    var onFrame: (() -> Void)?
    private var link: CADisplayLink?

    var isRunning: Bool { link != nil }

    func start() {
        guard link == nil else { return }
        let proxy = TickerProxy()
        proxy.ticker = self
        let link = CADisplayLink(target: proxy, selector: #selector(TickerProxy.tick(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func stop() {
        link?.invalidate()
        link = nil
    }

    fileprivate func tick() { onFrame?() }
}

/// The display link keeps its target strongly; the proxy keeps the ticker weakly.
@MainActor private final class TickerProxy: NSObject {
    weak var ticker: FrameTicker?
    @objc func tick(_ link: CADisplayLink) {
        guard let ticker else { link.invalidate(); return }
        ticker.tick()
    }
}
