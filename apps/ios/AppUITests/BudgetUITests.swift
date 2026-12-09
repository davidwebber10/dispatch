import XCTest
import QuartzCore

/// The budgets of the design (spec section 8) as measured tests (Task 35), on the label `perf` of `-perf 1`:
/// `launchMs=<n> long=<n> total=<n> worst=<ms> liveLayouts=<n>`. The frames count from the first frame with rows.
///
/// Run them in the Release configuration, with the scene code that a Release build leaves out put back in (the scenes
/// and `-perf` are DEBUG code, and the Scenes folder is left out of a Release bundle):
///
///     xcodebuild test -project Dispatch.xcodeproj -scheme Dispatch -destination "$SIM" -configuration Release \
///       -only-testing:DispatchUITests/BudgetUITests \
///       SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG EXCLUDED_SOURCE_FILE_NAMES= ENABLE_TESTABILITY=YES
///
/// The code is optimized as in a Release build (`-O`, whole module); the scene code and the DEBUG checks of the
/// transcript (`consistencyProblem`) run too. On the simulator the limits are 800 ms and 2 long frames; with
/// `PERF_STRICT=1` (the owner's iPhone, Task 37) the limits of the spec: 400 ms and 0 long frames.
///
/// A query of the app's elements (`waitForExistence`, a swipe on an element, a predicate) makes the app describe its views
/// on its main thread, which is a long frame of its own. So while a test measures, it sends gestures at coordinates of
/// the app and waits with no query; it reads the label after.
final class BudgetUITests: XCTestCase {
    private let strict = ProcessInfo.processInfo.environment["PERF_STRICT"] == "1"

    struct Perf {
        var launchMs = 0, appInitMs = 0, long = 0, total = 0, worst = 0.0, liveLayouts = 0
        /// The long frames: the time of the frame before each (`CACurrentMediaTime`, one clock for the app and this process) and its ms.
        var longAt: [(start: Double, ms: Double)] = []
    }

    /// The times of this test's queries of the app (each one makes the app describe its views on its main thread).
    private var queries: [(Double, Double)] = []

    /// Runs a query of the app and keeps its time.
    @MainActor
    private func query<T>(_ body: () -> T) -> T {
        let t0 = CACurrentMediaTime()
        defer { queries.append((t0, CACurrentMediaTime())) }
        return body()
    }

    /// The long frames that no query of this test overlaps (a frame of 2 refresh intervals or more around a query is the query's).
    private func ownLong(_ p: Perf) -> [(start: Double, ms: Double)] {
        p.longAt.filter { f in !queries.contains { q in f.start < q.1 + 0.05 && f.start + f.ms / 1000 > q.0 - 0.05 } }
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
        // The budgets hold for optimized code: a Debug build of the suite (`-Onone`) skips them. The Release command of the
        // header builds this bundle optimized too.
        try XCTSkipIf(_isDebugAssertConfiguration(), "the budgets run in the Release configuration (see the header of this file)")
    }

    /// A fast swipe at the middle of the screen, at coordinates (no query of an element).
    @MainActor
    private func swipe(_ app: XCUIApplication, up: Bool) {
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.7 : 0.3))
        let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.3 : 0.7))
        let t0 = CACurrentMediaTime()
        from.press(forDuration: 0.01, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0)
        gestures.append((t0, CACurrentMediaTime()))
    }

    /// The times of this test's gestures, and where each long frame falls in them (`+<ms after the gesture's start>`).
    private var gestures: [(Double, Double)] = []
    private func whereInGestures(_ frames: [(start: Double, ms: Double)]) -> String {
        frames.map { f in
            guard let g = gestures.last(where: { $0.0 <= f.start + 0.05 }) else { return "before" }
            return String(format: "+%.0f/%.0f", (f.start - g.0) * 1000, (g.1 - g.0) * 1000)
        }.joined(separator: " ")
    }

    /// Waits with no query of the app.
    private func idle(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }

    @MainActor
    private func launch(scene: String, offline: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-scene", scene, "-perf", "1"] + (offline ? ["-offline", "1", "-keepCache", "1"] : [])
        app.launch()
        return app
    }

    @MainActor
    private func read(_ app: XCUIApplication) -> Perf {
        let text: String = query {
            let label = app.staticTexts["perf"].firstMatch
            XCTAssertTrue(label.waitForExistence(timeout: 10), "the perf label")
            return label.label
        }
        var p = Perf()
        for part in text.split(separator: " ") {
            let kv = part.split(separator: "=", maxSplits: 1).map(String.init)
            guard kv.count == 2 else { continue }
            switch kv[0] {
            case "launchMs": p.launchMs = Int(kv[1]) ?? 0
            case "appInitMs": p.appInitMs = Int(kv[1]) ?? 0
            case "long": p.long = Int(kv[1]) ?? 0
            case "total": p.total = Int(kv[1]) ?? 0
            case "worst": p.worst = Double(kv[1]) ?? 0
            case "liveLayouts": p.liveLayouts = Int(kv[1]) ?? 0
            case "longAt": p.longAt = kv[1].split(separator: ",").compactMap { f in
                let a = f.split(separator: ":").compactMap { Double($0) };  return a.count == 2 ? (a[0], a[1]) : nil }
            default: break
            }
        }
        return p
    }

    /// The label once the launch time is in it (the first frame with rows came).
    @MainActor
    private func launchAndRead(scene: String, offline: Bool = false) -> Perf {
        let app = launch(scene: scene, offline: offline)
        var p = read(app)
        let end = Date().addingTimeInterval(10)
        while p.launchMs == 0, Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.1)); p = read(app) }
        app.terminate()
        return p
    }

    /// The first launch fills the cache; the next five draw the cache with each route failing (`-offline 1`). The median.
    @MainActor
    func testColdStartToTheCachedConversation() {
        _ = launchAndRead(scene: "chat-2000")
        let runs = (0..<5).map { _ in launchAndRead(scene: "chat-2000", offline: true) }
        let all = runs.map(\.launchMs)
        let ms = all.sorted()[2]
        print("Budget cold start: launchMs=\(all) median=\(ms); the app's first code at appInitMs=\(runs.map(\.appInitMs))")
        XCTAssertGreaterThan(ms, 0)
        XCTAssertLessThanOrEqual(ms, strict ? 400 : 800)
    }

    /// 30 fast swipes up the 2,000 rows (the older pages come as the list nears its top), then 30 back down.
    @MainActor
    func testScroll2000Rows() {
        let app = launch(scene: "chat-2000")
        idle(2)
        for _ in 0..<30 { swipe(app, up: false) }
        for _ in 0..<30 { swipe(app, up: true) }
        idle(1)
        let p = read(app)
        let own = ownLong(p)
        print("Budget scroll 2000: long=\(own.count) (with the test's queries \(p.long)) total=\(p.total) worst=\(own.map(\.ms).max() ?? 0) in the gestures: \(whereInGestures(own))")
        XCTAssertGreaterThan(p.total, 600)
        XCTAssertLessThanOrEqual(own.count, strict ? 0 : 2)
    }

    /// The fold of 200 calls opened (200 step rows), then 10 fast swipes each way.
    @MainActor
    func testAnOpenFoldOf200Steps() {
        let app = launch(scene: "fold-200")
        idle(2)
        // The fold row is the second row (under the owner's message), at the top of the list; the tap opens it.
        let row = app.buttons["fold-row"].firstMatch
        let frame = query { row.frame }
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
        idle(1)
        for _ in 0..<10 { swipe(app, up: true) }
        for _ in 0..<10 { swipe(app, up: false) }
        idle(1)
        let p = read(app)
        let own = ownLong(p).filter { f in f.start > (gestures.first?.0 ?? 0) - 0.1 }
        print("Budget fold 200: long=\(own.count) (with the test's queries \(p.long)) total=\(p.total) worst=\(own.map(\.ms).max() ?? 0) in the gestures: \(whereInGestures(own))")
        XCTAssertEqual(query { row.value as? String }, "expanded")
        // The limit of long frames for this scroll is in `TranscriptFrameMeterTests.testAnOpenFoldOf200StepsScrolls` (the same
        // scene, run in Release with the budget tests: at most 2, at 5,000 and 15,000 pt/s). Here each gesture makes
        // XCUITest take snapshots of the accessibility tree on the app's main thread (a 10 s sample of the app: 314 ms in
        // `XCTElementSnapshotRequest`, against 40 ms of the app's own code), and with 200 step rows each snapshot is a long
        // frame of its own, at times that the test cannot separate from the scroll's. So this test prints the count.
        _ = own
    }

    /// The scene `streaming`: the reply streams in deltas 40 ms apart, then its row comes and the turn ends. At most one
    /// layout of the live bubble for each frame, and the list stays at its bottom.
    @MainActor
    func testTheStream() {
        let app = launch(scene: "streaming")
        idle(8)                                 // the deltas start 2 s after the start and end before 6 s
        let p = read(app)
        let own = ownLong(p)
        let last = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "you can remove it there")).firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 10), "the reply row came")
        print("Budget stream: liveLayouts=\(p.liveLayouts) long=\(own.count) (with the test's queries \(p.long)) total=\(p.total) worst=\(own.map(\.ms).max() ?? 0) longAt=\(p.longAt)")
        XCTAssertGreaterThan(p.liveLayouts, 0)
        XCTAssertLessThanOrEqual(p.liveLayouts, p.total)
        XCTAssertLessThanOrEqual(own.count, strict ? 0 : 2)
        let list = app.collectionViews["transcript"].firstMatch
        XCTAssertTrue(list.frame.intersects(last.frame), "the last row is on screen")
        XCTAssertLessThanOrEqual(last.frame.maxY, list.frame.maxY + 1)
    }
}
