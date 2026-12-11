import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The first place of the transcript is its newest row, also when the list gets its height after its rows.
/// The owner's report (two servers on a real iPhone): after a switch back to a server, Chat was at its first row.
/// A switch makes a new list for a model whose cache already has rows, and SwiftUI can lay that list out one time
/// with a width and no height: "at the bottom" cannot be read from a list with no height.
@MainActor
final class TranscriptFirstPlaceTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    /// A controller whose store has the rows of the scene `chat-2000` before its view loads, in a host of `size`.
    private func make(firstHeight: CGFloat) async throws -> (TranscriptController, UIViewController) {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat-2000"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("first-place-\(UUID().uuidString).sqlite")
        let model = AppModel(environment: env)
        await model.start()
        for _ in 0..<200 where !model.chat.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertGreaterThan(model.chat.rows.count, 20, "the scene gave no rows")
        let c = TranscriptController(model: model)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        let host = UIViewController()
        w.rootViewController = host
        w.makeKeyAndVisible()
        window = w
        host.addChild(c)
        // As in the app: the safe area and the composer make the bottom inset larger than the slack of "at the
        // bottom" (40 pt), so a list with no height reads "not at the bottom". With a small inset this test cannot fail.
        c.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: 150, right: 0)
        c.view.autoresizingMask = []
        c.view.frame = CGRect(x: 0, y: 0, width: 402, height: firstHeight)
        host.view.addSubview(c.view)
        c.didMove(toParent: host)
        c.view.setNeedsLayout()
        c.view.layoutIfNeeded()
        return (c, host)
    }

    private func settle() async { try? await Task.sleep(for: .milliseconds(80)) }

    func testAListThatGetsItsHeightAfterItsRowsIsAtItsNewestRow() async throws {
        let (c, _) = try await make(firstHeight: 0)
        await settle()
        c.view.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        c.view.setNeedsLayout()
        c.view.layoutIfNeeded()
        await settle()
        let cv = try XCTUnwrap(c.collectionView)
        XCTAssertGreaterThan(cv.contentSize.height, cv.bounds.height * 2, "the rows do not fill two screens: the test proves nothing")
        XCTAssertTrue(c.isPinnedToBottom, "the list is at offset \(cv.contentOffset.y) of \(cv.contentSize.height)")
        XCTAssertFalse(c.showsLatestButton)
    }

    /// The first place is given one time: a later layout pass does not move a list that the owner moved up.
    func testALaterLayoutPassLeavesAMovedListWhereItIs() async throws {
        let (c, _) = try await make(firstHeight: 0)
        c.view.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        c.view.setNeedsLayout()
        c.view.layoutIfNeeded()
        await settle()
        let cv = try XCTUnwrap(c.collectionView)
        XCTAssertTrue(c.isPinnedToBottom)
        cv.setContentOffset(CGPoint(x: 0, y: cv.contentOffset.y - 1500), animated: false)
        let moved = cv.contentOffset.y
        c.view.setNeedsLayout()
        c.view.layoutIfNeeded()
        await settle()
        XCTAssertEqual(cv.contentOffset.y, moved, accuracy: 0.5)
        XCTAssertFalse(c.isPinnedToBottom)
    }

    /// The normal order (the list has its height at its first layout) keeps its result.
    func testAListWithItsHeightAtTheFirstLayoutIsAtItsNewestRow() async throws {
        let (c, _) = try await make(firstHeight: 874)
        await settle()
        XCTAssertTrue(c.isPinnedToBottom)
    }
}
