import XCTest

/// The model sheet of screen 4 in the scene `chat`.
final class ModelSheetUITests: XCTestCase {
    private var log: URL!

    private func launch() -> XCUIApplication {
        log = FileManager.default.temporaryDirectory.appendingPathComponent("requests-\(UUID().uuidString).log")
        let app = XCUIApplication()
        // A fixed clock: the fixture's usage is from 14:40 UTC, and a figure older than 15 minutes gets "· N h ago".
        app.launchArguments = ["-scene", "chat", "-requestLog", log.path, "-now", "2026-12-09T14:41:00Z"]
        app.launch()
        return app
    }

    private var requests: [String] { ((try? String(contentsOf: log, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init) }

    @MainActor
    func testAPickCallsThePut() {
        let app = launch()
        let pill = app.buttons["model-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        XCTAssertEqual(pill.value as? String, "Opus")
        pill.tap()
        let sonnet = app.buttons["model-sonnet"]
        XCTAssertTrue(sonnet.waitForExistence(timeout: 3))
        sonnet.tap()
        let put = expectation(for: NSPredicate { _, _ in self.requests.contains(#"PUT /api/endless/settings {"model":"sonnet"}"#) }, evaluatedWith: nil)
        wait(for: [put], timeout: 5)
        app.buttons["sheet-close"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'model-pill' AND value == 'Sonnet'")).firstMatch.waitForExistence(timeout: 3))
    }

    @MainActor
    func testTheSectionsAndTheUsage() {
        let app = launch()
        app.buttons["model-pill"].tap()
        for t in ["MODEL", "ACCOUNT", "EFFORT", "Fast mode", "Ultra 1", "Team", "Ultra 2"] {
            XCTAssertTrue(app.staticTexts[t].waitForExistence(timeout: 3), t)
        }
        XCTAssertEqual(app.descendants(matching: .any)["usage-ultra-2"].label, "5h 96% · wk 71%")
        XCTAssertTrue(app.buttons["harness-codex"].exists)
        app.buttons["effort-low"].tap()
        let put = expectation(for: NSPredicate { _, _ in self.requests.contains(#"PUT /api/endless/settings {"effort":"low"}"#) }, evaluatedWith: nil)
        wait(for: [put], timeout: 5)
        app.buttons["account-ultra-1"].tap()
        let account = expectation(for: NSPredicate { _, _ in self.requests.contains(#"PUT /api/endless/settings {"accountId":"ultra-1"}"#) }, evaluatedWith: nil)
        wait(for: [account], timeout: 5)
    }
}
