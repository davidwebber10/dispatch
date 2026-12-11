import XCTest

final class ConnectionUITests: XCTestCase {
    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// The sheet of Chat's top line is a switcher: with a good connection it has only the list of servers and one
    /// "Settings" row. The rows of the link (Route, Response, Tailscale app, Notifications) are in Settings.
    @MainActor
    func testTheStatusLineOpensTheSwitcher() {
        let app = XCUIApplication.launch(scene: "chat")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Mac mini"].waitForExistence(timeout: 5))
        line.tap()
        XCTAssertTrue(el(app, "server-row-main").waitForExistence(timeout: 3))
        XCTAssertTrue(el(app, "server-add").exists)
        XCTAssertTrue(el(app, "connection-settings").exists)
        XCTAssertFalse(el(app, "server-more-main").exists, "a row of the switcher has a menu")
        for t in ["Connected", "Route", "Response", "Tailscale app", "Notifications", "Signed in as", "Disconnect this iPhone", "Mac mini · Dispatch 4.22.0"] {
            XCTAssertFalse(app.staticTexts[t].exists, t)
        }
        XCTAssertFalse(el(app, "response-value").exists)
        XCTAssertFalse(app.buttons["Disconnect this iPhone"].exists)
    }

    /// "Disconnect this iPhone" is in Settings: it asks, then goes to the pairing screen.
    @MainActor
    func testDisconnectAsksThenGoesToPairing() {
        let app = XCUIApplication.launch(scene: "chat")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        let open = el(app, "connection-settings")
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        open.tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        let disconnect = root.descendants(matching: .any)["settings-disconnect"].firstMatch
        XCTAssertTrue(disconnect.waitForExistence(timeout: 3))
        for _ in 0..<6 where !disconnect.isHittable { root.swipeUp() }
        disconnect.tap()
        XCTAssertTrue(app.staticTexts["Disconnect this iPhone from Mac mini?"].waitForExistence(timeout: 3))
        app.buttons["Disconnect"].tap()
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
    }

    /// Security A1: a machine at the address answers, but its proof does not verify (scene `not-my-mac`; it also
    /// answers 401 to whoami). The sheet says so above the list, the credential stays, and only the owner's "Pair again"
    /// ends the pairing. The Response row of Settings says "Not your Mac".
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
        let header = app.staticTexts["Not connected"]
        XCTAssertTrue(header.exists)
        let again = app.buttons["proof-try-again"]
        XCTAssertTrue(again.exists)
        XCTAssertTrue(app.buttons["proof-pair-again"].exists)
        // The problem block is above the list of servers.
        let main = el(app, "server-row-main")
        XCTAssertTrue(main.exists)
        XCTAssertLessThan(header.frame.maxY, main.frame.minY)
        XCTAssertLessThan(again.frame.maxY, main.frame.minY)
        XCTAssertFalse(el(app, "response-value").exists, "the Response row is in Settings")
        again.tap()
        XCTAssertTrue(text.waitForExistence(timeout: 3), "a new proof fails the same way")
        XCTAssertFalse(app.staticTexts["Connect to your Mac"].exists, "the 401 of whoami did not end the pairing")
        // Settings › Connection: the Response row.
        el(app, "connection-settings").tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        let response = root.descendants(matching: .any)["response-value"].firstMatch
        XCTAssertTrue(response.waitForExistence(timeout: 3))
        XCTAssertEqual(response.label, "Not your Mac", "the Response row")
        root.descendants(matching: .any)["settings-back"].firstMatch.tap()
        XCTAssertTrue(root.waitForNonExistence(timeout: 3))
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
