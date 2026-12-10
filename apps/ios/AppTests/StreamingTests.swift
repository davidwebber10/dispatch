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

    /// Review D8: a page of older rows of the same day changes the head of the ids (the day row takes the `i` of the new
    /// first row; a fold that crosses the edge of the page takes the id of its new first call). The rows after the head
    /// stay: the apply deletes and inserts only the head, in one apply (no whole new snapshot), and the rows on screen do
    /// not move.
    func testTheIDsOnScreenAreTheEndOfTheIDsAfterAnOlderPage() async throws {
        func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil) -> ChatRow {
            ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [],
                    createdAt: 1_796_810_400_000 + Int64(i) * 1000, isError: nil, projectName: nil, clientId: nil)
        }
        // The older page ends with two calls; the tail starts with their results and one more call: one fold.
        var older = rows(1...56)
        older += [row(57, .tool, #"Read {"file_path":"/a.swift"}"#, ref: "r57"), row(58, .tool, #"Grep {"pattern":"x"}"#, ref: "r58")]
        var tail = [row(59, .echo, "one", ref: "r57"), row(60, .echo, "two", ref: "r58"), row(61, .tool, #"Bash {"command":"ls"}"#, ref: "r61"),
                    row(62, .echo, "three", ref: "r61")]
        tail += rows(63...120, long: true)
        let (c, store, _) = try await controllerInWindow(rows: tail, older: older)
        XCTAssertTrue(store.hasMore)
        let before = c.shownIDs
        XCTAssertEqual(Array(before.prefix(2)), ["day:61", "fold:chat:t61"], "the tail's own head (the results 59 and 60 have no call in it)")
        let whole = c.wholeSnapshots
        let cv = c.collectionView!
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        let mark = try XCTUnwrap(c.frameOfRow("e63"))
        let shown = cv.convert(mark, to: nil)
        for _ in 0..<60 where store.rows.first?.i != 1 { try await frames(1) }
        try await frames(3)
        XCTAssertEqual(store.rows.first?.i, 1)
        let after = c.shownIDs
        XCTAssertEqual(after, c.rows.map(\.id))
        XCTAssertEqual(Array(after.prefix(1)), ["day:1"])
        XCTAssertTrue(after.contains("fold:chat:t57"));  XCTAssertFalse(after.contains("fold:chat:t61"));  XCTAssertFalse(after.contains("day:61"))
        // The old ids after the changed head are the end of the new ids.
        XCTAssertEqual(Array(after.suffix(before.count - 2)), Array(before.dropFirst(2)))
        XCTAssertEqual(c.wholeSnapshots, whole, "an older page is no whole new snapshot")
        XCTAssertNil(c.consistencyProblem())
        XCTAssertEqual(cv.convert(try XCTUnwrap(c.frameOfRow("e63")), to: nil).minY, shown.minY, accuracy: 0.5)
    }

    /// A fold that opens in place keeps its id; the rows before it are deleted and inserted again in one apply (the
    /// head path of review D8). The data source diffs by id, so it keeps the fold's cell: that cell must take its new
    /// state ("expanded"), as must each other kept row whose layout changed.
    func testAFoldThatOpensInPlaceShowsItsNewState() async throws {
        func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil) -> ChatRow {
            ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [],
                    createdAt: 1_796_810_400_000 + Int64(i) * 1000, isError: nil, projectName: nil, clientId: nil)
        }
        let tail = [row(1, .user, "Go"), row(2, .tool, #"Read {"file_path":"/a.swift"}"#, ref: "r2"), row(3, .echo, "one", ref: "r2"),
                    row(4, .tool, #"Bash {"command":"ls"}"#, ref: "r4"), row(5, .echo, "two", ref: "r4"), row(6, .unii, "Done.")]
        let (c, _, _) = try await controllerInWindow(rows: tail)
        guard case .fold(let fold, false)? = c.rows.first(where: { if case .fold = $0 { true } else { false } }) else { return XCTFail("no closed fold") }
        func shown() -> String? {
            c.collectionView.visibleCells.compactMap { $0 as? FoldRowCell }.first?.stateForTests
        }
        XCTAssertEqual(shown(), "collapsed")
        c.toggleFold(fold)
        try await frames(2)
        XCTAssertTrue(c.rows.contains { if case .step = $0 { true } else { false } })
        XCTAssertEqual(shown(), "expanded")
        XCTAssertNil(c.consistencyProblem())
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

    // MARK: - The cost of the live bubble for each frame (review D5)

    /// One layout of the live bubble, as the frame ticker makes it.
    private func liveHeight(_ text: String, _ cache: inout LiveBlocksCache) -> CGFloat {
        RowSizer.liveLayout(text: text, thinking: "", width: 402, cache: &cache).height
    }

    /// A reply of 100,000 characters streams: each delta after the first costs under 4 ms (a debug build), and the
    /// bubble has the height of the reply row that replaces it.
    func testEachDeltaOfALongReplyCostsLittle() {
        let json = "```json\n" + String(repeating: "\"k\": true, \n", count: 8_300) + "```\n\n"
        // A closed block of 100,000 characters, then prose; and a fence that is still open.
        for start in ["Here is the file.\n\n" + json + "It holds each key.", "Here is the file.\n\n" + json + "And the next one:\n\n```json\n" + String(repeating: "\"k\": true, \n", count: 8_300)] {
            var cache = LiveBlocksCache()
            var text = start
            _ = liveHeight(text, &cache)
            var worst = 0.0, total = 0.0
            for n in 0..<200 {
                text += n % 20 == 19 ? "\"k\": \(n),\n" : "word\(n) "
                let t = CACurrentMediaTime()
                _ = liveHeight(text, &cache)
                let ms = (CACurrentMediaTime() - t) * 1000
                worst = max(worst, ms); total += ms
            }
            print(String(format: "LIVE-COST %d characters: mean %.2f ms, worst %.2f ms for each delta", text.utf16.count, total / 200, worst))
            XCTAssertLessThan(worst, 4, "the slowest delta")
            // The row that replaces the bubble: the same height (no jump), when the reply ends as it is.
            var fresh = LiveBlocksCache()
            XCTAssertEqual(liveHeight(text, &cache), liveHeight(text, &fresh), accuracy: 0.5)
            if start.hasSuffix("each key.") {
                let row = RowSizer.blocksLayout(text, width: 402 - Theme.Metric.sidePadding * 2).height
                XCTAssertEqual(liveHeight(text, &cache), row, accuracy: 1)
            }
        }
    }

    /// The bubble that the cache keeps is the bubble of the whole text, for text cut at any place.
    func testTheKeptBlocksAreTheBlocksOfTheWholeText() {
        let reply = "Intro **bold**.\n\n```bash\nls -la\n```\n\n1. One\n2. Two\n\n```swift\nlet a = 1\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEnd."
        var cache = LiveBlocksCache()
        var shown = ""
        for ch in reply {
            shown.append(ch)
            var fresh = LiveBlocksCache()
            XCTAssertEqual(liveHeight(shown, &cache), liveHeight(shown, &fresh), accuracy: 0.5, shown)
        }
        // A text that is not a continuation (a new turn) starts again.
        XCTAssertEqual(liveHeight("New.", &cache), { var f = LiveBlocksCache(); return liveHeight("New.", &f) }(), accuracy: 0.5)
    }
}
