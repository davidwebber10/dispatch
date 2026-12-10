import XCTest

/// The Chat menu (Task 22): search jumps to a row and "Back to latest" comes back; Tool calls Shown opens each fold.
final class SearchUITests: XCTestCase {
    @MainActor
    func testSearchJumpsAndComesBack() {
        // The scene "chat": its search route answers one hit at i 3, and the window there has rows after it.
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
        // The tap on the pill is in ChatMenuTests: until Task 26 gives the list the composer's inset, the pill is under the composer.
    }

    /// Shown: each fold opens with its steps, and no shelf is open.
    @MainActor
    func testShownOpensEachFold() {
        let app = XCUIApplication.launch(scene: "fold-done")
        let fold = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(fold.waitForExistence(timeout: 5))
        XCTAssertEqual(fold.value as? String, "collapsed")
        app.buttons["chat-menu"].tap()
        app.buttons["Tool calls"].tap()
        app.buttons["Shown"].tap()
        XCTAssertTrue(waitFor { (fold.value as? String) == "expanded" })
        // A collection view shows only the cells on screen: the labels before and after a scroll to the end.
        var labels = Set(app.buttons.matching(identifier: "step-row").allElementsBoundByIndex.map(\.label))
        app.descendants(matching: .any)["transcript"].swipeUp()
        labels.formUnion(app.buttons.matching(identifier: "step-row").allElementsBoundByIndex.map(\.label))
        XCTAssertEqual(labels.count, 7, "\(labels)")
        XCTAssertFalse(app.buttons["Output"].exists)
        XCTAssertFalse(app.staticTexts["Changes"].exists)
    }

    /// Review D9: the Chat menu's Settings item opens Settings, and Settings shows the choice that the menu made.
    @MainActor
    func testTheMenuOpensSettingsWithTheSameChoice() {
        let app = XCUIApplication.launch(scene: "fold-done")
        XCTAssertTrue(app.buttons["fold-row"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["chat-menu"].tap()
        app.buttons["Tool calls"].tap()
        app.buttons["Shown"].tap()
        app.buttons["chat-menu"].tap()
        app.buttons["chat-menu-settings"].tap()
        let shown = app.buttons["settings-tool-calls-shown"]
        XCTAssertTrue(shown.waitForExistence(timeout: 5))
        XCTAssertTrue(shown.isSelected, "Settings shows the menu's choice")
    }

    private func waitFor(_ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(3)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
