import XCTest

/// Screen 15: the steps of an open fold on a rail. Each step is one VoiceOver element (a button with the id
/// `step-row`), so its title, summary and chips are in its label, not in static texts of their own.
final class StepRowUITests: XCTestCase {
    private func step(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == 'step-row' AND label BEGINSWITH %@", title)).firstMatch
    }

    @MainActor
    func testTheStepsOfScreen15() {
        let app = XCUIApplication.launch(scene: "fold-open")
        let fold = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(fold.waitForExistence(timeout: 5))
        fold.tap()
        for t in ["Read SearchSelect.tsx", "Read NewThreadModal.tsx", "Searched for useUsageLimits", "Edited SearchSelect.tsx", "Run the menu tests"] {
            XCTAssertTrue(step(app, t).waitForExistence(timeout: 3), t)
        }
        // A collection view shows only the cells on screen: the labels before and after a scroll to the end.
        var labels = Set(app.buttons.matching(identifier: "step-row").allElementsBoundByIndex.map(\.label))
        app.descendants(matching: .any)["transcript"].swipeUp()
        labels.formUnion(app.buttons.matching(identifier: "step-row").allElementsBoundByIndex.map(\.label))
        XCTAssertEqual(labels.count, 7, "\(labels)")
        for chip in ["229 lines", "14 matches", "+12", "\u{2212}3", "exit 1", "62 lines out"] {
            XCTAssertTrue(labels.contains { $0.contains(chip) }, chip)
        }
    }

    /// A tap on a step opens it (and its shelf), and the row under the finger does not move; a second tap closes it.
    @MainActor
    func testATapDoesNotMoveTheRowUnderTheFinger() {
        let app = XCUIApplication.launch(scene: "fold-open")
        let fold = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(fold.waitForExistence(timeout: 5))
        let foldY = fold.frame.minY
        fold.tap()
        XCTAssertTrue(waitFor { (fold.value as? String) == "expanded" })
        XCTAssertEqual(fold.frame.minY, foldY, accuracy: 1)
        // (A step low on the screen is under the composer until Task 26 gives the list its inset.)
        let row = step(app, "Read NewThreadModal.tsx")
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        let y = row.frame.minY
        row.tap()
        let ok = waitFor { (row.value as? String) == "expanded" }
        if !ok { print("TREE-DUMP\n\(app.debugDescription)") }
        XCTAssertTrue(ok)
        XCTAssertEqual(row.frame.minY, y, accuracy: 1)
        row.tap()
        XCTAssertTrue(waitFor { (row.value as? String) == "collapsed" })
        XCTAssertEqual(row.frame.minY, y, accuracy: 1)
    }

    /// The scene `fold-grow` (the thinking text under the fold keeps it over the composer) plays 3 more tool calls 4 s after the start: an open fold stays open and gets their rows.
    @MainActor
    func testAFoldStaysOpenWhileNewCallsArrive() {
        let app = XCUIApplication.launch(scene: "fold-grow")
        let fold = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(fold.waitForExistence(timeout: 5))
        fold.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.2)).tap()
        XCTAssertTrue(step(app, "Read SearchSelect.tsx").waitForExistence(timeout: 3))
        XCTAssertTrue(waitFor(seconds: 10) { fold.label.contains("9 steps") }, fold.label)
        XCTAssertEqual(fold.value as? String, "expanded")
        app.descendants(matching: .any)["transcript"].swipeUp()
        XCTAssertTrue(step(app, "Check the types").waitForExistence(timeout: 3))
        XCTAssertTrue(step(app, "Read SearchSelect.test.tsx").exists)
    }

    private func waitFor(seconds: TimeInterval = 3, _ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
