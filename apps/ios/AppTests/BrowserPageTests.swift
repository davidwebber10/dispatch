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
}
