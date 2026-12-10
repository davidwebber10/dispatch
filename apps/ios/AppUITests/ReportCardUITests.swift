import XCTest

/// Scene "report": a long report folds to its head and the first line of its body (the web `WorkCard`); a tap opens
/// it to the whole report and "Open thread", and a second tap closes it. A thread link of a reply opens the thread.
final class ReportCardUITests: XCTestCase {
    /// Seconds to hold each state for a screenshot from outside (`TEST_RUNNER_REPORT_HOLD=4` on the xcodebuild line). 0: none.
    private var hold: TimeInterval { ProcessInfo.processInfo.environment["REPORT_HOLD"].flatMap(TimeInterval.init) ?? 0 }

    @MainActor
    func testALongReportOpensAndCloses() {
        let app = XCUIApplication.launch(scene: "report")
        let card = app.buttons["report-card"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        XCTAssertEqual(card.value as? String, "collapsed")
        XCTAssertTrue(card.label.hasPrefix("Chat pill thread, Report, Chat now lists the Dispatch threads that Chat started (startedBy === 'chat')"), card.label)
        XCTAssertFalse(card.label.contains("`"), "the preview is plain text")
        let last = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'The last line of the report.'")).firstMatch
        XCTAssertFalse(last.exists, "the closed card does not show the end of the report")
        XCTAssertFalse(app.buttons["report-open-thread"].exists)
        Thread.sleep(forTimeInterval: hold)

        let top = card.frame.minY
        card.tap()
        XCTAssertTrue(waitFor { (card.value as? String) == "expanded" })
        XCTAssertEqual(card.frame.minY, top, accuracy: 1, "the top of the card stays in place")
        XCTAssertTrue(last.waitForExistence(timeout: 3))
        let open = app.buttons["report-open-thread"]
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        XCTAssertEqual(open.label, "Open thread")
        XCTAssertGreaterThanOrEqual(open.frame.height, 44)
        Thread.sleep(forTimeInterval: hold)

        card.tap()
        XCTAssertTrue(waitFor { (card.value as? String) == "collapsed" })
        XCTAssertFalse(app.buttons["report-open-thread"].exists)
        XCTAssertFalse(last.exists)
    }

    @MainActor
    func testOpenThreadOpensTheThreadPage() {
        let app = XCUIApplication.launch(scene: "report")
        let card = app.buttons["report-card"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        card.tap()
        let open = app.buttons["report-open-thread"]
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        open.tap()
        XCTAssertTrue(app.buttons["thread-close"].waitForExistence(timeout: 5))
    }

    /// A short report is whole, and a tap on it opens its thread.
    @MainActor
    func testAShortReportOpensItsThread() {
        let app = XCUIApplication.launch(scene: "report")
        let title = app.staticTexts["Release note 4.22.0"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Done. The note is in docs/releases."].exists || app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'The note is in docs/releases.'")).firstMatch.exists)
        title.tap()
        XCTAssertTrue(app.buttons["thread-close"].waitForExistence(timeout: 5))
    }

    /// `[Chat pill thread](/p/<project>/t/<thread>)` in a reply is a link named "Chat pill thread", and a tap opens the thread.
    @MainActor
    func testAThreadLinkInAReplyOpensTheThread() {
        let app = XCUIApplication.launch(scene: "report")
        let reply = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Chat pill thread has the work.'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 5))
        XCTAssertFalse(reply.label.contains("/p/"), reply.label)
        Thread.sleep(forTimeInterval: hold)
        // The link is the first words of the reply.
        reply.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 40, dy: 12)).tap()
        XCTAssertTrue(app.buttons["thread-close"].waitForExistence(timeout: 5))
    }

    private func waitFor(_ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(3)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
