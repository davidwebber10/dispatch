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
}
