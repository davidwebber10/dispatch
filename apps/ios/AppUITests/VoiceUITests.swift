import XCTest

/// Screen 7 in the scene `voice`: a stand-in media (no WebRTC, no microphone), the daemon's answers from the scene.
final class VoiceUITests: XCTestCase {
    @MainActor private func launch(log: URL? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "voice"] + (log.map { ["-requestLog", $0.path] } ?? [])
        app.launch()
        return app
    }

    @MainActor private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id]
    }

    @MainActor
    func testTheVoiceScreen() throws {
        let log = FileManager.default.temporaryDirectory.appendingPathComponent("voice-requests-\(UUID().uuidString).txt")
        let app = launch(log: log)
        let talk = element(app, "composer-voice")
        XCTAssertTrue(talk.waitForExistence(timeout: 5))
        talk.tap()
        let state = element(app, "voice-state")
        XCTAssertTrue(state.waitForExistence(timeout: 5))
        let listening = NSPredicate(format: "label == 'Listening'")
        expectation(for: listening, evaluatedWith: state)
        waitForExpectations(timeout: 5)
        for id in ["voice-mute", "voice-end", "voice-speaker", "voice-close", "voice-orb"] {
            XCTAssertTrue(element(app, id).exists, id)
        }
        XCTAssertTrue(element(app, "voice-meta").waitForExistence(timeout: 3))
        // The newest card of the voice is the line under the state (G13).
        XCTAssertTrue(element(app, "voice-sub").waitForExistence(timeout: 3))

        // Mute: the word says so.
        element(app, "voice-mute").tap()
        expectation(for: NSPredicate(format: "label == 'Muted'"), evaluatedWith: state)
        waitForExpectations(timeout: 3)
        element(app, "voice-mute").tap()

        // Close: Chat is back and the call goes on in the status line.
        element(app, "voice-close").tap()
        let back = element(app, "voice-return")
        XCTAssertTrue(back.waitForExistence(timeout: 3))
        XCTAssertTrue(back.label.hasPrefix("Voice · "), back.label)
        back.tap()
        XCTAssertTrue(element(app, "voice-end").waitForExistence(timeout: 3))

        // End: Chat is back, with no call.
        element(app, "voice-end").tap()
        XCTAssertTrue(element(app, "composer-voice").waitForExistence(timeout: 3))
        XCTAssertFalse(element(app, "voice-screen").waitForExistence(timeout: 1))
        XCTAssertFalse(element(app, "voice-return").exists)

        // The requests, in the order of the web client.
        let lines = try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map(String.init)
        let voice = lines.filter { $0.contains("/api/voice/") }.map { $0.split(separator: " ").prefix(2).joined(separator: " ") }
        XCTAssertEqual(voice.first, "GET /api/voice/status")
        XCTAssertEqual(voice.dropFirst().first, "POST /api/voice/session")
        XCTAssertEqual(voice.last, "POST /api/voice/session/5b1c7f0e-2d4a-4c3e-9a61-0f2b8e7d1c42/end")
        let start = try XCTUnwrap(lines.first { $0.hasPrefix("POST /api/voice/session ") })
        XCTAssertTrue(start.contains(#""target":{"#), start)
        XCTAssertTrue(start.contains(#""kind":"chat""#), start)
    }
}
