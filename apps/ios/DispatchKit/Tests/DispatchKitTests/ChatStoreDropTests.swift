import Foundation
import Testing
@testable import DispatchKit

/// The window limit: the rows above the newest go, `hasMore` is true again, and a scroll up loads them again.
@MainActor @Suite struct ChatStoreDropTests {
    @Test func dropOlderKeepsTheNewestAsOneRun() async throws {
        let api = FakeAPI(tail: rows(1...4000))
        let s = ChatStore(api: api, cache: try ChatCache(url: tmp()))
        await s.loadTail()
        while s.rows.count <= ChatStore.HoldLimits.normal.holdLimit { await s.loadOlder() }
        #expect(s.rows.count == 3060);  #expect(s.rows.first?.i == 941);  #expect(s.hasMore)
        let dropped = s.dropOlder(keepingNewest: ChatStore.HoldLimits.normal.keepAfterDrop)
        #expect(dropped == 1560);  #expect(s.rows.count == 1500)
        #expect(s.rows.first?.i == 2501);  #expect(s.rows.last?.i == 4000);  #expect(holes(s.rows).isEmpty);  #expect(s.hasMore)
        #expect(s.dropOlder(keepingNewest: 1500) == 0, "nothing more to drop")
        await s.loadOlder()
        #expect(s.rows.first?.i == 2301, "a scroll up loads them again");  #expect(holes(s.rows).isEmpty)
        // The memory warning's limits.
        #expect(s.dropOlder(keepingNewest: ChatStore.HoldLimits.warning.keepAfterDrop) == 1100)
        #expect(s.rows.map(\.i) == Array(3401...4000));  #expect(s.hasMore)
    }

    @Test func anOlderPageInFlightDuringADropIsNotJoined() async throws {
        let api = FakeAPI(tail: rows(1...2000))
        let s = ChatStore(api: api, cache: try ChatCache(url: tmp()))
        await s.loadTail()
        await s.loadOlder()
        api.set { $0.gated = true }
        async let older: Void = s.loadOlder()
        for _ in 0..<100 where api.box.withLock({ $0.waiting.count }) < 1 { try await Task.sleep(for: .milliseconds(5)) }
        s.dropOlder(keepingNewest: 100)
        api.release()
        await older
        #expect(s.rows.map(\.i) == Array(1901...2000), "the page before the old first row would leave a hole");  #expect(s.hasMore)
    }

    @Test func socketRowsAfterADropStillJoin() async throws {
        let s = ChatStore(api: FakeAPI(tail: rows(1...1000)), cache: try ChatCache(url: tmp()))
        await s.loadTail()
        while s.hasMore { await s.loadOlder() }
        s.dropOlder(keepingNewest: 300)
        s.apply(.message(row(1001, .unii, "m1001")))
        #expect(s.rows.first?.i == 701);  #expect(s.rows.last?.i == 1001);  #expect(holes(s.rows).isEmpty)
    }
}
