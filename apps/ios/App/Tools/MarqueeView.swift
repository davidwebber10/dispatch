import UIKit
import UIKit.UIGestureRecognizerSubclass
import DispatchKit

/// One line of text with no ellipsis (the web `Marquee`). A line that is too long fades at its cut edges,
/// and every few seconds it slides slowly to its end and back (`MarqueeMachine`). A finger holds the line
/// and drags it sideways; 1 s after the finger lifts, the line goes on from where it is. A vertical move
/// stays the list's scroll, and a touch that moves less than 8 pt is a tap (`onTap`).
/// With Reduce Motion the fade stays, the line never moves by itself, and the drag still works.
final class MarqueeView: UIView {
    var text: String = "" { didSet { if text != oldValue { label.text = text; textChanged() } } }
    /// A new font restarts the line; the same font again does nothing (review D2: the fold row set it each second).
    var font: UIFont = Theme.Font.foldLine() { didSet { if !font.isEqual(oldValue) { label.font = font; textChanged() } } }
    var textColor: UIColor = Theme.Color.body { didSet { if !textColor.isEqual(oldValue) { label.textColor = textColor } } }
    /// A tap on the line (a touch that ended with less than 8 pt of movement).
    var onTap: (() -> Void)?
    private(set) var machine = MarqueeMachine(reduceMotion: Motion.reduce)
    /// The line is wider than the view: a part of it is out of sight (VoiceOver offers "Read the full line").
    var isCut: Bool { ceil(label.sizeThatFits(CGSize(width: CGFloat.greatestFiniteMagnitude, height: bounds.height)).width) > bounds.width + 0.5 }
    /// The width of each fade (`MarqueeTiming.fade`).
    var maskFadeWidth: CGFloat { CGFloat(MarqueeTiming.fade) }

    private let label = UILabel()
    private let fade = CAGradientLayer()
    private(set) lazy var pan = MarqueePan(view: self)
    private var animator: UIViewPropertyAnimator?
    private var wait: Task<Void, Never>?
    private var measuredFor: (text: String, width: CGFloat, font: UIFont)?
    /// The offset when the finger came down.
    private var holdStart: Double = 0
    /// A DEBUG launch argument (`-marqueeOffset -330`) holds each line at that offset, for screen checks.
    private var fixedOffset: Double?

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        isAccessibilityElement = false
        label.font = font
        label.adjustsFontForContentSizeCategory = true
        label.textColor = textColor
        label.lineBreakMode = .byClipping
        label.numberOfLines = 1
        addSubview(label)
        fade.startPoint = CGPoint(x: 0, y: 0.5)
        fade.endPoint = CGPoint(x: 1, y: 0.5)
        layer.mask = fade
        addGestureRecognizer(pan)
        #if DEBUG
        // From the arguments: UserDefaults does not take a value that starts with "-".
        let args = ProcessInfo.processInfo.arguments
        if let k = args.firstIndex(of: "-marqueeOffset"), k + 1 < args.count, let v = Double(args[k + 1]) { fixedOffset = v }
        #endif
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    deinit { wait?.cancel() }

    private func textChanged() {
        measuredFor = nil
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = ceil(label.sizeThatFits(CGSize(width: CGFloat.greatestFiniteMagnitude, height: bounds.height)).width)
        if measuredFor?.text != text || measuredFor?.width != bounds.width || !(measuredFor?.font.isEqual(font) ?? false) {
            measuredFor = (text, bounds.width, font)
            stopMotion()
            machine = MarqueeMachine(reduceMotion: Motion.reduce)
            machine.setText(hidden: Double(max(0, width - bounds.width)))
            if let x = fixedOffset, width > bounds.width {
                machine.hold(at: x)
                machine.drag(to: x)
            }
            label.frame = CGRect(x: CGFloat(machine.offset), y: 0, width: width, height: bounds.height)
            updateFade(animated: false)
            if fixedOffset == nil { scheduleNext() }
        } else if animator == nil {
            label.frame = CGRect(x: CGFloat(machine.offset), y: 0, width: width, height: bounds.height)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fade.frame = bounds
        CATransaction.commit()
        updateFade(animated: false)
    }

    // MARK: - The slide

    private func scheduleNext() {
        wait?.cancel()
        // Reduce Motion is read here too: it can change while the line waits (the drag still works).
        guard window != nil || animatesWithoutWindow, !Motion.reduce, let step = machine.next() else { return }
        wait = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(step.waitMs))
            guard !Task.isCancelled, let self else { return }
            self.slide(to: step.target, ms: step.ms)
        }
    }

    /// Unit tests have no window: the machine still answers, but no timer runs.
    private var animatesWithoutWindow: Bool { false }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { stopMotion() } else if animator == nil && !machine.held && fixedOffset == nil { scheduleNext() }
    }

    private func slide(to target: Double, ms: Int) {
        machine.moveStarted()
        updateFade(animated: true)
        let a = UIViewPropertyAnimator(duration: Double(ms) / 1000, curve: .linear) { [weak self] in
            self?.label.frame.origin.x = CGFloat(target)
        }
        a.addCompletion { [weak self] position in
            guard let self, position == .end else { return }
            self.animator = nil
            self.machine.arrived()
            self.updateFade(animated: true)
            self.scheduleNext()
        }
        animator = a
        a.startAnimation()
    }

    private func stopMotion() {
        wait?.cancel()
        wait = nil
        if let a = animator {
            a.stopAnimation(true)
            animator = nil
        }
    }

    /// Where the line is on the screen now (mid-slide too).
    private var shownOffset: Double {
        Double(label.layer.presentation()?.frame.minX ?? label.frame.minX)
    }

    // MARK: - The fade

    private func updateFade(animated: Bool) {
        let e = machine.edges
        let w = max(1, bounds.width)
        let f = min(0.5, maskFadeWidth / w)
        let clear = UIColor.clear.cgColor, solid = UIColor.black.cgColor
        CATransaction.begin()
        CATransaction.setAnimationDuration(Double(MarqueeTiming.fadeMs) / 1000)
        CATransaction.setDisableActions(!animated)
        fade.colors = [e.left ? clear : solid, solid, solid, e.right ? clear : solid]
        fade.locations = [0, NSNumber(value: f), NSNumber(value: 1 - f), 1]
        CATransaction.commit()
    }

    // MARK: - The finger (the pan recogniser calls these; the tests call them through the hooks below)

    fileprivate func touchBegan() {
        let x = animator != nil ? shownOffset : machine.offset
        stopMotion()
        machine.hold(at: x)
        holdStart = machine.offset
        label.frame.origin.x = CGFloat(machine.offset)
        updateFade(animated: true)
    }

    fileprivate func touchDragged(dx: Double) {
        machine.drag(to: holdStart + dx)
        label.frame.origin.x = CGFloat(machine.offset)
        updateFade(animated: false)
    }

    /// `tap`: the touch moved less than the slop.
    fileprivate func touchEnded(tap: Bool) {
        machine.release()
        let allowed = machine.tapAllowed()
        if fixedOffset == nil { scheduleNext() }
        if tap && allowed { onTap?() }
    }

    fileprivate func touchCancelled() {
        machine.release()
        _ = machine.tapAllowed()
        if fixedOffset == nil { scheduleNext() }
    }

    // MARK: - Test hooks

    func beginTouch(at point: CGPoint) { pan.begin(at: point) }
    func moveTouch(dx: CGFloat, dy: CGFloat) { pan.move(to: CGPoint(x: pan.start.x + dx, y: pan.start.y + dy)) }
    func endTouch() { pan.finish() }
}

/// The recogniser of the line: it begins only on a sideways drag (`dragIntent` gives `.drag`); a vertical
/// move makes it fail, so the list scrolls; a touch that ends with less than the slop is a tap.
final class MarqueePan: UIGestureRecognizer {
    private weak var line: MarqueeView?
    private(set) var start: CGPoint = .zero
    private var intent: DragIntent = .pending
    private var active = false
    /// What the recogniser decided for the last touch (`.began`, `.ended` or `.failed`). UIKit resets
    /// `state` to `.possible` at once outside a touch sequence, so the unit tests read this one.
    private(set) var decided: UIGestureRecognizer.State = .possible

    init(view: MarqueeView) {
        line = view
        super.init(target: nil, action: nil)
        cancelsTouchesInView = true
        delaysTouchesEnded = false
    }

    func begin(at point: CGPoint) {
        start = point
        intent = .pending
        active = true
        decided = .possible
        line?.touchBegan()
    }

    func move(to point: CGPoint) {
        guard active else { return }
        let dx = Double(point.x - start.x), dy = Double(point.y - start.y)
        if intent == .pending { intent = dragIntent(dx: dx, dy: dy) }
        switch intent {
        case .drag:
            decided = .began
            state = state == .possible ? .began : .changed
            line?.touchDragged(dx: dx)
        case .scroll:
            active = false
            line?.touchCancelled()
            decided = .failed
            state = .failed
        case .pending:
            break
        }
    }

    func finish() {
        guard active else { return }
        active = false
        let tap = intent == .pending
        line?.touchEnded(tap: tap)
        decided = intent == .drag ? .ended : .failed
        state = decided
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard touches.count == 1, let t = touches.first, let v = view else { state = .failed; return }
        begin(at: t.location(in: v))
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = touches.first, let v = view else { return }
        move(to: t.location(in: v))
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { finish() }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        if active { active = false; line?.touchCancelled() }
        state = state == .possible ? .failed : .cancelled
    }

    override func reset() {
        super.reset()
        active = false
        intent = .pending
    }
}
