import XCTest

/// Settings (Task 33). It opens from the last row of the Connection sheet (this branch has no Chat menu yet; the
/// Chat menu of Task 22 sets the same `AppModel.showSettings`).
final class SettingsUITests: XCTestCase {
    @MainActor
    private func openSettings(_ app: XCUIApplication) -> XCUIElement {
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        let row = app.descendants(matching: .any)["connection-settings"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        let root = app.descendants(matching: .any)["settings-root"]
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        return root
    }

    @MainActor
    func testTheRows() {
        let app = XCUIApplication.launch(scene: "settings")
        let root = openSettings(app)
        // Exact: the Connection sheet under Settings has some of the same words.
        for id in ["settings-name", "settings-address", "settings-fallback", "settings-show-text", "settings-tool-calls",
                   "settings-licences", "settings-disconnect", "settings-test", "settings-app-version", "settings-mac-version"] {
            XCTAssertTrue(root.descendants(matching: .any)[id].waitForExistence(timeout: 3), id)
        }
        for t in ["Name", "Address", "Fallback address", "Show message text", "Tool calls", "Licences", "Disconnect this iPhone"] {
            XCTAssertTrue(root.descendants(matching: .any)[t].firstMatch.exists, t)
        }
    }

    @MainActor
    func testShownSurvivesARelaunchAndTheTestNamesTheDevices() {
        let app = XCUIApplication.launch(scene: "settings")
        var root = openSettings(app)
        root.descendants(matching: .any)["settings-tool-calls-shown"].firstMatch.tap()
        root.descendants(matching: .any)["settings-test"].firstMatch.tap()
        XCTAssertTrue(root.descendants(matching: .any)["iPad: Apple does not know this device's token any more. Open the app on it again."].waitForExistence(timeout: 3))
        app.terminate()
        // A scene starts with fresh defaults, so the relaunch keeps them with -keepDefaults.
        app.launchArguments = ["-scene", "settings", "-keepDefaults", "1"]
        app.launch()
        root = openSettings(app)
        XCTAssertEqual(root.descendants(matching: .any)["settings-tool-calls-shown"].firstMatch.isSelected, true)
    }

    @MainActor
    func testTheLicencesOpen() {
        let app = XCUIApplication.launch(scene: "settings")
        let root = openSettings(app)
        root.descendants(matching: .any)["settings-licences"].firstMatch.tap()
        XCTAssertTrue(app.descendants(matching: .any)["licences-text"].waitForExistence(timeout: 3))
    }

    /// Review F3: a typed fallback address is saved only with the keyboard's Done; a page that closes saves nothing.
    @MainActor
    func testAFallbackThatWasNotSubmittedIsNotSaved() {
        let app = XCUIApplication.launch(scene: "settings")
        var root = openSettings(app)
        let field = root.textFields["settings-fallback"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.tap()
        field.typeText("https://mac.example.com")
        root.descendants(matching: .any)["settings-back"].firstMatch.tap()
        // The Connection sheet is still open under Settings.
        let row = app.descendants(matching: .any)["connection-settings"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        root = app.descendants(matching: .any)["settings-root"]
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        let again = root.textFields["settings-fallback"].firstMatch
        XCTAssertTrue(again.waitForExistence(timeout: 3))
        XCTAssertNotEqual(again.value as? String, "https://mac.example.com")
    }
}
