import XCTest

/// Send a secret when the app is not in front and when the screen is recorded (review G3), on the scene `inbox-items`.
final class SendSecretUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func openSheet(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "inbox-items", "-now", "2026-12-09T14:41:00Z"] + extra
        app.launch()
        let inbox = app.buttons["inbox-button"]
        XCTAssertTrue(inbox.waitForExistence(timeout: 5))
        inbox.tap()
        let send = app.buttons["Send a secret"]
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        send.tap()
        XCTAssertTrue(el(app, "secret-value-field").waitForExistence(timeout: 3))
        return app
    }

    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id] }

    /// The Notification Center over the app makes the scene inactive (as the app switcher does before its picture):
    /// the sheet is covered.
    @MainActor func testTheSheetIsCoveredWhileTheAppIsNotActive() {
        let app = openSheet()
        let value = el(app, "secret-value-field")
        value.tap(); value.typeText("sk-test-EXAMPLE-not-a-key")
        XCTAssertFalse(el(app, "secret-cover").exists)
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.0))
        top.press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.75)))
        XCTAssertTrue(el(app, "secret-cover").waitForExistence(timeout: 3), "the sheet has no cover while the app is not active")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.swipeUp()
        app.activate()
        XCTAssertTrue(waitGone(el(app, "secret-cover"), 5))
        XCTAssertTrue(el(app, "secret-value-field").exists)
    }

    /// While the screen is recorded or mirrored, the eye shows only the line, and the field stays secure.
    @MainActor func testTheEyeShowsNothingWhileTheScreenIsRecorded() {
        let app = openSheet(["-screen-captured"])
        let value = el(app, "secret-value-field")
        value.tap(); value.typeText("sk-test-EXAMPLE-not-a-key")
        el(app, "secret-eye").tap()
        XCTAssertTrue(app.staticTexts["Hidden while the screen is recorded or mirrored."].waitForExistence(timeout: 2))
        XCTAssertTrue(app.secureTextFields["secret-value-field"].exists, "the field became plain text during a recording")
    }

    @MainActor private func waitGone(_ e: XCUIElement, _ t: TimeInterval) -> Bool {
        let x = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: e)
        return XCTWaiter.wait(for: [x], timeout: t) == .completed
    }
}
