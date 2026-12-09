import XCTest
import DispatchKit
@testable import DispatchApp

/// The page of one Inbox item: it opens at once, marks the item read, and closes when the item is gone.
@MainActor
final class InboxDetailTests: XCTestCase {
    final class API: InboxAPI, @unchecked Sendable {
        var drops: [String: InboxDrop] = [:]
        var dropCalls: [String] = [], markReadCalls: [String] = [], deleteCalls: [String] = []
        var unreadTotal = 3
        var failMarkRead = false
        var failDelete: Error?
        func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage {
            InboxPage(drops: drops.values.sorted { $0.createdAt > $1.createdAt }, hasMore: false, unread: unreadTotal)
        }
        func unread() async throws -> InboxUnread { InboxUnread(total: unreadTotal) }
        func drop(_ id: String) async throws -> InboxDrop {
            dropCalls.append(id)
            guard let d = drops[id] else { throw DaemonError.http(status: 404, error: "drop not found") }
            return d
        }
        func markRead(_ id: String) async throws -> InboxDrop {
            markReadCalls.append(id)
            if failMarkRead { throw DaemonError.unreachable(.timedOut) }
            guard var d = drops[id] else { throw DaemonError.http(status: 404, error: "drop not found") }
            d.read = true; drops[id] = d; unreadTotal -= 1
            return d
        }
        func markAllRead() async throws {}
        func delete(_ id: String) async throws {
            deleteCalls.append(id)
            if let failDelete { throw failDelete }
            drops[id] = nil
        }
        func secret(_ id: String) async throws -> String { "sk-test-EXAMPLE-not-a-key" }
    }

    private func drop(_ id: String, kind: InboxKind = .command, read: Bool = false) -> InboxDrop {
        InboxDrop(id: id, threadId: "t1", threadTitle: "iOS build", projectId: "p1", projectName: "Dispatch", title: "Install the app on your iPhone",
                  note: "Two commands", kind: kind, createdAt: "2026-12-09T14:38:00.000Z", read: read, files: [], text: nil, url: nil,
                  commands: ["./scripts/setup.sh"], cwd: "~/Sites/dispatch/apps/ios", language: nil, steps: nil, secret: nil)
    }

    func testAnItemOfTheListOpensAtOnceAndIsMarkedRead() async {
        let api = API()
        api.drops["d1"] = drop("d1")
        let store = InboxStore(api: api)
        await store.load()
        let m = InboxDetailModel(id: "d1", store: store, api: api)
        XCTAssertEqual(m.drop?.title, "Install the app on your iPhone", "the page draws from the list before any answer")
        await m.load()
        XCTAssertEqual(api.markReadCalls, ["d1"])
        XCTAssertEqual(store.unread, 2)
        XCTAssertEqual(m.phase, .ready)
    }

    func testAnItemThatIsNotLoadedYetIsFetchedAndMarkedRead() async {
        let api = API()
        api.drops["d9"] = drop("d9")
        let store = InboxStore(api: api)
        let m = InboxDetailModel(id: "d9", store: store, api: api)
        XCTAssertNil(m.drop)
        XCTAssertEqual(m.phase, .loading)
        await m.load()
        XCTAssertEqual(m.drop?.id, "d9")
        XCTAssertEqual(api.markReadCalls, ["d9"])
        XCTAssertEqual(store.unread, 2, "the count is read again after the mark")
    }

    func testAFailedMarkKeepsTheItemUnreadAndThePageOpen() async {
        let api = API()
        api.drops["d1"] = drop("d1")
        api.failMarkRead = true
        let store = InboxStore(api: api)
        await store.load()
        let m = InboxDetailModel(id: "d1", store: store, api: api)
        await m.load()
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(store.drops.first?.read, false)
        XCTAssertEqual(store.unread, 3)
    }

    func testAnItemThatIsGoneClosesThePage() async {
        let api = API()
        let store = InboxStore(api: api)
        let m = InboxDetailModel(id: "nope", store: store, api: api)
        await m.load()
        XCTAssertEqual(m.phase, .gone)
        XCTAssertEqual(InboxDetailModel.goneText, "This item is no longer in the Inbox.")
    }

    func testAnItemDeletedOnTheMacWhileOpenClosesThePage() async {
        let api = API()
        api.drops["d1"] = drop("d1", read: true)
        let store = InboxStore(api: api)
        await store.load()
        let m = InboxDetailModel(id: "d1", store: store, api: api)
        await m.load()
        // A change reads the item again; the Mac still has it.
        api.drops["d1"]?.title = "A new title"
        await m.dropChanged(deleted: false)
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(m.drop?.title, "A new title")
        // A change of an item that the Mac no longer has (404), or a delete, closes the page.
        api.drops["d1"] = nil
        await m.dropChanged(deleted: false)
        XCTAssertEqual(m.phase, .gone)
        let n = InboxDetailModel(id: "d1", store: store, api: api)
        await n.dropChanged(deleted: true)
        XCTAssertEqual(n.phase, .gone)
    }

    func testTheNavigationPassesTheEventsOfDrops() {
        let nav = InboxNavigation()
        nav.apply(.pluginData(id: "previews", key: "preview:d1", deleted: true))
        XCTAssertEqual(nav.dropEvent?.id, "d1"); XCTAssertEqual(nav.dropEvent?.deleted, true); XCTAssertEqual(nav.dropEvents, 1)
        nav.apply(.pluginData(id: "analytics", key: "preview:d2", deleted: false))
        nav.apply(.pluginData(id: "previews", key: "other:d3", deleted: false))
        XCTAssertEqual(nav.dropEvents, 1)
    }

    /// Review G9f: a Delete that fails keeps the page open, with the reason; the list keeps the item.
    func testAFailedDeleteOfAListItemKeepsThePageAndShowsTheReason() async {
        let api = API()
        api.drops["d1"] = drop("d1", read: true)
        let store = InboxStore(api: api)
        await store.load()
        let m = InboxDetailModel(id: "d1", store: store, api: api)
        await m.load()
        api.failDelete = DaemonError.unreachable(.timedOut)
        await m.delete()
        XCTAssertEqual(m.phase, .ready, "the page stays")
        XCTAssertEqual(m.deleteProblem, "Not deleted. No answer from the Mac.")
        XCTAssertEqual(store.drops.map(\.id), ["d1"], "the list has the item again")
        api.failDelete = nil
        await m.delete()
        XCTAssertEqual(m.phase, .deleted)
        XCTAssertNil(m.deleteProblem)
    }

    func testAFailedDeleteOfAnItemNotInTheListKeepsThePage() async {
        let api = API()
        api.drops["d9"] = drop("d9", read: true)
        let store = InboxStore(api: api)
        let m = InboxDetailModel(id: "d9", store: store, api: api)
        await m.load()
        api.failDelete = DaemonError.http(status: 500, error: "disk full")
        await m.delete()
        XCTAssertEqual(m.phase, .ready)
        XCTAssertNotNil(m.drop)
        XCTAssertEqual(m.deleteProblem, "Not deleted. disk full")
    }

    func testDeleteRemovesTheItem() async {
        let api = API()
        api.drops["d1"] = drop("d1", read: true)
        let store = InboxStore(api: api)
        await store.load()
        let m = InboxDetailModel(id: "d1", store: store, api: api)
        await m.delete()
        XCTAssertEqual(api.deleteCalls, ["d1"])
        XCTAssertTrue(store.drops.isEmpty)
        XCTAssertEqual(m.phase, .deleted)
    }

    func testOpenTheInboxItemWithThisId() throws {
        let model = AppModel(environment: try XCTUnwrap(AppEnvironment.scene(named: "inbox")))
        model.openInboxItem("d-install")
        XCTAssertTrue(model.side.nav.isOpen)
        XCTAssertEqual(model.side.nav.path, ["d-install"])
        // A second call replaces the page; an empty id opens the list.
        model.openInboxItem("d-other")
        XCTAssertEqual(model.side.nav.path, ["d-other"])
        model.openInboxItem("")
        XCTAssertTrue(model.side.nav.isOpen)
        XCTAssertEqual(model.side.nav.path, [])
    }

    func testOpeningAnItemPushesItOnTheList() {
        let nav = InboxNavigation()
        nav.isOpen = true
        nav.push("d1")
        XCTAssertEqual(nav.path, ["d1"])
        nav.push("d1")
        XCTAssertEqual(nav.path, ["d1"], "a second tap does not push the same page twice")
    }

    func testAGonePageShowsTheLineOnTheList() {
        let nav = InboxNavigation()
        nav.open(itemId: "d1")
        nav.itemGone("d1")
        XCTAssertEqual(nav.path, [])
        XCTAssertEqual(nav.notice, InboxDetailModel.goneText)
    }

    // MARK: The kind (review G5)

    /// The kind is worked out one time when the item loads, off the main thread; the views read the stored kind.
    func testTheKindOfAnItemWithNoKindIsStoredWhenItLoads() async {
        let api = API()
        var d = drop("d5")
        d.kind = .unknown; d.commands = nil
        d.text = "# Notes\n\n- one\n- two\n"
        api.drops["d5"] = d
        let store = InboxStore(api: api)
        let m = InboxDetailModel(id: "d5", store: store, api: api)
        XCTAssertNil(m.kind, "no kind before the item loads")
        await m.load()
        XCTAssertEqual(m.kind, .doc)
    }

    func testAKnownKindIsThereAtOnce() async {
        let api = API()
        api.drops["d1"] = drop("d1")
        let store = InboxStore(api: api)
        await store.load()
        let m = InboxDetailModel(id: "d1", store: store, api: api)
        XCTAssertEqual(m.kind, .command)
    }

    /// 60,000 blank lines and one letter: the load ends at once and the kind is text.
    func testAHostileTextGivesItsKindQuickly() async {
        let api = API()
        var d = drop("d6")
        d.kind = .unknown; d.commands = nil
        d.text = String(repeating: "\n", count: 60_000) + "x"
        api.drops["d6"] = d
        let m = InboxDetailModel(id: "d6", store: InboxStore(api: api), api: api)
        let t = ContinuousClock.now
        await m.load()
        XCTAssertLessThan(ContinuousClock.now - t, .seconds(1))
        XCTAssertEqual(m.kind, .text)
    }
}
