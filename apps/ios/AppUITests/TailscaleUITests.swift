import XCTest

/// The "Built-in Tailscale" row of Settings › Connection in each state, through a stand-in node
/// (DEBUG: `-scene chat -tailscale-state <name>`). The sheet of Chat's top line has no Tailscale row: it is a switcher.
final class TailscaleUITests: XCTestCase {
    @MainActor
    private func open(_ state: String?) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat", "-open", "settings"] + (state.map { ["-tailscale-state", $0] } ?? [])
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["settings-root"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Route"].waitForExistence(timeout: 3))
        return app
    }

    /// Settings closes; Chat's top line says that the link is up (its value is the dot's state in words).
    @MainActor
    private func chatIsConnected(_ app: XCUIApplication) {
        app.descendants(matching: .any)["settings-back"].firstMatch.tap()
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        let up = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'Connected'"), object: line)
        XCTAssertEqual(XCTWaiter.wait(for: [up], timeout: 5), .completed, "\(line.value ?? "")")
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
        // Settings says that this build has none, in place of the switch.
        XCTAssertEqual(app.staticTexts["settings-tailscale"].label, "This build has no built-in Tailscale.")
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
        // The facts and the response time come again over the new route.
        let version = app.descendants(matching: .any)["settings-mac-version"].firstMatch
        let facts = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == '4.22.0'"), object: version)
        XCTAssertEqual(XCTWaiter.wait(for: [facts], timeout: 5), .completed, version.label)
        let response = app.staticTexts["response-value"]
        let answered = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label ENDSWITH ' ms'"), object: response)
        XCTAssertEqual(XCTWaiter.wait(for: [answered], timeout: 5), .completed, response.label)
        XCTAssertFalse(app.staticTexts["No answer"].exists)
        XCTAssertTrue(app.buttons["tailscale-sign-out"].exists)
        chatIsConnected(app)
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
        chatIsConnected(app)
    }
}
