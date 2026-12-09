import Foundation

// A port of packages/web/src/components/common/Marquee.tsx: one line of text that fits, or, when it is
// too long, fades at its cut edge and every few seconds slides slowly to its end and back. No ellipsis.
// A finger holds the text and drags it sideways; 1 s after the finger lifts, it goes on from there in
// the direction it had. A vertical move stays the page's scroll; a tap with no drag reaches the row.
// Reduce Motion: the fade stays, the text never moves by itself, and the drag still works.
//
// The machine has no clock: the view waits `waitMs`, calls `moveStarted()`, slides to `target` in `ms`
// (linear), and calls `arrived()`; then it asks `next()` again.

public enum MarqueeTiming {
    public static let fade = 22.0, slop = 8.0, pointsPerSecond = 30.0
    public static let delayMs = 3000, pauseMs = 2000, resumeMs = 1000, fadeMs = 400
}

public enum DragIntent: Sendable { case pending, drag, scroll }

/// Too little movement to tell (a tap when the finger lifts), a sideways drag, or a page scroll.
public func dragIntent(dx: Double, dy: Double, slop: Double = MarqueeTiming.slop) -> DragIntent {
    let ax = abs(dx), ay = abs(dy)
    if ax < slop && ay < slop { return .pending }
    return ax > ay ? .drag : .scroll
}

/// The offset kept inside its range: 0 (the start shows) to -hidden (the end shows). -0 and NaN give 0.
public func clampOffset(_ x: Double, hidden: Double) -> Double {
    if x.isNaN { return 0 }
    let v = min(0, max(-hidden, x))
    return v == 0 ? 0 : v
}

public enum MarqueePhase: Sendable, Equatable { case rest, out, end, back }
public enum MarqueeDirection: Sendable { case out, back }

/// Where a released text goes on from `offset`, in the direction it had: the phase and how long the
/// slide takes. Less than 1 point from its target, it goes straight to the pause (0 ms).
public func resumeFrom(offset: Double, direction: MarqueeDirection, hidden: Double,
                       pointsPerSecond: Double = MarqueeTiming.pointsPerSecond) -> (phase: MarqueePhase, ms: Int) {
    let left = direction == .out ? hidden + offset : -offset
    if left < 1 { return (direction == .out ? .end : .rest, 0) }
    return (direction == .out ? .out : .back, jsRound(left / pointsPerSecond * 1000))
}

/// `Math.round` for the values here: a half goes up.
private func jsRound(_ x: Double) -> Int { Int((x + 0.5).rounded(.down)) }

/// The edges that fade (each `MarqueeTiming.fade` wide, animated over `fadeMs`).
public struct MarqueeEdges: Sendable, Equatable {
    public var left: Bool
    public var right: Bool
    public init(left: Bool, right: Bool) { self.left = left; self.right = right }
}

public struct MarqueeMachine: Sendable {
    public private(set) var phase: MarqueePhase = .rest
    /// Where the text is: 0 at rest, -hidden at the end, the finger's place while held. During a slide it
    /// is the place where the slide started (the view animates).
    public private(set) var offset: Double = 0
    /// A finger is down on the text.
    public private(set) var held = false

    private let reduceMotion: Bool
    private var hidden: Double = 0
    /// The slide that `next()` gave and that has not started yet.
    private var pending: MarqueePhase?
    /// The direction of the text when the finger came down.
    private var direction: MarqueeDirection = .out
    /// Released, and the next slide has not started: the edges stay those of the held text.
    private var afterHold = false
    /// Where a released text goes on (`resumeFrom`), for the next `next()`.
    private var resume: (phase: MarqueePhase, ms: Int)?
    /// The finger dragged the text: the tap that follows must not reach the row.
    private var dragged = false

    public init(reduceMotion: Bool) { self.reduceMotion = reduceMotion }

    private var fullMs: Int { jsRound(hidden / MarqueeTiming.pointsPerSecond * 1000) }

    public var edges: MarqueeEdges {
        guard hidden > 0 else { return MarqueeEdges(left: false, right: false) }
        if held || afterHold { return MarqueeEdges(left: offset < 0, right: offset > -hidden) }
        switch phase {
        case .rest: return MarqueeEdges(left: false, right: true)
        case .end: return MarqueeEdges(left: true, right: false)
        case .out, .back: return MarqueeEdges(left: true, right: true)
        }
    }

    /// A new text (or a new width): it snaps to the start with no slide and waits the full delay again.
    /// `hidden` is the width of the text past the box, in points.
    public mutating func setText(hidden: Double) {
        self.hidden = max(0, hidden.isNaN ? 0 : hidden)
        phase = .rest; offset = 0; held = false; pending = nil; afterHold = false; resume = nil; direction = .out
    }

    /// The next slide: wait `waitMs`, then slide to `target` in `ms`. nil when the text fits, while a finger
    /// holds it, or with Reduce Motion.
    public mutating func next() -> (target: Double, ms: Int, waitMs: Int)? {
        guard hidden > 0, !held, !reduceMotion else { return nil }
        if pending != nil { moveStarted() }
        // A slide that the view did not report: it reached its target. (A released text goes on from its place.)
        if resume == nil && (phase == .out || phase == .back) { arrived() }
        if let r = resume {
            resume = nil
            switch r.phase {
            case .out: pending = .out; return (-hidden, r.ms, MarqueeTiming.resumeMs)
            case .back: pending = .back; return (0, r.ms, MarqueeTiming.resumeMs)
            case .end:
                // At the end: the pause, then back.
                afterHold = false; phase = .end; offset = -hidden; pending = .back
                return (0, fullMs, MarqueeTiming.resumeMs + MarqueeTiming.pauseMs)
            case .rest:
                afterHold = false; phase = .rest; offset = 0; pending = .out
                return (-hidden, fullMs, MarqueeTiming.resumeMs + MarqueeTiming.delayMs)
            }
        }
        if phase == .end { pending = .back; return (0, fullMs, MarqueeTiming.pauseMs) }
        pending = .out
        return (-hidden, fullMs, MarqueeTiming.delayMs)
    }

    /// The wait of `next()` ended and the slide starts.
    public mutating func moveStarted() {
        guard let p = pending else { return }
        pending = nil; afterHold = false; phase = p
    }

    /// The slide reached its target.
    public mutating func arrived() {
        switch phase {
        case .out: phase = .end; offset = -hidden
        case .back: phase = .rest; offset = 0
        default: break
        }
    }

    /// A finger comes down: the text stops where it is. Give `x`, the place where the slide is now, when it
    /// is mid-slide; without it the machine uses its own offset.
    public mutating func hold(at x: Double? = nil) {
        dragged = false
        guard hidden > 0 else { return }
        // Held again before it went on: it keeps the direction of the first hold.
        if !(afterHold || resume != nil) {
            direction = phase == .back || phase == .end ? .back : .out
        }
        if let x { offset = clampOffset(x, hidden: hidden) }
        held = true; pending = nil; resume = nil; afterHold = false
    }

    /// The finger moved sideways past the slop (`dragIntent` is `.drag`): `x` is the place it puts the text
    /// (the offset at the hold plus the finger's dx).
    public mutating func drag(to x: Double) {
        guard held else { return }
        offset = clampOffset(x, hidden: hidden)
        dragged = true
    }

    /// The finger lifted (or the system took the touch). Gives the wait before the text goes on: 1000.
    @discardableResult
    public mutating func release() -> Int {
        guard held else { return 0 }
        held = false; afterHold = true
        resume = resumeFrom(offset: offset, direction: direction, hidden: hidden)
        return MarqueeTiming.resumeMs
    }

    /// Whether a tap on the text may reach the row around it: false once after a drag.
    public mutating func tapAllowed() -> Bool {
        defer { dragged = false }
        return !dragged
    }
}
