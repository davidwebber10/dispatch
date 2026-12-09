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

    private func running(meta: String) -> FoldRowState {
        FoldRowState(running: true, line: "Running pnpm vitest run src/components/common/SearchSelect.test.tsx --reporter verbose", meta: meta,
                     badge: nil, failedTurn: false, diff: nil, kinds: [], open: false, label: "x")
    }

    /// Review D2: the meta line of a running fold gets a new time each second ("34s" to "35s"). That must not put the
    /// Marquee line back to its start: after 5 s of new times the line has started to move, and a drag stays.
    func testANewSecondDoesNotResetTheMarqueeLine() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        let host = UIViewController()
        w.rootViewController = host
        w.makeKeyAndVisible()
        defer { w.isHidden = true }
        let cell = FoldRowCell(frame: CGRect(x: 0, y: 100, width: 402, height: 56))
        host.view.addSubview(cell)
        cell.show(running(meta: "30s · 6 steps"))
        cell.layoutIfNeeded()
        let line = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? MarqueeView }.first)
        XCTAssertTrue(line.machine.edges.right, "the line is longer than the row")
        for s in 31...35 {
            try await Task.sleep(for: .seconds(1))
            cell.show(running(meta: "\(s)s · 6 steps"))
            cell.layoutIfNeeded()
        }
        XCTAssertEqual(line.machine.phase, .out, "after 5 s the line slides (the delay is 3 s)")

        // A drag holds the line; the next second does not move it back.
        line.beginTouch(at: .zero)
        line.moveTouch(dx: -60, dy: 0)
        let held = line.machine.offset
        XCTAssertLessThan(held, -50)
        cell.show(running(meta: "36s · 6 steps"))
        cell.layoutIfNeeded()
        XCTAssertEqual(line.machine.offset, held, "one second later the line is where the finger put it")
        XCTAssertTrue(line.machine.held)
        line.endTouch()
    }

    /// The same font or text again does not restart the line.
    func testTheSameFontAgainKeepsTheLine() {
        let v = view(long)
        v.beginTouch(at: .zero)
        v.moveTouch(dx: -90, dy: 0)
        v.font = Theme.Font.foldLine()
        v.text = long
        v.layoutIfNeeded()
        XCTAssertEqual(v.machine.offset, -90)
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
