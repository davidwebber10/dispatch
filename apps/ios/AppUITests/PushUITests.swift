import XCTest

/// A tap on each kind of notification, from a cold start: `-openPush <kind>` gives `Fixtures/Push/<kind>.apns` to the
/// same handler as a tap, before the pairing check and the cache draw.
final class PushUITests: XCTestCase {
    @MainActor private func launch(_ kind: String, scene: String = "push", more: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", scene, "-now", "2026-12-09T14:41:00Z", "-openPush", kind] + more
        app.launch()
        return app
    }

    @MainActor private func any(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id] }

    @MainActor
    func testATapOnEachKind() {
        let threadKinds = ["notify": "Release note 4.22.0", "thread": "Grok account test", "share": "Menu usage figure", "role": "Recon: Chat contract"]
        for (kind, label) in threadKinds {
            let app = launch(kind)
            let web = any(app, "thread-web")
            XCTAssertTrue(web.waitForExistence(timeout: 8), kind)
            XCTAssertEqual(web.label, label, kind)
            app.terminate()
        }
        for kind in ["chat", "account", "plugin"] {
            let app = launch(kind)
            XCTAssertTrue(any(app, "chat-root").waitForExistence(timeout: 5), kind)
            // Nothing covers Chat.
            XCTAssertFalse(any(app, "thread-web").waitForExistence(timeout: 2), kind)
            XCTAssertFalse(app.staticTexts["Send a secret"].exists, kind)
            app.terminate()
        }
        let app = launch("inbox")
        XCTAssertTrue(app.staticTexts["Install the app on your iPhone"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["Send a secret"].exists || app.staticTexts["Send a secret"].exists)
    }

    /// Not paired: a tap opens nothing (the pairing screen stays).
    @MainActor
    func testATapWhileNotPairedOpensNothing() {
        let app = launch("inbox", scene: "pairing")
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Install the app on your iPhone"].waitForExistence(timeout: 2))
        XCTAssertFalse(any(app, "chat-root").exists)
    }

    /// "Turn on notifications" asks the system (the system's alert is answered when it shows; it shows one time
    /// for each install), and the sheet closes.
    @MainActor
    func testTurnOnAsksTheSystem() {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "push", "-askPush"]
        app.launch()
        let turnOn = app.buttons["push-turn-on"]
        XCTAssertTrue(turnOn.waitForExistence(timeout: 8))
        turnOn.tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 5) { allow.tap() }
        XCTAssertFalse(turnOn.waitForExistence(timeout: 2))
    }

    /// The permission sheet after the pairing: the line that says why, and "Not now" closes it.
    @MainActor
    func testThePermissionSheet() {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "push", "-askPush"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Dispatch can tell you when Chat replies, when a thread is done, and when the Inbox has a new item."].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["push-turn-on"].exists)
        app.buttons["push-not-now"].tap()
        XCTAssertFalse(app.buttons["push-turn-on"].waitForExistence(timeout: 2))
    }
}
