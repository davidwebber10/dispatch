import XCTest
import UIKit
import Synchronization
import DispatchKit
@testable import DispatchApp

/// The scene `chat`, with rows 1...`count`: the tail (the last 60), a page `before` a row (it waits for `release()` when
/// `gateOlder` is set), and a window of 11 rows `around` a row (8 before it, 2 after it), with rows after it. A send has no network: it stays
/// on screen as "Not sent".
final class WindowTransport: HTTPTransport {
    struct State { var gateOlder = false; var waiting: [CheckedContinuation<Void, Never>] = []; var olderAsked = 0 }
    private let scene: FixtureTransport
    private let all: [ChatRow]
    let box = Mutex(State())
    init(scene: URL, rows: [ChatRow]) { self.scene = FixtureTransport(directory: scene); self.all = rows }

    func release() { let w = box.withLock { s in defer { s.waiting = [] }; return s.waiting }; w.forEach { $0.resume() } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url else { return try await scene.send(request) }
        if url.path == "/api/endless/send" { throw URLError(.notConnectedToInternet) }
        guard url.path == "/api/endless/messages" else { return try await scene.send(request) }
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let limit = Int(q.first { $0.name == "limit" }?.value ?? "60") ?? 60
        let before = q.first { $0.name == "before" }?.value.flatMap(Int.init)
        let around = q.first { $0.name == "around" }?.value.flatMap(Int.init)
        var page: [ChatRow], after = false
        if let around {
            page = all.filter { $0.i >= around - 8 && $0.i <= around + 2 }
            after = (page.last?.i ?? 0) < (all.last?.i ?? 0)
        } else if let before {
            if box.withLock({ $0.olderAsked += 1; return $0.gateOlder }) {
                await withCheckedContinuation { c in box.withLock { $0.waiting.append(c) } }
            }
            page = Array(all.filter { $0.i < before }.suffix(limit))
        } else {
            page = Array(all.suffix(min(limit, 60)))
        }
        let body: [String: Any] = ["messages": try page.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) },
                                   "hasMore": (page.first?.i ?? 0) > (all.first?.i ?? 0), "hasMoreAfter": after]
        return (try JSONSerialization.data(withJSONObject: body), HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
    }
}

/// The layout of the transcript and its snapshot change in one step: on each path (a full render, a page of older rows,
/// the rows of the sends, a window that a search jump puts in place of the tail) the layout, the collection view and
/// the snapshot hold the same items, and no visible cell is left with no attributes (UIKit throws for that).
@MainActor
final class TranscriptConsistencyTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    private func rows(_ r: ClosedRange<Int>) -> [ChatRow] {
        let more = String(repeating: " The menu is done, the tests pass, and the note is written.", count: 3)
        return r.map { ChatRow(i: $0, kind: .unii, text: "Reply \($0): the menu is done and the tests pass." + more, size: 40, project: nil, ref: nil, media: [],
                               createdAt: 1_796_810_400_000 + Int64($0) * 1000, isError: nil, projectName: nil, clientId: nil) }
    }

    /// The tail of rows 1...300 at its bottom, with a send that is not sent and the line of a failed turn after it.
    private func make(_ all: [ChatRow]? = nil) async throws -> (TranscriptController, AppModel, WindowTransport) {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        let transport = WindowTransport(scene: dir, rows: all ?? rows(1...300))
        env.transport = transport
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("consistency-\(UUID().uuidString).sqlite")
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
        if model.chat.rows.isEmpty { await model.chat.loadTail() }
        c.render()
        c.scrollToLatest(animated: false)
        let composer = ComposerModel(model: model)
        composer.text = "Is the note done?"
        await composer.submit()
        model.chat.apply(.turn(TurnState(status: .failed, error: "The model stopped.")))
        await until { c.rows.contains { $0.id == "turn-error" } && c.rows.contains { $0.id.hasPrefix("pending:") } }
        c.scrollToLatest(animated: false)
        try await frames(2)
        XCTAssertTrue(c.rows.contains { $0.id == "turn-error" }, "the tail shows the line of the failed turn")
        XCTAssertTrue(c.rows.contains { $0.id.hasPrefix("pending:") }, "the tail shows the send")
        XCTAssertTrue(c.isPinnedToBottom)
        try check(c, "the tail")
        return (c, model, transport)
    }

    private func frames(_ n: Int) async throws { try await Task.sleep(for: .milliseconds(17 * n)) }

    private func until(_ condition: @MainActor () -> Bool) async {
        for _ in 0..<300 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    /// The layout, the collection view, the snapshot and the controller's rows hold the same items, and no render found
    /// them apart.
    private func check(_ c: TranscriptController, _ step: String, file: StaticString = #filePath, line: UInt = #line) throws {
        c.collectionView.layoutIfNeeded()
        XCTAssertNil(c.consistencyProblem(), step, file: file, line: line)
        let items = c.collectionView.numberOfItems(inSection: 0)
        XCTAssertEqual(c.layout.count, items, "\(step): the layout and the collection view", file: file, line: line)
        XCTAssertEqual(c.rows.count, items, "\(step): the rows and the collection view", file: file, line: line)
        for cell in c.collectionView.visibleCells {
            let path = try XCTUnwrap(c.collectionView.indexPath(for: cell), step, file: file, line: line)
            XCTAssertNotNil(c.layout.layoutAttributesForItem(at: path), "\(step): the visible cell \(path.item)", file: file, line: line)
        }
    }

    /// A search jump to the row `i`: the window of 297 holds the last rows of the tail but one (the cells on screen at the
    /// bottom stay, at new index paths, as in the scene `chat`), 150 is not in the tail. `resize`: the list
    /// changes its height in the same turn of the run loop (the search sheet's keyboard goes down as the hit is tapped).
    private func jump(_ c: TranscriptController, to i: Int = 297, resize: CGFloat = 0, wait: Bool = true) async throws {
        await c.store.open(at: i)
        if resize != 0 { c.collectionView.frame.size.height += resize }
        guard wait else { return }
        try await drawn(c, i)
    }

    /// The window of the jump to `i` is drawn.
    private func drawn(_ c: TranscriptController, _ i: Int = 297) async throws {
        await until { !c.store.atTail && c.rows.contains { $0.id == "e\(i)" } && c.rows.count < 20 }
        try await frames(2)
        XCTAssertFalse(c.store.atTail)
        XCTAssertTrue(c.rows.contains { $0.id == "e\(i)" })
    }

    private func back(_ c: TranscriptController) async throws {
        await c.store.backToLatest()
        await until { c.store.atTail && c.rows.contains { $0.id == "e300" } && c.rows.contains { $0.id == "turn-error" } }
        try await frames(2)
        XCTAssertTrue(c.rows.contains { $0.id == "e300" })
        XCTAssertTrue(c.rows.contains { $0.id.hasPrefix("pending:") })
    }

    /// A search jump from the bottom of a tail with a send and a failed turn, then "Back to latest".
    func testAJumpFromATailWithASendAndBack() async throws {
        let (c, _, _) = try await make()
        try await jump(c)
        try check(c, "the window of the jump")
        try await back(c)
        try check(c, "back to the tail")
        try await jump(c, to: 150)
        try check(c, "a window of rows that the tail does not hold")
        try await back(c)
        try check(c, "back to the tail again")
    }

    /// The jump of the search sheet: the keyboard goes down (the list grows) in the turn that the window comes in.
    func testAJumpWhileTheListChangesItsHeight() async throws {
        let (c, _, _) = try await make()
        c.collectionView.frame.size.height -= 300
        c.collectionView.layoutIfNeeded()
        c.scrollToLatest(animated: false)
        try await frames(2)
        try await jump(c, resize: 300)
        try check(c, "the window of the jump")
        c.collectionView.frame.size.height -= 300
        try await back(c)
        try check(c, "back to the tail")
    }

    /// The crash of the search sheet: the keyboard closes as the hit is tapped, so the composer's inset moves in the
    /// keyboard's spring while the window comes in (UIKit then asks the layout for each visible cell, at its index path
    /// in the tail, when the update starts). The cells on screen are the last rows of the tail; the window has fewer.
    func testAJumpWhileTheKeyboardCloses() async throws {
        let (c, _, _) = try await make()
        c.applyComposerInset(400, animated: false)
        c.scrollToLatest(animated: false)
        try await frames(2)
        c.applyComposerInset(150, animated: true)
        try await jump(c)
        try check(c, "the window of the jump")
        c.applyComposerInset(400, animated: true)
        try await back(c)
        try check(c, "back to the tail")
    }

    /// The window is drawn in the turn of the run loop in which the keyboard closed: the list's bounds moved and it was
    /// The scene of the UI test (`chat`: its search hit is the row 3, and the window there holds rows of the tail), with
    /// the list at its bottom and the keyboard of the search sheet closing as the window comes in.
    func testTheSearchJumpOfTheSceneChat() async throws {
        let chat = try await ChatInWindow.make();  defer { chat.close() }
        let c = chat.controller
        chat.window.frame.size.height = 760
        c.view.layoutIfNeeded()
        chat.transport.box.withLock { $0.mode = .offline }
        chat.composer.text = "Is the note done?"
        await chat.composer.submit()
        chat.model.chat.apply(.turn(TurnState(status: .failed, error: "The model stopped.")))
        await until { c.rows.contains { $0.id == "turn-error" } }
        c.applyComposerInset(423, animated: false)
        c.scrollToLatest(animated: false)
        try await frames(2)
        try check(c, "the tail")
        await c.store.open(at: 3)
        c.applyComposerInset(110, animated: true)
        await until { !c.store.atTail && c.showsBackPill }
        try await frames(3)
        XCTAssertTrue(c.showsBackPill)
        try check(c, "the window of the jump")
        c.tapBackPill()
        await until { c.store.atTail && c.rows.contains { $0.id == "turn-error" } }
        try await frames(3)
        try check(c, "back to the tail")
    }

    /// The same, with a change of the composer's inset (the keyboard) between the steps.
    func testAJumpWithAnInsetChangeBetween() async throws {
        let (c, _, _) = try await make()
        c.applyComposerInset(340, animated: false)
        try check(c, "the keyboard opened")
        try await jump(c, resize: -200)
        c.applyComposerInset(120, animated: false)
        try check(c, "the window, the keyboard closed")
        try await back(c)
        c.applyComposerInset(340, animated: false)
        try check(c, "back to the tail, the keyboard opened")
    }

    /// The same while a page of older rows comes in: the jump comes while the page is on its way, and a page lands
    /// in the tail with the send and the line after it.
    func testAJumpWhileAnOlderPageComes() async throws {
        let (c, model, transport) = try await make()
        let cv = c.collectionView!
        // A page asked for and held: the jump comes first, so the page is too old to use.
        transport.box.withLock { $0.gateOlder = true }
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        await until { transport.box.withLock { $0.olderAsked } == 1 }
        XCTAssertEqual(transport.box.withLock { $0.olderAsked }, 1)
        try await jump(c, resize: -100, wait: false)
        try await frames(2)
        transport.release()
        try await drawn(c)
        try check(c, "the window, after the held page")
        try await back(c)
        try check(c, "back to the tail")
        // A page that lands: inserted before the first row, with the send and the line still at the end.
        transport.box.withLock { $0.gateOlder = false }
        let first = c.store.rows.first?.i
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        await until { c.store.rows.first?.i != first && c.rows.contains { $0.id == "e\((first ?? 1) - 1)" } }
        try await frames(3)
        XCTAssertNotEqual(c.store.rows.first?.i, first)
        try check(c, "an older page in the tail")
        // A jump straight after, with the list at its bottom.
        c.scrollToLatest(animated: false)
        try await jump(c, resize: 100)
        try check(c, "a jump after the older page")
        _ = model
    }

    // MARK: - The other render paths (review D10)

    /// Scrolls to the top: a page of older rows is asked for, and held.
    private func holdAnOlderPage(_ c: TranscriptController, _ transport: WindowTransport) async throws {
        transport.box.withLock { $0.gateOlder = true }
        let asked = transport.box.withLock { $0.olderAsked }
        let cv = c.collectionView!
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        c.scrollViewDidScroll(cv)                       // (a list that is at its top already gets no scroll)
        await until { transport.box.withLock { $0.olderAsked } > asked }
        XCTAssertGreaterThan(transport.box.withLock { $0.olderAsked }, asked, "a page of older rows is asked for")
    }

    /// D10a: a jump while a page of older rows is on its way draws at once (it does not wait for the page), and the
    /// page, when it comes, changes nothing.
    func testAJumpCancelsThePendingOlderPageAndDrawsAtOnce() async throws {
        let (c, _, transport) = try await make()
        try await holdAnOlderPage(c, transport)
        await c.store.open(at: 150)
        try await frames(2)
        XCTAssertTrue(c.rows.contains { $0.id == "e150" }, "the window is drawn with the page still held")
        transport.release()
        try await frames(6)
        XCTAssertTrue(c.rows.contains { $0.id == "e150" })
        // The held page was the tail's: none of its rows came. (The window asks for its own page, which may come.)
        XCTAssertEqual(c.store.rows.last?.i, 152);  XCTAssertFalse(c.rows.contains { $0.id == "e240" || $0.id == "e241" })
        try check(c, "the window, after the held page")
    }

    /// D10a: the same for "Back to latest" from a window with an older page on its way.
    func testBackToLatestCancelsThePendingOlderPageAndDrawsAtOnce() async throws {
        // 600 rows: the window at 450 takes its first page of older rows (242...441) at once; the next one is held.
        let (c, _, transport) = try await make(rows(1...600))
        await c.store.open(at: 450)
        await until { !c.store.atTail && c.store.rows.first?.i == 242 }
        try await frames(3)
        try await holdAnOlderPage(c, transport)
        c.tapBackPill()
        await until { c.rows.contains { $0.id == "e600" } }
        XCTAssertTrue(c.rows.contains { $0.id == "e600" }, "the tail is drawn with the page still held")
        transport.release()
        try await frames(6)
        XCTAssertTrue(c.rows.contains { $0.id == "e600" });  XCTAssertFalse(c.rows.contains { $0.id == "e241" })
        try check(c, "the tail, after the held page")
    }

    /// D10b: one queue. A render that the owner asks for (Tool calls) while a page of older rows is on its way runs at
    /// once; the page that comes after it is drawn with the rows on screen kept in place, and the layout, the collection
    /// view and the snapshot agree at each step.
    func testARenderDuringAnOlderPageKeepsTheRowsOnScreen() async throws {
        let (c, model, transport) = try await make()
        try await holdAnOlderPage(c, transport)
        let renders = c.renderTimes.count
        model.toolCalls = .shown
        await until { c.renderTimes.count > renders }
        XCTAssertGreaterThan(c.renderTimes.count, renders, "the owner's render does not wait for the page")
        XCTAssertEqual(c.open.mode, .shown)
        let cv = c.collectionView!
        let top = try XCTUnwrap(c.rows.first { $0.id.hasPrefix("e") }?.id)
        let before = try XCTUnwrap(c.frameOfRow(top)).minY - cv.contentOffset.y
        let first = c.store.rows.first?.i
        transport.release()
        await until { c.store.rows.first?.i != first && c.rows.contains { $0.id == "e\((first ?? 1) - 1)" } }
        try await frames(3)
        XCTAssertNotEqual(c.store.rows.first?.i, first, "the page came")
        XCTAssertEqual(try XCTUnwrap(c.frameOfRow(top)).minY - cv.contentOffset.y, before, accuracy: 0.5, "the rows on screen did not move")
        try check(c, "after the page")
    }

    /// D10d: an inset that moves in the keyboard's spring and a render do not overlap: the render finishes the inset's
    /// move first, and the layout, the collection view and the snapshot agree.
    func testAnInsetChangeAndARenderAreSerial() async throws {
        let (c, model, _) = try await make()
        c.applyComposerInset(300, animated: true)
        XCTAssertTrue(c.insetIsAnimating)
        model.chat.apply(.message(ChatRow(i: 301, kind: .unii, text: "Reply 301.", size: 10, project: nil, ref: nil, media: [],
                                          createdAt: 1_796_810_701_000, isError: nil, projectName: nil, clientId: nil)))
        c.render()
        XCTAssertFalse(c.insetIsAnimating, "the render finished the move of the inset first")
        XCTAssertEqual(c.bottomInset, c.bottomInset(forComposer: 300))
        try check(c, "the render after the inset")
    }

    /// D10e: the offset never moves while the finger is on the list. The stream does not pull a list at its bottom, and
    /// a page of older rows waits for the finger to lift.
    func testTheOffsetDoesNotMoveWhileTheFingerIsDown() async throws {
        let (c, model, transport) = try await make()
        let cv = c.collectionView!
        model.chat.apply(.turn(TurnState(status: .running, error: nil)))
        model.chat.apply(.delta(.text, "Hello "))
        await until { c.rows.contains { $0.id == "live" } }
        try await frames(3)
        XCTAssertTrue(c.isPinnedToBottom)
        c.fingerDownForTests = true
        let y = cv.contentOffset.y
        for n in 0..<40 { model.chat.apply(.delta(.text, "word\(n) ")); try await frames(1) }
        XCTAssertEqual(cv.contentOffset.y, y, "the stream did not move the list under the finger")
        model.chat.apply(.turn(TurnState(status: .idle, error: nil)))
        try await frames(3)
        transport.box.withLock { $0.gateOlder = false }
        let first = c.store.rows.first?.i
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)      // the finger moved it
        await until { c.store.rows.first?.i != first }
        try await frames(6)
        let top = cv.contentOffset.y
        XCTAssertFalse(c.rows.contains { $0.id == "e\((first ?? 1) - 1)" }, "the page waits for the finger")
        XCTAssertEqual(cv.contentOffset.y, top)
        c.fingerDownForTests = false
        await until { c.rows.contains { $0.id == "e\((first ?? 1) - 1)" } }
        XCTAssertTrue(c.rows.contains { $0.id == "e\((first ?? 1) - 1)" }, "the page comes when the finger lifts")
        try check(c, "after the page")
    }

    /// D10f: the live bubble and a running fold belong to the tail. In a window (a search jump) neither shows, and the
    /// last fold of the window is not "running".
    func testTheLiveBubbleAndARunningFoldShowOnlyAtTheTail() async throws {
        var all = rows(1...300)
        for i in [151, 152] {
            all[i - 1] = ChatRow(i: i, kind: .tool, text: #"Bash {"command":"ls"}"#, size: 20, project: nil, ref: "b\(i)", media: [],
                                 createdAt: 1_796_810_400_000 + Int64(i) * 1000, isError: nil, projectName: nil, clientId: nil)
        }
        let (c, model, _) = try await make(all)
        model.chat.apply(.turn(TurnState(status: .running, error: nil)))
        model.chat.apply(.delta(.text, "Hello"))
        await until { c.rows.contains { $0.id == "live" } }
        XCTAssertTrue(c.rows.contains { $0.id == "live" }, "the tail shows the live bubble")
        await c.store.open(at: 150)
        await until { !c.store.atTail && c.rows.contains { $0.id == "e150" } }
        try await frames(3)
        XCTAssertFalse(c.rows.contains { $0.id == "live" }, "a window shows no live bubble")
        let fold = try XCTUnwrap(c.rows.last { if case .fold = $0 { true } else { false } }?.id)
        XCTAssertEqual(fold, "fold:chat:t151")
        XCTAssertEqual(c.foldRowStateForTests(fold)?.running, false, "the last fold of a window does not run")
        model.chat.apply(.delta(.text, " again"))
        try await frames(3)
        XCTAssertFalse(c.rows.contains { $0.id == "live" })
        try check(c, "the window while a turn runs")
    }

    /// D10g: a second pick of the same search hit scrolls to it again.
    func testASecondPickOfTheSameHitScrollsAgain() async throws {
        let (c, _, _) = try await make()
        try await jump(c, to: 150)
        let cv = c.collectionView!
        let shown = cv.contentOffset.y
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        try await frames(3)
        XCTAssertNotEqual(cv.contentOffset.y, shown, accuracy: 1)
        await c.store.open(at: 150)
        try await frames(4)
        XCTAssertEqual(cv.contentOffset.y, shown, accuracy: 1, "the second pick scrolled to the hit again")
        XCTAssertNotNil(c.markedRowFrame)
    }
}
