import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The transcript's bottom inset follows the composer (`ChatBridge.composerInset`, the value of `ComposerInsetKey`).
@MainActor
final class ComposerInsetTests: XCTestCase {
    private var chat: ChatInWindow?

    override func tearDown() async throws {
        chat?.close()
        chat = nil
    }

    private func make() async throws -> ChatInWindow {
        let c = try await ChatInWindow.make()
        chat = c
        c.model.chatBridge.setComposerInset(120)                  // the composer at rest: its height and its gap
        try await Task.sleep(for: .milliseconds(700))
        return c
    }

    /// The bottom of the last row on screen, from the bottom of the window.
    private func lastRowBottom(_ c: TranscriptController) -> CGFloat {
        let cv = c.collectionView!
        let last = cv.layoutAttributesForItem(at: IndexPath(item: c.rows.count - 1, section: 0))!.frame
        return c.view.window!.bounds.maxY - cv.convert(last, to: nil).maxY
    }

    func testTheLastRowStaysAboveTheComposer() async throws {
        let chat = try await make();  let c = chat.controller
        XCTAssertTrue(c.isPinnedToBottom)
        XCTAssertGreaterThanOrEqual(lastRowBottom(c), 120)
        chat.model.chatBridge.setComposerInset(120 + 336)         // the keyboard opens
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertTrue(c.isPinnedToBottom)
        XCTAssertGreaterThanOrEqual(lastRowBottom(c), 456)
        XCTAssertEqual(lastRowBottom(c), 456 + Theme.Metric.transcriptBottom, accuracy: 1)
        chat.model.chatBridge.setComposerInset(456 + 22)          // the composer grows by a line
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(lastRowBottom(c), 478 + Theme.Metric.transcriptBottom, accuracy: 1)
    }

    func testRowsThatTheOwnerScrolledToDoNotMove() async throws {
        let chat = try await make();  let c = chat.controller;  let cv = c.collectionView!
        cv.setContentOffset(CGPoint(x: 0, y: max(0, cv.contentOffset.y - 400)), animated: false)
        cv.layoutIfNeeded()
        XCTAssertFalse(c.isPinnedToBottom)
        let offset = cv.contentOffset.y
        chat.model.chatBridge.setComposerInset(120 + 336)
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(cv.contentOffset.y, offset, accuracy: 0.5)
    }

    func testASendGoesToTheBottom() async throws {
        let chat = try await make();  let c = chat.controller;  let cv = c.collectionView!
        cv.setContentOffset(CGPoint(x: 0, y: max(0, cv.contentOffset.y - 400)), animated: false)
        XCTAssertFalse(c.isPinnedToBottom)
        chat.composer.text = "back to the bottom";  await chat.composer.submit()
        XCTAssertTrue(c.isPinnedToBottom)
        XCTAssertEqual(c.rows.last?.id.hasPrefix("pending:"), true)
        XCTAssertGreaterThanOrEqual(lastRowBottom(c), 120)
    }
}
