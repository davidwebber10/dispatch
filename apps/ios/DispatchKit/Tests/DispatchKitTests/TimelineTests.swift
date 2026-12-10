import Foundation
import Testing
@testable import DispatchKit

// The fold rules of renderTimeline.tsx (what folds, what never folds) and the plan's day and live nodes.

fileprivate func m(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil) -> ChatRow { ToolTestKit.row(i, kind, text, ref: ref) }

fileprivate let utc: Calendar = {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: "UTC")!
    return c
}()
/// 2026-12-09 12:00 UTC, a Wednesday.
fileprivate let now = Date(timeIntervalSince1970: 1_796_817_600)
fileprivate let day: Int64 = 86_400_000

fileprivate func nodes(_ rows: [ChatRow], live: String = "", thinking: String = "", at: [Int: Int64]? = nil) -> [TimelineNode] {
    let times = at ?? Dictionary(uniqueKeysWithValues: rows.map { ($0.i, Int64(now.timeIntervalSince1970 * 1000)) })
    return Timeline.build(ConvItems.build(rows), liveText: live, liveThinking: thinking, calendar: utc, now: now, createdAt: { times[$0] })
}
fileprivate func folds(_ n: [TimelineNode]) -> [Fold] { n.compactMap { if case .fold(let f) = $0 { f } else { nil } } }

@Suite struct TimelineTests {
    @Test func aRunOfCallsBetweenTwoTextsIsOneFold() {
        let rows = [m(1, .user, "go"), m(2, .tool, "Read {}"), m(3, .tool, "Grep {}"), m(4, .tool, "Bash {}"),
                    m(5, .echo, "a"), m(6, .echo, "b"), m(7, .echo, "c"), m(8, .unii, "done")]
        let n = nodes(rows)
        #expect(n.count == 4)
        #expect(n.map(\.id) == ["day:1", "e1", "fold:chat:t2", "e8"])
        guard case .fold(let f) = n[2] else { Issue.record("not a fold"); return }
        #expect(f.calls.map(\.i) == [2, 3, 4]);  #expect(!f.isTail);  #expect(f.id == "fold:chat:t2")
        #expect(f.calls.map { $0.result?.text } == ["a", "b", "c"])
    }
    /// Review D11f: a result whose call is not in the rows stays in the run (the web client's machinery strip): the
    /// fold is not cut. It does not count in the fold's figures; an open fold shows it between its steps, in order.
    @Test func aLoneResultDoesNotCutAFold() {
        let rows = [m(1, .user, "go"), m(2, .tool, "Read {}", ref: "a"), m(3, .echo, "a", ref: "a"),
                    m(4, .echo, "orphan", ref: "gone"), m(5, .tool, "Grep {}", ref: "b"), m(6, .echo, "b", ref: "b"), m(7, .unii, "done")]
        let n = nodes(rows)
        #expect(n.map(\.id) == ["day:1", "e1", "fold:chat:t2", "e7"])
        let f = folds(n)
        #expect(f.count == 1)
        #expect(f.first?.calls.map(\.i) == [2, 5])
        #expect(f.first?.loose.map(\.i) == [4])
        #expect(foldStats(f.first?.calls ?? []).steps == 2)
        // Open: the steps and the lone result in the order of the rows; closed: the fold row only.
        var o = OpenState();  o.toggleFold(f[0])
        #expect(rowNodes(n, open: o, focus: nil).map(\.id) == ["day:1", "e1", "fold:chat:t2", "step:chat:t2", "e4", "step:chat:t5", "e7"])
        #expect(rowNodes(n, open: OpenState(), focus: nil).map(\.id) == ["day:1", "e1", "fold:chat:t2", "e7"])
        // A lone result with no run before it is a row of its own, as before.
        #expect(nodes([m(1, .echo, "orphan", ref: "gone"), m(2, .unii, "done")]).map(\.id) == ["day:1", "e1", "e2"])
    }

    @Test func aCardClosesTheRun() {
        let n = nodes([m(2, .tool, "Read {}"), m(3, .work, "[T] report: x"), m(4, .tool, "Read {}")])
        #expect(folds(n).map { $0.calls.count } == [1, 1])
        #expect(n.map(\.id) == ["day:2", "fold:chat:t2", "e3", "fold:chat:t4"])
    }
    @Test func chatsOwnCardsNeverFold() {
        // A recalled line, a Started card and a note close the strip; a failed call stays in it.
        let n = nodes([m(1, .tool, "Read {}"), m(2, .tool, "mcp__memory__zoom {}"), m(3, .tool, "Read {}"), m(4, .note, "x"),
                       m(5, .tool, "Bash {}"), m(6, .echo, "boom", ref: nil), m(7, .tool, #"mcp__memory__spawn_agent {"name":"a"}"#)])
        #expect(n.map(\.id) == ["day:1", "fold:chat:t1", "e2", "fold:chat:t3", "e4", "fold:chat:t5", "e7"])
    }
    @Test func foldsTheStripNeverTheProse() {
        // activityFold.test.tsx: [say before, Read, ok, Bash, failed, say after]: one fold of 2 calls between the two texts.
        let n = nodes([m(0, .unii, "before"), m(1, .tool, #"Read {"file_path":"/x.ts"}"#), m(2, .echo, "ok"),
                       m(3, .tool, #"Bash {"command":"tsc","description":"Typecheck"}"#), m(4, .echo, "boom"), m(5, .unii, "after")])
        #expect(n.map(\.id) == ["day:0", "e0", "fold:chat:t1", "e5"])
        #expect(folds(n).first?.calls.count == 2)
    }
    @Test func aBlankReplyDoesNotSplitAStrip() {
        let n = nodes([m(1, .tool, "Read {}"), m(2, .echo, "a"), m(3, .unii, "  \n "), m(4, .tool, "Read {}")])
        #expect(n.map(\.id) == ["day:1", "fold:chat:t1"])
        #expect(folds(n).first?.calls.map(\.i) == [1, 4])
    }
    @Test func aLoneResultIsItsOwnItem() {
        let n = nodes([m(0, .echo, "stray output", ref: "gone"), m(1, .tool, "Read {}")])
        #expect(n.map(\.id) == ["day:0", "e0", "fold:chat:t1"])
    }
    @Test func theTailFoldIsTheLastNode() {
        let n = nodes([m(1, .user, "go"), m(2, .tool, "Read {}")])
        #expect(folds(n).first?.isTail == true)
        // The live text draws after the timeline: the fold that ends the rows is still the tail (web: flushGroup(true)).
        let live = nodes([m(1, .user, "go"), m(2, .tool, "Read {}")], live: "Hel")
        #expect(folds(live).first?.isTail == true)
        #expect(folds(nodes([m(2, .tool, "Read {}"), m(3, .unii, "ok")])).first?.isTail == false)
    }
    @Test func theLiveNodeIsLast() {
        #expect(nodes([m(1, .user, "go")], live: "Hel").last == .live(text: "Hel", thinking: ""))
        #expect(nodes([m(1, .user, "go")], thinking: "hmm").last == .live(text: "", thinking: "hmm"))
        #expect(nodes([m(1, .user, "go")]).last?.id == "e1")
        #expect(nodes([], live: "x").map(\.id) == ["live"])
    }
    @Test func aDayLabelComesBeforeTheFirstItemOfEachDay() {
        let base = Int64(now.timeIntervalSince1970 * 1000)
        let rows = [m(1, .user, "a"), m(2, .unii, "b"), m(3, .user, "c"), m(4, .tool, "Read {}"), m(5, .user, "d")]
        let at: [Int: Int64] = [1: base - 3 * day, 2: base - 3 * day + 1000, 3: base - day, 4: base - day + 5, 5: base]
        let n = nodes(rows, at: at)
        #expect(n.map(\.id) == ["day:1", "e1", "e2", "day:3", "e3", "fold:chat:t4", "day:5", "e5"])
        #expect(n.compactMap { if case .day(let label, _) = $0 { label } else { nil } } == ["Sun 6 Dec", "YESTERDAY", "TODAY"])
        // A row with no time gets no label.
        #expect(nodes([m(1, .user, "a")], at: [:]).map(\.id) == ["e1"])
    }
}
