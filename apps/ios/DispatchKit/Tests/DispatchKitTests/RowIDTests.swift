import Foundation
import Testing
@testable import DispatchKit

// Review D7: the diffable data source of the transcript throws for two rows with one id. Each row id is unique by
// construction: a day row takes the `i` of the first row under it, and each other id comes from a row's own `i`.

fileprivate let utc: Calendar = {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: "UTC")!
    return c
}()
/// 2026-12-09 12:00 UTC.
fileprivate let now = Date(timeIntervalSince1970: 1_796_817_600)
fileprivate let nowMs: Int64 = 1_796_817_600_000
fileprivate let day: Int64 = 86_400_000

fileprivate func ids(_ rows: [ChatRow], open: OpenState = OpenState(mode: .shown)) -> [String] {
    let nodes = Timeline.build(ConvItems.build(rows), liveText: "", liveThinking: "", calendar: utc, now: now,
                               createdAt: { i in rows.first { $0.i == i }?.createdAt })
    return rowNodes(nodes, open: open, focus: nil).map(\.id)
}

@Suite struct RowIDTests {
    /// The Mac's clock went back over midnight: rows of day A, then B, then A again.
    @Test func rowIDsAreUniqueWhenTheClockWentBack() {
        let rows = [ToolTestKit.row(1, .unii, "one", createdAt: nowMs), ToolTestKit.row(2, .unii, "two", createdAt: nowMs - day),
                    ToolTestKit.row(3, .unii, "three", createdAt: nowMs)]
        let ids = ids(rows)
        #expect(Set(ids).count == ids.count, "ids: \(ids)")
    }

    /// Two days with one label (the label has no year): 9 Dec 2015 and 9 Dec 2020 are both a Wednesday.
    @Test func rowIDsAreUniqueForTheSameDateInTwoYears() {
        let a: Int64 = 1_449_662_400_000, b: Int64 = 1_607_515_200_000
        let rows = [ToolTestKit.row(1, .unii, "one", createdAt: a), ToolTestKit.row(2, .unii, "two", createdAt: b)]
        let ids = ids(rows)
        #expect(Set(ids).count == ids.count, "ids: \(ids)")
    }

    /// The odd inputs: two calls with one ref, a result with no call, a ref to a call that never comes, a row that came
    /// two times, all on two days that go back and forth.
    @Test func rowIDsAreUniqueForOddRows() {
        let t = [nowMs, nowMs - day, nowMs, nowMs - day, nowMs]
        var rows: [ChatRow] = []
        func add(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil) {
            rows.append(ToolTestKit.row(i, kind, text, ref: ref, createdAt: t[i % t.count]))
        }
        add(1, .user, "go")
        add(2, .tool, "Read {}", ref: "same");  add(3, .tool, "Read {}", ref: "same")
        add(4, .echo, "a", ref: "same");  add(5, .echo, "b", ref: "same");  add(6, .echo, "c", ref: "same")
        add(7, .echo, "orphan", ref: "gone")
        add(8, .tool, "Bash {}", ref: "never")
        add(9, .unii, "done");  add(9, .unii, "done again")
        add(10, .tool, "Grep {}");  add(11, .echo, "x");  add(12, .echo, "lone")
        for open in [OpenState(), OpenState(mode: .shown)] {
            let ids = ids(rows, open: open)
            #expect(Set(ids).count == ids.count, "ids: \(ids)")
        }
    }

    /// The label of a day row is data; its id is the `i` of the first row under it.
    @Test func aDayRowIsKnownByItsFirstRow() {
        let rows = [ToolTestKit.row(4, .unii, "one", createdAt: nowMs - day), ToolTestKit.row(5, .unii, "two", createdAt: nowMs)]
        let nodes = Timeline.build(ConvItems.build(rows), liveText: "", liveThinking: "", calendar: utc, now: now,
                                   createdAt: { i in rows.first { $0.i == i }?.createdAt })
        #expect(nodes.map(\.id) == ["day:4", "e4", "day:5", "e5"])
        #expect(nodes.first == .day("YESTERDAY", first: 4))
    }
}
