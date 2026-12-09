import XCTest

/// The composer over the transcript (Task 26) in the scene `chat`: the last row stays above the composer with the
/// keyboard up and down, rows that the owner scrolled to do not move when the keyboard opens, a drag down on the
/// transcript takes the keyboard with the finger, and a send goes to the bottom.
final class ComposerKeyboardUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat"]
        app.launch()
        return app
    }

    /// The top of the composer's glass: the text view's top less the composer's top padding (12 pt is enough here).
    private func composerTop(_ app: XCUIApplication) -> CGFloat { app.textViews["composer-text"].frame.minY - 12 }

    @MainActor
    func testTheLastRowStaysAboveTheComposer() {
        let app = launch()
        let box = app.textViews["composer-text"]
        XCTAssertTrue(box.waitForExistence(timeout: 5))
        box.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        box.typeText("Where is the release note?")
        app.buttons["Send"].tap()
        let bubble = app.descendants(matching: .any)["You: Where is the release note?"].firstMatch
        XCTAssertTrue(bubble.waitForExistence(timeout: 2))
        sleep(1)                                                                // the keyboard's spring is over
        XCTAssertLessThanOrEqual(bubble.frame.maxY, composerTop(app), "the sent row is under the composer")
        // The keyboard goes down: the row stays above the composer.
        app.collectionViews["transcript"].swipeDown(velocity: .slow)
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: app.keyboards.firstMatch)
        wait(for: [gone], timeout: 3)
        app.collectionViews["transcript"].swipeUp(velocity: .fast)              // back to the bottom
        sleep(1)
        XCTAssertLessThanOrEqual(bubble.frame.maxY, composerTop(app))
    }

    @MainActor
    func testRowsThatTheOwnerScrolledToDoNotMove() {
        let app = launch()
        let list = app.collectionViews["transcript"]
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        let row = app.descendants(matching: .any)["You: Notify me when it is done."].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        list.swipeDown(velocity: .slow)
        sleep(1)
        let before = row.frame
        app.textViews["composer-text"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        sleep(1)
        XCTAssertEqual(row.frame.minY, before.minY, accuracy: 1)
    }

    @MainActor
    func testADragDownTakesTheKeyboardWithTheFinger() throws {
        let app = launch()
        let box = app.textViews["composer-text"]
        XCTAssertTrue(box.waitForExistence(timeout: 5))
        let bottom = box.frame.minY
        box.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3))
        sleep(1)
        // A simulator with a hardware keyboard connected (Simulator › I/O › Keyboard › Connect Hardware Keyboard; on when
        // Simulator.app has shown that device) shows no software keyboard: the keyboard element exists, the composer
        // stays at the bottom, and there is nothing to drag down (final review R8e: seen on "iPhone 17 Pro", with the
        // code of this branch and of its base alike). The test needs the software keyboard.
        try XCTSkipIf(box.frame.minY > bottom - 100,
                      "No software keyboard shows on this simulator (a hardware keyboard is connected): turn off Simulator › I/O › Keyboard › Connect Hardware Keyboard for it.")
        let list = app.collectionViews["transcript"]
        let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        let end = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: keyboard)
        wait(for: [gone], timeout: 3)
        // The composer followed the keyboard at each frame of the drag (the transcript counts the moves).
        let moves = Int((list.value as? String)?.split(separator: " ").last ?? "") ?? 0
        XCTAssertGreaterThan(moves, 3, "the keyboard did not move with the finger")
        sleep(1)
        XCTAssertGreaterThan(box.frame.minY, app.frame.height - 160, "the composer is back at the bottom")
    }
}
