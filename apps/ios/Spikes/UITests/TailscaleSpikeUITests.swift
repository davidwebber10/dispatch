import XCTest

final class TailscaleSpikeUITests: XCTestCase {
    @MainActor
    func testLoginURLAppears() {
        let app = XCUIApplication(); app.launch()
        let url = app.staticTexts["login-url"]
        XCTAssertTrue(url.waitForExistence(timeout: 30))
        XCTAssertTrue(url.label.hasPrefix("https://login.tailscale.com/"))
    }
}
