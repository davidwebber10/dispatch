import XCTest

final class LaunchUITests: XCTestCase {
    @MainActor
    func testTheAppStarts() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.otherElements["root"].waitForExistence(timeout: 10))
    }
}
