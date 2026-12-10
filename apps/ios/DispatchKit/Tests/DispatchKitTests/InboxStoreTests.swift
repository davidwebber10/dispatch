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

    /// Review G9e: the Inbox layer and the Inbox screen both ask for the first load when the Inbox opens; the list
    /// loads one time.
    @Test func twoFirstLoadsAtTheSameTimeAskOnce() async {
        let inner = FakeInboxAPI(drops: [drop(.command, id: "d1", createdAt: "2026-12-09T09:00:00Z")], unread: 1)
        let api = GatedInboxAPI(inner)
        let s = InboxStore(api: api)
        async let a: Void = s.load()          // InboxScreen's .task
        async let b: Void = s.loadOnce()      // InboxLayer's .task
        while api.waiting == 0 { await Task.yield() }
        for _ in 0..<20 { await Task.yield() }
        api.release()
        _ = await (a, b)
        #expect(inner.box.withLock { $0.listCalls.count } == 1)
        #expect(s.loaded && s.drops.map(\.id) == ["d1"])
        await s.loadOnce()
        #expect(inner.box.withLock { $0.listCalls.count } == 1, "a loaded list does not load again by itself")
        await s.load()
        #expect(inner.box.withLock { $0.listCalls.count } == 2, "Pull to refresh and a filter still load")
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

// MARK: - Review E7: a late page or a failed write does not take away a drop that an event brought

/// An Inbox API whose list answers are made when the call starts and given back at `release()` (the answer is on its
/// way while an event arrives).
final class GatedInboxAPI: InboxAPI {
    let inner: FakeInboxAPI
    let gate = Mutex<(held: Bool, waiting: [CheckedContinuation<Void, Never>])>((true, []))
    init(_ inner: FakeInboxAPI) { self.inner = inner }
    var waiting: Int { gate.withLock { $0.waiting.count } }
    func release() { let w = gate.withLock { g in defer { g.waiting = []; g.held = false }; return g.waiting }; w.forEach { $0.resume() } }
    func hold() { gate.withLock { $0.held = true } }
    func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage {
        let page = try await inner.inbox(unreadOnly: unreadOnly, limit: limit, before: before)
        if gate.withLock({ $0.held }) { await withCheckedContinuation { c in gate.withLock { $0.waiting.append(c) } } }
        return page
    }
    func unread() async throws -> InboxUnread { try await inner.unread() }
    func drop(_ id: String) async throws -> InboxDrop { try await inner.drop(id) }
    func markRead(_ id: String) async throws -> InboxDrop { try await inner.markRead(id) }
    func markAllRead() async throws { try await inner.markAllRead() }
    func delete(_ id: String) async throws { try await inner.delete(id) }
    func secret(_ id: String) async throws -> String { "" }
}

/// An Inbox API whose "mark all read" waits for `fail()` and then throws (no answer).
final class FailingMarkAllAPI: InboxAPI {
    let inner: FakeInboxAPI
    private let hold = Mutex<CheckedContinuation<Void, Never>?>(nil)
    init(_ inner: FakeInboxAPI) { self.inner = inner }
    var held: Bool { hold.withLock { $0 != nil } }
    func fail() { hold.withLock { c in defer { c = nil }; return c }?.resume() }
    func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage { try await inner.inbox(unreadOnly: unreadOnly, limit: limit, before: before) }
    func unread() async throws -> InboxUnread { try await inner.unread() }
    func drop(_ id: String) async throws -> InboxDrop { try await inner.drop(id) }
    func markRead(_ id: String) async throws -> InboxDrop { try await inner.markRead(id) }
    func markAllRead() async throws {
        await withCheckedContinuation { c in hold.withLock { $0 = c } }
        throw DaemonError.unreachable(.timedOut)
    }
    func delete(_ id: String) async throws {}
    func secret(_ id: String) async throws -> String { "" }
}

extension InboxStoreTests {
    /// I1 of review E. A drop arrives while the page is on its way: the page (made before the drop) does not remove it.
    @Test func aDropThatArrivesWhileThePageLoadsIsKept() async {
        let fake = FakeInboxAPI(drops: [drop(.text, id: "old", createdAt: "2026-12-09T08:00:00.000Z")], unread: 1)
        let api = GatedInboxAPI(fake);  let s = InboxStore(api: api)
        let load = Task { await s.load() }
        await until { api.waiting == 1 }
        fake.set { $0.drops.insert(drop(.text, id: "new", createdAt: "2026-12-09T09:00:00.000Z"), at: 0); $0.unread = 2 }
        await s.apply(.pluginData(id: "previews", key: "preview:new", deleted: false))
        #expect(s.drops.map(\.id) == ["new"]);  #expect(s.unread == 2)
        api.release();  await load.value
        #expect(s.drops.map(\.id) == ["new", "old"], "the late page removed the new drop: \(s.drops.map(\.id))")
        #expect(s.unread == 2, "the badge went back to \(s.unread)")
    }

    /// Review D13: a tap on the Unread chip hides the read rows at once; the rows of All do not stay under the Unread
    /// chip while its page is on its way (a slow page, or a slow simulator in a full UI run).
    @Test func theUnreadChipHidesTheReadRowsBeforeItsPageComes() async {
        let fake = FakeInboxAPI(drops: [drop(.text, id: "u", createdAt: "2026-12-09T09:00:00.000Z"),
                                        drop(.link, id: "r", read: true, createdAt: "2026-12-08T09:00:00.000Z")], unread: 1)
        let api = GatedInboxAPI(fake);  api.release()
        let s = InboxStore(api: api);  await s.load()
        #expect(s.drops.map(\.id) == ["u", "r"])
        api.hold()
        s.filter = .unread
        #expect(s.drops.map(\.id) == ["u"], "the read row is under the Unread chip: \(s.drops.map(\.id))")
        let load = Task { await s.load() }
        await until { api.waiting == 1 }
        #expect(s.drops.map(\.id) == ["u"])
        api.release();  await load.value
        #expect(s.drops.map(\.id) == ["u"])
        // Back to All: the page brings the read row again.
        s.filter = .all;  await s.load()
        #expect(s.drops.map(\.id) == ["u", "r"])
    }

    /// A drop deleted while the page is on its way stays deleted, even when the page still has it.
    @Test func aDropDeletedWhileThePageLoadsStaysDeleted() async {
        let fake = FakeInboxAPI(drops: [drop(.text, id: "a", createdAt: "2026-12-09T09:00:00.000Z"), drop(.text, id: "b", createdAt: "2026-12-09T08:00:00.000Z")], unread: 2)
        let api = GatedInboxAPI(fake);  let s = InboxStore(api: api)
        let load = Task { await s.load() }
        await until { api.waiting == 1 }
        await s.apply(.pluginData(id: "previews", key: "preview:a", deleted: true))
        fake.set { $0.drops.removeAll { $0.id == "a" }; $0.unread = 1 }
        api.release();  await load.value
        #expect(s.drops.map(\.id) == ["b"])
    }

    /// I2 of review E. "Mark all read" that fails puts back only what it changed: a drop that arrived meanwhile stays.
    @Test func aFailedMarkAllReadKeepsADropThatArrivedMeanwhile() async {
        let fake = FakeInboxAPI(drops: [drop(.text, id: "old", createdAt: "2026-12-09T08:00:00.000Z")], unread: 1)
        let api = FailingMarkAllAPI(fake);  let s = InboxStore(api: api);  await s.load()
        let mark = Task { await s.markAllRead() }
        await until { api.held }
        #expect(s.unread == 0)
        fake.set { $0.drops.insert(drop(.text, id: "new", createdAt: "2026-12-09T09:00:00.000Z"), at: 0); $0.unread = 2 }
        await s.apply(.pluginData(id: "previews", key: "preview:new", deleted: false))
        api.fail();  await mark.value
        #expect(s.drops.map(\.id) == ["new", "old"], "the failed call put the old list back: \(s.drops.map(\.id))")
        #expect(s.drops.map(\.read) == [false, false]);  #expect(s.unread == 2)
    }

    /// A failed "mark all read" with nothing in between gives back the old state.
    @Test func aFailedMarkAllReadGivesBackTheReadMarksAndTheCount() async {
        let fake = FakeInboxAPI(drops: [drop(.text, id: "a", createdAt: "2026-12-09T09:00:00.000Z"), drop(.text, id: "b", read: true, createdAt: "2026-12-09T08:00:00.000Z")], unread: 1)
        let api = FailingMarkAllAPI(fake);  let s = InboxStore(api: api);  await s.load()
        let mark = Task { await s.markAllRead() }
        await until { api.held }
        api.fail();  await mark.value
        #expect(s.drops.map(\.read) == [false, true]);  #expect(s.unread == 1)
    }
}
