import QuartzCore
import UIKit

/// Waits for the start of the next display frame (one `CADisplayLink` callback). A page of rows applies there, so its
/// apply and its layout pass have the whole frame, not the end of one that the scroll already used.
@MainActor enum NextFrame {
    static func wait() async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            let target = OneFrame(c)
            let link = CADisplayLink(target: target, selector: #selector(OneFrame.tick(_:)))
            link.add(to: .main, forMode: .common)
        }
    }
}

/// The target of one display link callback: it resumes its waiter and stops the link.
@MainActor private final class OneFrame: NSObject {
    private var waiter: CheckedContinuation<Void, Never>?
    init(_ waiter: CheckedContinuation<Void, Never>) { self.waiter = waiter }

    @objc func tick(_ link: CADisplayLink) {
        link.invalidate()
        waiter?.resume()
        waiter = nil
    }
}
