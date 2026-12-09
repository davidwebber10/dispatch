import XCTest
import UIKit

final class TranscriptUITests: XCTestCase {
    /// Scene "chat": the rows of screens 1 and 2 after the recorded rows.
    @MainActor
    func testTheRowsOfTheChatScene() {
        let app = XCUIApplication.launch(scene: "chat")
        XCTAssertTrue(app.staticTexts["Notify me when it is done."].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Release note 4.22.0"].exists)                  // the thread card
        let copy = app.buttons["Copy"].firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        copy.tap()
        XCTAssertTrue(app.buttons["Copied"].firstMatch.waitForExistence(timeout: 2))   // the code block says so
        // The text on the pasteboard is checked in MarkdownRendererTests.testCopyPutsTheCodeOnThePasteboard: a read of
        // the app's pasteboard from this runner process shows the system's "Allow Paste" alert and blocks the test.
    }

    /// A long press on a row gives Copy and Share.
    @MainActor
    func testALongPressGivesCopyAndShare() {
        let app = XCUIApplication.launch(scene: "chat")
        let bubble = app.staticTexts["Notify me when it is done."]
        XCTAssertTrue(bubble.waitForExistence(timeout: 5))
        bubble.press(forDuration: 1.0)
        XCTAssertTrue(app.buttons["Share"].waitForExistence(timeout: 3) || app.staticTexts["Share"].exists)
        XCTAssertTrue(app.buttons["Copy"].exists || app.staticTexts["Copy"].exists)
    }
}
