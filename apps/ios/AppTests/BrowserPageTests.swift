import XCTest
import SafariServices
import DispatchKit
@testable import DispatchApp

/// "Open" of a link (review G9d): a Safari page in the app, on the host that the line shows.
@MainActor
final class BrowserPageTests: XCTestCase {
    func testALinkOpensInASafariPageOfTheApp() throws {
        let u = try XCTUnwrap(InboxItem.httpURL("https://bücher.example/a"))
        let page = try XCTUnwrap(BrowserPage.controller(for: u))
        XCTAssertEqual(page.dismissButtonStyle, .close)
        XCTAssertFalse(page.configuration.entersReaderIfAvailable)
    }

    func testTheLinkViewNeverHandsALinkToAnotherApp() throws {
        let src = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../App/Inbox/Kinds/LinkKindView.swift"), encoding: .utf8)
        XCTAssertFalse(src.contains("UIApplication.shared.open"), "open() gives a universal link to another app")
        XCTAssertTrue(src.contains("BrowserPage.open"))
    }

    /// Security A6: the card's link opens the same way as a link item (a universal link cannot take it to another app).
    func testTheCardViewNeverHandsALinkToAnotherApp() throws {
        let src = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../App/Inbox/Kinds/CardKindView.swift"), encoding: .utf8)
        XCTAssertFalse(src.contains("UIApplication.shared.open"), "open() gives a universal link to another app")
        XCTAssertTrue(src.contains("BrowserPage.open"))
        // The card's URL goes through the same policy: http and https only, the host that the button shows.
        XCTAssertNil(InboxItem.httpURL("javascript:alert(1)"))
        XCTAssertNotNil(BrowserPage.controller(for: try XCTUnwrap(InboxItem.httpURL("https://example.com/a"))))
    }
}
