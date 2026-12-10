import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// What a cell asked of the transcript.
@MainActor final class RecordingActions: TranscriptActions {
    var opened: [(String, String?)] = []
    var toggled: [Int] = []
    func openMedia(_ name: String, from view: UIView) {}
    func openThread(terminalId: String, projectId: String?) { opened.append((terminalId, projectId)) }
    func toggleReport(_ item: WorkItem) { toggled.append(item.i) }
    func thumbnail(_ name: String, done: @escaping @MainActor (UIImage?) -> Void) { done(nil) }
}

/// The report card folds as the web `WorkCard` does (EndlessMessageRow.tsx), and a thread link of Chat opens the thread.
@MainActor
final class ReportCardTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    static let longBody = "Chat now lists the Dispatch threads that Chat started (`startedBy === 'chat'`), with their bells.\n\n"
        + (1...12).map { "\($0). A step of the work, with **bold** words and a [link](https://example.com/\($0))." }.joined(separator: "\n")
        + "\n\nThe last line of the report."

    private func work(_ body: String, open: Bool = false, thread: String? = "t-report", i: Int = 7) -> WorkItem {
        var w = WorkItem(i: i, title: "Chat pill thread", body: body, terminalId: thread, notice: false)
        w.open = open
        return w
    }

    private func card(_ w: WorkItem, width: CGFloat = 402) -> (RowLayout, CardLayout) {
        let l = RowSizer.layout(for: .item(.work(w)), width: width)
        guard case .card(let c) = l.body else { XCTFail("not a card"); return (l, CardLayout(kind: .work(w), title: "", subtitle: nil, pulse: false, icon: .bell, cardFrame: .zero, body: nil, bodyOrigin: .zero)) }
        return (l, c)
    }

    /// The head as the layout measures it at the default text size.
    private var head: CGFloat {
        max(Theme.Metric.cardGlyph, ceil(Theme.Font.cardTitle().lineHeight) + Theme.Metric.cardSubTop + ceil(Theme.Font.cardSub().lineHeight))
    }

    // MARK: Layout

    func testAClosedLongCardIsItsHeadAndItsPreviewOnly() {
        let w = work(Self.longBody)
        XCTAssertFalse(w.short)
        let (l, c) = card(w)
        XCTAssertEqual(c.fold, .closed)
        XCTAssertNil(c.body, "no body blocks are laid out while closed")
        XCTAssertNil(c.buttonFrame)
        XCTAssertEqual(c.preview, "Chat now lists the Dispatch threads that Chat started (startedBy === 'chat'), with their bells.")
        let m = Theme.Metric.self
        let lineH = ceil(Theme.Font.cardPreview().lineHeight)
        XCTAssertGreaterThanOrEqual(c.previewFrame.height, lineH)
        XCTAssertLessThanOrEqual(c.previewFrame.height, ceil(Theme.Font.cardPreview().lineHeight * 2))
        XCTAssertEqual(c.previewFrame.minY, m.cardPaddingV + head + m.cardPreviewTop)
        XCTAssertEqual(l.height, m.cardPaddingV * 2 + head + m.cardPreviewTop + c.previewFrame.height)
        XCTAssertEqual(c.toggleBottom, l.height, "a tap anywhere on a closed card opens it")
        // The preview sits under the title, not under the glyph.
        XCTAssertEqual(c.previewFrame.minX, m.cardPaddingH + m.cardGlyph + m.cardGap)
        // A preview of one long line takes two lines at most.
        let (_, wide) = card(work(String(repeating: "word ", count: 200)))
        XCTAssertEqual(wide.previewFrame.height, ceil(Theme.Font.cardPreview().lineHeight * 2))
    }

    func testAnOpenLongCardHasItsBodyThenOpenThread() throws {
        let (l, c) = card(work(Self.longBody, open: true))
        XCTAssertEqual(c.fold, .open)
        let body = try XCTUnwrap(c.body)
        let m = Theme.Metric.self
        XCTAssertEqual(body.height, RowSizer.blocksLayout(Self.longBody, width: 402 - m.sidePadding * 2 - m.cardPaddingH * 2, threadLinks: true).height)
        let button = try XCTUnwrap(c.buttonFrame)
        XCTAssertGreaterThanOrEqual(button.height, 44)
        XCTAssertEqual(button.minY, c.bodyOrigin.y + body.height + m.cardButtonTop)
        XCTAssertEqual(l.height, button.maxY + m.cardPaddingV)
        XCTAssertNil(c.preview)
        XCTAssertEqual(c.toggleBottom, m.cardPaddingV + head + m.cardPaddingV / 2, "only the head closes an open card")
        // No thread: no button.
        let (l2, c2) = card(work(Self.longBody, open: true, thread: nil))
        XCTAssertNil(c2.buttonFrame)
        XCTAssertEqual(l2.height, c2.bodyOrigin.y + body.height + m.cardPaddingV)
        // The closed card is much cheaper and shorter than the open one.
        XCTAssertLessThan(card(work(Self.longBody)).0.height * 3, l.height)
    }

    /// A short report is the card of before: the whole body, no caret, no preview, no button.
    func testAShortCardIsUnchanged() throws {
        let w = work("Done. 3 files changed and the tests pass.")
        XCTAssertTrue(w.short)
        let (l, c) = card(w)
        XCTAssertEqual(c.fold, .none)
        XCTAssertNil(c.preview);  XCTAssertNil(c.buttonFrame)
        let m = Theme.Metric.self
        let body = try XCTUnwrap(c.body)
        XCTAssertEqual(body.height, RowSizer.blocksLayout(w.body, width: 402 - m.sidePadding * 2 - m.cardPaddingH * 2).height)
        XCTAssertEqual(l.height, m.cardPaddingV * 2 + head + m.cardBodyTop + body.height)
        XCTAssertEqual(c.bodyOrigin, CGPoint(x: m.cardPaddingH, y: m.cardPaddingV + head + m.cardBodyTop))
    }

    // MARK: The cell

    func testTheClosedCellShowsThePreviewAndIsOneButton() {
        let (l, _) = card(work(Self.longBody))
        let cell = CardCell(frame: CGRect(x: 0, y: 0, width: 402, height: l.height))
        let actions = RecordingActions()
        cell.configure(l, actions: actions)
        cell.layoutIfNeeded()
        XCTAssertEqual(cell.previewForTests, "Chat now lists the Dispatch threads that Chat started (startedBy === 'chat'), with their bells.")
        XCTAssertFalse(cell.showsOpenThreadForTests)
        let head = cell.headForTests
        XCTAssertTrue(head.isAccessibilityElement)
        XCTAssertEqual(head.accessibilityTraits, .button)
        XCTAssertEqual(head.accessibilityValue, "collapsed")
        XCTAssertEqual(head.accessibilityLabel, "Chat pill thread, Report, Chat now lists the Dispatch threads that Chat started (startedBy === 'chat'), with their bells.")
        XCTAssertNotNil(head.accessibilityHint)
        XCTAssertEqual(head.frame.height, l.height)
        // A tap anywhere on it, and VoiceOver's activate, open it.
        cell.tapped(atY: l.height - 2)
        XCTAssertTrue(head.accessibilityActivate())
        XCTAssertEqual(actions.toggled, [7, 7])
        XCTAssertTrue(actions.opened.isEmpty)
    }

    func testTheOpenCellHasItsBodyAndTheButton() throws {
        let (l, c) = card(work(Self.longBody, open: true))
        let cell = CardCell(frame: CGRect(x: 0, y: 0, width: 402, height: l.height))
        let actions = RecordingActions()
        cell.configure(l, actions: actions)
        cell.layoutIfNeeded()
        XCTAssertNil(cell.previewForTests)
        XCTAssertTrue(cell.showsOpenThreadForTests)
        XCTAssertEqual(cell.headForTests.accessibilityValue, "expanded")
        XCTAssertFalse(cell.headForTests.accessibilityLabel?.contains("Chat now lists") ?? true)
        XCTAssertEqual(cell.caretTransformForTests, CGAffineTransform(rotationAngle: .pi / 2))
        // The body's text stays a VoiceOver element of its own.
        let texts = cell.contentView.allSubviews.compactMap { $0 as? TranscriptTextView }.filter { !$0.isHidden }
        XCTAssertTrue(texts.contains { $0.attributedText.string.contains("The last line of the report.") })
        // A tap on the body does not close it; a tap on the head does.
        cell.tapped(atY: c.toggleBottom + 20)
        XCTAssertEqual(actions.toggled, [])
        cell.tapped(atY: 10)
        XCTAssertEqual(actions.toggled, [7])
        // "Open thread" opens the thread.
        let button = try XCTUnwrap(cell.contentView.allSubviews.compactMap { $0 as? UIButton }.first { $0.accessibilityIdentifier == "report-open-thread" })
        XCTAssertGreaterThanOrEqual(button.frame.height, 44)
        button.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(actions.opened.map(\.0), ["t-report"])
    }

    func testAShortCardOpensItsThread() {
        let (l, _) = card(work("Done."))
        let cell = CardCell(frame: CGRect(x: 0, y: 0, width: 402, height: l.height))
        let actions = RecordingActions()
        cell.configure(l, actions: actions)
        cell.layoutIfNeeded()
        XCTAssertTrue(cell.headForTests.isHidden)
        cell.tapped(atY: 10)
        XCTAssertEqual(actions.opened.map(\.0), ["t-report"])
        XCTAssertEqual(actions.toggled, [])
        // With no thread, a tap does nothing.
        let (l2, _) = card(work("Done.", thread: nil))
        cell.configure(l2, actions: actions)
        cell.tapped(atY: 10)
        XCTAssertEqual(actions.opened.count, 1)
    }

    // MARK: The transcript

    private func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil) -> ChatRow {
        ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [],
                createdAt: 1_796_810_400_000 + Int64(i) * 1000, isError: nil, projectName: nil, clientId: nil)
    }

    private func controllerInWindow(rows: [ChatRow]) async throws -> TranscriptController {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        env.transport = PagedTransport(scene: dir, rows: rows, tail: rows.count)
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("report-\(UUID().uuidString).sqlite")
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
        try await Task.sleep(for: .milliseconds(60))
        return c
    }

    private func reportRows() -> [ChatRow] {
        var rows = (1...30).map { row($0, .unii, "Reply \($0): the menu is done and the tests pass, and the note is written.") }
        rows.append(row(31, .work, "[Chat pill thread] report: " + Self.longBody, ref: "t-report"))
        rows += (32...45).map { row($0, .unii, "Reply \($0): the menu is done and the tests pass, and the note is written.") }
        return rows
    }

    private func report(_ c: TranscriptController) -> WorkItem? {
        for case .item(.work(let w)) in c.rows where w.i == 31 { return w }
        return nil
    }

    /// The toggle keeps the card's top where it is on the screen, opening and closing; the state outlives a new render and
    /// a scroll away and back.
    func testTheToggleKeepsTheTopOfTheCardInPlace() async throws {
        let c = try await controllerInWindow(rows: reportRows())
        let cv = try XCTUnwrap(c.collectionView)
        let closed = try XCTUnwrap(c.frameOfRow("e31"))
        // The card in the upper part of the screen.
        cv.setContentOffset(CGPoint(x: 0, y: closed.minY - 200), animated: false)
        cv.layoutIfNeeded()
        let screenY = closed.minY - cv.contentOffset.y
        c.toggleReport(try XCTUnwrap(report(c)))
        try await Task.sleep(for: .milliseconds(40))
        let opened = try XCTUnwrap(c.frameOfRow("e31"))
        XCTAssertGreaterThan(opened.height, closed.height * 3)
        XCTAssertEqual(opened.minY - cv.contentOffset.y, screenY, accuracy: 0.5, "the top of the card did not move")
        XCTAssertEqual(report(c)?.open, true)
        // A new render and a scroll away and back: still open.
        c.render()
        cv.setContentOffset(CGPoint(x: 0, y: -cv.adjustedContentInset.top), animated: false)
        cv.layoutIfNeeded()
        c.scrollToLatest(animated: false)
        cv.layoutIfNeeded()
        XCTAssertEqual(report(c)?.open, true)
        XCTAssertEqual(try XCTUnwrap(c.frameOfRow("e31")).height, opened.height)
        // Closing keeps the top too.
        let again = try XCTUnwrap(c.frameOfRow("e31"))
        cv.setContentOffset(CGPoint(x: 0, y: again.minY - 150), animated: false)
        cv.layoutIfNeeded()
        let y2 = again.minY - cv.contentOffset.y
        c.toggleReport(try XCTUnwrap(report(c)))
        try await Task.sleep(for: .milliseconds(40))
        let shut = try XCTUnwrap(c.frameOfRow("e31"))
        XCTAssertEqual(shut.height, closed.height)
        XCTAssertEqual(shut.minY - cv.contentOffset.y, y2, accuracy: 0.5)
        XCTAssertNil(c.consistencyProblem())
    }

    /// A thread that the Mac does not know: an alert says so, and nothing opens. An id that could change the route is not
    /// sent at all.
    func testAThreadThatIsGoneSaysSo() async throws {
        let c = try await controllerInWindow(rows: reportRows())
        var asked: [String] = []
        c.threadPage = { id, _ in asked.append(id); return nil }
        c.openThread(terminalId: "../access", projectId: nil)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(asked, [])
        XCTAssertEqual((c.presentedViewController as? UIAlertController)?.message, TranscriptController.threadGoneText)
        c.dismiss(animated: false)
        for _ in 0..<50 where c.presentedViewController != nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNil(c.presentedViewController)
        c.openThread(terminalId: "d282bc9e-7cd8-44c9-bfea-2bf60aa5df47", projectId: "6f688d86-a381-4fcb-adef-a62e219df460")
        for _ in 0..<50 where asked.isEmpty || c.presentedViewController == nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(asked, ["d282bc9e-7cd8-44c9-bfea-2bf60aa5df47"])
        XCTAssertEqual((c.presentedViewController as? UIAlertController)?.message, TranscriptController.threadGoneText)
        c.dismiss(animated: false)
    }

    func testAKnownThreadOpensItsPage() async throws {
        let c = try await controllerInWindow(rows: reportRows())
        let page = PaneThread(id: "t-report", project: "p1", label: "Chat pill thread", harness: "", state: .idle, startedBy: "", startedAt: "",
                              lastActivityAt: nil, question: nil, structured: false)
        c.threadPage = { _, _ in page }
        c.openThread(terminalId: "t-report", projectId: nil)
        for _ in 0..<20 where c.model.push.open == nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(c.model.push.open?.target, .thread(page))
        XCTAssertNil(c.presentedViewController)
    }

    // MARK: Thread links

    static let projectID = "6f688d86-a381-4fcb-adef-a62e219df460", threadID = "d282bc9e-7cd8-44c9-bfea-2bf60aa5df47"
    static let threadMarkdown = "See the [Chat pill thread](/p/\(projectID)/t/\(threadID)) for the details."

    func testAThreadLinkIsALinkInChatOnly() throws {
        guard case .text(let s)? = MarkdownRenderer.blocks(Self.threadMarkdown, threadLinks: true).first else { return XCTFail() }
        XCTAssertEqual(s.string, "See the Chat pill thread for the details.")
        let at = (s.string as NSString).range(of: "Chat pill thread").location
        let url = try XCTUnwrap(s.attribute(.link, at: at, effectiveRange: nil) as? URL)
        XCTAssertEqual(url.relativeString, "/p/\(Self.projectID)/t/\(Self.threadID)")
        XCTAssertNil(url.scheme)
        XCTAssertEqual(s.attribute(.foregroundColor, at: at, effectiveRange: nil) as? UIColor, Theme.Color.accent)
        XCTAssertFalse(LinkPolicy.allows(url), "the system never opens it")
        // The Inbox and each other text: as before, the text with its target after it.
        guard case .text(let plain)? = MarkdownRenderer.blocks(Self.threadMarkdown).first else { return XCTFail() }
        XCTAssertEqual(plain.string, "See the Chat pill thread (/p/\(Self.projectID)/t/\(Self.threadID)) for the details.")
        // A reply and a report body are Chat's.
        let reply = RowSizer.layout(for: .item(.reply(i: 1, text: Self.threadMarkdown, media: [])), width: 402)
        guard case .blocks(let b) = reply.body, case .text(let r)? = b.blocks.first?.block else { return XCTFail() }
        XCTAssertEqual(r.string, "See the Chat pill thread for the details.")
    }

    /// Review D6 stays: with thread links on, each other relative target and each other scheme is still no link.
    func testOnlyTheExactThreadRouteBecomesALink() {
        let p = Self.projectID, t = Self.threadID
        let cases: [(String, Bool)] = [
            ("[a](/p/\(p)/t/\(t))", true), ("[a](https://example.com)", true), ("[a](mailto:owner@example.com)", true),
            ("[a](/p/\(p)/t/\(t)/x)", false), ("[a](/p/\(p)/t/\(t)?q=1)", false), ("[a](/p/\(p)/t/\(t)#x)", false),
            ("[a](/p/../t/\(t))", false), ("[a](/p/\(p)%2F..%2Fx/t/\(t))", false), ("[a](//example.com/p/\(p)/t/\(t))", false),
            ("[a](dispatch:/p/\(p)/t/\(t))", false), ("[a](/p//t/\(t))", false), ("[a](docs/page.md)", false), ("[a](/settings)", false),
            ("[a](javascript:alert(1))", false), ("[a](file:///etc/passwd)", false), ("[a](tel:+15551234)", false),
        ]
        for (md, want) in cases {
            var found = false
            for case .text(let s) in MarkdownRenderer.blocks(md, threadLinks: true) {
                s.enumerateAttribute(.link, in: NSRange(location: 0, length: s.length)) { v, _, _ in if v != nil { found = true } }
            }
            XCTAssertEqual(found, want, md)
        }
    }

    /// A tap on a thread link opens it through the transcript's own action, never through the system; with no transcript
    /// (no actions) it opens nothing.
    func testATapOnAThreadLinkGoesToTheTranscript() throws {
        let url = try XCTUnwrap(URL(string: "/p/\(Self.projectID)/t/\(Self.threadID)"))
        let actions = RecordingActions()
        XCTAssertEqual(TranscriptTextView.route(url, actions: actions), .thread(ThreadLink(project: Self.projectID, thread: Self.threadID)))
        XCTAssertNil(TranscriptTextView.route(url, actions: nil))
        XCTAssertNil(TranscriptTextView.route(URL(string: "/p/\(Self.projectID)/t/\(Self.threadID)/x")!, actions: actions))
        XCTAssertNil(TranscriptTextView.route(URL(string: "docs/a.md")!, actions: actions))
        XCTAssertEqual(TranscriptTextView.route(URL(string: "https://example.com")!, actions: actions), .web(URL(string: "https://example.com")!))
        XCTAssertTrue(TranscriptTextView.open(url, actions: actions))
        XCTAssertEqual(actions.opened.count, 1)
        XCTAssertEqual(actions.opened.first?.0, Self.threadID)
        XCTAssertEqual(actions.opened.first?.1, Self.projectID)
        // The text view: a tap action, and a VoiceOver action, for the thread link.
        let v = TranscriptTextView()
        guard case .text(let s)? = MarkdownRenderer.blocks(Self.threadMarkdown, threadLinks: true).first else { return XCTFail() }
        v.attributedText = s
        XCTAssertNil(v.linkAction(url), "no transcript: no action")
        XCTAssertNil(v.accessibilityCustomActions)
        v.actions = actions
        XCTAssertNotNil(v.linkAction(url))
        let spoken = try XCTUnwrap(v.accessibilityCustomActions?.first)
        XCTAssertEqual(spoken.name, "Open Chat pill thread")
        XCTAssertTrue(spoken.actionHandler?(spoken) ?? false)
        XCTAssertEqual(actions.opened.count, 2)
        // The long press has no menu (the system's "Open Link" would go past the route).
        XCTAssertNil(v.linkAction(URL(string: "tel:1")!))
    }

    /// A report body is Chat's text: its thread link is a link of the card's text view, with the card's actions.
    func testAThreadLinkInAReportBodyOpensTheThread() throws {
        let w = work(Self.threadMarkdown)
        let (l, _) = card(w)
        let cell = CardCell(frame: CGRect(x: 0, y: 0, width: 402, height: l.height))
        let actions = RecordingActions()
        cell.configure(l, actions: actions)
        let text = try XCTUnwrap(cell.contentView.allSubviews.compactMap { $0 as? TranscriptTextView }.first { !$0.isHidden })
        XCTAssertEqual(text.attributedText.string, "See the Chat pill thread for the details.")
        let action = try XCTUnwrap(text.accessibilityCustomActions?.first)
        _ = action.actionHandler?(action)
        XCTAssertEqual(actions.opened.first?.0, Self.threadID)
    }
}

extension UIView {
    /// Each view under this one, at any depth.
    var allSubviews: [UIView] { subviews + subviews.flatMap(\.allSubviews) }
}
