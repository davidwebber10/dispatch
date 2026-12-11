import XCTest

/// The owner's report (a real iPhone, two servers): a switch between the servers puts Chat at its top. Chat of a
/// server opens at its newest row, at the first open and after each switch.
///
/// The round "scroll to latest" button shows only when the list is away from its bottom, so "no button" is "at the
/// bottom". The test first proves that the button can show in this scene (the chat is longer than the screen).
final class SwitchPositionUITests: XCTestCase {
    static let studio = "2f0c6b7e-41aa-4d8e-9c3a-0d5e6f7a8b9c"

    override func setUp() { continueAfterFailure = false }

    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    @MainActor private func switchTo(_ app: XCUIApplication, row: String, name: String) {
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        let target = el(app, "server-row-\(row)")
        XCTAssertTrue(target.waitForExistence(timeout: 3))
        target.tap()
        let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", name), object: line)
        XCTAssertEqual(XCTWaiter.wait(for: [shown], timeout: 5), .completed, line.label)
        XCTAssertTrue(el(app, "transcript").waitForExistence(timeout: 5))
        sleep(2)                                    // the rows of the server came and the list is at rest
    }

    @MainActor private func shot(_ name: String) {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(".build/shots-servers", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
    }

    @MainActor func testChatIsAtItsNewestRowAfterEachSwitch() {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "servers"]
        app.launch()
        XCTAssertTrue(el(app, "transcript").waitForExistence(timeout: 10))
        sleep(2)
        let latest = app.buttons["scroll-to-latest"]
        XCTAssertFalse(latest.exists, "the first open is not at the newest row")

        // The check can fail: after a drag down (to older rows) the button shows.
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
        XCTAssertTrue(latest.waitForExistence(timeout: 5), "the chat of this scene is not longer than the screen: the test proves nothing")

        switchTo(app, row: Self.studio, name: "Studio")
        shot("40-after-switch-to-studio")
        XCTAssertFalse(latest.exists, "after a switch to Studio, Chat is not at its newest row")

        switchTo(app, row: "main", name: "Mac mini")
        shot("41-after-switch-back")
        XCTAssertFalse(latest.exists, "after a switch back to Mac mini, Chat is not at its newest row")

        switchTo(app, row: Self.studio, name: "Studio")
        XCTAssertFalse(latest.exists, "after a second switch to Studio, Chat is not at its newest row")
    }

    /// The same with Tool calls "Shown" (not the start value): the list then draws one time before it is on screen.
    @MainActor func testChatIsAtItsNewestRowAfterASwitchWithToolCallsShown() {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "servers"]
        app.launch()
        XCTAssertTrue(el(app, "transcript").waitForExistence(timeout: 10))
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        let open = el(app, "connection-settings")
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        open.tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        let shown = root.descendants(matching: .any)["settings-tool-calls-shown"].firstMatch
        XCTAssertTrue(shown.waitForExistence(timeout: 3))
        shown.tap()
        root.descendants(matching: .any)["settings-back"].firstMatch.tap()
        XCTAssertTrue(root.waitForNonExistence(timeout: 3))
        // The sheet under Settings can still be open: a tap on the top of the screen closes it.
        if el(app, "connection-settings").exists { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap() }
        sleep(1)
        let latest = app.buttons["scroll-to-latest"]
        switchTo(app, row: Self.studio, name: "Studio")
        shot("42-shown-after-switch-to-studio")
        XCTAssertFalse(latest.exists, "Tool calls Shown: after a switch to Studio, Chat is not at its newest row")
        switchTo(app, row: "main", name: "Mac mini")
        shot("43-shown-after-switch-back")
        XCTAssertFalse(latest.exists, "Tool calls Shown: after a switch back to Mac mini, Chat is not at its newest row")
    }
}
