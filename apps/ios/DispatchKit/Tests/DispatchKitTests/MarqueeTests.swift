import Foundation
import Testing
@testable import DispatchKit

// common/Marquee.test.tsx: the gesture helpers (dragIntent, clampOffset, resumeFrom) case by case, and the
// cycle, drag and Reduce Motion cases on the machine (the web tests drive them through the DOM).

@Suite struct MarqueeTests {
    // ---- Marquee drag gesture helpers (2026-12-04) ----

    @Test func tellsATapASidewaysDragAndAPageScrollApartAfter8() {
        #expect(dragIntent(dx: 0, dy: 0) == .pending)
        #expect(dragIntent(dx: 7, dy: -7) == .pending)                       // a tap that wobbles
        #expect(dragIntent(dx: 9, dy: 3) == .drag)
        #expect(dragIntent(dx: -12, dy: 4) == .drag)
        #expect(dragIntent(dx: 3, dy: 9) == .scroll)
        #expect(dragIntent(dx: 10, dy: -10) == .scroll)                      // a diagonal goes to the page
    }

    @Test func keepsTheOffsetBetweenTheStartAndTheEnd() {
        #expect(clampOffset(20, hidden: 90) == 0)
        #expect(clampOffset(-40, hidden: 90) == -40)
        #expect(clampOffset(-200, hidden: 90) == -90)
        let z = clampOffset(-0.0, hidden: 90);  #expect(z == 0 && z.sign == .plus)
        #expect(clampOffset(.nan, hidden: 90) == 0)
    }

    @Test func goesOnFromWhereTheFingerLeftIt() {
        #expect(resumeFrom(offset: -30, direction: .out, hidden: 90, pointsPerSecond: 30) == (.out, 2000))      // 60 left to the end
        #expect(resumeFrom(offset: -30, direction: .back, hidden: 90, pointsPerSecond: 30) == (.back, 1000))    // 30 left to the start
        #expect(resumeFrom(offset: -90, direction: .out, hidden: 90, pointsPerSecond: 30) == (.end, 0))         // at the end: pause, then back
        #expect(resumeFrom(offset: 0, direction: .back, hidden: 90, pointsPerSecond: 30) == (.rest, 0))         // at the start: wait, then out
    }

    @Test func theThreeDragRules() {
        #expect(dragIntent(dx: 5, dy: 3) == .pending);  #expect(dragIntent(dx: 7.9, dy: -7.9) == .pending)
        #expect(dragIntent(dx: -9, dy: 2) == .drag);    #expect(dragIntent(dx: 3, dy: 12) == .scroll)
        #expect(dragIntent(dx: 10, dy: 10) == .scroll)
        #expect(resumeFrom(offset: -100, direction: .out, hidden: 330) == (.out, 7667))
        #expect(resumeFrom(offset: -100, direction: .back, hidden: 330) == (.back, 3333))
        #expect(resumeFrom(offset: -329.5, direction: .out, hidden: 330) == (.end, 0));  #expect(resumeFrom(offset: -0.5, direction: .back, hidden: 330) == (.rest, 0))
    }

    @Test func clamp() { #expect(clampOffset(-400, hidden: 330) == -330);  #expect(clampOffset(12, hidden: 330) == 0);  #expect(clampOffset(-120, hidden: 330) == -120) }

    @Test func theTimingOfTheSpec() {
        #expect(MarqueeTiming.fade == 22);  #expect(MarqueeTiming.slop == 8);  #expect(MarqueeTiming.pointsPerSecond == 30)
        #expect(MarqueeTiming.delayMs == 3000);  #expect(MarqueeTiming.pauseMs == 2000);  #expect(MarqueeTiming.resumeMs == 1000);  #expect(MarqueeTiming.fadeMs == 400)
    }

    // ---- Marquee (2026-11-07) ----

    @Test func theCycle() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 330)
        #expect(m.edges == MarqueeEdges(left: false, right: true))
        let out = m.next()!;  #expect(out.waitMs == 3000);  #expect(out.target == -330);  #expect(out.ms == 11000)
        let back = m.next()!;  #expect(back.waitMs == 2000);  #expect(back.target == 0)
    }

    @Test func aLongNameFadesWaitsScrollsPausesAndComesBack() {
        // 90 hidden: the right edge fades; 3 s; out in 3000 ms with both edges; at the end the left edge; 2 s; back; rest.
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 90)
        #expect(m.edges == MarqueeEdges(left: false, right: true))
        let out = m.next()!;  #expect(out.target == -90 && out.ms == 3000 && out.waitMs == 3000)
        #expect(m.phase == .rest);  #expect(m.edges == MarqueeEdges(left: false, right: true))     // still at rest during the wait
        m.moveStarted();  #expect(m.phase == .out);  #expect(m.edges == MarqueeEdges(left: true, right: true))
        m.arrived();  #expect(m.phase == .end);  #expect(m.offset == -90);  #expect(m.edges == MarqueeEdges(left: true, right: false))
        let back = m.next()!;  #expect(back.target == 0 && back.ms == 3000 && back.waitMs == 2000)
        m.moveStarted();  #expect(m.phase == .back);  #expect(m.edges == MarqueeEdges(left: true, right: true))
        m.arrived();  #expect(m.phase == .rest);  #expect(m.offset == 0);  #expect(m.edges == MarqueeEdges(left: false, right: true))
        let again = m.next()!;  #expect(again.target == -90 && again.waitMs == 3000)               // it waits and repeats
    }

    @Test func aNewTextSnapsBackAndWaitsTheFullDelayAgain() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 90)
        _ = m.next();  m.moveStarted()                                                              // part-way through the scroll out
        m.setText(hidden: 90)
        #expect(m.phase == .rest);  #expect(m.offset == 0);  #expect(m.edges == MarqueeEdges(left: false, right: true))
        let n = m.next()!;  #expect(n.waitMs == 3000);  #expect(n.target == -90)
    }

    @Test func aTextThatFitsDoesNotMove() { var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 0);  let r1 = m.next();  #expect(r1 == nil);  #expect(m.edges == MarqueeEdges(left: false, right: false)) }

    @Test func withReduceMotionALongNameKeepsItsFadeAndNeverMoves() {
        var m = MarqueeMachine(reduceMotion: true);  m.setText(hidden: 90)
        let r2 = m.next();  #expect(r2 == nil);  #expect(m.edges == MarqueeEdges(left: false, right: true))
    }

    @Test func reduceMotionKeepsTheFadeAndTheDrag() {
        var m = MarqueeMachine(reduceMotion: true);  m.setText(hidden: 330);  let r3 = m.next();  #expect(r3 == nil);  #expect(m.edges.right)
        m.hold();  m.drag(to: -200);  #expect(m.offset == -200);  let r4 = m.release();  #expect(r4 == 1000);  let r5 = m.next();  #expect(r5 == nil)
        #expect(m.offset == -200);  #expect(m.edges == MarqueeEdges(left: true, right: true))       // it stays where it was left
    }

    // ---- Marquee touch drag (2026-12-04) ----

    @Test func aFingerHoldsTheTextMidSlideDragsItAndItGoesOnAfterRelease() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 90)
        _ = m.next();  m.moveStarted()                                                              // sliding out
        m.hold(at: -30)                                                                              // where the slide is now
        #expect(m.held);  #expect(m.offset == -30);  let r6 = m.next();  #expect(r6 == nil)                       // still held while the finger is down
        #expect(m.edges == MarqueeEdges(left: true, right: true))
        m.drag(to: -40);  #expect(m.offset == -40)
        m.drag(to: -130);  #expect(m.offset == -90)                                                 // past the end: clamped
        #expect(m.edges == MarqueeEdges(left: true, right: false))
        m.drag(to: -50);  #expect(m.offset == -50)
        let r7 = m.release();  #expect(r7 == 1000);  #expect(!m.held)
        // On out from -50: 40 at 30 a second, not the whole 90 from the start.
        let on = m.next()!;  #expect(on.target == -90);  #expect(on.ms == 1333);  #expect(on.waitMs == 1000)
        #expect(m.edges == MarqueeEdges(left: true, right: true))                                   // held edges during the wait
        m.moveStarted();  m.arrived();  #expect(m.phase == .end)
        let back = m.next()!;  #expect(back.ms == 3000);  #expect(back.waitMs == 2000)            // the next full slide has the full length again
    }

    @Test func aReleaseGoesOnInTheDirectionItHad() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 90)
        _ = m.next();  m.moveStarted();  m.arrived();  _ = m.next();  m.moveStarted()             // sliding back
        m.hold(at: -30);  _ = m.release()
        let on = m.next()!;  #expect(on.target == 0);  #expect(on.ms == 1000);  m.moveStarted();  #expect(m.phase == .back)
        // Held in the pause at the end: the direction is back, so it slides back after the 1 s.
        var e = MarqueeMachine(reduceMotion: false);  e.setText(hidden: 90)
        _ = e.next();  e.moveStarted();  e.arrived();  e.hold();  #expect(e.offset == -90);  _ = e.release()
        let fromEnd = e.next()!;  #expect(fromEnd.target == 0);  #expect(fromEnd.ms == 3000);  #expect(fromEnd.waitMs == 1000)
        // Dragged to the end on the way out: the 1 s, the pause at the end, then back.
        var d = MarqueeMachine(reduceMotion: false);  d.setText(hidden: 90)
        d.hold();  d.drag(to: -95);  _ = d.release()
        let fromOut = d.next()!;  #expect(fromOut.target == 0);  #expect(fromOut.ms == 3000);  #expect(fromOut.waitMs == 3000);  #expect(d.phase == .end)
        #expect(d.edges == MarqueeEdges(left: true, right: false))
        // Held at the start: the delay, then out.
        var r = MarqueeMachine(reduceMotion: false);  r.setText(hidden: 90)
        r.hold();  r.drag(to: 10);  _ = r.release()
        let fromRest = r.next()!;  #expect(fromRest.target == -90);  #expect(fromRest.ms == 3000);  #expect(fromRest.waitMs == 1000)
    }

    @Test func aDragDoesNotClickTheRowATapStillDoes() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 90)
        m.hold();  m.drag(to: -30);  _ = m.release()
        let r8 = m.tapAllowed();  #expect(!r8);  let r9 = m.tapAllowed();  #expect(r9)                                          // it swallows one tap only
        m.hold();  _ = m.release()                                                                  // a tap that wobbles: no drag
        let r10 = m.tapAllowed();  #expect(r10)
    }

    @Test func aVerticalMoveIsThePageScrollAndTheTextGoesOnOutFromTheStart() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 90)
        m.hold();  #expect(m.offset == 0);  _ = m.release()                                         // the view sends no drag for a scroll
        let on = m.next()!;  #expect(on.target == -90);  #expect(on.waitMs == 1000)
    }

    @Test func aTextThatFitsCannotBeHeld() {
        var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 0)
        m.hold();  #expect(!m.held);  m.drag(to: -20);  #expect(m.offset == 0)
    }
}
