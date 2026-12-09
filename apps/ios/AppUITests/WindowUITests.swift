import XCTest

/// The newer page of a search window: after a jump, a scroll at the bottom of the window loads the rows after it; the
/// last page makes the window the tail ("Back to latest" goes, the newest row shows).
final class WindowUITests: XCTestCase {
    @MainActor
    func testAScrollAtTheBottomOfASearchWindowReachesTheTail() {
        // The scene "chat": "pair" has one hit at i 3; its window is the rows 0 to 10, and `after=10` gives the rest.
        let app = XCUIApplication.launch(scene: "chat")
        let menu = app.buttons["chat-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        app.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.tap()
        field.typeText("pair")
        let hit = app.buttons["search-hit"].firstMatch
        XCTAssertTrue(hit.waitForExistence(timeout: 3))
        hit.tap()
        let back = app.buttons["Back to latest"]
        XCTAssertTrue(back.waitForExistence(timeout: 3))
        let newest = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Make a pairing code on the Mac")).firstMatch
        XCTAssertFalse(newest.exists, "the window holds no row after row 10")
        // The owner scrolls at the bottom of the window: the newer page comes, and the window is the tail.
        app.descendants(matching: .any)["transcript"].swipeUp()
        XCTAssertTrue(waitFor { !back.exists }, "the window became the tail")
        for _ in 0..<4 where !newest.exists { app.descendants(matching: .any)["transcript"].swipeUp() }
        XCTAssertTrue(newest.waitForExistence(timeout: 5), "the newest row (48) is in the list")
    }

    private func waitFor(_ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(5)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
