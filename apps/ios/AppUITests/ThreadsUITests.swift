import XCTest

final class ThreadsUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "threads", "-now", "2026-12-09T14:41:00Z"]
        app.launch()
        return app
    }

    @MainActor
    func testTheSheetOfScreen8() {
        let app = launch()
        let button = app.buttons["threads-button"]
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        button.tap()
        for t in ["Threads", "NEEDS YOU", "Grok account test", "Which Grok account do I sign in?", "RUNNING", "FINISHED"] {
            XCTAssertTrue(app.staticTexts[t].waitForExistence(timeout: 3), t)
        }
        // A thread of the owner with no bell is not listed (G9).
        // The transcript behind the sheet can show a card with the same name, so the check is on the row's own bell.
        XCTAssertFalse(app.buttons["bell-t-other"].exists)
    }

    @MainActor
    func testTheBadgeIsTheCountThatNeedsYou() {
        let app = launch()
        XCTAssertTrue(app.staticTexts["threads-badge"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["threads-badge"].label, "1")
    }

    @MainActor
    func testTheBellTurnsOn() {
        let app = launch()
        app.buttons["threads-button"].tap()
        let bell = app.buttons["bell-t-apns"]
        XCTAssertTrue(bell.waitForExistence(timeout: 3))
        XCTAssertEqual(bell.label, "Bell off")
        bell.tap()
        XCTAssertTrue(app.buttons["Bell on"].firstMatch.waitForExistence(timeout: 2))
        XCTAssertEqual(app.buttons["bell-t-apns"].label, "Bell on")
    }

    @MainActor
    func testArchiveAsksOneTime() {
        let app = launch()
        app.buttons["threads-button"].tap()
        let row = app.staticTexts["Recon: Chat contract"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.swipeLeft()
        let archive = app.buttons["archive-t-recon"]
        XCTAssertTrue(archive.waitForExistence(timeout: 2))
        archive.tap()
        XCTAssertTrue(app.staticTexts["Archive Recon: Chat contract?"].waitForExistence(timeout: 2))
        app.buttons["Archive"].firstMatch.tap()
        XCTAssertFalse(row.waitForExistence(timeout: 1))
    }

    @MainActor
    func testARowOpensTheThreadPage() {
        let app = launch()
        app.buttons["threads-button"].tap()
        let row = app.staticTexts["Release note 4.22.0"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        let close = app.buttons["thread-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["status-line"].exists)
        close.tap()
        XCTAssertTrue(app.buttons["threads-button"].waitForExistence(timeout: 3))
    }

    /// Final review R8c: the scene's Mac (mini.tail1a2b.ts.net) does not answer the web view: the page shows the app's
    /// own error state, not an empty page, and "Try again" loads the page again (it fails again here).
    @MainActor
    func testAThreadPageThatTheMacDoesNotAnswerSaysSo() {
        let app = launch()
        app.buttons["threads-button"].tap()
        let row = app.staticTexts["Release note 4.22.0"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        XCTAssertTrue(app.staticTexts["Cannot reach your Mac"].waitForExistence(timeout: 30))
        let again = app.buttons["thread-try-again"]
        XCTAssertTrue(again.exists)
        XCTAssertEqual(again.label, "Try again")
        again.tap()
        XCTAssertTrue(app.staticTexts["Cannot reach your Mac"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["thread-close"].exists)
    }
}
