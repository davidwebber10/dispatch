import XCTest

/// Screens 16 and 17: the shelf under an open step.
final class ShelfUITests: XCTestCase {
    private func step(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == 'step-row' AND label BEGINSWITH %@", title)).firstMatch
    }

    @MainActor
    func testTheShelfOfScreen16And17() {
        let app = XCUIApplication.launch(scene: "fold-open")
        let fold = app.buttons["fold-row"].firstMatch
        XCTAssertTrue(fold.waitForExistence(timeout: 5))
        fold.tap()
        // The last steps are under the composer until Task 26 gives the list its inset: the list goes to its end.
        app.descendants(matching: .any)["transcript"].swipeUp()
        let run = step(app, "Run the menu tests")
        XCTAssertTrue(run.waitForExistence(timeout: 3))
        run.tap()
        XCTAssertTrue(app.buttons["Output"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["Output"].isSelected)
        XCTAssertTrue(app.buttons["Input"].exists)
        XCTAssertFalse(app.buttons["Input"].isSelected)
        app.buttons["Input"].tap()
        XCTAssertTrue(waitFor { app.buttons["Input"].isSelected })
        run.tap()                                                       // closes it
        XCTAssertTrue(waitFor { !app.buttons["Input"].exists })
        let edit = step(app, "Edited SearchSelect.tsx")
        XCTAssertTrue(edit.waitForExistence(timeout: 3))
        edit.tap()
        XCTAssertTrue(app.staticTexts["Changes"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["View file"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["shelf-text"].exists)
    }

    private func waitFor(_ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(3)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
