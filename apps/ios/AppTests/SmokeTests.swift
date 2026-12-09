import XCTest
import DispatchKit
@testable import DispatchApp

final class SmokeTests: XCTestCase {
    func testTheAppLinksDispatchKit() {
        XCTAssertEqual(DispatchKit.userAgent(version: "1.0"), "Dispatch-iOS/1.0 (iPhone)")
    }
}
