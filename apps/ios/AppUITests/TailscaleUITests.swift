import XCTest

/// The "Built-in Tailscale" row of the Connection sheet in each state, through a stand-in node
/// (DEBUG: `-scene chat -tailscale-state <name>`).
final class TailscaleUITests: XCTestCase {
    @MainActor
    private func open(_ state: String?) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat"] + (state.map { ["-tailscale-state", $0] } ?? [])
        app.launch()
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        XCTAssertTrue(app.staticTexts["Route"].waitForExistence(timeout: 3))
        return app
    }

    @MainActor
    private func stateText(_ app: XCUIApplication) -> String {
        let t = app.staticTexts["tailscale-state"]
        XCTAssertTrue(t.waitForExistence(timeout: 3))
        return t.label
    }

    @MainActor
    func testNoRowWithNoNode() {
        let app = open(nil)
        XCTAssertFalse(app.staticTexts["Built-in Tailscale"].exists)
        XCTAssertFalse(app.switches["tailscale-switch"].exists)
    }

    @MainActor
    func testOff() {
        let app = open("off")
        XCTAssertTrue(app.staticTexts["Built-in Tailscale"].exists)
        XCTAssertEqual(app.switches["tailscale-switch"].value as? String, "0")
        XCTAssertEqual(stateText(app), "Off. Not signed in to Tailscale.")
        XCTAssertFalse(app.buttons["tailscale-sign-out"].exists)
        XCTAssertTrue(app.staticTexts["Direct address"].exists)
        XCTAssertTrue(app.staticTexts["Disconnect this iPhone ends the pairing with Mac mini and signs this iPhone out of Tailscale."].exists)
    }

    @MainActor
    func testStarting() {
        let app = open("starting")
        XCTAssertEqual(stateText(app), "Starting Tailscale")
        XCTAssertTrue(app.staticTexts["Direct address"].exists)
    }

    @MainActor
    func testWaitingForSignIn() {
        let app = open("waiting")
        XCTAssertEqual(stateText(app), "Waiting for you to sign in to Tailscale")
        XCTAssertTrue(app.buttons["tailscale-sign-in"].exists)
        XCTAssertTrue(app.buttons["tailscale-sign-out"].exists)
        XCTAssertTrue(app.staticTexts["Direct address"].exists)
    }

    @MainActor
    func testNeedsApproval() {
        let app = open("approval")
        XCTAssertEqual(stateText(app), "Signed in. The admin of your tailnet must approve this iPhone.")
        XCTAssertFalse(app.buttons["tailscale-sign-in"].exists)
        XCTAssertTrue(app.staticTexts["Direct address"].exists)
    }

    @MainActor
    func testConnectedCarriesTheTraffic() {
        let app = open("connected")
        XCTAssertEqual(stateText(app), "Connected to example.ts.net as 100.64.0.9")
        XCTAssertEqual(app.switches["tailscale-switch"].value as? String, "1")
        // The route changed with no new pairing: the sheet names the built-in route, and Chat is still there.
        XCTAssertTrue(app.staticTexts["Built-in Tailscale"].waitForExistence(timeout: 3))
        let route = app.staticTexts.matching(NSPredicate(format: "label == 'Built-in Tailscale'"))
        XCTAssertTrue(route.count >= 2, "the Route value and the row label")
        XCTAssertTrue(app.staticTexts["Not needed"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 5))
        // The facts and the response time come again over the new route.
        XCTAssertTrue(app.staticTexts["Mac mini · Dispatch 4.22.0"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["No answer"].exists)
        XCTAssertTrue(app.buttons["tailscale-sign-out"].exists)
    }

    @MainActor
    func testSignedInAndOff() {
        let app = open("stopped")
        XCTAssertEqual(stateText(app), "Off. You stay signed in to Tailscale.")
        XCTAssertTrue(app.buttons["tailscale-sign-out"].exists)
        XCTAssertTrue(app.staticTexts["Direct address"].exists)
    }

    @MainActor
    func testFailedWithTheReason() {
        let app = open("failed")
        XCTAssertEqual(stateText(app), "Tailscale failed: The node cannot reach the Tailscale server")
        XCTAssertTrue(app.staticTexts["Direct address"].exists)
    }

    @MainActor
    func testSignOutGoesBackToTheDirectRoute() {
        let app = open("connected")
        XCTAssertTrue(app.staticTexts["Not needed"].waitForExistence(timeout: 3))
        app.buttons["tailscale-sign-out"].tap()
        XCTAssertTrue(app.staticTexts["Sign out of Tailscale?"].waitForExistence(timeout: 3))
        app.buttons["Sign Out"].tap()
        XCTAssertTrue(app.staticTexts["Direct address"].waitForExistence(timeout: 5))
        XCTAssertEqual(stateText(app), "Off. Not signed in to Tailscale.")
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 5))
    }
}
