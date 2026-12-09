import XCTest
import UIKit
import Synchronization
import DispatchKit
@testable import DispatchApp

/// The scene `chat`, but the messages route answers pages of `unii` rows: the tail, and each page `before`.
final class PagedTransport: HTTPTransport {
    private let scene: FixtureTransport
    private let all: [ChatRow]
    private let tail: Int
    init(scene: URL, rows: [ChatRow], tail: Int) { self.scene = FixtureTransport(directory: scene); self.all = rows; self.tail = tail }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, url.path == "/api/endless/messages" else { return try await scene.send(request) }
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let limit = Int(q.first { $0.name == "limit" }?.value ?? "60") ?? 60
        let before = q.first { $0.name == "before" }?.value.flatMap(Int.init)
        let upTo = before.map { b in all.filter { $0.i < b } } ?? Array(all.suffix(tail))
        let page = Array(upTo.suffix(limit))
        let body: [String: Any] = ["messages": try page.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) },
                                   "hasMore": (page.first?.i ?? 0) > (all.first?.i ?? 0), "hasMoreAfter": false]
        return (try JSONSerialization.data(withJSONObject: body), HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
    }
}

@MainActor
final class StreamingTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    /// A controller in a window of the size of an iPhone 17 Pro, on a model whose tail is `rows` (and the
    /// page before it, when `older` has rows).
    private func controllerInWindow(rows: [ChatRow], older: [ChatRow] = []) async throws -> (TranscriptController, ChatStore, FrameMeter) {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        env.transport = PagedTransport(scene: dir, rows: older + rows, tail: rows.count)
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("stream-\(UUID().uuidString).sqlite")
        let model = AppModel(environment: env)
        await model.start()
        let c = TranscriptController(model: model)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        w.rootViewController = c
        w.makeKeyAndVisible()
        window = w
        c.view.layoutIfNeeded()
        c.render()
        c.scrollToLatest(animated: false)
        try await frames(3)
        return (c, model.chat, FrameMeter())
    }

    private func frames(_ n: Int) async throws { try await Task.sleep(for: .milliseconds(17 * n)) }

    /// `long`: replies of four lines, so the tail is more than `ScrollRule.olderLead` high.
    private func rows(_ r: ClosedRange<Int>, long: Bool = false) -> [ChatRow] {
        let tail = long ? String(repeating: " The menu is done, the tests pass, and the note is written.", count: 4) : ""
        return r.map { ChatRow(i: $0, kind: .unii, text: "Reply \($0): the menu is done and the tests pass." + tail, size: 40, project: nil, ref: nil, media: [],
                        createdAt: 1_796_810_400_000 + Int64($0) * 1000, isError: nil, projectName: nil, clientId: nil) }
    }

    func testAtMostOneLayoutForEachFrameAndTheBottomIsKept() async throws {
        let (c, store, meter) = try await controllerInWindow(rows: rows(1...60));  meter.start()
        store.apply(.turn(.init(status: .running, error: nil)))
        for n in 0..<300 { store.apply(.delta(.text, "word\(n) "));  try? await Task.sleep(for: .milliseconds(10)) }
        meter.stop()
        XCTAssertLessThanOrEqual(c.liveLayouts, meter.total);  XCTAssertGreaterThan(c.liveLayouts, 20);  XCTAssertTrue(c.isPinnedToBottom)
        // The bottom of the live bubble shows (the content size follows each layout of the bubble).
        let cv = c.collectionView!
        let live = try XCTUnwrap(c.frameOfRow("live"))
        XCTAssertEqual(cv.contentSize.height, live.maxY, accuracy: 0.5)
        XCTAssertLessThanOrEqual(live.maxY, cv.contentOffset.y + cv.bounds.height - cv.adjustedContentInset.bottom + 0.5)
        print("StreamingTests: liveLayouts=\(c.liveLayouts) frames=\(meter.total) long=\(meter.long)")
    }

    func testTheStreamDoesNotMoveAListThatTheOwnerMoved() async throws {
        let (c, store, _) = try await controllerInWindow(rows: rows(1...60))
        store.apply(.turn(.init(status: .running, error: nil)))
        store.apply(.delta(.text, "Hello "))
        try await frames(3)
        let cv = c.collectionView!
        cv.setContentOffset(CGPoint(x: 0, y: cv.contentOffset.y - 500), animated: false)
        try await frames(2)
        let offset = cv.contentOffset.y
        for n in 0..<100 { store.apply(.delta(.text, "word\(n) ")) ; if n % 10 == 0 { try await frames(1) } }
        try await frames(3)
        XCTAssertEqual(cv.contentOffset.y, offset)
        XCTAssertTrue(c.showsLatestButton)
        c.scrollToLatest(animated: false)
        try await frames(2)
        XCTAssertTrue(c.isPinnedToBottom);  XCTAssertFalse(c.showsLatestButton)
    }

    func testOlderRowsDoNotMoveTheRowsOnScreen() async throws {
        let (c, store, _) = try await controllerInWindow(rows: rows(61...120, long: true), older: rows(1...60))
        XCTAssertTrue(store.hasMore)
        let cv = c.collectionView!
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        let first = try XCTUnwrap(c.frameOfRow("e61"))
        let before = cv.convert(first, to: nil)
        // The scroll near the top loads the page before, and the rows on screen stay where they are.
        for _ in 0..<50 where store.rows.first?.i != 1 { try await frames(1) }
        try await frames(2)
        XCTAssertEqual(store.rows.first?.i, 1)
        let after = cv.convert(try XCTUnwrap(c.frameOfRow("e61")), to: nil)
        XCTAssertEqual(after.minY, before.minY, accuracy: 0.5)
    }

    func testTheReplyRowReplacesTheLiveBubbleWithNoJump() async throws {
        let (c, store, _) = try await controllerInWindow(rows: rows(1...60))
        store.apply(.turn(.init(status: .running, error: nil)))
        store.apply(.delta(.text, "Hello"))
        try await frames(4)
        XCTAssertNotNil(c.frameOfRow("live"))
        let cv = c.collectionView!
        let height = cv.contentSize.height
        store.apply(.message(ChatRow(i: 61, kind: .unii, text: "Hello", size: 5, project: nil, ref: nil, media: [], createdAt: 1_796_810_461_000,
                                     isError: nil, projectName: nil, clientId: nil)))
        try await frames(3)
        XCTAssertNil(c.frameOfRow("live"))
        XCTAssertNotNil(c.frameOfRow("e61"))
        XCTAssertLessThan(abs(cv.contentSize.height - height), 2)
        XCTAssertTrue(c.isPinnedToBottom)
    }
}
