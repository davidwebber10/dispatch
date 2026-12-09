import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The frame meter on the real transcript: 2,000 rows of each kind (bubbles, Markdown replies with lists
/// and code, tool folds), scrolled from the bottom to the top at 5,000 pt/s (a fast fling). The older rows come in pages
/// as the list nears its top, as in the app. It prints the numbers; it fails over 2 long frames.
@MainActor
final class TranscriptFrameMeterTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    static func rows(_ count: Int) -> [ChatRow] {
        var out: [ChatRow] = []
        var i = 1
        func add(_ kind: RowKind, _ text: String, ref: String? = nil, error: Bool? = nil) {
            out.append(ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [],
                               createdAt: 1_796_810_400_000 + Int64(i) * 4000, isError: error, projectName: nil,
                               clientId: kind == .user ? "perf-\(i)" : nil))
            i += 1
        }
        let file = "/Users/owner/Sites/dispatch/packages/web/src/components/common/SearchSelect.tsx"
        while out.count < count {
            let n = out.count
            add(.user, "Can the account menu ship today? What is left after the change \(n)?")
            add(.tool, #"Read {"file_path":"\#(file)"}"#, ref: "r\(n)")
            add(.echo, (1...40).map { "line \($0)" }.joined(separator: "\n"), ref: "r\(n)")
            add(.tool, #"Edit {"file_path":"\#(file)","old_string":"a\nb","new_string":"a\nb\nc"}"#, ref: "e\(n)")
            add(.echo, "The file was updated.", ref: "e\(n)")
            add(.tool, #"Bash {"command":"pnpm vitest run src/components/common/SearchSelect.test.tsx"}"#, ref: "b\(n)")
            add(.echo, "Exit code 1\nFAIL one old assertion", ref: "b\(n)", error: true)
            add(.unii, "The menu is done. **Two things are left:**\n\n1. A test of Grok usage with a second account.\n2. The release note for 4.22.0.\n\n"
                + "Make a pairing code on the Mac. The code works one time and lasts `5 minutes`.\n\n```bash\n./bin/dispatch access --link mini.tail1a2b.ts.net\n```\n\n"
                + "Then open the app on the new phone and scan the code. The phone shows in **Settings › Devices**, and you can remove it there.")
            add(.user, "Notify me when it is done.")
            add(.unii, "I will. Your phone gets a notification when the thread reports, and the figure is red at 95% or more of the limit.")
        }
        return Array(out.prefix(count))
    }

    func testTwoThousandRowsScrollWithAtMostTwoLongFrames() async throws { try await run(preload: false) }

    /// The same scroll with each row loaded before it starts: the cost of the cells alone, with no page.
    func testTwoThousandLoadedRowsScroll() async throws { try await run(preload: true) }

    /// Item 5 of the review: the main thread's work that grows with the rows, for one row of the socket at 2,000 rows (10
    /// rows, each measured; `StageLine` lines with the parts of the render, and `RowCost` with the store's part).
    func testOneRowAtTwoThousandRows() async throws {
        let all = Self.rows(2000)
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        env.transport = PagedTransport(scene: dir, rows: all, tail: 60)
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("row-\(UUID().uuidString).sqlite")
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
        while c.store.hasMore { await c.store.loadOlder() }
        c.render()
        c.scrollToLatest(animated: false)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(c.store.rows.count, 2000)
        c.logsStages = true
        var storeMs: [Double] = []
        for n in 0..<10 {
            let i = 2001 + n
            let row = ChatRow(i: i, kind: .unii, text: "Reply \(i).", size: 10, project: nil, ref: nil, media: [], createdAt: 1_796_810_400_000 + Int64(i) * 4000,
                              isError: nil, projectName: nil, clientId: nil)
            let t = CACurrentMediaTime()
            c.store.apply(.message(row))
            storeMs.append((CACurrentMediaTime() - t) * 1000)
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertEqual(c.store.rows.last?.i, 2010)
        print(String(format: "RowCost store apply (place: lastIndex, append): median %.3f ms, worst %.3f ms", storeMs.sorted()[5], storeMs.max() ?? 0))
        let meter = FrameMeter()
        Self.printStages(c.stageLog.filter { !$0.name.hasPrefix("cell") }, meter: meter, preload: false)
        XCTAssertNil(c.consistencyProblem())
    }

    /// The scene `fold-200`: its fold of 200 calls opened (200 step rows), then scrolled up and down at 5,000 pt/s.
    func testAnOpenFoldOf200StepsScrolls() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "fold-200"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("fold-\(UUID().uuidString).sqlite")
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
        try await Task.sleep(for: .milliseconds(300))
        let fold = try XCTUnwrap(c.rows.compactMap { if case .fold(let f, _) = $0 { f } else { nil } }.first)
        c.logsStages = true
        let meter = FrameMeter()
        meter.start()
        try await Task.sleep(for: .milliseconds(100))
        c.toggleFold(fold)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertGreaterThan(c.rows.count, 200, "the steps show")
        let cv = c.collectionView!
        // 5,000 pt/s, then 15,000 pt/s (a fast swipe's fling), each way.
        for (speed, direction) in [(5000.0, -1.0), (5000, 1), (15000, -1), (15000, 1)] {
            var last = CACurrentMediaTime()
            let began = last
            while CACurrentMediaTime() - began < (speed > 5000 ? 1.5 : 3) {
                try await Task.sleep(for: .milliseconds(8))
                let now = CACurrentMediaTime()
                let top = -cv.adjustedContentInset.top, bottom = max(top, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
                cv.contentOffset.y = min(max(top, cv.contentOffset.y + CGFloat(direction * speed) * CGFloat(now - last)), bottom)
                last = now
            }
        }
        meter.stop()
        print("FoldMeter 200 steps: frames=\(meter.total) long=\(meter.long) worstMs=\(Int(meter.worstMs)) rows=\(c.rows.count)")
        Self.printStages(c.stageLog, meter: meter, preload: false)
        XCTAssertNil(c.consistencyProblem())
        XCTAssertLessThanOrEqual(meter.long, 2)
    }

    /// Each stage of the log (`StageLine` lines: name, count, median, worst, main thread or not; cell lines are summed
    /// for each frame), and the main-thread stages inside each long frame (`LongFrame` lines).
    static func printStages(_ log: [TranscriptController.StageTime], meter: FrameMeter, preload: Bool) {
        var byName: [String: [Double]] = [:]
        var main: [String: Bool] = [:]
        for s in log { byName[s.name, default: []].append(s.ms); main[s.name] = s.main }
        for (name, ms) in byName.sorted(by: { $0.key < $1.key }) {
            let sorted = ms.sorted()
            print(String(format: "StageLine preload=%d|%@|%d|%.2f|%.2f|%@", preload ? 1 : 0, name, ms.count, sorted[sorted.count / 2], sorted.last ?? 0, main[name] == true ? "main" : "off"))
        }
        // The cells that each page's render and layout pass dequeued (a screen of rows at a wrong offset costs ~15).
        let applies = log.filter { $0.name == "page render: apply, commit" }
        let cells = applies.map { a in log.filter { $0.name == "cell: dequeue, configure" && $0.start >= a.start && $0.start < a.start + 0.012 }.count }
        print("PageCells preload=\(preload ? 1 : 0) \(cells)")
        for f in meter.longFrames {
            let inside = log.filter { $0.main && $0.start < f.start + f.ms / 1000 && $0.start + $0.ms / 1000 > f.start }
            var sums: [String: (Int, Double)] = [:]
            for s in inside { let v = sums[s.name] ?? (0, 0); sums[s.name] = (v.0 + 1, v.1 + s.ms) }
            let parts = sums.sorted { $0.value.1 > $1.value.1 }.map { String(format: "%@ x%d %.1f", $0.key, $0.value.0, $0.value.1) }
            print(String(format: "LongFrame preload=%d ms=%.1f main=%.1f | ", preload ? 1 : 0, f.ms, inside.reduce(0) { $0 + $1.ms }) + parts.joined(separator: "; "))
        }
    }

    private func run(preload: Bool) async throws {
        let all = Self.rows(2000)
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        env.transport = PagedTransport(scene: dir, rows: all, tail: 60)
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("perf-\(UUID().uuidString).sqlite")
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
        try await Task.sleep(for: .milliseconds(300))
        if preload {
            while c.store.hasMore { await c.store.loadOlder() }
            c.render()
            c.scrollToLatest(animated: false)
            try await Task.sleep(for: .milliseconds(300))
        }

        let cv = c.collectionView!
        let wholeBefore = c.wholeSnapshots
        c.logsStages = true
        let meter = FrameMeter()
        meter.start()
        var last = CACurrentMediaTime()
        let began = last
        let speed: CGFloat = 5000
        while CACurrentMediaTime() - began < 60 {
            try await Task.sleep(for: .milliseconds(8))
            let now = CACurrentMediaTime()
            let top = -cv.adjustedContentInset.top
            let y = max(top, cv.contentOffset.y - speed * CGFloat(now - last))
            last = now
            cv.contentOffset.y = y
            if y <= top && c.store.rows.first?.i == 1 { break }
        }
        meter.stop()
        let seconds = CACurrentMediaTime() - began
        print("FrameMeter 2000 rows preload=\(preload): frames=\(meter.total) long=\(meter.long) worstMs=\(Int(meter.worstMs)) seconds=\(String(format: "%.1f", seconds)) rows=\(c.store.rows.count) first=\(c.store.rows.first?.i ?? -1) prependsInTheUpdate=\(c.layout.prependsTaken)")
        for r in c.renderTimes where r.buildMs + r.measureMs + r.applyMs > 8 {
            print(String(format: "render rows=%d measured=%d build=%.1f measure=%.1f apply=%.1f prepared=%d", r.rows, r.measured, r.buildMs, r.measureMs, r.applyMs, r.prepared ? 1 : 0))
        }
        Self.printStages(c.stageLog, meter: meter, preload: preload)
        XCTAssertEqual(c.store.rows.first?.i, 1, "the scroll reached the first row")
        // A page of older rows is 200 rows, asked for 2,500 pt before the top, built and measured off the main thread, and
        // applied as a delete and an insert of the changed head only (review D8: no whole new snapshot).
        XCTAssertLessThanOrEqual(meter.long, 2)
        if !preload { XCTAssertEqual(c.wholeSnapshots, wholeBefore, "each older page is an insert of its head, not a whole new snapshot") }
    }
}
