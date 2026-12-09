import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

@MainActor
final class StepRowTests: XCTestCase {
    func testTheRailSegments() {
        XCTAssertEqual(RailLayer.segments(for: .none, height: 38).count, 0)
        XCTAssertEqual(RailLayer.segments(for: .both, height: 38).count, 2)
        // The icon box is 24 high and centred: 7 ... 31. The line meets the box with no gap (review D11c: the mockup's
        // `.strip::before` is one line behind the icon boxes).
        XCTAssertEqual(RailLayer.segments(for: .below, height: 38), [CGRect(x: 28.5, y: 31, width: 1.5, height: 7)])
        XCTAssertEqual(RailLayer.segments(for: .above, height: 38), [CGRect(x: 28.5, y: 0, width: 1.5, height: 7)])
        XCTAssertEqual(RailLayer.segments(for: .both, height: 38), [CGRect(x: 28.5, y: 0, width: 1.5, height: 7), CGRect(x: 28.5, y: 31, width: 1.5, height: 7)])
    }

    private func call(_ i: Int, _ name: String, _ input: String, result: String? = nil, error: Bool = false) -> ToolCall {
        ToolCall(id: "chat:t\(i)", i: i, name: name, input: input, result: result.map { ToolResult(text: $0, isError: error, i: i + 1) }, project: nil)
    }

    /// Each step is its own row of 38 pt (a fold of 200 steps reuses cells).
    func testAStepRowIs38High() {
        let c = call(1, "Read", #"{"file_path":"/a/b/SearchSelect.tsx"}"#, result: "x\ny")
        let l = RowSizer.layout(for: .step(c, foldID: "fold:chat:t1", rail: .below), width: 402)
        XCTAssertEqual(l.height, 38)
        guard case .step(let s) = l.body else { return XCTFail("not a step row") }
        XCTAssertEqual(s.view.title, "Read SearchSelect.tsx")
        XCTAssertEqual(s.rail, .below)
    }

    /// The cell draws the title, the summary and the chips, and VoiceOver reads one button.
    func testTheCellOfAFailedRun() {
        let c = call(5, "Bash", #"{"command":"pnpm vitest run","description":"Run the menu tests"}"#, result: "Exit code 1\nFAIL x", error: true)
        let l = RowSizer.layout(for: .step(c, foldID: "f", rail: .both), width: 402)
        let cell = StepRowCell(frame: CGRect(x: 0, y: 0, width: 402, height: 38))
        cell.configure(l, actions: nil)
        cell.show(StepRowState(open: false, runningText: nil))
        cell.layoutIfNeeded()
        XCTAssertEqual(cell.titleText, "Run the menu tests")
        XCTAssertEqual(cell.chipTexts, ["exit 1"])
        XCTAssertEqual(cell.chipColors.first, Theme.Color.amber)
        XCTAssertEqual(cell.element.accessibilityIdentifier, "step-row")
        XCTAssertTrue(cell.element.accessibilityLabel?.hasPrefix("Run the menu tests") ?? false)
        XCTAssertTrue(cell.element.accessibilityLabel?.contains("exit 1") ?? false)
        XCTAssertEqual(cell.element.accessibilityValue, "collapsed")
        XCTAssertEqual(cell.railFrames.count, 2)
        cell.show(StepRowState(open: true, runningText: nil))
        XCTAssertEqual(cell.element.accessibilityValue, "expanded")
        XCTAssertEqual(cell.contentView.backgroundColor, Theme.Color.openRow)
    }

    /// A call that runs shows the time that the app saw, else "running".
    func testARunningStepShowsItsTime() {
        let c = call(5, "Bash", #"{"command":"pnpm test"}"#)
        let l = RowSizer.layout(for: .step(c, foldID: "f", rail: .above), width: 402)
        let cell = StepRowCell(frame: CGRect(x: 0, y: 0, width: 402, height: 38))
        cell.configure(l, actions: nil)
        cell.show(StepRowState(open: false, runningText: "running"))
        XCTAssertEqual(cell.chipTexts, ["running"])
        cell.show(StepRowState(open: false, runningText: fmtSecs(4)))
        XCTAssertEqual(cell.chipTexts, ["4s"])
    }
}
