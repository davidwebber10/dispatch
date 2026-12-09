import XCTest

final class FoldRowUITests: XCTestCase {
    /// Screen 14: the fold of a done turn. The row is one VoiceOver element (a button), so the figure is in
    /// its label, not in static texts of their own.
    @MainActor
    func testTheDoneFoldOfScreen14() {
        let app = XCUIApplication.launch(scene: "fold-done")
        let row = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.label.contains("7 steps · 2 read · 2 edited"), row.label)
        XCTAssertTrue(row.label.contains("1 failed"), row.label)
        XCTAssertTrue(row.label.contains("+16"), row.label)
        XCTAssertTrue(row.label.contains("\u{2212}4"), row.label)
        XCTAssertEqual(row.value as? String, "collapsed")
    }

    /// Screen 12: the fold of a turn that runs.
    @MainActor
    func testTheRunningFoldOfScreen12() {
        let app = XCUIApplication.launch(scene: "fold-running")
        let row = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.label.hasPrefix("Working: Running pnpm vitest run"), row.label)
        XCTAssertTrue(row.label.contains("6 steps"), row.label)
    }

    /// A tap opens the fold and a second tap closes it; the row stays where it was.
    @MainActor
    func testATapOpensAndClosesTheFoldInPlace() {
        let app = XCUIApplication.launch(scene: "fold-done")
        let row = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let y = row.frame.minY
        row.tap()
        XCTAssertTrue(waitFor { (row.value as? String) == "expanded" })
        XCTAssertEqual(row.frame.minY, y, accuracy: 1)
        row.tap()
        XCTAssertTrue(waitFor { (row.value as? String) == "collapsed" })
        XCTAssertEqual(row.frame.minY, y, accuracy: 1)
    }

    /// A sideways drag on the line moves the line and does not open the fold.
    @MainActor
    func testASidewaysDragDoesNotOpenTheFold() {
        let app = XCUIApplication.launch(scene: "fold-running")
        let row = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.3))
        let end = start.withOffset(CGVector(dx: -150, dy: 0))
        start.press(forDuration: 0.05, thenDragTo: end)
        XCTAssertEqual(row.value as? String, "collapsed")
    }

    private func waitFor(_ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(3)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
