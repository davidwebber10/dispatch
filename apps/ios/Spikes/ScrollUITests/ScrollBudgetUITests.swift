import XCTest

final class ScrollBudgetUITests: XCTestCase {
    @MainActor
    func run(_ layout: String) -> (long: Int, total: Int) {
        let app = XCUIApplication(); app.launchArguments = ["-layout", layout]; app.launch()
        let list = app.collectionViews.firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: 20))
        for _ in 0..<30 { list.swipeUp(velocity: .fast) }
        for _ in 0..<30 { list.swipeDown(velocity: .fast) }
        let label = app.staticTexts["frame-meter"].label                // "long=N total=M worst=X"
        print("SPIKE-C \(layout): \(label)")
        let attachment = XCTAttachment(string: "\(layout): \(label)")
        attachment.lifetime = .keepAlways
        add(attachment)
        return parse(label)
    }

    func parse(_ summary: String) -> (long: Int, total: Int) {
        var values: [String: Int] = [:]
        for part in summary.split(separator: " ") {
            let kv = part.split(separator: "=")
            if kv.count == 2 { values[String(kv[0])] = Int(Double(kv[1]) ?? -1) }
        }
        return (values["long"] ?? -1, values["total"] ?? -1)
    }

    @MainActor func testListLayout()     { let r = run("list");     XCTAssertGreaterThan(r.total, 600); XCTAssertLessThanOrEqual(r.long, 2) }
    @MainActor func testMeasuredLayout() { let r = run("measured"); XCTAssertGreaterThan(r.total, 600); XCTAssertLessThanOrEqual(r.long, 2) }
}
