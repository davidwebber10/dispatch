import XCTest

extension XCUIApplication {
    /// The app on a scene of `Fixtures/Scenes` (DEBUG).
    static func launch(scene: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", scene]
        app.launch()
        return app
    }
}

final class PairingUITests: XCTestCase {
    @MainActor
    func testTypeTheAddressAndTheCode() {
        let app = XCUIApplication.launch(scene: "pairing")
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("mini.tail1a2b.ts.net:3456")
        app.textFields["Code"].tap();  app.textFields["Code"].typeText("ABCD-2345")
        app.buttons["Connect"].tap()
        let ok = app.descendants(matching: .any)["chat-root"].waitForExistence(timeout: 5)
        if !ok { print("TREE-DUMP\n\(app.debugDescription)") }
        XCTAssertTrue(ok)
    }

    @MainActor
    func testAWrongCodeSaysSo() {
        let app = XCUIApplication.launch(scene: "pairing")
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("mini.tail1a2b.ts.net:3456")
        app.textFields["Code"].tap();  app.textFields["Code"].typeText("ZZZZ-2222")
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.staticTexts["That code is not correct, or it is too old. Make a new code on the Mac."].waitForExistence(timeout: 5))
    }

    @MainActor
    func testAPastedPairingLinkFillsBoth() {
        let app = XCUIApplication.launch(scene: "pairing")
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("http://mini.tail1a2b.ts.net:3456/#code=ABCD-2345")
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-root"].waitForExistence(timeout: 5))
    }

    /// Review C8: a Mac with Dispatch 4.21 says what to do, and the pairing does not loop.
    @MainActor
    func testA4_21MacSaysUpdate() {
        let app = XCUIApplication.launch(scene: "pairing-421")
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("mini.tail1a2b.ts.net:3456")
        app.textFields["Code"].tap();  app.textFields["Code"].typeText("ABCD-2345")
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.staticTexts["Update Dispatch on the Mac to 4.22.0 or later"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any)["chat-root"].exists)
    }

    /// Review C10: a pasted link to a public address in plain HTTP asks first; Cancel pairs nothing.
    @MainActor
    func testAPublicPlainHTTPLinkAsksFirst() {
        let app = XCUIApplication.launch(scene: "pairing")
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("http://203.0.113.9:3456/#code=ABCD-2345")
        app.buttons["Connect"].tap()
        let question = "This address is not encrypted and is not on your tailnet or your Wi-Fi network. The code and your messages could be read on the way. Pair anyway?"
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label == %@", question)).firstMatch.exists)   // > 128 characters: no plain query
        // Review 3, DA-1: the parsed address, not the text of the link.
        XCTAssertTrue(alert.staticTexts["203.0.113.9:3456"].exists)
        XCTAssertFalse(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "#code=")).firstMatch.exists)
        alert.buttons["Cancel"].tap()
        XCTAssertFalse(app.descendants(matching: .any)["chat-root"].waitForExistence(timeout: 1))
        app.buttons["Connect"].tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        alert.buttons["Pair anyway"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-root"].waitForExistence(timeout: 5))
    }

    /// Security review 2, B5: a plain-http address (any host) shows one quiet line under the address; https shows none.
    @MainActor
    func testAPlainHTTPAddressShowsOneQuietLine() {
        let app = XCUIApplication.launch(scene: "pairing")
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        let line = app.staticTexts["Not encrypted. Pair only on a network that you trust."]
        XCTAssertFalse(line.exists)
        address.tap();  address.typeText("http://192.168.1.20:3456")
        XCTAssertTrue(line.waitForExistence(timeout: 2), "no line for a LAN address in plain http")
        XCTAssertEqual(app.staticTexts.matching(identifier: "plain-http-note").count, 1)
        address.clearAndType(app, "https://mac.example.com")
        XCTAssertFalse(line.waitForExistence(timeout: 1), "a line for an https address")
        address.clearAndType(app, "mini.tail1a2b.ts.net:3456")
        XCTAssertTrue(line.waitForExistence(timeout: 2), "no line for a tailnet name in plain http")
        XCTAssertFalse(app.alerts.firstMatch.exists)
    }

    @MainActor
    func testARevokedPhoneShowsPairingWithTheAddressKept() {
        let app = XCUIApplication.launch(scene: "revoked")
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
        app.buttons["Type the address"].tap()
        XCTAssertEqual(app.textFields["Address"].value as? String, "http://mini.tail1a2b.ts.net:3456")
    }
}

extension XCUIElement {
    /// Deletes the text of a field (the cursor at its end) and types new text.
    func clearAndType(_ app: XCUIApplication, _ text: String) {
        coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        let old = (value as? String) ?? ""
        typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count) + text)
    }
}
