import UIKit

#if DEBUG
/// The launch argument `-perf 1` (DEBUG builds, the budget tests of Task 35): a label with the identifier `perf` over
/// the transcript, `launchMs=<n> long=<n> total=<n> worst=<ms> liveLayouts=<n>`. Numbers only, never the text of a row.
/// With no flag there is no overlay: the transcript holds a nil and does nothing more.
@MainActor final class PerfOverlay {
    nonisolated static let isOn: Bool = {
        let args = ProcessInfo.processInfo.arguments
        guard let k = args.firstIndex(of: "-perf"), k + 1 < args.count else { return false }
        return args[k + 1] == "1"
    }()

    let label = UILabel()
    /// The frames from the first frame with rows on, for the rest of the launch.
    let meter = FrameMeter()
    private(set) var launchMs: Int?
    private let liveLayouts: () -> Int
    private var refresh: Timer?

    init(in host: UIView, liveLayouts: @escaping () -> Int) {
        self.liveLayouts = liveLayouts
        label.font = Theme.Font.chip()
        label.textColor = Theme.Color.sec
        label.backgroundColor = Theme.Color.bg
        label.numberOfLines = 1
        label.isUserInteractionEnabled = false
        label.isAccessibilityElement = true
        label.accessibilityIdentifier = "perf"
        label.frame = CGRect(x: Theme.Metric.sidePadding, y: 0, width: host.bounds.width - Theme.Metric.sidePadding * 2,
                             height: ceil(label.font.lineHeight))
        label.autoresizingMask = [.flexibleWidth]
        host.addSubview(label)
        meter.onChange = { [weak self] in self?.update() }
        update()
    }

    /// The transcript drew its first rows: the next display frame shows them. Its time is the launch time; the meter
    /// counts from there.
    func rowsDrawn() {
        guard launchMs == nil, refresh == nil else { return }
        meter.onFirstTick = { [weak self] in
            guard let self else { return }
            self.launchMs = LaunchClock.msSinceProcessStart().map { Int($0.rounded()) } ?? -1
            LaunchClock.mark("first-frame-with-rows")
            self.update()
        }
        meter.start()
        // The label follows the meter 4 times a second too (a test reads it after a scroll that ended).
        refresh = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
    }

    /// `longAt=<start>:<ms>,…`: the last 30 long frames, each with the host's time of the frame before it (`CACurrentMediaTime`,
    /// the clock of the UI test's process too) and its length. A UI test leaves out the ones that overlap its own queries.
    var text: String {
        let at = meter.longFrames.suffix(30).map { String(format: "%.3f:%.0f", $0.start, $0.ms) }.joined(separator: ",")
        return String(format: "launchMs=%d appInitMs=%d long=%d total=%d worst=%.1f liveLayouts=%d longAt=%@", launchMs ?? 0, LaunchClock.appInitMs ?? 0,
                      meter.long, meter.total, meter.worstMs, liveLayouts(), at)
    }

    private func update() {
        let t = text
        label.text = t
        label.accessibilityLabel = t
        label.superview?.bringSubviewToFront(label)
    }
}
#endif
