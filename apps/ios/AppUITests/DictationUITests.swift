import XCTest

/// The microphone button of the composer in the scene `chat`: the scene's microphone records nothing (no permission
/// prompt) and the scene's Mac answers the dictation routes (`SceneTransport`, `-dictation`).
final class DictationUITests: XCTestCase {
    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat"] + extra
        app.launch()
        return app
    }

    /// Type a draft, record, Done: the text of the Mac goes after the draft with one space, and nothing is sent.
    @MainActor
    func testDictateIntoTheDraft() {
        let app = launch()
        let text = app.textViews["composer-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        text.tap()
        text.typeText("Note")
        let mic = app.buttons["composer-mic"]
        XCTAssertTrue(mic.waitForExistence(timeout: 2))
        XCTAssertEqual(mic.label, "Dictate")
        XCTAssertTrue(app.buttons["Send"].exists)                 // the mic is at the left of the right button
        XCTAssertLessThan(mic.frame.maxX, app.buttons["Send"].frame.minX)
        mic.tap()
        let done = app.buttons["dictation-done"]
        XCTAssertTrue(done.waitForExistence(timeout: 3))
        XCTAssertEqual(done.label, "Stop and transcribe")
        XCTAssertEqual(app.buttons["dictation-cancel"].label, "Cancel the recording")
        XCTAssertTrue(app.staticTexts["dictation-time"].exists)
        XCTAssertFalse(app.buttons["composer-mic"].exists)         // no microphone while it records
        XCTAssertFalse(app.textViews["composer-text"].exists)       // the row is in the place of the text
        done.tap()
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        XCTAssertEqual(text.value as? String, "Note Dictated on the phone.")
        XCTAssertTrue(app.buttons["composer-mic"].exists)
        XCTAssertTrue(app.buttons["Send"].exists)                   // not sent: the text waits in the box
    }

    /// Cancel: the row goes and the draft is as it was.
    @MainActor
    func testCancelKeepsTheDraft() {
        let app = launch()
        let text = app.textViews["composer-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        text.tap()
        text.typeText("Keep me")
        app.buttons["composer-mic"].tap()
        let cancel = app.buttons["dictation-cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 3))
        cancel.tap()
        XCTAssertTrue(text.waitForExistence(timeout: 3))
        XCTAssertEqual(text.value as? String, "Keep me")
        XCTAssertTrue(app.buttons["composer-mic"].exists)
    }

    /// The Mac's first answer is an error: the row shows it with Try again and Discard; Try again gives the text.
    @MainActor
    func testAFailureAndTryAgain() {
        let app = launch(["-dictation", "failOnce"])
        let mic = app.buttons["composer-mic"]
        XCTAssertTrue(mic.waitForExistence(timeout: 5))
        mic.tap()
        let done = app.buttons["dictation-done"]
        XCTAssertTrue(done.waitForExistence(timeout: 3))
        done.tap()
        let retry = app.buttons["dictation-retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["dictation-discard"].exists)
        XCTAssertEqual(app.staticTexts["dictation-message"].label, "assemblyai 502: the provider did not answer")
        XCTAssertFalse(app.buttons["composer-mic"].exists)
        retry.tap()
        let text = app.textViews["composer-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        XCTAssertEqual(text.value as? String, "Dictated on the phone.")
    }

    /// The Mac has no dictation setup: the row says where to set it up, and Discard ends it.
    @MainActor
    func testNoSetupSaysWhereToSetItUp() {
        let app = launch(["-dictation", "noSetup"])
        let mic = app.buttons["composer-mic"]
        XCTAssertTrue(mic.waitForExistence(timeout: 5))
        mic.tap()
        let done = app.buttons["dictation-done"]
        XCTAssertTrue(done.waitForExistence(timeout: 3))
        done.tap()
        let message = app.staticTexts["dictation-message"]
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        XCTAssertEqual(message.label, "Set up dictation on your Mac: Settings › Dictation.")
        app.buttons["dictation-discard"].tap()
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["composer-mic"].exists)
    }
}
