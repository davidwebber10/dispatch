import Foundation

// The rows of the transcript list: a closed fold is one row; an open fold is its row, one step row for
// each call on a rail (plan G6: no group row), and a shelf row under each open step.

/// The rail segments that a step row draws: up to the step above, down to the step below, both or none.
public enum RailPart: Sendable { case none, below, both, above }

public enum RowNode: Sendable, Equatable, Identifiable {
    /// A day's label, and the `i` of the first row under it (the id).
    case day(String, first: Int)
    case item(ConvItem)
    case fold(Fold, open: Bool)
    case step(ToolCall, foldID: String, rail: RailPart)
    /// The open body of a step. `railThrough`: the rail goes on past it to the next step.
    case shelf(callID: String, foldID: String, railThrough: Bool)
    case live
    // MARK: Send
    /// A send with no `user` row yet (Task 26), after the rows and before the live row. Id "pending:<clientId>".
    case send(SendRow)
    /// The line after the last row of a turn that failed, with Retry (Task 26). Id "turn-error".
    case turnError(String)

    /// "day:<i of its first row>", "e<i>", "fold:<call id>", "step:<call id>", "shelf:<call id>", "live".
    public var id: String {
        switch self {
        case .day(_, let first): "day:\(first)"
        case .item(let item): item.id
        case .fold(let f, _): f.id
        case .step(let c, _, _): "step:\(c.id)"
        case .shelf(let id, _, _): "shelf:\(id)"
        case .live: "live"
        // MARK: Send
        case .send(let s): "pending:\(s.clientId)"
        case .turnError: "turn-error"
        }
    }
}

public func rowNodes(_ nodes: [TimelineNode], open: OpenState, focus: Int?) -> [RowNode] {
    var rows: [RowNode] = []
    rows.reserveCapacity(nodes.count)
    for node in nodes {
        switch node {
        case .day(let label, let first): rows.append(.day(label, first: first))
        case .item(.work(var w)) where !w.short:
            // A long report carries its open state, so a tap on it makes a new node (and a new layout for its row).
            w.open = open.isReportOpen(w.i)
            rows.append(.item(.work(w)))
        case .item(let item): rows.append(.item(item))
        case .live: rows.append(.live)
        case .fold(let f):
            let isOpen = open.isFoldOpen(f, focus: focus)
            rows.append(.fold(f, open: isOpen))
            guard isOpen else { continue }
            let last = f.calls.count - 1
            var loose = f.loose[...]
            for (k, c) in f.calls.enumerated() {
                // A lone result shows between the steps, in the order of the rows (D11f).
                while let r = loose.first, (r.i ?? .min) < c.i { rows.append(.item(.loneResult(i: r.i ?? 0, r))); loose = loose.dropFirst() }
                let rail: RailPart = last == 0 ? .none : k == 0 ? .below : k == last ? .above : .both
                rows.append(.step(c, foldID: f.id, rail: rail))
                if open.isStepOpen(c.id) { rows.append(.shelf(callID: c.id, foldID: f.id, railThrough: k != last)) }
            }
            for r in loose { rows.append(.item(.loneResult(i: r.i ?? 0, r))) }
        }
    }
    #if DEBUG
    // Each id comes from one row's `i` (review D7): two rows with one id would make the diffable data source throw.
    assert(Set(rows.map(\.id)).count == rows.count, "two transcript rows have one id")
    #endif
    return rows
}
