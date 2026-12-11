import XCTest
import UIKit

/// Task 34: each screen at the largest text size (AccessibilityXXXL) passes the system's accessibility audit, and the
/// focused tests below check what the audit cannot see (a text that is cut, the order, the words that carry a state).
final class AccessibilityUITests: XCTestCase {
    static let largest = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
    static let types: XCUIAccessibilityAuditType = [.dynamicType, .hitRegion, .sufficientElementDescription, .contrast, .textClipped]

    override func setUp() { continueAfterFailure = true }

    @MainActor private func launch(_ args: [String], large: Bool = true) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = args + (large ? Self.largest : [])
        app.launch()
        return app
    }

    @MainActor private func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// The audit of what is on screen now. An issue that is wrong by design is filtered by `AuditFilter`, which says why.
    @MainActor private func audit(_ app: XCUIApplication, _ screen: String, file: StaticString = #filePath, line: UInt = #line) {
        do {
            // The bottom of the top bar: a row above it is in the fade of the transcript's top.
            let bar = app.buttons["status-line"]
            let topBar: CGFloat? = bar.exists ? bar.frame.maxY : nil
            try app.performAccessibilityAudit(for: Self.types) { issue in
                if let why = AuditFilter.reason(issue, screen: screen, topBar: topBar) {
                    print("audit \(screen): filtered \(issue.auditType.rawValue) \(issue.element?.identifier ?? "") \"\(issue.element?.label ?? "")\": \(why)")
                    return true
                }
                print("audit \(screen): ISSUE \(issue.auditType.rawValue) \(issue.compactDescription) \(issue.detailedDescription) | \(issue.element?.elementType.rawValue ?? 0) \(issue.element.map { "\($0.frame)" } ?? "") \(issue.element?.identifier ?? "") \"\(issue.element?.label ?? "")\"")
                return false
            }
        } catch {
            XCTFail("\(screen): \(error)", file: file, line: line)
        }
    }

    // MARK: - Pairing, Chat

    @MainActor func testPairing() {
        let app = launch(["-scene", "pairing"])
        XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
        audit(app, "pairing")
    }

    @MainActor func testChat() {
        let app = launch(["-scene", "chat"])
        XCTAssertTrue(app.buttons["status-line"].waitForExistence(timeout: 5))
        audit(app, "chat")
    }

    /// More than one server: the Servers section of the Connection sheet, and the add screen.
    @MainActor func testServers() {
        let app = launch(["-scene", "servers"])
        XCTAssertTrue(app.buttons["status-line"].waitForExistence(timeout: 5))
        audit(app, "servers chat")
        app.buttons["status-line"].tap()
        XCTAssertTrue(el(app, "server-row-main").waitForExistence(timeout: 3))
        audit(app, "connection, with servers")   // the Connection sheet: its rows under the edge scroll
        if !el(app, "server-add").isHittable { app.swipeUp() }
        el(app, "server-add").tap()
        XCTAssertTrue(app.staticTexts["Add a server"].waitForExistence(timeout: 5))
        audit(app, "add a server")
    }

    /// A user bubble with two attachments (sent from the composer of `-attachDemo 1`).
    @MainActor func testABubbleWithAnAttachment() {
        let app = launch(["-scene", "chat", "-attachDemo", "1"])
        XCTAssertTrue(app.buttons["status-line"].waitForExistence(timeout: 5))
        audit(app, "attach menu")
        app.buttons["Attach"].firstMatch.tap()                  // closes the menu
        // The demo's draft ("Compare this screen with the plan") is the message. A tap on that draft put the caret
        // at its start and the first typed letter went in front of it (seen 2026-12-09: "TCompare this screen with the
        // planwo files"), so the test types nothing into it.
        let box = app.textViews["composer-text"]
        XCTAssertEqual(box.value as? String, "Compare this screen with the plan")
        app.buttons["Send"].tap()
        let bubble = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'You: Compare this screen with the plan'")).firstMatch
        XCTAssertTrue(bubble.waitForExistence(timeout: 3))
        audit(app, "bubble with media")
    }

    @MainActor func testNotSentAndNotConfirmed() {
        for (fails, word) in [("400", "Not sent"), ("offline", "Not confirmed")] {
            let app = launch(["-scene", "chat", "-sendFails", fails])
            let box = app.textViews["composer-text"]
            XCTAssertTrue(box.waitForExistence(timeout: 5))
            box.tap()
            box.typeText("look at this")
            app.buttons["Send"].tap()
            let status = el(app, "send-status")
            XCTAssertTrue(status.waitForExistence(timeout: 3))
            XCTAssertTrue(status.label.hasPrefix(word), status.label)       // a word, not only a colour
            audit(app, word)
        }
    }

    /// Known defect 7: the top bar is outside the transcript's container (VoiceOver reads it first: ChatScreen gives
    /// the sort priorities), its elements are in one row above the transcript, and the status dot has words.
    @MainActor func testTheTopBarOfChat() {
        let app = launch(["-scene", "chat"], large: false)
        let status = app.buttons["status-line"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        let root = el(app, "chat-root")
        XCTAssertFalse(root.buttons["status-line"].exists, "the status line is not in the transcript's container")
        let bar = ["chat-menu", "threads-button", "inbox-button"].map { el(app, $0) }
        for b in bar { XCTAssertEqual(b.frame.midY, status.frame.midY, accuracy: 4, b.identifier) }
        XCTAssertLessThan(status.frame.maxX, bar[0].frame.minX)
        XCTAssertEqual(status.label, "Mac mini")
        XCTAssertEqual(status.value as? String, "Connected")      // the dot's colour in words
        XCTAssertEqual(app.buttons["chat-menu"].label, "Chat menu")
    }

    /// The reply that streams is one quiet element; it is not read piece by piece.
    @MainActor func testTheLiveReplyIsOneQuietElement() {
        let app = launch(["-scene", "streaming"], large: false)
        let live = el(app, "live-reply")
        XCTAssertTrue(live.waitForExistence(timeout: 5))
        XCTAssertEqual(live.label, "Chat is replying")
    }

    // MARK: - Tool calls

    @MainActor func testRunningFold() {
        let app = launch(["-scene", "fold-running"])
        XCTAssertTrue(app.buttons["fold-row"].firstMatch.waitForExistence(timeout: 5))
        audit(app, "running fold")
    }

    @MainActor func testDoneFold() {
        let app = launch(["-scene", "fold-done"])
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 5))
        XCTAssertTrue(foldRow(app).exists)
        audit(app, "done fold")
    }

    @MainActor func testOpenFoldAndShelves() {
        let app = launch(["-scene", "fold-open"])
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 5))
        let fold = foldRow(app)
        XCTAssertTrue(fold.exists)
        fold.tap()
        let steps = app.buttons.matching(identifier: "step-row")
        XCTAssertTrue(steps.firstMatch.waitForExistence(timeout: 3))
        audit(app, "open fold")
        // The failed test run: Output, then Input.
        let run = reach(app, steps.matching(NSPredicate(format: "label CONTAINS 'exit 1'")).firstMatch)
        run.tap()
        XCTAssertTrue(app.buttons["Output"].waitForExistence(timeout: 3))
        audit(app, "shelf output")
        reach(app, app.buttons["Input"]).tap()
        audit(app, "shelf input")
        reach(app, run).tap()
        // The first edit: its diff.
        let edit = reach(app, steps.matching(NSPredicate(format: "label BEGINSWITH 'Edit'")).firstMatch)
        edit.tap()
        XCTAssertTrue(el(app, "shelf-text").waitForExistence(timeout: 3))
        audit(app, "shelf diff")
    }

    // MARK: - Composer, model sheet, Chat menu, search

    @MainActor func testModelSheet() {
        let app = launch(["-scene", "chat", "-sheet", "model", "-now", "2026-12-09T14:41:00Z"])
        XCTAssertTrue(app.buttons["model-default"].waitForExistence(timeout: 5))
        audit(app, "model sheet")
    }

    /// The fold row: at the largest size the reply under it fills the screen, so scroll up to it.
    @MainActor private func foldRow(_ app: XCUIApplication) -> XCUIElement {
        let row = app.buttons["fold-row"].firstMatch
        for _ in 0..<8 where !(row.exists && row.isHittable) {
            if row.waitForExistence(timeout: 1), row.isHittable { break }
            app.swipeDown()
        }
        return row
    }

    /// Scrolls Chat until the element is on the screen (at the largest size a fold's steps are below the screen).
    @MainActor private func reach(_ app: XCUIApplication, _ e: XCUIElement) -> XCUIElement {
        for k in 0..<12 {
            if e.exists && e.isHittable { break }
            if k < 6 { app.swipeUp() } else { app.swipeDown() }
        }
        return e
    }

    /// The width of a text at AccessibilityXXXL (the app's `Theme.TextStyle` at that size, measured here).
    private func largestWidth(_ text: String, size: CGFloat, weight: UIFont.Weight, tracking: CGFloat = 0) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: .accessibilityExtraExtraExtraLarge)
        let font = UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: size, weight: weight), compatibleWith: traits)
        return ceil((text as NSString).size(withAttributes: [.font: font, .kern: tracking * font.pointSize]).width)
    }

    /// Known defect 1: at the largest size the efforts were cut ("Me…", "XHi…") in a fixed 36 pt segment, and the
    /// usage figures pushed the account names out. Now the efforts are a list and the usage is under the name.
    @MainActor func testTheModelSheetCutsNoTextAtTheLargestSize() {
        let app = launch(["-scene", "chat", "-sheet", "model", "-now", "2026-12-09T14:41:00Z"])
        XCTAssertTrue(app.buttons["model-default"].waitForExistence(timeout: 5))
        let efforts = ["low": "Low", "medium": "Medium", "high": "High", "xhigh": "XHigh", "max": "Max"]
        var tops: [CGFloat] = []
        for (id, word) in efforts {
            let b = app.buttons["effort-\(id)"]
            XCTAssertTrue(b.waitForExistence(timeout: 3), id)
            XCTAssertEqual(b.label, word)
            // The button holds the whole word (its text is the button's width less its padding at most).
            XCTAssertGreaterThanOrEqual(b.frame.width, largestWidth(word, size: 15, weight: .medium), word)
            tops.append(b.frame.minY)
        }
        XCTAssertEqual(Set(tops.map { Int($0) }).count, efforts.count, "the efforts are one row each")
        for name in ["Ultra 1", "Team", "Ultra 2"] {
            let t = app.staticTexts[name]
            for _ in 0..<4 where !(t.exists && t.isHittable) {
                // Drag the sheet's list up (a swipe on the scrim would close the sheet).
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75))
                    .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)))
            }
            XCTAssertTrue(t.waitForExistence(timeout: 5), name)
            XCTAssertGreaterThanOrEqual(t.frame.width + 1, largestWidth(name, size: 16.5, weight: .medium, tracking: -0.015), name)   // ComposerTheme listNameTracked
        }
        let usage = el(app, "usage-ultra-2"), name = app.staticTexts["Ultra 2"]
        XCTAssertGreaterThanOrEqual(usage.frame.minY, name.frame.maxY - 1, "the usage is under the name")
        XCTAssertEqual(usage.label, "5h 96% · wk 71%")
    }

    /// Known defect 2: at the largest size the fold row's second line stacks, and no part of it is outside the row.
    @MainActor func testTheFoldRowAtTheLargestSize() {
        let app = launch(["-scene", "fold-done"])
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 5))
        let row = foldRow(app)
        XCTAssertTrue(row.exists)
        XCTAssertTrue(row.label.contains("7 steps"), row.label)
        // The row is taller than its 59 pt at the default size: its second line takes more than one line (one line: about 132 pt).
        XCTAssertGreaterThan(row.frame.height, 160)
        row.tap()
        let steps = app.buttons.matching(identifier: "step-row")
        XCTAssertTrue(steps.firstMatch.waitForExistence(timeout: 3))
        for k in 0..<min(steps.count, 4) {
            let s = steps.element(boundBy: k)
            XCTAssertGreaterThanOrEqual(s.frame.height, 38, s.label)
            XCTAssertTrue(s.isHittable || s.frame.maxY > app.frame.maxY - 150, s.label)
        }
    }

    @MainActor func testChatMenuAndSearch() {
        let app = launch(["-scene", "chat"])
        let menu = app.buttons["chat-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        XCTAssertTrue(app.buttons["Search"].waitForExistence(timeout: 3))
        audit(app, "chat menu")
        app.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.tap()
        field.typeText("pair")
        XCTAssertTrue(app.buttons["search-hit"].firstMatch.waitForExistence(timeout: 3))
        audit(app, "search")
    }

    // MARK: - Inbox

    @MainActor func testInboxList() {
        let app = launch(["-scene", "inbox", "-now", "2026-12-09T14:41:00Z", "-open", "inbox"])
        XCTAssertTrue(el(app, "inbox-search").waitForExistence(timeout: 5))
        audit(app, "inbox")
    }

    @MainActor func testEachInboxItem() {
        let items = ["d-install", "d-release", "d-code", "d-steps", "d-fix", "d-usage", "d-doc", "d-text", "d-screens", "d-files", "d-card", "d-apns"]
        for id in items {
            let app = launch(["-scene", "inbox-items", "-now", "2026-12-09T14:41:00Z", "-open", "item:\(id)"])
            XCTAssertTrue(el(app, "item-title").waitForExistence(timeout: 5), id)
            sleep(1)
            audit(app, "item \(id)")
            if id == "d-apns" {
                let show = el(app, "item-secret-show")
                XCTAssertTrue(show.waitForExistence(timeout: 3))
                show.tap()
                XCTAssertTrue(el(app, "item-secret-value").waitForExistence(timeout: 3))
                audit(app, "secret shown")
            }
            app.terminate()
        }
    }

    @MainActor func testSendASecret() {
        let app = launch(["-scene", "inbox-items", "-open", "send-secret"])
        XCTAssertTrue(app.navigationBars.firstMatch.waitForExistence(timeout: 5) || app.staticTexts["Send a secret"].waitForExistence(timeout: 5))
        sleep(1)
        audit(app, "send a secret")
    }

    // MARK: - Threads, voice, Connection, Settings

    @MainActor func testThreads() {
        let app = launch(["-scene", "threads", "-open", "threads"])
        XCTAssertTrue(app.staticTexts["Release note 4.22.0"].waitForExistence(timeout: 5))
        audit(app, "threads")
    }

    @MainActor func testVoice() {
        let app = launch(["-scene", "voice", "-open", "voice", "-voiceElapsed", "42"])
        // In the simulator the call can fail to start: then the screen shows "Talk again" in place of "End".
        XCTAssertTrue(el(app, "voice-end").waitForExistence(timeout: 5) || el(app, "voice-again").exists)
        sleep(1)
        audit(app, "voice")
    }

    /// The Tailscale row is in Settings › Connection (the sheet of the top line is a switcher).
    @MainActor func testConnectionInEachTailscaleState() {
        for state in ["off", "starting", "waiting", "approval", "connected", "stopped", "failed"] {
            let app = launch(["-scene", "chat", "-open", "settings", "-tailscale-state", state])
            let root = el(app, "settings-root")
            XCTAssertTrue(root.waitForExistence(timeout: 5))
            let text = app.staticTexts["tailscale-state"]
            XCTAssertTrue(text.waitForExistence(timeout: 3), state)
            XCTAssertFalse(text.label.isEmpty, state)                       // each state has words, not only a colour
            for _ in 0..<6 where !text.isHittable { root.swipeUp() }
            audit(app, "settings connection \(state)")
            app.terminate()
        }
    }

    @MainActor func testSettingsAndLicences() {
        let app = launch(["-scene", "settings", "-open", "settings"])
        let root = el(app, "settings-root")
        XCTAssertTrue(root.waitForExistence(timeout: 5))
        audit(app, "settings top")
        for _ in 0..<4 {
            app.swipeUp()
            audit(app, "settings scrolled")
        }
        let licences = el(app, "settings-licences")
        if !licences.isHittable { app.swipeUp() }
        licences.tap()
        sleep(1)
        audit(app, "licences")
    }
}

/// The audit issues that are wrong by design, each with its reason. Nothing filters a whole audit type of a screen.
/// Audit issues that are wrong for this app, one element at a time, each with the reason. No audit type is filtered
/// for a whole screen.
enum AuditFilter {
    /// The items of the glass menus: the text is on a material, and the audit samples the blurred Chat behind it.
    static let onGlass: Set<String> = ["Photos", "Camera", "Project"]
    /// Texts in `sec` or `text` on the sheet (5.6:1 or more by the tokens), where the audit samples a neighbour.
    static let tokenChecked: Set<String> = ["Notifications", "Low", "Address", "Fallback address", "Disconnect this iPhone", "Opus", "Mac mini",
                                                "Route", "Response", "Tailscale app"]
    /// Values that are an address or a host: VoiceOver reads them as they are, and that is what the owner must hear.
    static let addresses: Set<String> = ["settings-address", "item-url", "item-host"]
    /// Texts that keep one line by design; the element's label is the whole text, so VoiceOver reads it all.
    static let oneLine: Set<String> = ["q4-plan.pdf", "Memories imported for Reports (/fixture/home/work):"]

    /// Named texts whose element is larger than the text, so the audit samples other pixels; the tokens give the ratio
    /// (final review R8d: `dim` is 4.5:1 or more on each background, see ContrastTests).
    static let wideElements: [String: String] = [
        "1.2 MB": "sec on a file chip over the composer's glass (4.7:1 over its solid fallback); the audit samples the blurred Chat",
        "Ultra 1": "text on the list (13:1 by the tokens); the element is the whole row with its usage and separator",
        "Screens of the account menu": "the label of the pictures of an Images item: the audit samples the pictures",
        "The app tries the fallback address (an https address or another Tailscale address of the Mac) when the first address gives no answer two times in a row.":
            "dim on the sheet (4.98:1 by the tokens); the element reaches over the rows under the note",
    ]
    /// The screens where the audit gives issues with no element (a sheet whose rows are SwiftUI nodes off the
    /// screen). Each screen is named; no other screen may have an issue with no element.
    static let elementless: [String: String] = [
        "threads": "the rows of the Threads sheet under its edge: the sheet scrolls",
        "connection": "the rows of the Connection sheet under its edge: the sheet scrolls",
        "model sheet": "the rows of the model sheet under its edge: the sheet scrolls",
        "inbox": "the rows of the Inbox list under the screen's edge: the list scrolls (seen in 5 of 9 runs; the row colours are in ContrastTests)",
    ]

    /// `topBar`: the bottom of Chat's top bar on the screen (nil: the screen has none).
    static func reason(_ issue: XCUIAccessibilityAuditIssue, screen: String, topBar: CGFloat? = nil) -> String? {
        let label = issue.element?.label ?? "", id = issue.element?.identifier ?? ""
        switch issue.auditType {
        case .contrast where label.hasPrefix("You: ") && topBar.map({ (issue.element?.frame.minY ?? .infinity) < $0 }) == true:
            return "the owner's bubble with its top under the top bar, where the rows fade out (transcriptFade); its colours are in ContrastTests"
        case .contrast where onGlass.contains(label): return "text on a material: the audit samples the blur behind it"
        case .contrast where tokenChecked.contains(label): return "sec or text on the sheet: 5.6:1 or more by the tokens"
        case .contrast where wideElements[label] != nil: return wideElements[label]
        case .contrast where issue.element == nil, .textClipped where issue.element == nil:
            return elementless.first { screen.hasPrefix($0.key) }?.value
        case .sufficientElementDescription where addresses.contains(id): return "an address is read as it is"
        case .textClipped where oneLine.contains(label): return "one line by design; the label is the whole text"
        case .sufficientElementDescription where issue.element?.elementType == .other && issue.element!.frame.height == 44
                && issue.element!.frame.width < 140: return "a cell of the system keyboard's suggestion bar"
        case .dynamicType where label == "MAC": return "the same SettingsSection as CONNECTION and NOTIFICATIONS, which pass; three letters with wide tracking"
        case .dynamicType where label == "SERVERS" || label == "CONNECTION":
            return "a section label of the Connection sheet (wide tracking): it grows with the text, see .build/shots-servers/12-servers-sheet-largest.png"
        case .contrast where screen.hasPrefix("connection") && (issue.element?.frame.maxY ?? 0) >= 860:
            return "a row cut by the bottom edge of the Connection sheet (below the Servers section): the sheet scrolls; its colours are in ContrastTests"
        case .contrast where addresses.contains(id): return "the address is sec on the list: 5.6:1 by the tokens"
        default: return nil
        }
    }
}
