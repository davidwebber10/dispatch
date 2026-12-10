import Foundation
import Testing
import Synchronization
@testable import DispatchKit

/// Final review R1: a send whose user row is behind a full tail page (the phone slept while the turn wrote more rows).
@MainActor
@Suite struct SendSearchTests {
    let clock = TestClock()
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true)

    func outbox(_ api: ChatAPI, capability: Bool = true) -> Outbox {
        let clock = clock
        return Outbox(api: api, folder: folder, hasClientId: { capability }, now: { clock.now }, uptime: { clock.uptime })
    }
    /// A send that the daemon took (202), with its store, after the first tail of `rows(0...99)`.
    func taken(_ api: FakeAPI, capability: Bool = true) async -> (ChatStore, Outbox, PendingSend) {
        let s = store(api: api)
        await s.loadTail()
        let o = outbox(api, capability: capability)
        o.watch(s)
        let p = o.enqueue(SendBody(text: "do the long task", project: nil, images: [], files: [], clientId: nil))
        await o.deliver(p.clientId)
        #expect(o.pending.first?.state == .sending)
        return (s, o, p)
    }
    var olderCalls: (FakeAPI) -> Int { { api in api.messageCalls.filter { $0.before != nil }.count } }

    /// The reviewer's probe (ProbeFinalSendTests), with the store connected through `Outbox.watch`.
    @Test func aSendWhoseRowIsOlderThanTheTailPageAtResyncIsConfirmed() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, p) = await taken(api)
        let mine = row(100, .user, "do the long task", clientId: p.clientId)
        api.set { $0.tail = rows(0...99) + [mine] + rows(101...200) }
        clock.advance(300)
        await s.resyncAfterReconnect()
        o.expireUnconfirmed()
        #expect(o.pending.isEmpty, "the send shows \(String(describing: o.pending.first?.state.text)) though the daemon holds its row")
        #expect(holes(s.rows).isEmpty)
        #expect(s.rows.contains { $0.i == 100 })
    }

    @Test func theRowIsFoundOnPageThree() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, p) = await taken(api)
        // Tail 940...999; older pages 740...939, 540...739, 340...539: the row 450 is on the third.
        api.set { $0.tail = rows(0...449) + [row(450, .user, "do the long task", clientId: p.clientId)] + rows(451...999) }
        clock.advance(300)
        await s.resyncAfterReconnect()
        o.expireUnconfirmed()
        #expect(o.pending.isEmpty)
        #expect(olderCalls(api) == 3, "the search stops when the row is found")
        #expect(s.rows.first?.i == 340)
        #expect(holes(s.rows).isEmpty)
    }

    @Test func aSendWithNoRowShowsNotConfirmedAfterTheSearch() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, _) = await taken(api)
        var failures = 0
        o.onFailure = { _ in failures += 1 }
        api.set { $0.tail = rows(0...1999) }          // the daemon never wrote the row
        clock.advance(300)
        await s.resyncAfterReconnect()
        #expect(olderCalls(api) == ChatStore.sendSearchPages, "at most \(ChatStore.sendSearchPages) pages, no endless loop")
        #expect(o.pending.first?.state == .unknownResult, "after the search the send is not confirmed")
        #expect(failures == 1)
        #expect(holes(s.rows).isEmpty)
        // A second resync searches again only above the rows it holds: no more than one more round of pages.
        await s.resyncAfterReconnect()
        #expect(olderCalls(api) <= 2 * ChatStore.sendSearchPages)
    }

    @Test func noSendIsNotConfirmedWhileTheSearchRuns() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, p) = await taken(api)
        api.set { $0.tail = rows(0...99) + [row(100, .user, "do the long task", clientId: p.clientId)] + rows(101...200); $0.gateOlder = true }
        clock.advance(300)
        let resync = Task { await s.resyncAfterReconnect() }
        for _ in 0..<2000 where api.box.withLock({ $0.waiting.isEmpty }) { await Task.yield() }
        #expect(api.box.withLock { $0.waiting.count } == 1, "the search asks an older page")
        o.expireUnconfirmed()                          // the 45 s timer fires meanwhile
        #expect(o.pending.first?.state == .sending)
        api.release()
        await resync.value
        #expect(o.pending.isEmpty)
    }

    @Test func aSecondResyncWhileTheSearchRunsStartsNoSecondSearch() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, p) = await taken(api)
        api.set { $0.tail = rows(0...99) + [row(100, .user, "do the long task", clientId: p.clientId)] + rows(101...200); $0.gateOlder = true }
        clock.advance(300)
        let first = Task { await s.resyncAfterReconnect() }
        for _ in 0..<2000 where api.box.withLock({ $0.waiting.isEmpty }) { await Task.yield() }
        #expect(api.box.withLock { $0.waiting.count } == 1)
        api.set { $0.tail += rows(201...210) }       // the turn wrote more rows meanwhile
        let second = Task { await s.resyncAfterReconnect() }
        for _ in 0..<200 { await Task.yield() }
        #expect(api.box.withLock { $0.mostOlderInFlight } == 1, "one search at a time")
        api.set { $0.gateOlder = false }
        api.release()
        await first.value
        await second.value
        o.expireUnconfirmed()
        #expect(o.pending.isEmpty)
        #expect(api.box.withLock { $0.mostOlderInFlight } == 1)
        #expect(holes(s.rows).isEmpty, "one unbroken run of row numbers")
        #expect(s.rows.last?.i == 210)
        #expect(s.rows.contains { $0.i == 100 })
    }

    @Test func aDaemonWithNoClientIdIsNotSearched() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, _) = await taken(api, capability: false)
        api.set { $0.tail = rows(0...999) }
        clock.advance(300)
        await s.resyncAfterReconnect()
        o.expireUnconfirmed()
        #expect(olderCalls(api) == 0)
        #expect(o.pending.first?.state == .unknownResult)
    }

    @Test func noSendWaitingMeansNoSearch() async {
        let api = FakeAPI(tail: rows(0...999))
        let s = store(api: api)
        let o = outbox(api)
        o.watch(s)
        await s.loadTail()
        await s.resyncAfterReconnect()
        #expect(olderCalls(api) == 0)
    }

    @Test func rowsOlderThanTheSendByTheMarginEndTheSearch() async {
        let api = FakeAPI(tail: rows(0...99))
        let (s, o, _) = await taken(api)
        // Rows 0...899 are two hours older than the send; the newer ones are after it. The row never came.
        let sendMs = Int64(clock.now.timeIntervalSince1970 * 1000)
        func at(_ i: Int, _ ms: Int64) -> ChatRow { var r = row(i, .unii, "m\(i)"); r.createdAt = ms; return r }
        api.set { $0.tail = (0...899).map { at($0, sendMs - 7_200_000) } + (900...999).map { at($0, sendMs + 1000) } }
        clock.advance(300)
        await s.resyncAfterReconnect()
        #expect(olderCalls(api) == 1, "the first older page reaches rows older than the send: the search ends")
        #expect(o.pending.first?.state == .unknownResult)
    }
}
