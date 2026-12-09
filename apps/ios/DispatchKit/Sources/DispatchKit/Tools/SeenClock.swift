import Foundation

// A port of `useSeenClock` and `foldClock` of packages/web/src/components/tabs/chat/timeline/activityFold.tsx.
// No provider gives a time per call, so a fold's time is what the app SAW: it starts only when the app
// saw the fold's FIRST call start (1 step, running), and it ends at the first look that saw it settled.
// A fold seen first in the middle of its work, or from history, has no time at all, never a guess.

public struct SeenClock: Sendable {
    /// When the app saw the first call of a running fold start (the web `foldClock.start`).
    private var start: [String: Date] = [:]
    /// The running folds that the app has seen (the web `foldClock.seen`).
    private var seen: Set<String> = []
    /// The time of a fold that settled (the web `settled` ref of the fold).
    private var settled: [String: Int] = [:]
    /// The folds that ran at their last look.
    private var running: Set<String> = []

    public init() {}

    /// Call on each look at a fold: `running` is `foldIsRunning` (a call has no result, or it is the tail
    /// fold of a turn that runs).
    public mutating func observe(foldID: String, steps: Int, running isRunning: Bool, now: Date) {
        if isRunning {
            settled[foldID] = nil
            running.insert(foldID)
            if seen.insert(foldID).inserted, steps == 1 { start[foldID] = now }
        } else {
            running.remove(foldID)
            if let s = start[foldID] { settled[foldID] = Self.round(now.timeIntervalSince(s)) }
            start[foldID] = nil
            seen.remove(foldID)
        }
    }

    /// The seconds to show, or nil when the app did not see the fold from its start.
    public func seconds(foldID: String, now: Date) -> Int? {
        if running.contains(foldID) { return start[foldID].map { Self.round(now.timeIntervalSince($0)) } }
        return settled[foldID]
    }

    /// The fold left the screen for good (the web unmount): a later look at it shows no time.
    public mutating func forget(foldID: String) {
        start[foldID] = nil; seen.remove(foldID); settled[foldID] = nil; running.remove(foldID)
    }

    /// `Math.max(0, Math.round(seconds))`: JS rounds a half up (toward +∞).
    private static func round(_ seconds: TimeInterval) -> Int { max(0, Int((seconds + 0.5).rounded(.down))) }
}
