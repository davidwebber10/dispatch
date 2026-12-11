import XCTest

/// More than one server (scene `servers`: "Mac mini" active, "Studio" in the list). Each test also writes pictures to
/// `apps/ios/.build/shots-servers/` (git-ignored) for the report.
final class ServersUITests: XCTestCase {
    static let largest = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
    static let studio = "2f0c6b7e-41aa-4d8e-9c3a-0d5e6f7a8b9c"

    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ extra: [String] = [], scene: String = "servers") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", scene] + extra
        app.launch()
        return app
    }

    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// A picture of the screen into `.build/shots-servers/<name>.png`.
    @MainActor private func shot(_ name: String) {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(".build/shots-servers", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
    }

    @MainActor private func openServers(_ app: XCUIApplication) {
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(line.label.contains("Mac mini"), line.label)
        line.tap()
        XCTAssertTrue(el(app, "server-row-main").waitForExistence(timeout: 3))
    }

    /// The servers of Settings (Rename, Disconnect and Remove live there): the switcher of the top line, then its
    /// "Settings" row. Settings sits over the switcher, which has `server-row-…` too: each query is in `settings-root`.
    @MainActor private func openSettingsServers(_ app: XCUIApplication) -> XCUIElement {
        openServers(app)
        let open = el(app, "connection-settings")
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        open.tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        XCTAssertTrue(root.descendants(matching: .any)["server-row-main"].firstMatch.waitForExistence(timeout: 3))
        return root
    }

    @MainActor private func inRoot(_ root: XCUIElement, _ id: String) -> XCUIElement { root.descendants(matching: .any)[id].firstMatch }

    /// The sheet of the top line is a switcher: the servers, "Add a server" and "Settings". No menu on a row, no
    /// "Connected" tile, no rows of the link, no "Disconnect this iPhone" (they are in Settings).
    @MainActor func testTheSwitcherIsOnlyTheList() {
        for (size, suffix) in [([String](), ""), (Self.largest, "-largest")] {
            let app = launch(size)
            openServers(app)
            let main = el(app, "server-row-main"), studio = el(app, "server-row-\(Self.studio)")
            XCTAssertTrue(studio.exists)
            XCTAssertTrue(el(app, "server-add").exists)
            XCTAssertTrue(el(app, "connection-settings").exists)
            XCTAssertFalse(el(app, "server-more-main").exists, "a row of the switcher has a menu")
            XCTAssertFalse(el(app, "server-more-\(Self.studio)").exists, "a row of the switcher has a menu")
            XCTAssertFalse(app.staticTexts["Connected"].exists)
            XCTAssertFalse(app.staticTexts["Route"].exists)
            XCTAssertFalse(app.staticTexts["Connection"].exists)
            XCTAssertFalse(app.staticTexts["Disconnect this iPhone"].exists)
            XCTAssertFalse(app.buttons["Disconnect this iPhone"].exists)
            XCTAssertFalse(el(app, "response-value").exists)
            // A row keeps the size of a touch target, and its check mark is at the row's right edge (no hole).
            XCTAssertGreaterThanOrEqual(main.frame.height, 44)
            XCTAssertEqual(main.frame.width, studio.frame.width, accuracy: 1)
            // "Settings" is the last row, under "Add a server".
            XCTAssertLessThan(el(app, "server-add").frame.maxY, el(app, "connection-settings").frame.minY)
            // The panel hangs from the top line: no grabber, no "Servers" label.
            XCTAssertFalse(app.staticTexts["Servers"].exists || app.staticTexts["SERVERS"].exists, "the dropdown has a label")
            if suffix.isEmpty { dropdownHangsUnderTheTopLine(app) }
            sleep(1)
            shot(suffix.isEmpty ? "50-dropdown-two-servers" : "53-dropdown-two-servers-largest")
            if !suffix.isEmpty {
                // At the largest size the panel scrolls: its last row can be reached.
                let settings = el(app, "connection-settings")
                for _ in 0..<4 where !settings.isHittable { main.swipeUp() }
                XCTAssertTrue(settings.isHittable, "the last row of the panel cannot be reached")
                sleep(1)
                shot("53b-dropdown-two-servers-largest-scrolled")
            }
            app.terminate()
        }
    }

    /// The switcher is a dropdown under the top line, in the top part of the screen; a tap on the scrim under it closes it.
    @MainActor private func dropdownHangsUnderTheTopLine(_ app: XCUIApplication) {
        let main = el(app, "server-row-main"), line = app.buttons["status-line"]
        let screen = app.windows.firstMatch.frame
        XCTAssertLessThan(main.frame.minY, screen.height * 0.4, "the panel is not at the top: \(main.frame)")
        XCTAssertGreaterThan(main.frame.minY, line.frame.maxY, "the panel is over the top line")
        // A row of the panel starts at the line's left edge or near it (the panel grows out of the server's name).
        XCTAssertEqual(main.frame.minX, line.frame.minX, accuracy: 24)
    }

    @MainActor func testATapUnderTheDropdownClosesIt() {
        let app = launch()
        openServers(app)
        dropdownHangsUnderTheTopLine(app)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.92)).tap()
        XCTAssertTrue(el(app, "server-row-main").waitForNonExistence(timeout: 3), "a tap under the panel did not close it")
        // And a drag up on the panel closes it too.
        openServers(app)
        let settings = el(app, "connection-settings")
        settings.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.02)))
        XCTAssertTrue(el(app, "server-row-main").waitForNonExistence(timeout: 3), "a drag up did not close the panel")
    }

    /// A scene with one server: the switcher is its row, "Add a server" and "Settings".
    @MainActor func testTheSwitcherWithOneServer() {
        let app = launch(scene: "chat")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        XCTAssertTrue(el(app, "server-row-main").waitForExistence(timeout: 3))
        XCTAssertTrue(el(app, "server-add").exists)
        XCTAssertTrue(el(app, "connection-settings").exists)
        XCTAssertFalse(app.staticTexts["Connected"].exists)
        dropdownHangsUnderTheTopLine(app)
        sleep(1)
        shot("51-dropdown-one-server")
    }

    /// A problem (a machine that is not the Mac answers): its header, its words and its actions above the list.
    @MainActor func testTheSwitcherWithAProblem() {
        for (size, suffix) in [([String](), ""), (Self.largest, "-largest")] {
            let app = launch(size, scene: "not-my-mac")
            let line = app.buttons["status-line"]
            XCTAssertTrue(line.waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts["Not your Mac"].waitForExistence(timeout: 5))
            line.tap()
            let header = app.staticTexts["Not connected"]
            XCTAssertTrue(header.waitForExistence(timeout: 3))
            XCTAssertTrue(el(app, "proof-text").exists)
            XCTAssertTrue(el(app, "proof-try-again").exists)
            let main = el(app, "server-row-main")
            XCTAssertTrue(main.exists)
            XCTAssertLessThan(header.frame.maxY, main.frame.minY)
            sleep(1)
            shot("52-dropdown-problem\(suffix)")
            app.terminate()
        }
    }

    /// Settings › Connection: Route, Response and Tailscale app, then the Tailscale row and Notifications.
    @MainActor func testSettingsConnectionPicture() {
        for (size, suffix) in [([String](), ""), (Self.largest, "-largest")] {
            let app = launch(size + ["-open", "settings"])
            let root = el(app, "settings-root")
            XCTAssertTrue(root.waitForExistence(timeout: 5))
            let response = inRoot(root, "response-value")
            XCTAssertTrue(response.waitForExistence(timeout: 3))
            let route = root.staticTexts["Route"].firstMatch
            let label = root.staticTexts.matching(NSPredicate(format: "label ==[c] 'connection'")).firstMatch
            XCTAssertTrue(label.exists)
            // Slow steps with no fling (a swipe goes past the section at random): up while the section's label is
            // below the place under the top bar, down when it went above it.
            let top = el(app, "settings-back").frame.maxY + 24
            let origin = app.coordinate(withNormalizedOffset: .zero)
            func step(_ dy: CGFloat) {
                origin.withOffset(CGVector(dx: app.frame.midX, dy: app.frame.midY))
                    .press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: app.frame.midX, dy: app.frame.midY + dy)),
                           withVelocity: .slow, thenHoldForDuration: 0.4)
            }
            for _ in 0..<30 {
                let y = label.frame.minY
                if y > top + 160 { step(-min(y - top, app.frame.height * 0.4)) }
                else if y < top - 10 { step(min(top - y, app.frame.height * 0.4)) }
                else { break }
            }
            XCTAssertTrue(route.isHittable, "Route is not on screen")
            sleep(1)
            shot("33-settings-connection\(suffix)")
            app.terminate()
        }
    }

    /// The thread page's sheet: a small status sheet (the header, Route, Response, Tailscale app), no list of servers.
    @MainActor func testTheThreadPageStatusSheet() {
        let app = launch(["-now", "2026-12-09T14:41:00Z"], scene: "threads")
        app.buttons["threads-button"].tap()
        let row = app.staticTexts["Release note 4.22.0"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        XCTAssertTrue(app.buttons["thread-close"].waitForExistence(timeout: 3))
        // Chat's top line is under the page: the page's own is the one that can be tapped.
        let line = app.buttons.matching(identifier: "status-line").allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(line)
        line?.tap()
        XCTAssertTrue(app.staticTexts["Route"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Response"].exists)
        XCTAssertTrue(app.staticTexts["Tailscale app"].exists)
        XCTAssertTrue(el(app, "response-value").exists)
        XCTAssertTrue(app.staticTexts["Connected"].exists || app.staticTexts["Not connected"].exists
                      || app.staticTexts["Connecting"].exists || app.staticTexts["Reconnecting"].exists, "the header")
        XCTAssertFalse(el(app, "server-row-main").exists)
        XCTAssertFalse(el(app, "connection-settings").exists, "Settings opens under the thread page")
        XCTAssertFalse(app.staticTexts["Disconnect this iPhone"].exists)
        XCTAssertFalse(app.buttons["Disconnect this iPhone"].exists)
        XCTAssertFalse(app.staticTexts["Signed in as"].exists)
        XCTAssertFalse(app.staticTexts["Notifications"].exists)
        sleep(1)
        // The status panel hangs under the page's own top line.
        let pageLine = app.buttons.matching(identifier: "status-line").allElementsBoundByIndex.first { $0.isHittable || $0.frame.minY >= 0 }
        let route = app.staticTexts["Route"]
        XCTAssertLessThan(route.frame.minY, app.windows.firstMatch.frame.height * 0.5, "the panel is not at the top: \(route.frame)")
        if let pageLine { XCTAssertGreaterThan(route.frame.minY, pageLine.frame.maxY) }
        shot("54-thread-dropdown")
    }

    /// Settings shows the same "Servers" section first (the owner looked for the servers there): each server, the
    /// active one marked, and "Add a server". A tap on another server closes Settings and switches to it.
    @MainActor func testSettingsShowsTheServers() {
        let app = launch()
        openServers(app)
        let open = el(app, "connection-settings")
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        open.tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        let main = root.descendants(matching: .any)["server-row-main"].firstMatch
        let studio = root.descendants(matching: .any)["server-row-\(Self.studio)"].firstMatch
        XCTAssertTrue(main.waitForExistence(timeout: 3), "Settings has no row of the active server")
        XCTAssertTrue(main.label.hasSuffix(", active"), main.label)
        XCTAssertTrue(studio.exists && studio.label.hasSuffix(", not active"), studio.label)
        XCTAssertTrue(root.descendants(matching: .any)["server-add"].firstMatch.exists)
        // The section is the first one: above the field of the name.
        XCTAssertLessThan(main.frame.minY, root.descendants(matching: .any)["settings-name"].firstMatch.frame.minY)
        sleep(1)
        shot("25-settings-servers")
        studio.tap()
        XCTAssertTrue(root.waitForNonExistence(timeout: 3), "a switch must close Settings")
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        let switched = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS 'Studio'"), object: line)
        XCTAssertEqual(XCTWaiter.wait(for: [switched], timeout: 5), .completed, line.label)
    }

    /// A name typed in Settings keeps its space while the owner types (the field follows the saved name only when
    /// the name changed outside the field), and the row of the section above shows the new name.
    @MainActor func testANameTypedInSettingsKeepsItsSpaceAndTheRowFollows() {
        let app = launch(["-open", "settings"])
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 5))
        let field = root.textFields["settings-name"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        // The text sits at the right edge of the field: a tap there puts the cursor after it.
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40))
        field.typeText("Home Mac")
        XCTAssertEqual(field.value as? String, "Home Mac")
        let main = root.descendants(matching: .any)["server-row-main"].firstMatch
        XCTAssertTrue(main.label.hasPrefix("Home Mac, "), main.label)
    }

    @MainActor func testSettingsShowsTheServersAtTheLargestText() {
        let app = launch(Self.largest + ["-open", "settings"])
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 5))
        XCTAssertTrue(root.descendants(matching: .any)["server-row-main"].firstMatch.waitForExistence(timeout: 3))
        sleep(1)
        shot("25-settings-servers-largest")
    }

    @MainActor func testTheListShowsEachServer() {
        let app = launch()
        XCTAssertTrue(app.buttons["status-line"].waitForExistence(timeout: 5))
        sleep(1)
        shot("01-top-line")
        openServers(app)
        let main = el(app, "server-row-main"), studio = el(app, "server-row-\(Self.studio)")
        XCTAssertTrue(main.label.hasPrefix("Mac mini, ") && main.label.hasSuffix(", active") && main.label.contains("mini.tail1a2b.ts.net"), main.label)
        XCTAssertTrue(studio.label.hasPrefix("Studio, ") && studio.label.hasSuffix(", not active") && studio.label.contains("studio.example.com"), studio.label)
        XCTAssertTrue(el(app, "server-add").exists)
        XCTAssertFalse(app.staticTexts["Connection"].exists, "the switcher has the rows of the link")
        shot("02-servers-sheet")
    }

    @MainActor func testATapSwitchesTheServer() {
        let app = launch()
        openServers(app)
        el(app, "server-row-\(Self.studio)").tap()
        let line = app.buttons["status-line"]
        XCTAssertTrue(el(app, "server-add").waitForNonExistence(timeout: 3), "a switch did not close the panel")
        XCTAssertTrue(app.staticTexts["Studio"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Nightly render")).firstMatch.waitForExistence(timeout: 5),
                      "Studio's conversation is not on screen")
        XCTAssertTrue(line.label.contains("Studio"), line.label)
        shot("03-after-switch")
        // And back: Mac mini's rows.
        line.tap()
        XCTAssertTrue(el(app, "server-row-main").waitForExistence(timeout: 3))
        let row = el(app, "server-row-\(Self.studio)").label
        XCTAssertTrue(row.hasPrefix("Studio, ") && row.hasSuffix(", active") && !row.hasSuffix("not active"), row)
        el(app, "server-row-main").tap()
        // Chat opens at its NEWEST rows after a switch: Mac mini's last question and the start of its reply. (An older
        // row, such as the "/etc/hosts" one, is not in the tree then; it was only while a switch put Chat at its oldest rows.)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "How do I pair a second phone?")).firstMatch.waitForExistence(timeout: 5),
                      "Mac mini's newest rows are not on screen")
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Make a pairing code on the Mac.")).firstMatch.exists)
        XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Nightly render")).firstMatch.exists,
                       "Studio's conversation is still on screen")
    }

    @MainActor func testRenameAsksForAName() {
        let app = launch()
        let root = openSettingsServers(app)
        inRoot(root, "server-more-\(Self.studio)").tap()
        app.buttons["Rename"].tap()
        // The prompt's own field (Settings under it has a name field too).
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(app.staticTexts["Name this server"].waitForExistence(timeout: 3))
        XCTAssertEqual(field.value as? String, "Studio")
        shot("04-rename-prompt")
        // A name of another server is refused.
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()     // the caret at the end
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40))
        field.typeText("Mac mini")
        app.alerts.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Another server has the name Mac mini. Choose another name."].waitForExistence(timeout: 3))
        let again = app.alerts.textFields.firstMatch
        again.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()     // the caret at the end
        again.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40))
        again.typeText("Render box")
        app.alerts.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(inRoot(root, "server-row-\(Self.studio)").waitForExistence(timeout: 3))
        let renamed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label BEGINSWITH 'Render box, '"), object: inRoot(root, "server-row-\(Self.studio)"))
        XCTAssertEqual(XCTWaiter.wait(for: [renamed], timeout: 3), .completed, inRoot(root, "server-row-\(Self.studio)").label)
    }

    @MainActor func testAddAServerThenNameIt() {
        let app = launch()
        openServers(app)
        el(app, "server-add").tap()
        XCTAssertTrue(app.staticTexts["Add a server"].waitForExistence(timeout: 5))
        XCTAssertTrue(el(app, "pairing-close").exists)
        shot("05-add-pairing")
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("office.tail1a2b.ts.net:3456")
        app.textFields["Code"].tap();  app.textFields["Code"].typeText("ABCD-2345")
        app.buttons["Connect"].tap()
        let named = app.staticTexts["Name this server"].waitForExistence(timeout: 8)
        if !named { shot("07-add-failed"); print("TREE-DUMP\n\(app.debugDescription)") }
        XCTAssertTrue(named)
        shot("07-add-name-prompt")
        let field = app.textFields.firstMatch
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40) + "Office")
        app.alerts.buttons["Done"].firstMatch.tap()
        let line = app.buttons["status-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        line.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Office, ")).firstMatch.waitForExistence(timeout: 3))
        shot("08-three-servers")
    }

    /// An address of the list is refused before any sign-in (other letter case too).
    @MainActor func testAnAddressOfTheListIsRefused() {
        let app = launch()
        openServers(app)
        el(app, "server-add").tap()
        XCTAssertTrue(app.staticTexts["Add a server"].waitForExistence(timeout: 5))
        app.buttons["Type the address"].tap()
        let address = app.textFields["Address"]
        XCTAssertTrue(address.waitForExistence(timeout: 3))
        address.tap();  address.typeText("MINI.tail1a2b.ts.net:3456")
        app.textFields["Code"].tap();  app.textFields["Code"].typeText("ABCD-2345")
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.staticTexts["This server is in the app already, as Mac mini."].waitForExistence(timeout: 5))
        shot("06-add-refused")
    }

    @MainActor func testTheCloseButtonOfAddKeepsTheList() {
        let app = launch()
        openServers(app)
        el(app, "server-add").tap()
        XCTAssertTrue(el(app, "pairing-close").waitForExistence(timeout: 5))
        el(app, "pairing-close").tap()
        openServers(app)
        XCTAssertEqual(app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "server-row-")).count, 2)
    }

    @MainActor func testDisconnectOfAServerThatIsNotActive() {
        let app = launch()
        let root = openSettingsServers(app)
        inRoot(root, "server-more-\(Self.studio)").tap()
        app.buttons["Disconnect"].tap()
        XCTAssertTrue(app.staticTexts["Disconnect this iPhone from Studio?"].waitForExistence(timeout: 3))
        shot("09-disconnect-question")
        app.sheets.buttons["Disconnect"].firstMatch.tap()
        let studio = inRoot(root, "server-row-\(Self.studio)")
        let gone = NSPredicate(format: "exists == false")
        expectation(for: gone, evaluatedWith: studio)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(inRoot(root, "server-row-main").exists)
    }

    /// The largest text size: the sheet, the prompt and the add screen. Pictures only, the audit is in AccessibilityUITests.
    /// Deviation (a): a server whose capability list has no `apns-from-v1` has a calm hint in its row.
    @MainActor func testAnOldDaemonHasTheUpdateHint() {
        let app = launch(["-serverOld", Self.studio])
        openServers(app)
        // The row is one element (its children are joined): the hint is in its label.
        let studio = el(app, "server-row-\(Self.studio)")
        XCTAssertTrue(studio.waitForExistence(timeout: 3))
        XCTAssertTrue(studio.label.hasSuffix(", Update Dispatch on this Mac to open its notifications here."), studio.label)
        XCTAssertFalse(el(app, "server-row-main").label.contains("Update Dispatch"), el(app, "server-row-main").label)
        shot("15-update-hint")
    }

    /// Review A4: a server of the list that lost its pairing has a mark, and its menu offers Remove.
    @MainActor func testAServerThatLostItsPairingHasAMark() {
        let app = launch(["-serverUnpaired", Self.studio])
        openServers(app)
        let studio = el(app, "server-row-\(Self.studio)")
        XCTAssertTrue(studio.waitForExistence(timeout: 3))
        XCTAssertTrue(studio.label.hasSuffix(", Not paired"), studio.label)
        XCTAssertFalse(el(app, "server-row-main").label.contains("Not paired"))
        shot("16-not-paired-mark")
        el(app, "connection-settings").tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        inRoot(root, "server-more-\(Self.studio)").tap()
        XCTAssertTrue(app.buttons["Remove this server"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["Disconnect"].exists)
        shot("17-not-paired-menu")
    }

    /// Review A11: the active server with no pairing shows its state with Pair again, Switch server and Remove.
    @MainActor func testTheActiveServerWithNoPairingShowsItsState() {
        let app = launch(["-server", Self.studio, "-serverUnpaired", Self.studio])
        let title = el(app, "server-unpaired-title")
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertEqual(title.label, "Studio is not paired")
        // Review 2, design 4: "Pair again", and the address in its own line (the label says both).
        XCTAssertTrue(el(app, "server-pair-again").exists)
        XCTAssertTrue(el(app, "server-pair-again").label.hasPrefix("Pair again, "), el(app, "server-pair-again").label)
        XCTAssertTrue(el(app, "server-pair-again").label.contains("studio.example.com"), el(app, "server-pair-again").label)
        XCTAssertTrue(el(app, "server-switch").exists)
        XCTAssertTrue(el(app, "server-remove").exists)
        shot("18-is-not-paired")
    }

    /// Review 1, finding 11: the Reply that found no server waits in a sheet with "Send to" and "Discard".
    @MainActor func testTheUnsentReplySheet() {
        let app = launch(["-unsentReply", "Ship the build after the tests pass."])
        let text = el(app, "unsent-reply-text")
        XCTAssertTrue(text.waitForExistence(timeout: 5))
        XCTAssertTrue(el(app, "unsent-send-main").exists)
        XCTAssertTrue(el(app, "unsent-send-\(Self.studio)").exists)
        XCTAssertTrue(el(app, "unsent-discard").exists)
        // Review 4, F6: the app's line and the title are two views; VoiceOver reads one sentence.
        let said = el(app, "unsent-reply-to").label
        // Review 5, R5-9: "Notification at <time>. It said: <title>", in any locale's time format.
        XCTAssertTrue(said.hasPrefix("Notification at "), said)
        XCTAssertTrue(said.contains(". It said: Release 4.22.3 is ready for a check: "), said)
        XCTAssertFalse(said.contains("\u{201C}"), said)
        XCTAssertTrue(el(app, "unsent-send-\(Self.studio)").label.hasPrefix("Studio, "), el(app, "unsent-send-\(Self.studio)").label)
        XCTAssertTrue(el(app, "unsent-send-\(Self.studio)").label.contains("studio.example.com"), el(app, "unsent-send-\(Self.studio)").label)
        sleep(1)
        shot("19-unsent-reply")
        el(app, "unsent-discard").tap()
        XCTAssertTrue(text.waitForNonExistence(timeout: 3))
    }

    /// Review 4, F6: a short title needs no cut; the picture of it.
    @MainActor func testTheUnsentReplySheetWithAShortTitle() {
        let app = launch(["-unsentReply", "Ship it.", "-unsentTitle", "Build done"])
        XCTAssertTrue(el(app, "unsent-reply-text").waitForExistence(timeout: 5))
        let said = el(app, "unsent-reply-to").label
        XCTAssertTrue(said.hasPrefix("Notification at "), said)
        XCTAssertTrue(said.hasSuffix(". It said: Build done"), said)
        sleep(1)
        shot("19c-unsent-reply-short-title")
    }

    /// Review 3, B1 and review 4, F2: the list of servers could not be read. One calm line with its way out, which
    /// removes nothing; "Add a server" says why it waits; "Restore the servers" brings Studio back ("Not paired": it
    /// has no sign-in on this iPhone).
    @MainActor func testAListThatCannotBeReadShowsALineAndItsWayOut() {
        let app = launch(["-listUnreadable", "-serverUnpaired", Self.studio])
        openServers(app)
        let line = el(app, "server-list-problem")
        XCTAssertTrue(line.waitForExistence(timeout: 3))
        XCTAssertEqual(line.label, "Dispatch could not read the list of servers.")
        let way = el(app, "server-restore")
        XCTAssertTrue(way.exists)
        XCTAssertEqual(way.label, "Restore the servers")
        XCTAssertFalse(el(app, "server-row-\(Self.studio)").exists)
        sleep(1)
        shot("20-list-problem")
        if !el(app, "server-add").isHittable { app.swipeUp() }
        el(app, "server-add").tap()
        // By its title: the sheet's `isModal` trait makes XCUITest report its first row as an Alert too.
        let notice = app.alerts["Dispatch could not read the list of servers. To add a server, choose Restore the servers first."]
        XCTAssertTrue(notice.waitForExistence(timeout: 3))
        shot("20b-add-while-list-problem")
        notice.buttons["OK"].tap()
        XCTAssertTrue(notice.waitForNonExistence(timeout: 3))
        if !way.isHittable { app.swipeDown() }
        way.tap()
        XCTAssertFalse(app.buttons["Cancel"].waitForExistence(timeout: 1), "the way out asked a question")
        XCTAssertTrue(line.waitForNonExistence(timeout: 5))
        XCTAssertFalse(el(app, "server-restore").exists)
        let studio = el(app, "server-row-\(Self.studio)")
        XCTAssertTrue(studio.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(studio.label.contains("Not paired"), studio.label)
        XCTAssertTrue(el(app, "server-row-main").exists)
        sleep(1)
        shot("23-after-restore")
    }

    /// Review 4, F4: the pairing screen "Connect to your Mac" shows the line and its way out too.
    @MainActor func testThePairingScreenShowsTheListLine() {
        let app = launch(["-listUnreadable", "-serverUnpaired", "main"])
        let line = el(app, "server-list-problem")
        XCTAssertTrue(line.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(el(app, "server-restore").exists)
        sleep(1)
        shot("22-pairing-list-problem")
        el(app, "server-restore").tap()
        XCTAssertTrue(line.waitForNonExistence(timeout: 5))
    }

    static let relaunchMessage = "Dispatch cannot read its settings in this session. Close the app in the app switcher, then open it again. Nothing is removed."

    /// Review 6, R6-1: a process that started locked and still cannot read its list (`-madeLocked`), with `main`'s
    /// address read as absent: the pairing screen gives the instruction and nothing that can pair (picture 24).
    @MainActor func testThePairingScreenOfAProcessThatStartedLockedCannotPair() {
        let app = launch(["-listUnreadable", "-madeLocked", "-mainAddressGone"])
        let lines = el(app, "server-relaunch")
        XCTAssertTrue(lines.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(lines.label, Self.relaunchMessage)
        XCTAssertTrue(app.staticTexts["Close Dispatch and open it again"].exists)
        XCTAssertFalse(app.staticTexts["Connect to your Mac"].exists)
        XCTAssertFalse(app.buttons["Type the address"].exists, "the form can pair")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Camera.' OR label BEGINSWITH 'The camera is off'")).firstMatch.exists,
                       "the scan box shows")
        XCTAssertFalse(el(app, "server-restore").exists)
        sleep(1)
        shot("24-close-and-open")
    }

    @MainActor func testThePairingScreenOfAProcessThatStartedLockedAtTheLargestTextSize() {
        let app = launch(Self.largest + ["-listUnreadable", "-madeLocked", "-mainAddressGone"])
        XCTAssertTrue(el(app, "server-relaunch").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.buttons["Type the address"].exists)
        sleep(1)
        shot("24-close-and-open-largest")
    }

    /// Review 6, R6-1: the Servers row of that state: the two lines and no "Restore the servers"; the menu of `main`
    /// has only Rename; "Add a server" gives the alert (picture 24b).
    @MainActor func testTheServersRowOfAProcessThatStartedLocked() {
        let app = launch(["-listUnreadable", "-madeLocked"])
        openServers(app)
        let lines = el(app, "server-relaunch")
        XCTAssertTrue(lines.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(lines.label, Self.relaunchMessage)
        XCTAssertFalse(el(app, "server-restore").exists)
        sleep(1)
        shot("24b-servers-row")
        el(app, "server-add").tap()
        let alert = app.alerts["Close Dispatch and open it again"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(alert.staticTexts[Self.relaunchMessage].exists)
        XCTAssertEqual(alert.buttons.count, 1)
        alert.buttons["OK"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
        // The row of main has no "more" menu in this state, in Settings either: no Rename, no Disconnect, no Remove.
        XCTAssertTrue(el(app, "server-row-main").exists)
        XCTAssertFalse(el(app, "server-more-main").exists, "main offers its menu")
        el(app, "connection-settings").tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        XCTAssertTrue(inRoot(root, "server-row-main").waitForExistence(timeout: 3))
        XCTAssertFalse(inRoot(root, "server-more-main").exists, "main offers its menu in Settings")
    }

    /// Review 3: the pictures 19 and 20 at the largest text size.
    @MainActor func testTheNewLinesAtTheLargestTextSize() {
        var app = launch(Self.largest + ["-unsentReply", "Ship the build after the tests pass."])
        XCTAssertTrue(el(app, "unsent-reply-text").waitForExistence(timeout: 5))
        XCTAssertTrue(el(app, "unsent-reply-to").label.contains(". It said: Release"))
        sleep(1)
        shot("19-unsent-reply-largest")
        app.terminate()
        app = launch(Self.largest + ["-listUnreadable"])
        openServers(app)
        XCTAssertTrue(el(app, "server-list-problem").waitForExistence(timeout: 3))
        sleep(1)
        shot("20-list-problem-largest")
        XCTAssertTrue(el(app, "server-restore").exists)
    }

    @MainActor func testPicturesAtTheLargestTextSize() {
        // Review 2, design 6: Studio has the update hint, so the sheet has a row of three lines.
        let app = launch(Self.largest + ["-serverOld", Self.studio])
        XCTAssertTrue(app.buttons["status-line"].waitForExistence(timeout: 5))
        sleep(1)
        shot("11-top-line-largest")
        app.buttons["status-line"].tap()
        XCTAssertTrue(el(app, "server-row-main").waitForExistence(timeout: 3))
        shot("12-servers-sheet-largest")
        app.swipeUp()
        shot("12b-servers-sheet-largest-three-lines")
        // Rename is in Settings.
        let open = el(app, "connection-settings")
        if !open.isHittable { app.swipeUp() }
        open.tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 3))
        let more = inRoot(root, "server-more-\(Self.studio)")
        XCTAssertTrue(more.waitForExistence(timeout: 3))
        for _ in 0..<4 where !more.isHittable { root.swipeUp() }
        more.tap()
        app.buttons["Rename"].tap()
        XCTAssertTrue(app.staticTexts["Name this server"].waitForExistence(timeout: 3))
        shot("13-rename-prompt-largest")
        app.alerts.buttons["Done"].firstMatch.tap()
        let add = inRoot(root, "server-add")
        XCTAssertTrue(add.waitForExistence(timeout: 3))
        for _ in 0..<4 where !add.isHittable { root.swipeUp() }
        add.tap()
        XCTAssertTrue(app.staticTexts["Add a server"].waitForExistence(timeout: 5))
        shot("14-add-pairing-largest")
    }
}
