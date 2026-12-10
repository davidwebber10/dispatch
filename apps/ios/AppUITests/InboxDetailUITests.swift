import XCTest

/// An Inbox item of each kind (screen 6) and Send a secret, on the scene `inbox-items`.
/// A UI test cannot read the pasteboard (the system asks "Allow Paste"): it checks "Copied"; InboxSecretTests checks the pasteboard.
final class InboxDetailUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "inbox-items", "-now", "2026-12-09T14:41:00Z"] + extra
        app.launch()
        return app
    }

    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id] }

    /// Opens the Inbox, finds the row with this title (the search field filters the list) and taps it.
    @MainActor private func open(_ app: XCUIApplication, _ title: String) {
        if !el(app, "inbox-search").exists {
            let button = app.buttons["inbox-button"]
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            button.tap()
        }
        let row = app.staticTexts[title]
        if !row.waitForExistence(timeout: 2) {
            if !el(app, "inbox-search-field").exists { el(app, "inbox-search").tap() }
            let field = el(app, "inbox-search-field")
            XCTAssertTrue(field.waitForExistence(timeout: 2))
            field.tap()
            field.typeText(title)
        }
        XCTAssertTrue(row.waitForExistence(timeout: 3), title)
        row.tap()
        XCTAssertTrue(el(app, "item-title").waitForExistence(timeout: 3), title)
        XCTAssertEqual(el(app, "item-title").label, title)
    }

    @MainActor private func back(_ app: XCUIApplication) {
        el(app, "item-back").tap()
        XCTAssertTrue(el(app, "inbox-search").waitForExistence(timeout: 3))
        if el(app, "inbox-search-field").exists {          // close the search, so the next title is found again
            el(app, "inbox-search").tap()
        }
    }

    @MainActor func testCopyOnACommand() {
        let app = launch()
        open(app, "Install the app on your iPhone")
        XCTAssertEqual(el(app, "item-cwd").label, "Folder ~/Sites/dispatch/apps/ios")
        XCTAssertTrue(app.staticTexts["./scripts/setup.sh"].exists)
        XCTAssertTrue(app.staticTexts["./scripts/install.sh"].exists)
        XCTAssertTrue(el(app, "item-from").label.hasPrefix("Dispatch · iOS build · "))
        app.buttons["Copy"].firstMatch.tap()
        XCTAssertTrue(el(app, "Copied").waitForExistence(timeout: 2))
        // "Copied" goes after 2 s.
        XCTAssertTrue(waitGone(el(app, "Copied"), 4))
    }

    @MainActor private func waitGone(_ e: XCUIElement, _ t: TimeInterval) -> Bool {
        let x = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: e)
        return XCTWaiter().wait(for: [x], timeout: t) == .completed
    }

    @MainActor func testEachKindOpens() {
        let app = launch()
        let kinds: [(String, String)] = [
            ("Install the app on your iPhone", "item-command"),
            ("Screens of the account menu", "item-image-0"),
            ("APNs key ID", "item-secret-hidden"),
            ("Release 4.21.0", "item-host"),
            ("Fix for the stuck status", "item-diff"),
            ("Usage by account, November", "item-table"),
            ("The retry helper", "item-code"),
            ("Turn on notifications", "Step 1"),
            ("Release notes 4.22.0.md", "item-doc"),
            ("The build log", "item-text"),
            ("Build notes and the archive", "notes.txt, 43 B"),
            ("Deploy is done", "item-card-text"),
            ("A drop with no kind", "item-text"),
            ("A hologram from a newer Mac", "item-text"),
        ]
        for (title, mark) in kinds {
            open(app, title)
            XCTAssertTrue(el(app, mark).waitForExistence(timeout: 5), "\(title): \(mark)")
            back(app)
        }
    }

    @MainActor func testALinkShowsItsHostAndOpensOnlyOnATap() {
        let app = launch()
        open(app, "Release 4.21.0")
        XCTAssertEqual(el(app, "item-host").label, "github.com")
        XCTAssertTrue(el(app, "item-open").exists)
        XCTAssertEqual(app.state, .runningForeground, "nothing opened by itself")
    }

    @MainActor func testShowAndHideASecret() {
        let app = launch()
        open(app, "APNs key ID")
        XCTAssertFalse(el(app, "item-secret-value").exists)
        el(app, "item-secret-show").tap()                      // a scene skips Face ID
        let value = el(app, "item-secret-value")
        XCTAssertTrue(value.waitForExistence(timeout: 3))
        XCTAssertEqual(value.label, "Secret, shown")                    // review G9g
        XCTAssertEqual(value.value as? String, "sk-test-EXAMPLE-not-a-key")
        el(app, "item-secret-hide").tap()
        XCTAssertTrue(el(app, "item-secret-hidden").waitForExistence(timeout: 2))
        XCTAssertEqual(el(app, "item-secret-hidden").label, "Secret, hidden")
        XCTAssertEqual((el(app, "item-secret-hidden").value as? String) ?? "", "", "no value while it is hidden")
        app.buttons["Copy secret"].tap()
        XCTAssertTrue(el(app, "Copied").waitForExistence(timeout: 3))
        XCTAssertFalse(el(app, "item-secret-value").exists, "a copy does not show the value")
    }

    @MainActor func testAnExpiredSecretSaysExpired() {
        let app = launch()
        open(app, "Old database password")
        XCTAssertTrue(el(app, "item-secret-expired").waitForExistence(timeout: 3))
        XCTAssertTrue(el(app, "item-secret-expired").label.contains("expired"))
        XCTAssertFalse(el(app, "item-secret-show").exists)
        XCTAssertFalse(app.buttons["Copy secret"].exists)
    }

    @MainActor func testSendASecretShowsTheID() {
        let app = launch()
        app.buttons["inbox-button"].tap()
        let send = app.buttons["Send a secret"]
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        send.tap()
        let name = el(app, "secret-name-field")
        XCTAssertTrue(name.waitForExistence(timeout: 3))
        name.tap(); name.typeText("Stripe key")
        let value = el(app, "secret-value-field")
        value.tap(); value.typeText("sk-test-EXAMPLE-not-a-key")
        el(app, "secret-for").tap()
        app.buttons["Dispatch"].firstMatch.tap()
        XCTAssertTrue(el(app, "secret-scope").waitForExistence(timeout: 2))
        XCTAssertEqual(el(app, "secret-scope").label, "For any thread of Dispatch.")
        el(app, "secret-send").tap()
        let id = el(app, "secret-id")
        XCTAssertTrue(id.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["7KQ2MX"].exists || id.label.replacingOccurrences(of: " ", with: "") == "7KQ2MX")
        XCTAssertTrue(app.buttons["Copy ID"].exists)
        app.buttons["Copy ID"].tap()
        XCTAssertTrue(el(app, "Copied").waitForExistence(timeout: 2))
        XCTAssertTrue(el(app, "Give the thread this ID. It works once, for 24 hours. The value is not shown again.").exists)
        app.buttons["Done"].tap()
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        // Open it again: the form is empty.
        send.tap()
        XCTAssertTrue(el(app, "secret-name-field").waitForExistence(timeout: 3))
        XCTAssertEqual((el(app, "secret-value-field").value as? String) ?? "", "Paste the value")
    }

    @MainActor func testAnItemThatIsGoneClosesItsPage() {
        let app = launch()
        app.buttons["inbox-button"].tap()
        el(app, "inbox-search").tap()
        el(app, "inbox-search-field").typeText("Removed on the Mac")
        let row = app.staticTexts["Removed on the Mac"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        XCTAssertTrue(el(app, "inbox-notice").waitForExistence(timeout: 4))
        XCTAssertEqual(el(app, "inbox-notice").label, "This item is no longer in the Inbox.")
        XCTAssertFalse(el(app, "item-title").exists)
    }

    @MainActor func testDeleteAsksFirst() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-requests-\(UUID().uuidString).txt")
        let app = launch(["-requestLog", log.path])
        open(app, "Deploy is done")
        app.buttons["item-menu"].tap()
        XCTAssertTrue(app.buttons["Delete"].waitForExistence(timeout: 3))
        app.buttons["Delete"].tap()
        // The question comes first; the item is still there until the owner says Delete again.
        XCTAssertTrue(app.staticTexts["Delete this item?"].waitForExistence(timeout: 3))
        XCTAssertTrue(el(app, "item-title").exists)
        app.buttons["Delete"].firstMatch.tap()
        XCTAssertTrue(el(app, "inbox-search").waitForExistence(timeout: 3))
        XCTAssertFalse(el(app, "item-title").waitForExistence(timeout: 1))
        let lines = try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map(String.init)
        XCTAssertTrue(lines.contains("DELETE /api/inbox/drops/d-card"), lines.joined(separator: "\n"))
    }

    @MainActor func testTheBackSwipeGoesToTheList() {
        let app = launch()
        open(app, "The build log")
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        XCTAssertTrue(el(app, "inbox-search").waitForExistence(timeout: 3))
        XCTAssertFalse(el(app, "item-title").waitForExistence(timeout: 1))
    }

    @MainActor func testLargeItemsOpen() {
        let app = launch()
        open(app, "A thousand rows")
        XCTAssertTrue(el(app, "item-table-count").waitForExistence(timeout: 5))
        XCTAssertEqual(el(app, "item-table-count").label, "+950 more rows")
        back(app)
        open(app, "A long log")
        XCTAssertTrue(el(app, "item-text").waitForExistence(timeout: 5))
    }

    @MainActor func testTheNotificationPathOpensAnItem() {
        let app = launch(["-open", "item:d-install"])
        XCTAssertTrue(el(app, "item-title").waitForExistence(timeout: 5))
        XCTAssertEqual(el(app, "item-title").label, "Install the app on your iPhone")
        el(app, "item-back").tap()
        XCTAssertTrue(app.staticTexts["Install the app on your iPhone"].waitForExistence(timeout: 3))
    }

    @MainActor func testAnUnknownIdOpensTheList() {
        let app = launch(["-open", "item:no-such-item"])
        XCTAssertTrue(el(app, "inbox-notice").waitForExistence(timeout: 5))
        XCTAssertTrue(el(app, "inbox-search").exists)
    }
}
