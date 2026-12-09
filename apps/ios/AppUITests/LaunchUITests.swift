import XCTest

final class LaunchUITests: XCTestCase {
    @MainActor
    func testTheAppStarts() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["root"].waitForExistence(timeout: 10))
    }
}
