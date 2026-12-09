import XCTest

/// The whole flow against a real, isolated daemon (Task 36). `scripts/e2e.sh` starts the daemon with a stand-in
/// `claude`, makes a project with one thread (bell on) and two Inbox items (a command and a secret), adds one photo
/// to the simulator, and gives the address and a pairing code in `E2E_ADDRESS` and `E2E_CODE`. With no
/// `E2E_ADDRESS` (the normal suite) the test is skipped.
///
/// Each step waits on a state of the screen, never on a fixed time.
final class EndToEndUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor
    func testTheWholeFlow() throws {
        let env = ProcessInfo.processInfo.environment
        guard let address = env["E2E_ADDRESS"], !address.isEmpty else { throw XCTSkip("No E2E_ADDRESS: run scripts/e2e.sh.") }
        let code = try XCTUnwrap(env["E2E_CODE"], "E2E_CODE is not set")
        let app = XCUIApplication()
        app.launchArguments = ["-resetState", "1"]
        app.launch()

        // Pair: type the address and the code.
        step("pair")
        let typeAddress = app.buttons["Type the address"]
        XCTAssertTrue(typeAddress.waitForExistence(timeout: 10))
        typeAddress.tap()
        let addressField = app.textFields["Address"]
        XCTAssertTrue(addressField.waitForExistence(timeout: 5))
        addressField.tap()
        addressField.typeText(address)
        let codeField = app.textFields["Code"]
        // A tap during the keyboard's change can miss the field: type only when it has the focus, and check the text.
        for _ in 0..<3 where !((codeField.value as? String).map { $0.count >= 8 && !$0.contains("XXXX") } ?? false) {
            codeField.tap()
            guard wait(3, { (codeField.value(forKey: "hasKeyboardFocus") as? Bool) == true }) else { continue }
            codeField.typeText(code)
        }
        XCTAssertTrue((codeField.value as? String).map { $0.count >= 8 && !$0.contains("XXXX") } ?? false, "the code did not go in the field")
        app.buttons["Connect"].tap()
        XCTAssertTrue(el(app, "chat-root").waitForExistence(timeout: 15), "Chat did not open after the pairing")
        XCTAssertTrue(app.buttons["status-line"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["status-line"].label.isEmpty)

        // Notifications: the app asks after the first pairing; the system asks after that.
        step("notifications permission")
        let turnOn = el(app, "push-turn-on")
        if turnOn.waitForExistence(timeout: 5) {
            turnOn.tap()
            let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Allow"]
            if allow.waitForExistence(timeout: 5) { allow.tap() }
            XCTAssertTrue(waitGone(turnOn, 5))
        }

        // Send; the stand-in streams, calls Read /etc/hosts, and answers.
        step("send")
        let message = el(app, "composer-text")
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        message.tap()
        message.typeText("Read the hosts file")
        app.buttons["Send"].tap()
        // The stand-in answers in about 2 s: the reply can push the bubble off the screen before a check sees it.
        XCTAssertTrue(app.buttons["Talk to Chat"].waitForExistence(timeout: 30), "the turn did not end")
        XCTAssertTrue(text(app, "What I found").waitForExistence(timeout: 10), "the reply is not on screen")
        let transcript = el(app, "transcript")
        let fold = app.buttons["fold-row"].firstMatch
        for _ in 0..<6 where !(text(app, "Read the hosts file").exists && fold.exists && fold.isHittable) { transcript.swipeDown() }
        XCTAssertTrue(text(app, "Read the hosts file").exists, "the sent message is not in the transcript")
        XCTAssertTrue(fold.exists, "no fold row: no tool call came")

        // The fold and the shelf of its step.
        step("fold and shelf")
        fold.tap()
        XCTAssertTrue(wait { (fold.value as? String) == "expanded" }, "the fold did not open")
        let stepRow = app.buttons["step-row"].firstMatch
        XCTAssertTrue(stepRow.waitForExistence(timeout: 5))
        stepRow.tap()
        XCTAssertTrue(app.buttons["Output"].waitForExistence(timeout: 5), "the shelf did not open")
        XCTAssertTrue(el(app, "shelf-text").waitForExistence(timeout: 5))
        stepRow.tap()
        XCTAssertTrue(waitGone(app.buttons["Output"], 5))
        fold.tap()
        XCTAssertTrue(wait { (fold.value as? String) == "collapsed" })

        // Stop a turn that runs (the stand-in counts slowly when a message says "slowly").
        step("stop")
        message.tap()
        message.typeText("Count slowly to four hundred")
        app.buttons["Send"].tap()
        let stop = app.buttons["Stop"]
        XCTAssertTrue(stop.waitForExistence(timeout: 15), "no Stop button while the turn runs")
        stop.tap()
        XCTAssertTrue(app.buttons["Talk to Chat"].waitForExistence(timeout: 20), "the turn did not stop")

        // Attach a photo and send it.
        step("attach")
        app.buttons["Attach"].tap()
        let photos = el(app, "attach-photos")
        XCTAssertTrue(photos.waitForExistence(timeout: 5))
        photos.tap()
        // The system picker (iOS 26): a grid of photos, and "Done" when one is picked.
        let picked = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        XCTAssertTrue(picked.waitForExistence(timeout: 15), "the photo picker shows no photo")
        picked.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()     // the grid is in another process: not "hittable"
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(wait(5) { done.exists && done.isEnabled }, "the picker has no Done")
        done.tap()
        XCTAssertTrue(el(app, "attachment-image").waitForExistence(timeout: 10), "the photo is not in the composer")
        message.tap()
        message.typeText("With a picture")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.buttons["Talk to Chat"].waitForExistence(timeout: 30), "the turn of the picture did not end")
        XCTAssertTrue(findInTranscript(app, "With a picture"), "the message with the picture is not in the transcript")

        // Search for a word of the first message, jump to it, and come back. The flow has fewer rows than a page (60),
        // so the window of the jump is the tail: the app scrolls to the row and offers the arrow to the newest
        // message, not "Back to latest" (that pill is for a window that is not the tail; SearchUITests has it).
        step("search")
        app.buttons["chat-menu"].tap()
        app.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("hosts file")
        let hit = app.buttons.matching(NSPredicate(format: "identifier == 'search-hit' AND label CONTAINS 'Read the'")).firstMatch
        XCTAssertTrue(hit.waitForExistence(timeout: 10), "search did not find the first message")
        hit.tap()
        let first = text(app, "Read the hosts file")
        XCTAssertTrue(wait(10) { first.exists && first.isHittable }, "the jump did not show the first message")
        let back = app.buttons["Back to latest"]
        let arrow = el(app, "scroll-to-latest")
        XCTAssertTrue(wait(10) { back.exists || (arrow.exists && arrow.isHittable) }, "no way back to the newest message")
        (back.exists ? back : arrow).tap()
        XCTAssertTrue(wait(10) { let p = text(app, "With a picture"); return p.exists && p.isHittable }, "the newest rows are not back")

        // The Inbox: the list, a command item, a secret item, and Send a secret.
        step("inbox")
        app.buttons["inbox-button"].tap()
        XCTAssertTrue(app.staticTexts["Inbox"].waitForExistence(timeout: 10))
        let command = app.staticTexts["E2E build"].firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 10), "the command item is not listed")
        command.tap()
        XCTAssertTrue(el(app, "item-command").waitForExistence(timeout: 10), "the command item did not open")
        el(app, "item-back").tap()
        let secret = app.staticTexts["E2E token"].firstMatch
        XCTAssertTrue(secret.waitForExistence(timeout: 10), "the secret item is not listed")
        secret.tap()
        let show = el(app, "item-secret-show")
        XCTAssertTrue(show.waitForExistence(timeout: 10), "the secret item did not open")
        show.tap()
        // The app asks the system for the owner (Face ID or the passcode). On a phone with no passcode it shows its
        // refusal text; this simulator asks for a passcode in a system sheet, which takes any text.
        let refusal = text(app, "Set a passcode on this iPhone to see a secret.")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let passcode = springboard.secureTextFields.firstMatch
        XCTAssertTrue(wait(10) { refusal.exists || passcode.exists }, "the app neither asked for the owner nor said why not")
        if passcode.exists {
            print("E2E note: the system asked for the passcode")
            passcode.typeText("1234\n")
            XCTAssertTrue(wait(10) { refusal.exists || el(app, "item-secret-hide").exists }, "no value and no refusal after the passcode")
            print("E2E note: after the passcode: \(el(app, "item-secret-hide").exists ? "the value shows" : "the refusal text")")
        }
        el(app, "item-back").tap()

        step("send a secret")
        let sendSecret = app.buttons["Send a secret"]
        XCTAssertTrue(sendSecret.waitForExistence(timeout: 5))
        sendSecret.tap()
        let name = el(app, "secret-name-field")
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("E2E key")
        let value = el(app, "secret-value-field")
        value.tap()
        value.typeText("sk-test-EXAMPLE-not-a-key")
        let forMenu = el(app, "secret-for")
        XCTAssertTrue(wait(10) { !forMenu.label.contains("Loading") }, "the projects did not load")
        forMenu.tap()
        let project = app.buttons["E2E Project"].firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        project.tap()
        el(app, "secret-send").tap()
        let id = el(app, "secret-id")
        XCTAssertTrue(id.waitForExistence(timeout: 10), "no secret id")
        XCTAssertEqual(id.label.split(separator: " ").count, 6, "the id is not 6 characters: \(id.label)")
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(waitGone(id, 5), "the sheet did not close")
        let backToChat = app.buttons["Chat"].firstMatch
        XCTAssertTrue(wait(5) { backToChat.exists && backToChat.isHittable })
        backToChat.tap()
        XCTAssertTrue(wait(5) { app.buttons["threads-button"].isHittable && !app.staticTexts["E2E build"].exists }, "the Inbox did not close")

        // The Threads sheet lists the project's thread.
        step("threads")
        let threads = app.buttons["threads-button"]
        XCTAssertTrue(threads.waitForExistence(timeout: 10))
        threads.tap()
        XCTAssertTrue(app.staticTexts["E2E thread"].firstMatch.waitForExistence(timeout: 10), "the thread is not listed")
        // The sheet closes with a tap on the dimmed Chat above it.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        XCTAssertTrue(wait(5) { !app.staticTexts["E2E thread"].exists && app.buttons["chat-menu"].isHittable }, "the Threads sheet did not close")

        // A cold start with the stored credential. The address is plain http on the direct route, so the app
        // must get a good proof from the real daemon (POST /api/access/prove) before it sends its cookie.
        // A turn that runs shows that the daemon took a send that carried the cookie.
        step("cold start and proof")
        app.terminate()
        app.launchArguments = []
        app.launch()
        let afterRestart = el(app, "composer-text")
        XCTAssertTrue(afterRestart.waitForExistence(timeout: 20), "no Chat after a cold start")
        XCTAssertFalse(text(app, "Another machine answers").exists, "the real daemon did not prove the address")
        afterRestart.tap()
        afterRestart.typeText("Count slowly to four hundred")
        app.buttons["Send"].tap()
        let stopAgain = app.buttons["Stop"]
        XCTAssertTrue(stopAgain.waitForExistence(timeout: 20), "no turn ran after a cold start: the proof or the send failed")
        stopAgain.tap()
        XCTAssertTrue(app.buttons["Talk to Chat"].waitForExistence(timeout: 20), "the turn did not stop after a cold start")
        XCTAssertFalse(text(app, "Not sent").exists, "the send after a cold start failed")

        // Settings: the Mac's name and version; then Disconnect this iPhone.
        step("settings")
        XCTAssertTrue(app.buttons["chat-menu"].waitForExistence(timeout: 10))
        app.buttons["chat-menu"].tap()
        app.buttons["chat-menu-settings"].tap()
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 10))
        let version = el(app, "settings-mac-version")
        XCTAssertTrue(version.waitForExistence(timeout: 5))
        XCTAssertTrue(wait(10) { version.label.range(of: #"\d+\.\d+\.\d+"#, options: .regularExpression) != nil }, "no version of the Mac: \(version.label)")
        // The real daemon has each capability of 4.22.0: no "Update Dispatch on the Mac" line.
        XCTAssertFalse(el(app, "settings-update").exists, "the app asks for an update of a daemon that has each capability")
        let macName = el(app, "settings-name")
        XCTAssertTrue(macName.exists)
        XCTAssertFalse(((macName.value as? String) ?? "").isEmpty && (macName.placeholderValue ?? "").isEmpty, "no name of the Mac")

        step("disconnect")
        let disconnect = el(app, "settings-disconnect")
        for _ in 0..<6 where !disconnect.isHittable { root.swipeUp() }
        disconnect.tap()
        let confirm = app.buttons["Disconnect"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 15), "the pairing screen did not come back")
        XCTAssertFalse(el(app, "pairing-disconnect-notice").exists, "the Mac did not answer the Disconnect")
        step("done")
    }

    // MARK: - Helpers

    /// A failure keeps a picture of the screen and the element tree in the result bundle (`xcresulttool export attachments`).
    override func record(_ issue: XCTIssue) {
        var issue = issue
        let (png, text) = MainActor.assumeIsolated { (XCUIScreen.main.screenshot().pngRepresentation, XCUIApplication().debugDescription) }
        let shot = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        shot.name = "screen at the failure"
        shot.lifetime = .keepAlways
        issue.add(shot)
        let tree = XCTAttachment(string: text)
        tree.name = "element tree at the failure"
        tree.lifetime = .keepAlways
        issue.add(tree)
        // The simulator shares the Mac's disk: e2e.sh gives a folder for the two files.
        if let dir = ProcessInfo.processInfo.environment["E2E_ARTIFACTS"], !dir.isEmpty {
            try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("failure.png"))
            try? Data(text.utf8).write(to: URL(fileURLWithPath: dir).appendingPathComponent("failure-tree.txt"))
        }
        super.record(issue)
    }

    private func step(_ name: String) { print("E2E step: \(name)") }

    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// An element whose label is `t` (a cell of the transcript is not always a static text).
    @MainActor private func text(_ app: XCUIApplication, _ t: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", t)).firstMatch
    }

    /// Scrolls the transcript up (a few swipes) until a row with the label `t` exists. The stand-in answers in about
    /// 2 s, so a reply can push a new bubble off the screen before a check sees it.
    @MainActor private func findInTranscript(_ app: XCUIApplication, _ t: String) -> Bool {
        let row = text(app, t)
        for _ in 0..<8 where !row.exists { el(app, "transcript").swipeDown() }
        return row.waitForExistence(timeout: 2)
    }

    @MainActor private func waitGone(_ e: XCUIElement, _ t: TimeInterval) -> Bool {
        let x = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: e)
        return XCTWaiter.wait(for: [x], timeout: t) == .completed
    }

    @MainActor private func wait(_ seconds: TimeInterval = 5, _ check: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { if check() { return true }; RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return check()
    }
}
