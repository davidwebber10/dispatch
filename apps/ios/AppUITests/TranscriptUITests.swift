import XCTest
import UIKit

final class TranscriptUITests: XCTestCase {
    /// Scene "chat": the rows of screens 1 and 2 after the recorded rows.
    @MainActor
    func testTheRowsOfTheChatScene() {
        let app = XCUIApplication.launch(scene: "chat")
        // A row is one VoiceOver element: the owner's bubble reads "You: <text>"; a reply reads its blocks, its code
        // block as "Code, <language>" (Task 34; its Copy is an action of the row: AccessibilityTests).
        XCTAssertTrue(app.descendants(matching: .any)["You: Notify me when it is done."].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Release note 4.22.0"].exists)                  // the thread card
        let reply = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Code, bash. ./bin/dispatch access'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 3))
        // The text on the pasteboard is checked in MarkdownRendererTests.testCopyPutsTheCodeOnThePasteboard: a read of
        // the app's pasteboard from this runner process shows the system's "Allow Paste" alert and blocks the test.
    }

    /// A long press on a row gives Copy and Share.
    @MainActor
    func testALongPressGivesCopyAndShare() {
        let app = XCUIApplication.launch(scene: "chat")
        let bubble = app.descendants(matching: .any)["You: Notify me when it is done."].firstMatch
        XCTAssertTrue(bubble.waitForExistence(timeout: 5))
        bubble.press(forDuration: 1.0)
        XCTAssertTrue(app.buttons["Share"].waitForExistence(timeout: 3) || app.staticTexts["Share"].exists)
        XCTAssertTrue(app.buttons["Copy"].exists || app.staticTexts["Copy"].exists)
    }
}
