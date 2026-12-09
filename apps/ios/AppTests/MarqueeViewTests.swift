import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

@MainActor
final class MarqueeViewTests: XCTestCase {
    private let long = "Running pnpm vitest run src/components/common/SearchSelect.test.tsx src/components"

    private func view(_ text: String) -> MarqueeView {
        let v = MarqueeView(frame: CGRect(x: 0, y: 0, width: 280, height: 22))
        v.font = Theme.Font.foldLine()
        v.text = text
        v.layoutIfNeeded()
        return v
    }

    func testALongLineFadesAtTheRightAndMovesAfterTheDelay() {
        let v = view(long)
        XCTAssertEqual(v.machine.edges, MarqueeEdges(left: false, right: true))
        XCTAssertEqual(v.machine.phase, .rest)
        XCTAssertEqual(v.maskFadeWidth, 22)
    }

    func testAShortLineHasNoFade() {
        let v = view("Reading a.ts")
        XCTAssertEqual(v.machine.edges, MarqueeEdges(left: false, right: false))
    }

    func testADragMovesTheLineAndAVerticalMoveDoesNotBegin() {
        let v = view(long)
        v.beginTouch(at: .zero)
        v.moveTouch(dx: -120, dy: 4)
        XCTAssertEqual(v.machine.offset, -120)
        XCTAssertTrue(v.machine.held)
        v.endTouch()
        XCTAssertFalse(v.machine.held)

        let w = view(long)
        w.beginTouch(at: .zero)
        w.moveTouch(dx: 3, dy: 40)
        XCTAssertEqual(w.pan.decided, .failed)
        XCTAssertEqual(w.machine.offset, 0)
    }

    func testASmallMoveIsATap() {
        let v = view(long)
        var taps = 0
        v.onTap = { taps += 1 }
        v.beginTouch(at: .zero)
        v.moveTouch(dx: 5, dy: 3)
        v.endTouch()
        XCTAssertEqual(taps, 1)
        XCTAssertEqual(v.machine.offset, 0)
    }

    func testADragSwallowsTheTap() {
        let v = view(long)
        var taps = 0
        v.onTap = { taps += 1 }
        v.beginTouch(at: .zero)
        v.moveTouch(dx: -40, dy: 0)
        v.endTouch()
        XCTAssertEqual(taps, 0)
    }
}
