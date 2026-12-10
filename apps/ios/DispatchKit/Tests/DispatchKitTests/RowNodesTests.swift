import Foundation
import Testing
@testable import DispatchKit

// The rows of the transcript: a closed fold is one row; an open fold is its row, one step row for each call
// on a rail, and a shelf under each open step.

fileprivate func fold(calls n: Int) -> Fold { ToolTestKit.fold(calls: n) }

@Suite struct RowNodesTests {
    @Test func theRowsOfAnOpenFold() {
        var o = OpenState();  let f = fold(calls: 3);  o.toggleFold(f);  o.toggleStep(f.calls[0].id)
        #expect(rowNodes([.fold(f)], open: o, focus: nil) == [.fold(f, open: true), .step(f.calls[0], foldID: f.id, rail: .below), .shelf(callID: f.calls[0].id, foldID: f.id, railThrough: true),
            .step(f.calls[1], foldID: f.id, rail: .both), .step(f.calls[2], foldID: f.id, rail: .above)])
        #expect(rowNodes([.fold(fold(calls: 1))], open: OpenState(mode: .shown), focus: nil).last == .step(fold(calls: 1).calls[0], foldID: "fold:chat:t1", rail: .none))
    }

    @Test func aClosedFoldIsOneRow() {
        let f = fold(calls: 3)
        #expect(rowNodes([.fold(f)], open: OpenState(), focus: nil) == [.fold(f, open: false)])
    }

    @Test func theShelfOfTheLastStepHasNoRailThrough() {
        var o = OpenState(mode: .shown);  let f = fold(calls: 2);  o.toggleStep(f.calls[1].id)
        #expect(rowNodes([.fold(f)], open: o, focus: nil).last == .shelf(callID: f.calls[1].id, foldID: f.id, railThrough: false))
    }

    @Test func otherNodesPassThroughAndIdsAreUnique() {
        let f = fold(calls: 2)
        let item = ConvItem.reply(i: 9, text: "done", media: [])
        var o = OpenState();  o.toggleFold(f);  o.toggleStep(f.calls[0].id)
        let rows = rowNodes([.day("TODAY", first: 1), .fold(f), .item(item), .live(text: "Hel", thinking: "")], open: o, focus: nil)
        #expect(rows.first == .day("TODAY", first: 1));  #expect(rows.last == .live);  #expect(rows.contains(.item(item)))
        #expect(rows.map(\.id) == ["day:1", "fold:chat:t1", "step:chat:t1", "shelf:chat:t1", "step:chat:t2", "e9", "live"])
        #expect(Set(rows.map(\.id)).count == rows.count)
    }

    @Test func theSearchFocusOpensItsFold() {
        let f = fold(calls: 2)
        #expect(rowNodes([.fold(f)], open: OpenState(), focus: 2).count == 3)
    }

    @Test func aFoldOf200StepsGives200StepRows() {
        let f = fold(calls: 200)
        let rows = rowNodes([.fold(f)], open: OpenState(mode: .shown), focus: nil)
        #expect(rows.count == 201)
        if case .step(_, _, let rail) = rows[100] { #expect(rail == .both) } else { Issue.record("not a step") }
    }
}
