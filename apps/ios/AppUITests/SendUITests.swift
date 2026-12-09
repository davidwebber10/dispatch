import XCTest

/// Task 26 in the scene `chat`: a send shows at once; with no network it says "Not confirmed", and Send again sends the same
/// `clientId` again; Discard removes it.
final class SendUITests: XCTestCase {
    private var log: URL!

    private func launch(_ extra: [String] = []) -> XCUIApplication {
        log = FileManager.default.temporaryDirectory.appendingPathComponent("requests-\(UUID().uuidString).log")
        let app = XCUIApplication()
        app.launchArguments = ["-scene", "chat", "-requestLog", log.path] + extra
        app.launch()
        return app
    }

    /// The `clientId` of each send in the request log.
    private var sentIds: [String] {
        ((try? String(contentsOf: log, encoding: .utf8)) ?? "").split(separator: "\n").compactMap { line -> String? in
            guard line.hasPrefix("POST /api/endless/send "), let json = line.dropFirst("POST /api/endless/send ".count).data(using: .utf8),
                  let o = try? JSONSerialization.jsonObject(with: json) as? [String: Any] else { return nil }
            return o["clientId"] as? String
        }
    }

    private func send(_ app: XCUIApplication, _ text: String) {
        let box = app.textViews["composer-text"]
        XCTAssertTrue(box.waitForExistence(timeout: 5))
        box.tap()
        box.typeText(text)
        app.buttons["Send"].tap()
    }

    @MainActor
    func testTheBubbleShowsAtOnce() {
        let app = launch()
        send(app, "Is the release note done?")
        XCTAssertTrue(app.descendants(matching: .any)["You: Is the release note done?"].firstMatch.waitForExistence(timeout: 1))
        XCTAssertFalse(app.descendants(matching: .any)["send-status"].exists)
        let sent = expectation(for: NSPredicate { _, _ in self.sentIds.count == 1 }, evaluatedWith: nil)
        wait(for: [sent], timeout: 5)
        XCTAssertEqual(sentIds.first?.count, 36)
    }

    @MainActor
    func testNoNetworkSaysNotSentAndRetryKeepsTheId() {
        let app = launch(["-sendFails", "offline"])
        send(app, "hello from the train")
        let status = app.descendants(matching: .any)["send-status"]
        XCTAssertTrue(status.waitForExistence(timeout: 3))
        XCTAssertEqual(status.label, "Not confirmed")
        let retry = app.buttons["send-retry"]
        XCTAssertTrue(retry.exists)
        XCTAssertEqual(retry.label, "Send again")
        XCTAssertTrue(app.buttons["send-discard"].exists)
        retry.tap()
        let twice = expectation(for: NSPredicate { _, _ in self.sentIds.count == 2 }, evaluatedWith: nil)
        wait(for: [twice], timeout: 5)
        XCTAssertEqual(Set(sentIds).count, 1)                                  // the same clientId: the daemon cannot start two turns
        XCTAssertTrue(status.waitForExistence(timeout: 3))
        app.buttons["send-discard"].tap()
        XCTAssertFalse(app.descendants(matching: .any)["You: hello from the train"].firstMatch.waitForExistence(timeout: 1))
    }

    @MainActor
    func testARefusalSaysWhy() {
        let app = launch(["-sendFails", "400"])
        send(app, "look at this")
        let status = app.descendants(matching: .any)["send-status"]
        XCTAssertTrue(status.waitForExistence(timeout: 3))
        XCTAssertEqual(status.label, "Not sent: unsupported image type: image/tiff")
    }
}
