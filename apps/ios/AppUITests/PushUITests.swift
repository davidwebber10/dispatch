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
        // An Inbox notification with an item id opens the item's page (review D12); Back goes to the list, where
        // Send a secret is.
        let app = launch("inbox")
        let title = any(app, "item-title")
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        XCTAssertEqual(title.label, "Install the app on your iPhone")
        XCTAssertFalse(sendASecret(app).exists, "the item's page covers the list")
        app.buttons["item-back"].tap()
        XCTAssertTrue(sendASecret(app).waitForExistence(timeout: 3))
        XCTAssertFalse(any(app, "item-title").exists)
        app.terminate()
        // With no item id, it opens the list.
        let list = launch("inbox-list")
        XCTAssertTrue(sendASecret(list).waitForExistence(timeout: 8))
        XCTAssertTrue(list.staticTexts["Install the app on your iPhone"].exists)
        XCTAssertFalse(any(list, "item-title").exists)
    }

    @MainActor private func sendASecret(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Send a secret")).firstMatch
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

    /// Final review R8a: a tap on a notification first closes what covers Chat (Settings, the model sheet, the Connection
    /// sheet), then opens its place, which the owner can use at once.
    @MainActor
    func testATapClosesWhatCoversChat() {
        let settings = launch("inbox", more: ["-open", "settings"])
        let title = any(settings, "item-title")
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        XCTAssertFalse(any(settings, "settings-root").waitForExistence(timeout: 2), "Settings stays over the item")
        XCTAssertTrue(title.isHittable)
        XCTAssertTrue(settings.buttons["item-back"].isHittable)
        settings.terminate()

        // `-sheet later` holds the tap for 5 s: the owner opens the model sheet first, as before a real tap.
        let sheet = launch("inbox", more: ["-sheet", "later"])
        sheet.buttons["model-pill"].tap()
        XCTAssertTrue(sheet.staticTexts["MODEL"].waitForExistence(timeout: 3), "the model sheet is up before the tap")
        XCTAssertTrue(any(sheet, "item-title").waitForExistence(timeout: 8))
        XCTAssertFalse(sheet.staticTexts["MODEL"].waitForExistence(timeout: 2), "the model sheet stays over the item")
        let back = sheet.buttons["item-back"]
        let hittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == true"), object: back)
        XCTAssertEqual(XCTWaiter.wait(for: [hittable], timeout: 3), .completed, "the item can be used when the sheet has gone")
        sheet.terminate()

        let connection = launch("inbox", more: ["-sheet", "connection"])
        XCTAssertTrue(any(connection, "item-title").waitForExistence(timeout: 8))
        XCTAssertFalse(any(connection, "connection-settings").waitForExistence(timeout: 2), "the Connection sheet stays over the item")
        XCTAssertTrue(connection.buttons["item-back"].isHittable)
    }
}
