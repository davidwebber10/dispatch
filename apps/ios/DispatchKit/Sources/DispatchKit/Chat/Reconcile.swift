import Foundation

/// How a page of rows joins the rows that are shown. A row of the daemon never changes, so a row with a
/// known `i` is the same row, and the rows are always in the order of `i`. Each result is one run of rows with no
/// gap in `i`: a row of `current` that does not join the page with no gap is left out (scroll-up loads it again).
public enum Reconcile {
    /// The tail page, plus the rows of `current` that follow its last row with no gap (a broadcast that came while
    /// the page loaded).
    public static func tail(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow] {
        guard let last = fetched.last?.i else { return current }
        return fetched + run(after: last, in: current)
    }

    /// After a reconnect: the run of `current` that ends just before the page (the older pages that the owner
    /// loaded), the page, and the rows of `current` that follow the page with no gap (a row that the socket gave
    /// during the load). A run of `current` that does not reach the page goes.
    public static func refresh(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow] {
        guard let first = fetched.first?.i, let last = fetched.last?.i else { return current }
        return run(endingAt: first - 1, in: current) + fetched + run(after: last, in: current)
    }

    /// The rows of `rows` (in the order of `i`) that follow `i` with no gap.
    static func run(after i: Int, in rows: [ChatRow]) -> [ChatRow] {
        var out: [ChatRow] = []
        var next = i + 1
        for r in rows where r.i >= next {
            guard r.i == next else { break }
            out.append(r)
            next += 1
        }
        return out
    }

    /// The rows of `rows` (in the order of `i`) that end at `i` with no gap.
    static func run(endingAt i: Int, in rows: [ChatRow]) -> [ChatRow] {
        var out: [ChatRow] = []
        var next = i
        for r in rows.reversed() where r.i <= next {
            guard r.i == next else { break }
            out.append(r)
            next -= 1
        }
        return out.reversed()
    }

    /// An older page before the rows that are shown, with no row two times.
    public static func older(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow] {
        guard let first = current.first?.i else { return fetched }
        return fetched.filter { $0.i < first } + current
    }
}
