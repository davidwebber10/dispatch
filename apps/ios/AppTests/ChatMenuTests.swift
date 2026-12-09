import XCTest
import DispatchKit
@testable import DispatchApp

/// Task 22: the Tool calls choice is kept and read back, and a search focus finds its row.
@MainActor
final class ChatMenuTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() { window = nil; super.tearDown() }

    private func controller(_ defaults: UserDefaults) async throws -> TranscriptController {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "fold-done"))
        defaults.set(env.defaults.string(forKey: AppModel.addressKey), forKey: AppModel.addressKey)     // the scene is paired
        env.defaults = defaults
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("menu-\(UUID().uuidString).sqlite")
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
        // The scene's rows come in after the start: wait for the fold.
        let end = Date().addingTimeInterval(5)
        while !c.rows.contains(where: { if case .fold = $0 { true } else { false } }), Date() < end {
            if c.store.rows.isEmpty { await c.store.loadTail() }
            c.render()
            try await Task.sleep(for: .milliseconds(50))
        }
        return c
    }

    private func steps(_ c: TranscriptController) -> Int { c.rows.filter { if case .step = $0 { true } else { false } }.count }

    func testShownIsKeptAndOpensEachFoldWithNoShelf() async throws {
        let suite = "menu-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertEqual(ChatMenu.mode(in: defaults), .hidden)
        let c = try await controller(defaults)
        XCTAssertEqual(steps(c), 0)
        defaults.set(ToolCallsMode.shown.rawValue, forKey: ChatMenu.toolCallsKey)          // what the menu writes
        let end = Date().addingTimeInterval(2)
        while steps(c) == 0, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(steps(c), 7)
        XCTAssertFalse(c.rows.contains { if case .shelf = $0 { true } else { false } })
        // The next launch reads the choice back.
        let again = try await controller(defaults)
        XCTAssertEqual(again.open.mode, .shown)
        XCTAssertEqual(steps(again), 7)
    }

    func testAFocusFindsItsStepOrItsFold() throws {
        let call = ToolCall(id: "chat:t5", i: 5, name: "Read", input: "{}", result: ToolResult(text: "x", isError: false, i: 6), project: nil)
        let fold = Fold(id: "fold:chat:t5", calls: [call], isTail: false)
        let closed: [RowNode] = [.day("Today", first: 5), .fold(fold, open: false)]
        XCTAssertEqual(TranscriptController.rowIndex(holding: 6, in: closed), 1)
        let open: [RowNode] = [.day("Today", first: 5), .fold(fold, open: true), .step(call, foldID: fold.id, rail: .none)]
        XCTAssertEqual(TranscriptController.rowIndex(holding: 5, in: open), 2)
        XCTAssertEqual(TranscriptController.rowIndex(holding: 6, in: open), 2)
        XCTAssertNil(TranscriptController.rowIndex(holding: 99, in: open))
    }

    /// A search jump: the window shows "Back to latest" and marks the row; a tap on it goes back to the tail.
    func testAJumpShowsThePillAndMarksTheRow() async throws {
        let suite = "menu-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        defaults.set(env.defaults.string(forKey: AppModel.addressKey), forKey: AppModel.addressKey)     // the scene is paired
        env.defaults = defaults
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("jump-\(UUID().uuidString).sqlite")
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
        if c.store.rows.isEmpty { await c.store.loadTail() }
        c.render()
        XCTAssertFalse(c.showsBackPill)
        await c.store.open(at: 3)
        try await waitUntil { c.showsBackPill }
        XCTAssertFalse(c.store.atTail)
        let mark = try XCTUnwrap(c.markedRowFrame)
        XCTAssertEqual(mark, c.frameOfRow("e3"))
        c.tapBackPill()
        try await waitUntil { !c.showsBackPill && c.store.atTail }
        XCTAssertNil(c.store.focus)
    }

    private func waitUntil(_ check: () -> Bool) async throws {
        let end = Date().addingTimeInterval(3)
        while !check(), Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(check())
    }
}
