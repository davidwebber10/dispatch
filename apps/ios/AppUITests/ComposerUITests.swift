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

    /// Security review 2, B7: a tap at the start of a draft and 4 keys: the keys go at the start, in order.
    @MainActor
    func testTypingAtTheStartOfADraftKeepsTheCaret() {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat", "-attachDemo", "1"]
        app.launch()
        let attach = app.buttons["Attach"].firstMatch
        XCTAssertTrue(attach.waitForExistence(timeout: 5))
        attach.tap()                                                    // closes the demo's menu
        let text = app.textViews["composer-text"]
        XCTAssertEqual(text.value as? String, "Compare this screen with the plan")
        text.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: 2, dy: 0)).tap()
        text.typeText("Two ")
        XCTAssertEqual(text.value as? String, "Two Compare this screen with the plan")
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

    /// Review E11 (d): Send is 36 pt to the eye; a touch 4 pt outside its circle still sends (44 x 44 pt). The system's
    /// touch tolerance gives this with no change (measured on 2026-12-09: 5 pt outside sends, 12 pt does not).
    @MainActor
    func testSendTakesATouchJustOutsideItsCircle() {
        let app = launch()
        let text = app.textViews["composer-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        text.tap()
        text.typeText("hello")
        let send = app.buttons["Send"]
        XCTAssertTrue(send.waitForExistence(timeout: 2))
        XCTAssertLessThan(send.frame.height, 44)
        let left = send.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: -4, dy: 0))
        left.tap()
        XCTAssertTrue(app.descendants(matching: .any)["You: hello"].firstMatch.waitForExistence(timeout: 2), "a touch 4 pt left of Send did not send")
    }
}
