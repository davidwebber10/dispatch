import XCTest
import UIKit
import ObjectiveC

/// XCTest waits for the app to be idle before and after each event, so a tap never comes while a list still moves from
/// a fling. For the time of `body` that wait does nothing (the runner's own class, by name: a test-only measure).
/// False: this Xcode has another wait, so the tap came after the list stopped.
@MainActor
@discardableResult
func withoutIdleWaits(_ body: () -> Void) -> Bool {
    var saved: [(Method, IMP)] = []
    var count: UInt32 = 0
    if let cls = NSClassFromString("XCUIApplicationProcess"), let list = class_copyMethodList(cls, &count) {
        for n in 0..<Int(count) {
            let name = NSStringFromSelector(method_getName(list[n]))
            guard name.lowercased().contains("quiescence") else { continue }
            let types = method_getTypeEncoding(list[n]).map { String(cString: $0) } ?? ""
            guard name.hasPrefix("waitForQuiescenceIncludingAnimationsIdle:"), types.hasPrefix("v") else { continue }
            let imp: IMP
            switch name.filter({ $0 == ":" }).count {
            case 1: imp = imp_implementationWithBlock({ (_: AnyObject, _: Bool) in } as @convention(block) (AnyObject, Bool) -> Void)
            case 2: imp = imp_implementationWithBlock({ (_: AnyObject, _: Bool, _: Bool) in } as @convention(block) (AnyObject, Bool, Bool) -> Void)
            default: continue
            }
            saved.append((list[n], method_setImplementation(list[n], imp)))
        }
        free(list)
    }
    body()
    for (method, imp) in saved { method_setImplementation(method, imp) }
    return !saved.isEmpty
}

final class TranscriptUITests: XCTestCase {
    /// Scene "chat": the rows of screens 1 and 2 after the recorded rows.
    @MainActor
    func testTheRowsOfTheChatScene() {
        let app = XCUIApplication.launch(scene: "chat")
        // A row is one VoiceOver element: the owner's bubble reads "You: <text>"; a reply reads its blocks, its code
        // block as "Code, <language>" (Task 34; its Copy is an action of the row: AccessibilityTests).
        XCTAssertTrue(app.descendants(matching: .any)["You: Notify me when it is done."].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Release note 4.22.0"].exists)                  // the thread card
        let reply = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Code, bash. ./bin/dispatch access'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 3))
        // The text on the pasteboard is checked in MarkdownRendererTests.testCopyPutsTheCodeOnThePasteboard: a read of
        // the app's pasteboard from this runner process shows the system's "Allow Paste" alert and blocks the test.
    }

    /// A long press on a row gives Copy and Share.
    @MainActor
    func testALongPressGivesCopyAndShare() {
        let app = XCUIApplication.launch(scene: "chat")
        let bubble = app.descendants(matching: .any)["You: Notify me when it is done."].firstMatch
        XCTAssertTrue(bubble.waitForExistence(timeout: 5))
        bubble.press(forDuration: 1.0)
        XCTAssertTrue(app.buttons["Share"].waitForExistence(timeout: 3) || app.staticTexts["Share"].exists)
        XCTAssertTrue(app.buttons["Copy"].exists || app.staticTexts["Copy"].exists)
    }

    /// A tap on the round button while the list still moves from a fling takes the list to the newest row.
    @MainActor
    func testTheLatestButtonWorksWhileTheListMoves() throws {
        let app = XCUIApplication.launch(scene: "chat-2000")
        XCTAssertTrue(app.descendants(matching: .any)["transcript"].waitForExistence(timeout: 10))
        let fling = {
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
            from.press(forDuration: 0.01, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0)
        }
        fling(); fling()
        let button = app.buttons["scroll-to-latest"]
        XCTAssertTrue(button.waitForExistence(timeout: 5), "the list is away from its bottom")
        let frame = button.frame
        let spot = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY))
        Thread.sleep(forTimeInterval: 2)                     // the list is at rest
        let moved = withoutIdleWaits {
            fling()                                          // the list moves again
            spot.tap()                                       // XCTest does not wait for the list to rest
        }
        try XCTSkipUnless(moved, "this Xcode's wait for an idle app has another name")
        Thread.sleep(forTimeInterval: 4)
        XCTAssertFalse(button.exists, "the list is at the newest row, so the button is hidden")
    }
}
