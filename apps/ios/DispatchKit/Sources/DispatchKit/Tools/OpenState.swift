import Foundation

// The open state of folds and steps: a port of the open rules of `ActivityFold`
// (packages/web/src/components/tabs/chat/timeline/activityFold.tsx) and of lib/toolCallsMode.ts.

/// Settings → Tool calls: Hidden (each fold starts closed) or Shown (each fold starts open, each shelf closed).
public enum ToolCallsMode: String, Sendable { case hidden, shown }

public struct OpenState: Sendable, Equatable {
    public private(set) var mode: ToolCallsMode
    /// What the owner did to a fold in this epoch (the web `manual`): true opened, false closed.
    private var folds: [String: Bool] = [:]
    /// The steps that are open now, by the id of the call.
    private var steps: Set<String> = []
    /// The steps that the owner opened in this epoch: their fold stays open for good (the web `memberOpen`
    /// sets the fold's own open state, so closing the step again does not close the fold).
    private var everOpened: Set<String> = []
    /// The folds that the reader closed while they held the search focus (the web `dismissed`).
    private var dismissed: Set<String> = []
    /// The search focus that `dismissed` belongs to: a new focus opens a dismissed fold again.
    private var focus: Int?
    /// The long report and notice cards that the owner opened, by the `i` of their row (the web `CardOpenContext`).
    /// A new mode does not close them: they are not tool calls.
    private var reports: Set<Int> = []

    public init(mode: ToolCallsMode = .hidden) { self.mode = mode }

    /// A new epoch: what the owner opened or closed before does not apply. The same mode again does nothing.
    public mutating func setMode(_ mode: ToolCallsMode) {
        guard mode != self.mode else { return }
        self.mode = mode
        folds = [:]; steps = []; everOpened = []
    }

    /// The search focus moved (the `i` of a row, or nil): a fold that the reader closed opens again for a new jump.
    public mutating func setFocus(_ focus: Int?) {
        guard focus != self.focus else { return }
        self.focus = focus
        dismissed = []
    }

    /// A tap on the fold row. `focus` is the search focus that the row was drawn with.
    public mutating func toggleFold(_ fold: Fold, focus: Int? = nil) {
        let open = isFoldOpen(fold, focus: focus)
        if Self.holds(fold, focus: focus) {
            if open { dismissed.insert(fold.id) } else { dismissed.remove(fold.id) }
        }
        folds[fold.id] = !open
    }

    public mutating func toggleStep(_ callID: String) {
        if steps.remove(callID) == nil { steps.insert(callID); everOpened.insert(callID) }
    }

    public func isFoldOpen(_ fold: Fold, focus: Int?) -> Bool {
        if Self.holds(fold, focus: focus) { return !dismissed.contains(fold.id) }
        if let manual = folds[fold.id] { return manual }
        if mode == .shown { return true }
        return fold.calls.contains { everOpened.contains($0.id) }
    }

    public func isStepOpen(_ callID: String) -> Bool { steps.contains(callID) }

    /// A tap on the head of a long report card.
    public mutating func toggleReport(_ i: Int) {
        if reports.remove(i) == nil { reports.insert(i) }
    }

    public func isReportOpen(_ i: Int) -> Bool { reports.contains(i) }

    /// The fold holds the search focus: `focus` is the `i` of one of its calls or of a call's result row
    /// (endless/timeline.tsx `foldOpen`).
    static func holds(_ fold: Fold, focus: Int?) -> Bool {
        guard let focus else { return false }
        return fold.calls.contains { $0.i == focus || $0.result?.i == focus } || fold.loose.contains { $0.i == focus }
    }
}
