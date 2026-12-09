import Foundation
import Testing
import Synchronization
@testable import DispatchKit

/// An Inbox API that answers from its fields and records each call.
final class FakeInboxAPI: InboxAPI {
    struct State {
        var drops: [InboxDrop]; var unread: Int; var hasMore = false
        var listCalls: [(unreadOnly: Bool, before: String?)] = []
        var dropCalls: [String] = []; var markReadCalls: [String] = []; var deleteCalls: [String] = []; var unreadCalls = 0; var markAllCalls = 0
        var missing: Set<String> = []                       // drop(id) answers 404
    }
    let box: Mutex<State>
    init(drops: [InboxDrop] = [], unread: Int = 0) { box = Mutex(State(drops: drops, unread: unread)) }
    func set(_ change: (inout State) -> Void) { box.withLock { change(&$0) } }
    var dropCalls: [String] { box.withLock { $0.dropCalls } }
    var markReadCalls: [String] { box.withLock { $0.markReadCalls } }
    var unreadCalls: Int { box.withLock { $0.unreadCalls } }

    func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage {
        box.withLock { s in
            s.listCalls.append((unreadOnly, before))
            let list = s.drops.filter { d in (!unreadOnly || !d.read) && (before.map { d.createdAt < $0 } ?? true) }
            return InboxPage(drops: Array(list.prefix(limit)), hasMore: list.count > limit, unread: s.unread)
        }
    }
    func unread() async throws -> InboxUnread { box.withLock { s in s.unreadCalls += 1; return InboxUnread(total: s.unread) } }
    func drop(_ id: String) async throws -> InboxDrop {
        try box.withLock { s in
            s.dropCalls.append(id)
            guard !s.missing.contains(id), let d = s.drops.first(where: { $0.id == id }) else { throw DaemonError.http(status: 404, error: "drop not found") }
            return d
        }
    }
    func markRead(_ id: String) async throws -> InboxDrop {
        try box.withLock { s in
            s.markReadCalls.append(id)
            guard let k = s.drops.firstIndex(where: { $0.id == id }) else { throw DaemonError.http(status: 404, error: "drop not found") }
            if !s.drops[k].read { s.drops[k].read = true; s.unread -= 1 }
            return s.drops[k]
        }
    }
    func markAllRead() async throws { box.withLock { s in s.markAllCalls += 1; for k in s.drops.indices { s.drops[k].read = true }; s.unread = 0 } }
    func delete(_ id: String) async throws { box.withLock { s in s.deleteCalls.append(id); s.drops.removeAll { $0.id == id } } }
    func secret(_ id: String) async throws -> String { "" }
}

@MainActor @Suite struct InboxStoreTests {
    private func loaded(_ api: FakeInboxAPI) async -> InboxStore { let s = InboxStore(api: api);  await s.load();  return s }

    @Test func loadTakesThePage() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d2", createdAt: "2026-12-09T09:00:00Z"), drop(.link, id: "d3", read: true, createdAt: "2026-12-08T09:00:00Z")], unread: 1)
        let s = await loaded(api)
        #expect(s.drops.map(\.id) == ["d2", "d3"]);  #expect(s.unread == 1);  #expect(!s.hasMore)
        s.filter = .unread;  await s.load()
        #expect(s.drops.map(\.id) == ["d2"]);  #expect(api.box.withLock { $0.listCalls.last?.unreadOnly } == true)
    }

    @Test func loadMoreAsksBeforeTheLastRow() async {
        let many = (0..<70).map { drop(.text, id: "d\($0)", createdAt: String(format: "2026-12-09T09:00:00.%03dZ", 999 - $0)) }   // newest first
        let api = FakeInboxAPI(drops: many, unread: 70)
        let s = await loaded(api)
        #expect(s.drops.count == InboxStore.page);  #expect(s.hasMore)
        await s.loadMore()
        #expect(s.drops.count == 70);  #expect(!s.hasMore);  #expect(Set(s.drops.map(\.id)).count == 70)
        #expect(api.box.withLock { $0.listCalls.last?.before } == api.box.withLock { $0.drops[InboxStore.page - 1].createdAt })
    }

    @Test func aPluginEventReadsThatDropAgain() async {
        let api = FakeInboxAPI(drops: [drop(.link, id: "d2", createdAt: "2026-12-08T09:00:00Z")], unread: 0)
        let s = await loaded(api)
        api.set { $0.drops.insert(drop(.command, id: "d1", createdAt: "2026-12-09T09:00:00Z"), at: 0);  $0.unread = 1 }
        let before = api.unreadCalls
        await s.apply(.pluginData(id: "previews", key: "preview:d1", deleted: false))
        #expect(api.dropCalls == ["d1"]);  #expect(s.drops.map(\.id) == ["d1", "d2"]);  #expect(api.unreadCalls == before + 1);  #expect(s.unread == 1)
    }

    @Test func aChangedDropIsReplacedInPlace() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d1", createdAt: "2026-12-09T09:00:00Z"), drop(.link, id: "d2", createdAt: "2026-12-08T09:00:00Z")], unread: 2)
        let s = await loaded(api)
        api.set { $0.drops[1].read = true;  $0.unread = 1 }
        await s.apply(.pluginData(id: "previews", key: "preview:d2", deleted: false))
        #expect(s.drops.map(\.id) == ["d1", "d2"]);  #expect(s.drops[1].read);  #expect(s.unread == 1)
    }

    @Test func aDeletedEventRemovesTheRow() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d1")], unread: 1)
        let s = await loaded(api)
        api.set { $0.drops = [];  $0.unread = 0 }
        await s.apply(.pluginData(id: "previews", key: "preview:d1", deleted: true))
        #expect(s.drops.isEmpty);  #expect(api.dropCalls.isEmpty);  #expect(s.unread == 0)
    }

    @Test func aDropThatIsGoneRemovesTheRow() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d1")], unread: 1)
        let s = await loaded(api)
        api.set { $0.missing = ["d1"] }
        await s.apply(.pluginData(id: "previews", key: "preview:d1", deleted: false))
        #expect(s.drops.isEmpty)
    }

    @Test func openMarksRead() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d1"), drop(.link, id: "d2"), drop(.code, id: "d3")], unread: 3)
        let s = await loaded(api)
        await s.open("d1")
        #expect(api.markReadCalls == ["d1"]);  #expect(s.unread == 2);  #expect(s.drops.first { $0.id == "d1" }?.read == true)
        await s.open("d1")
        #expect(api.markReadCalls == ["d1"]);  #expect(s.unread == 2)
    }

    @Test func otherPluginEventsAreIgnored() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d1")], unread: 1)
        let s = await loaded(api)
        let before = api.unreadCalls
        await s.apply(.pluginData(id: "analytics", key: "preview:d1", deleted: false))
        await s.apply(.pluginData(id: "previews", key: "snapshot:d1", deleted: false))
        await s.apply(.turn(.init(status: .idle, error: nil)))
        #expect(api.dropCalls.isEmpty);  #expect(api.unreadCalls == before)
    }

    @Test func markAllReadAndDelete() async {
        let api = FakeInboxAPI(drops: [drop(.command, id: "d1"), drop(.link, id: "d2")], unread: 2)
        let s = await loaded(api)
        await s.delete("d2")
        #expect(s.drops.map(\.id) == ["d1"]);  #expect(s.unread == 1);  #expect(api.box.withLock { $0.deleteCalls } == ["d2"])
        await s.markAllRead()
        #expect(s.unread == 0);  #expect(s.drops.filter { !$0.read }.isEmpty);  #expect(api.box.withLock { $0.markAllCalls } == 1)
    }

    @Test func refreshUnreadTakesTheTotal() async {
        let api = FakeInboxAPI(unread: 4)
        let s = InboxStore(api: api)
        await s.refreshUnread()
        #expect(s.unread == 4)
    }
}
