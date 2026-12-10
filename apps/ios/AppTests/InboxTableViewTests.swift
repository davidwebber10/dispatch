import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The table of an Inbox item draws only its visible box (review G6).
@MainActor
final class InboxTableViewTests: XCTestCase {
    private func wide() -> TableData {
        let csv = (0..<200).map { "column \($0)" }.joined(separator: ",") + "\n"
            + (0..<60).map { r in (0..<200).map { "r\(r) " + String(repeating: "w", count: 50) + "\($0)" }.joined(separator: ",") }.joined(separator: "\n")
        return InboxItem.table(csv: csv)!
    }

    func testTheCanvasIsTheVisibleBoxNotTheTable() {
        let l = InboxTableLayout.make(wide())
        XCTAssertEqual(l.columns.count, 51)
        XCTAssertTrue(l.columns.allSatisfy { $0 <= Theme.Metric.tableColumnMax })
        XCTAssertGreaterThan(l.contentWidth, 10_000)
        let v = InboxTableScroll(frame: CGRect(x: 0, y: 0, width: 350, height: 300))
        v.show(l)
        v.layoutIfNeeded()
        XCTAssertEqual(v.contentSize.width, l.contentWidth)
        XCTAssertEqual(v.canvasFrame.size, CGSize(width: 350, height: 300), "the canvas has the size of the table")
        v.contentOffset = CGPoint(x: 5_000, y: 200)
        v.layoutIfNeeded()
        XCTAssertEqual(v.canvasFrame, CGRect(x: 5_000, y: 200, width: 350, height: 300))
    }

    func testOnlyTheColumnsInTheBoxAreDrawn() {
        let l = InboxTableLayout.make(wide())
        let cols = l.columns(in: 5_000, 5_350)
        XCTAssertLessThanOrEqual(cols.count, 3)
        XCTAssertTrue(cols.contains { l.columnX[$0] <= 5_000 && l.columnX[$0] + l.columns[$0] > 5_000 })
        XCTAssertEqual(l.columns(in: 0, 1).lowerBound, 0)
    }

    func testEachRowIsOneAccessibilityElement() {
        let l = InboxTableLayout.make(InboxItem.table(csv: "a,b\n1,2\n3,4")!)
        let v = InboxTableScroll(frame: CGRect(x: 0, y: 0, width: 350, height: 300))
        v.show(l)
        let e = v.accessibilityElements as? [UIAccessibilityElement]
        XCTAssertEqual(e?.map(\.accessibilityLabel), ["a, b", "1, 2", "3, 4"])
    }
}
