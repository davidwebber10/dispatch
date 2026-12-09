import Foundation

/// How a page of rows joins the rows that are shown. A row of the daemon never changes, so a row with a
/// known `i` is the same row, and the rows are always in the order of `i`.
public enum Reconcile {
    /// The tail page, plus the rows of `current` with an `i` after its last row (a broadcast that came while the page loaded).
    public static func tail(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow] {
        let last = fetched.last?.i ?? Int.min
        return fetched + current.filter { $0.i > last }
    }

    /// After a reconnect. When the page overlaps the rows that are shown (or follows them with no gap), the result
    /// is the union of the two: the older pages that the owner loaded stay, and a row that the socket gave during
    /// the load stays. With a gap (rows are missing in between), the page replaces the rows.
    public static func refresh(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow] {
        guard let firstFetched = fetched.first, let lastCurrent = current.last else { return fetched.isEmpty ? current : fetched }
        if firstFetched.i > lastCurrent.i + 1 { return fetched }
        var byI: [Int: ChatRow] = [:]
        for r in current { byI[r.i] = r }
        for r in fetched where byI[r.i] == nil { byI[r.i] = r }
        return byI.values.sorted { $0.i < $1.i }
    }

    /// An older page before the rows that are shown, with no row two times.
    public static func older(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow] {
        guard let first = current.first?.i else { return fetched }
        return fetched.filter { $0.i < first } + current
    }
}
