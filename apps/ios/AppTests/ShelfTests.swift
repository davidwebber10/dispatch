import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The shelf of an open step (Task 21) and Review Focus 3: an input that is not JSON, an input cut in the
/// middle, an output of 1 MB. The shelf opens at once and scrolls with no long frame.
@MainActor
final class ShelfTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    private static let huge = (0..<20_000).map { "line \($0): " + String(repeating: "x", count: 44) }.joined(separator: "\n")   // about 1 MB

    private func call(_ name: String, _ input: String, output: String?, error: Bool = false) -> ToolCall {
        ToolCall(id: "chat:t2", i: 2, name: name, input: input, result: output.map { ToolResult(text: $0, isError: error, i: 3) }, project: "p1")
    }

    func testAHugeOutputIsClippedAndCopyTakesAll() {
        let t0 = CACurrentMediaTime()
        let s = ShelfLayout.make(call: call("Bash", #"{"command":"cat big.log"}"#, output: Self.huge), tab: nil, railThrough: false, width: 402)
        let ms = (CACurrentMediaTime() - t0) * 1000
        XCTAssertLessThan(ms, 300, "the shelf of 1 MB is made in \(ms) ms")
        XCTAssertEqual(s.tab, .output)
        XCTAssertEqual(s.tabs, [.input, .output])
        XCTAssertEqual(s.copyText, Self.huge)
        guard case .mono(let m) = s.body else { return XCTFail("not mono text") }
        XCTAssertTrue(m.lines.last?.text.hasPrefix("+") ?? false)
        XCTAssertTrue(m.lines.last?.text.hasSuffix("more characters") ?? false, m.lines.last?.text ?? "")
        XCTAssertLessThanOrEqual(s.height, Theme.Metric.shelfMaxHeight + Theme.Metric.shelfTop + Theme.Metric.shelfBottom)
        XCTAssertGreaterThan(s.contentHeight, s.bodyHeight)       // it scrolls inside itself
    }

    /// Review D11d: the output has one colour (the web client's `pre`): no quiet "Exit code" line and no red "FAIL" line.
    func testTheOutputHasNoLineColour() {
        let m = MonoLines.wrapped("Exit code 1\nFAIL src/a.test.tsx\n  ok 3 tests\nFAIL again", width: 360, more: 0)
        XCTAssertEqual(m.lines.count, 4)
        XCTAssertEqual(Set(m.lines.map(\.color)), [Theme.Color.body])
    }

    /// Review D11e: the wrap is by measured width (a wide character takes its own width), a line breaks after a space
    /// in its last 30%, and ANSI codes do not show. Copy keeps the raw text.
    func testTheWrapIsByMeasuredWidthWithWordBreaksAndNoANSI() {
        let width: CGFloat = 360
        let avail = width - Theme.Metric.shelfTextPaddingH * 2
        let cols = Int(avail / MonoLines.charWidth)
        func measured(_ t: String) -> CGFloat { (t as NSString).size(withAttributes: [.font: MonoLines.font]).width }
        // Wide characters: each line fits the box.
        let wide = MonoLines.wrapped(String(repeating: "\u{6F22}", count: cols) + " \u{1F600}\u{1F600}", width: width, more: 0)
        XCTAssertGreaterThan(wide.lines.count, 1)
        for l in wide.lines { XCTAssertLessThanOrEqual(measured(l.text), avail + 0.5, l.text) }
        // A space in the last 30% of the line: the line breaks after it.
        let a = String(repeating: "a", count: cols - 5)
        XCTAssertEqual(MonoLines.wrapped(a + " bbbbbbbbbb", width: width, more: 0).lines.map(\.text), [a + " ", "bbbbbbbbbb"])
        // A space early in the line: a hard cut at the width.
        let early = MonoLines.wrapped("aa " + String(repeating: "c", count: cols * 2), width: width, more: 0)
        XCTAssertEqual(early.lines.first?.text.count, cols)
        // ANSI codes (colour, an OSC 8 link) do not show.
        let raw = "\u{1B}[31mFAIL\u{1B}[0m src/a.test.tsx \u{1B}]8;;https://example.com\u{07}link\u{1B}]8;;\u{07}\u{1B}[2K"
        XCTAssertEqual(MonoLines.wrapped(raw, width: width, more: 0).lines.map(\.text), ["FAIL src/a.test.tsx link"])
        let s = ShelfLayout.make(call: call("Bash", #"{"command":"pnpm test"}"#, output: raw), tab: nil, railThrough: false, width: 402)
        XCTAssertEqual(s.copyText, raw, "Copy keeps the raw text")
    }

    func testAnInputThatIsNotJSONOrIsCutStillOpens() {
        for input in ["not json", #"{"file_path":"/a/b/lea"#, String(repeating: "y", count: 1_000_000)] {
            let s = ShelfLayout.make(call: call("Edit", input, output: nil), tab: nil, railThrough: true, width: 402)
            XCTAssertEqual(s.tab, .input)
            XCTAssertGreaterThan(s.height, 0)
            XCTAssertEqual(s.copyText, input)
        }
    }

    func testTheEditIsADiffWithViewFile() {
        let s = ShelfLayout.make(call: call("Edit", #"{"file_path":"/r/SearchSelect.tsx","old_string":"a\nb","new_string":"a\nB"}"#, output: "ok"),
                                 tab: nil, railThrough: true, width: 402)
        XCTAssertEqual(s.tabs, [.changes])
        XCTAssertEqual(s.viewFile, "/r/SearchSelect.tsx")
        guard case .mono(let m) = s.body else { return XCTFail("not mono text") }
        XCTAssertEqual(m.header, "SearchSelect.tsx")                    // G12: the file name only
        XCTAssertEqual(m.lines.map(\.text), ["  a", "\u{2212} b", "+ B"])
        XCTAssertEqual(m.lines[1].background, Theme.Color.diffDelBg)
        XCTAssertEqual(m.lines[2].color, Theme.Color.diffAddText)
    }

    // MARK: - In the transcript

    private func rows(output: String) -> [ChatRow] {
        func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil) -> ChatRow {
            ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [], createdAt: 1_796_810_400_000 + Int64(i) * 1000,
                    isError: nil, projectName: nil, clientId: kind == .user ? "c\(i)" : nil)
        }
        return [row(1, .user, "Show the log."), row(2, .tool, #"Bash {"command":"cat big.log","description":"Show the log"}"#, ref: "t"),
                row(3, .echo, output, ref: "t"), row(4, .unii, "Here it is.")]
    }

    func testTheShelfOfAHugeOutputOpensAtOnceAndScrollsSmoothly() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        env.transport = PagedTransport(scene: dir, rows: rows(output: Self.huge), tail: 4)
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("shelf-\(UUID().uuidString).sqlite")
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
        try await Task.sleep(for: .milliseconds(200))
        guard case .fold(let f, _)? = c.rows.first(where: { if case .fold = $0 { true } else { false } }) else { return XCTFail("no fold") }
        c.toggleFold(f)
        let t0 = CACurrentMediaTime()
        c.toggleStep("chat:t2")
        let mainMs = (CACurrentMediaTime() - t0) * 1000
        XCTAssertLessThan(mainMs, 40, "the tap kept the main thread \(mainMs) ms")
        var shelf: CGRect?
        for _ in 0..<60 {
            if let r = c.frameOfRow("shelf:chat:t2"), r.height > 0 { shelf = r; break }
            try await Task.sleep(for: .milliseconds(16))
        }
        let opened = (CACurrentMediaTime() - t0) * 1000
        XCTAssertNotNil(shelf)
        XCTAssertLessThan(opened, 500, "the shelf showed after \(opened) ms")
        c.scrollToLatest(animated: false)
        try await Task.sleep(for: .milliseconds(100))
        let cell = try XCTUnwrap(c.collectionView.visibleCells.compactMap { $0 as? ShelfCell }.first)
        let scroll = cell.bodyScroll
        XCTAssertGreaterThan(scroll.contentSize.height, scroll.bounds.height)
        let meter = FrameMeter()
        meter.start()
        let began = CACurrentMediaTime()
        while CACurrentMediaTime() - began < 3 {
            try await Task.sleep(for: .milliseconds(8))
            let maxY = scroll.contentSize.height - scroll.bounds.height
            scroll.contentOffset.y = min(maxY, (CACurrentMediaTime() - began) * 3000)
        }
        meter.stop()
        print("ShelfTests: open main=\(Int(mainMs)) ms shown=\(Int(opened)) ms; scroll \(meter.summary)")
        XCTAssertLessThanOrEqual(meter.long, 2)
    }
}
