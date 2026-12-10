import Foundation
import Testing
@testable import DispatchKit

// The open state of folds and steps: activityFold.test.tsx ("opens on a tap", "a surface can hold a fold
// open", the 4.15.0 nits), timeline.test.tsx (the search focus opens a fold), toolLook.test.tsx ("a manual
// collapse sticks"), and lib/toolCallsMode.test.tsx (Hidden and Shown, the epoch of a switch).

fileprivate func fold(calls n: Int) -> Fold { ToolTestKit.fold(calls: n) }

@Suite struct OpenStateTests {
    @Test func openStateRules() {
        var o = OpenState();  let f = fold(calls: 3)
        #expect(!o.isFoldOpen(f, focus: nil));  o.toggleFold(f);  #expect(o.isFoldOpen(f, focus: nil))
        o.toggleStep(f.calls[1].id);  o.toggleFold(f);  #expect(!o.isFoldOpen(f, focus: nil))                 // the owner closed it: it stays closed
        #expect(OpenState().isFoldOpen(f, focus: f.calls[2].i))                                                 // it holds the search focus
        var p = OpenState();  p.toggleStep(f.calls[0].id);  #expect(p.isFoldOpen(f, focus: nil))               // an open step keeps its fold open
        p.setMode(.shown);  #expect(p.isFoldOpen(f, focus: nil));  #expect(!p.isStepOpen(f.calls[0].id))       // a new epoch: shelves closed
    }

    @Test func theDefaultIsHidden() {
        let o = OpenState()
        #expect(o.mode == .hidden);  #expect(!o.isFoldOpen(fold(calls: 2), focus: nil));  #expect(!o.isStepOpen("chat:t1"))
        #expect(ToolCallsMode(rawValue: "shown") == .shown);  #expect(ToolCallsMode.hidden.rawValue == "hidden")
    }

    @Test func aStepThatTheOwnerOpenedKeepsItsFoldOpenForGood() {
        var o = OpenState();  let f = fold(calls: 2)
        o.toggleFold(f);  o.toggleStep(f.calls[0].id);  o.toggleStep(f.calls[0].id)                          // opened, then closed again
        #expect(o.isFoldOpen(f, focus: nil))
        var p = OpenState()
        p.toggleStep(f.calls[1].id);  p.toggleStep(f.calls[1].id)
        #expect(p.isFoldOpen(f, focus: nil))                                                                    // the web fold took it as its own open
        // A step keeps its state by the id of its call, so it stays open while new calls arrive.
        var q = OpenState();  q.toggleFold(f);  q.toggleStep(f.calls[1].id)
        let grown = Fold(id: f.id, calls: f.calls + [ToolTestKit.call("Bash", [:], i: 3)], isTail: true)
        #expect(q.isFoldOpen(grown, focus: nil));  #expect(q.isStepOpen(f.calls[1].id));  #expect(!q.isStepOpen("chat:t3"))
    }

    @Test func aSurfaceCanHoldAFoldOpenAndATapStillClosesIt() {
        // "a fold the search holds open closes on a tap, and opens again on the next tap"
        var o = OpenState();  let f = fold(calls: 1);  let focus = f.calls[0].i
        #expect(o.isFoldOpen(f, focus: focus))
        o.toggleFold(f, focus: focus);  #expect(!o.isFoldOpen(f, focus: focus))
        o.toggleFold(f, focus: focus);  #expect(o.isFoldOpen(f, focus: focus))
        // A focus on another row does not hold it.
        #expect(!OpenState().isFoldOpen(f, focus: 99))
    }

    @Test func aNewSearchFocusOpensAFoldTheReaderClosed() {
        var o = OpenState();  let f = fold(calls: 1);  let focus = f.calls[0].i
        o.setFocus(focus)
        o.toggleFold(f, focus: focus);  #expect(!o.isFoldOpen(f, focus: focus))
        // The search moves away and comes back: the fold opens for the new jump.
        o.setFocus(nil);  #expect(!o.isFoldOpen(f, focus: nil))
        o.setFocus(focus);  #expect(o.isFoldOpen(f, focus: focus))
    }

    @Test func aSearchFocusOnTheResultOfACallOpensItsFold() {
        // timeline.test.tsx: a focus on the echo row (i 702) opens the fold of its call (i 701).
        let rows = [ToolTestKit.row(700, .unii, "one"), ToolTestKit.row(701, .tool, #"Bash {"command":"ls"}"#), ToolTestKit.row(702, .echo, "out"), ToolTestKit.row(703, .unii, "two")]
        let nodes = Timeline.build(ConvItems.build(rows), liveText: "", liveThinking: "", calendar: Calendar(identifier: .gregorian), now: Date(), createdAt: { _ in nil })
        guard let f = nodes.compactMap({ if case .fold(let f) = $0 { f } else { nil } }).first else { Issue.record("no fold"); return }
        #expect(!OpenState().isFoldOpen(f, focus: nil))
        #expect(OpenState().isFoldOpen(f, focus: 702));  #expect(OpenState().isFoldOpen(f, focus: 701));  #expect(!OpenState().isFoldOpen(f, focus: 700))
    }

    @Test func aManualCloseSticksWhileACallStillRuns() {
        var o = OpenState(mode: .shown);  let f = fold(calls: 2)
        #expect(o.isFoldOpen(f, focus: nil))
        o.toggleFold(f);  #expect(!o.isFoldOpen(f, focus: nil))
        let grown = Fold(id: f.id, calls: f.calls + [ToolTestKit.call("Read", [:], i: 3)], isTail: true)
        #expect(!o.isFoldOpen(grown, focus: nil))
    }

    @Test func shownListsEveryCallAndOpensNoShelf() {
        let o = OpenState(mode: .shown);  let a = fold(calls: 2), b = Fold(id: "fold:chat:t9", calls: [ToolTestKit.call("Bash", [:], i: 9)], isTail: false)
        #expect(o.isFoldOpen(a, focus: nil) && o.isFoldOpen(b, focus: nil))
        #expect(!o.isStepOpen(a.calls[0].id) && !o.isStepOpen(b.calls[0].id))
    }

    @Test func aTapStillOpensOneRowInShownAndASwitchAppliesToEveryRow() {
        var o = OpenState(mode: .shown);  let f = fold(calls: 2)
        o.toggleStep(f.calls[0].id);  #expect(o.isStepOpen(f.calls[0].id))
        o.setMode(.hidden);  #expect(!o.isFoldOpen(f, focus: nil));  #expect(!o.isStepOpen(f.calls[0].id))
        o.setMode(.shown);  #expect(o.isFoldOpen(f, focus: nil));  #expect(!o.isStepOpen(f.calls[0].id))
        // A fold the owner closed in Shown opens again with the next switch to Shown.
        o.toggleFold(f);  #expect(!o.isFoldOpen(f, focus: nil))
        o.setMode(.hidden);  o.setMode(.shown);  #expect(o.isFoldOpen(f, focus: nil))
        // The same mode again is not a new epoch.
        o.toggleFold(f);  o.setMode(.shown);  #expect(!o.isFoldOpen(f, focus: nil))
    }
}
