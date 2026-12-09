import XCTest

/// The composer of screen 1 in the scene `chat`: the labels that later tasks use, the right button and the project pick.
final class ComposerUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat"]
        app.launch()
        return app
    }

    @MainActor
    func testTypingTurnsTheVoiceButtonIntoSend() {
        let app = launch()
        let text = app.textViews["composer-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        XCTAssertEqual(text.label, "Message")
        XCTAssertTrue(app.buttons["Talk to Chat"].exists)
        XCTAssertTrue(app.buttons["Attach"].exists)
        text.tap()
        text.typeText("hello")
        XCTAssertTrue(app.buttons["Send"].waitForExistence(timeout: 2))
        XCTAssertFalse(app.buttons["Talk to Chat"].exists)
        // The composer stays over the keyboard.
        XCTAssertLessThanOrEqual(app.buttons["Send"].frame.maxY, app.keyboards.firstMatch.frame.minY)
    }

    @MainActor
    func testThePickedProjectIsAChip() {
        let app = launch()
        let plus = app.buttons["composer-plus"]
        XCTAssertTrue(plus.waitForExistence(timeout: 5))
        plus.tap()
        for row in ["attach-photos", "attach-camera", "attach-files"] { XCTAssertTrue(app.buttons[row].waitForExistence(timeout: 3), row) }
        app.buttons["attach-project"].tap()
        let reports = app.buttons["project-Reports"]
        XCTAssertTrue(reports.waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["project-none"].exists)
        reports.tap()
        let chip = app.buttons["project-chip"]
        XCTAssertTrue(chip.waitForExistence(timeout: 2))
        XCTAssertEqual(chip.label, "Project Reports")
        chip.tap()
        XCTAssertFalse(app.buttons["project-chip"].waitForExistence(timeout: 1))
    }
}
