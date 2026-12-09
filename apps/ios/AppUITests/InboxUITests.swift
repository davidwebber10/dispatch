import XCTest

final class InboxUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "inbox", "-now", "2026-12-09T14:41:00Z"]
        app.launch()
        return app
    }

    @MainActor
    func testTheListOfScreen5() {
        let app = launch()
        let button = app.buttons["inbox-button"]
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        button.tap()
        for t in ["Inbox", "All", "Unread 3", "Install the app on your iPhone", "A secret. Open it to see it", "Send a secret"] {
            XCTAssertTrue(app.staticTexts[t].waitForExistence(timeout: 3) || app.buttons[t].exists, t)
        }
        // The note of a secret is never on screen.
        XCTAssertFalse(app.staticTexts["The key ID of the APNs key"].exists)
    }

    @MainActor
    func testTheBadgeAndTheUnreadChip() {
        let app = launch()
        let button = app.buttons["inbox-button"]
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["inbox-badge"].waitForExistence(timeout: 3))
        XCTAssertEqual(app.staticTexts["inbox-badge"].label, "3")
        button.tap()
        app.buttons["Unread 3"].tap()
        XCTAssertTrue(app.staticTexts["Install the app on your iPhone"].waitForExistence(timeout: 3))
        // The read row goes (review D13): wait up to 3 s for it to go, as `waitForExistence` is true at once while
        // the row's removal still animates.
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.staticTexts["Release 4.21.0"])
        XCTAssertEqual(XCTWaiter().wait(for: [gone], timeout: 3), .completed)
        app.buttons["Chat"].tap()
        XCTAssertTrue(button.waitForExistence(timeout: 3))
    }

    @MainActor
    func testSwipeGivesDelete() {
        let app = launch()
        app.buttons["inbox-button"].tap()
        let row = app.staticTexts["Release 4.21.0"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.swipeLeft()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 3))
        delete.tap()
        XCTAssertFalse(row.waitForExistence(timeout: 1))
    }

    /// Review E12: a full swipe across the row does not delete it; only a tap on Delete does.
    @MainActor
    func testAFullSwipeDoesNotDelete() {
        let app = launch()
        app.buttons["inbox-button"].tap()
        let row = app.staticTexts["Release 4.21.0"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        let window = app.windows.firstMatch
        let y = row.frame.midY / window.frame.height
        let start = window.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: y))
        start.press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: y)),
                    withVelocity: .fast, thenHoldForDuration: 0.1)
        XCTAssertTrue(row.waitForExistence(timeout: 2), "a full swipe deleted the drop")
        XCTAssertTrue(app.buttons["Delete"].exists, "the swipe did not show Delete")
    }

    @MainActor
    func testMarkAllRead() {
        let app = launch()
        app.buttons["inbox-button"].tap()
        XCTAssertTrue(app.buttons["Unread 3"].waitForExistence(timeout: 3))
        app.buttons["inbox-menu"].tap()
        app.buttons["Mark all read"].tap()
        XCTAssertTrue(app.buttons["Unread 0"].waitForExistence(timeout: 3))
    }
}
