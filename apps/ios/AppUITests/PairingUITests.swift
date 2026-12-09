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
        alert.buttons["Cancel"].tap()
        XCTAssertFalse(app.descendants(matching: .any)["chat-root"].waitForExistence(timeout: 1))
        app.buttons["Connect"].tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        alert.buttons["Pair anyway"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-root"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testARevokedPhoneShowsPairingWithTheAddressKept() {
        let app = XCUIApplication.launch(scene: "revoked")
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
        app.buttons["Type the address"].tap()
        XCTAssertEqual(app.textFields["Address"].value as? String, "http://mini.tail1a2b.ts.net:3456")
    }
}
