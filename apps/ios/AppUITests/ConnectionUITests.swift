import XCTest

final class ConnectionUITests: XCTestCase {
    @MainActor
    func testTheStatusLineOpensTheSheet() {
        let app = XCUIApplication.launch(scene: "chat")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Mac mini"].waitForExistence(timeout: 5))
        line.tap()
        for t in ["Connected", "Route", "Direct address", "Response", "Tailscale app", "Notifications", "Signed in as", "iPhone app"] {
            XCTAssertTrue(app.staticTexts[t].waitForExistence(timeout: 3), t)
        }
        XCTAssertTrue(app.staticTexts["Mac mini · Dispatch 4.22.0"].exists)
        XCTAssertTrue(app.buttons["Disconnect this iPhone"].exists || app.staticTexts["Disconnect this iPhone"].exists)
    }

    @MainActor
    func testDisconnectAsksThenGoesToPairing() {
        let app = XCUIApplication.launch(scene: "chat")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        let disconnect = app.buttons["Disconnect this iPhone"]
        XCTAssertTrue(disconnect.waitForExistence(timeout: 3))
        disconnect.tap()
        XCTAssertTrue(app.staticTexts["Disconnect this iPhone from Mac mini?"].waitForExistence(timeout: 3))
        app.buttons["Disconnect"].tap()
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
    }

    /// Security A1: a machine at the address answers, but its proof does not verify (scene `not-my-mac`; it also
    /// answers 401 to whoami). The sheet says so, the credential stays, and only the owner's "Pair again" ends the pairing.
    @MainActor
    func testAMachineThatIsNotTheMacIsNamedAndGetsNoSignIn() {
        let app = XCUIApplication.launch(scene: "not-my-mac")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        let words = app.staticTexts["Not your Mac"]
        XCTAssertTrue(words.waitForExistence(timeout: 5), "the status line")
        line.tap()
        let text = app.staticTexts["proof-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 3))
        XCTAssertEqual(text.label, "A machine answered at this address, but it is not your Mac. Dispatch sent no sign-in to it.")
        XCTAssertTrue(app.staticTexts["Not connected"].exists)
        XCTAssertTrue(app.staticTexts["response-value"].exists)
        XCTAssertEqual(app.staticTexts["response-value"].label, "Not your Mac", "the Response row")
        let again = app.buttons["proof-try-again"]
        XCTAssertTrue(again.exists)
        again.tap()
        XCTAssertTrue(text.waitForExistence(timeout: 3), "a new proof fails the same way")
        XCTAssertFalse(app.staticTexts["Connect to your Mac"].exists, "the 401 of whoami did not end the pairing")
        app.buttons["proof-pair-again"].tap()
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
    }

    /// Security check 3, T7c: the status line is one line that ends before the round buttons, at the default text size
    /// and at the largest accessibility size.
    @MainActor
    func testTheStatusLineEndsBeforeTheButtons() {
        for size in [[String](), AccessibilityUITests.largest] {
            let app = XCUIApplication()
            app.launchArguments = ["-scene", "not-my-mac"] + size
            app.launch()
            let line = app.buttons["status-line"]
            XCTAssertTrue(line.waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts["Not your Mac"].waitForExistence(timeout: 5), "the status line, \(size)")
            let first = app.buttons["chat-menu"]
            XCTAssertTrue(first.waitForExistence(timeout: 3))
            XCTAssertFalse(line.frame.intersects(first.frame), "\(size): the line \(line.frame) runs under the button \(first.frame)")
            XCTAssertLessThanOrEqual(line.frame.height, first.frame.height * 1.5, "\(size): the line is not one line: \(line.frame)")
            app.terminate()
        }
    }
}
