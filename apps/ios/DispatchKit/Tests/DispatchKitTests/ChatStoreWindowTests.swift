import Foundation
import Testing
@testable import DispatchKit

/// The newer pages of a window (a search jump): `loadNewer` appends the page after the window's last row; the page with
/// no rows after it makes the window the tail.
@MainActor @Suite struct ChatStoreWindowTests {
    /// Rows 1...3,000 on the daemon, and a window of 61 rows around 1,000 (970...1030) with rows after it.
    private func window() async throws -> (ChatStore, FakeAPI, ChatCache) {
        let api = FakeAPI(tail: rows(1...3000))
        api.set { $0.hasMore = true; $0.hasMoreAfter = true }
        let cache = try ChatCache(url: tmp())
        let s = ChatStore(api: api, cache: cache)
        await s.open(at: 1000)
        #expect(s.rows.map(\.i) == Array(970...1030));  #expect(!s.atTail);  #expect(s.hasMoreAfter)
        return (s, api, cache)
    }

    @Test func newerPagesAppendUntilTheWindowIsTheTail() async throws {
        let (s, api, _) = try await window()
        await s.loadNewer()
        #expect(s.rows.map(\.i) == Array(970...1230));  #expect(!s.atTail);  #expect(s.hasMoreAfter);  #expect(s.focus == 1000)
        await s.loadNewer()
        #expect(s.rows.map(\.i) == Array(970...1430));  #expect(!s.atTail)
        var pages = 2
        while s.hasMoreAfter, pages < 20 { await s.loadNewer();  pages += 1 }
        #expect(pages == 10)
        #expect(s.rows.first?.i == 970);  #expect(s.rows.last?.i == 3000);  #expect(holes(s.rows).isEmpty)
        #expect(s.atTail, "the page with no rows after it makes the window the tail");  #expect(!s.hasMoreAfter)
        #expect(s.focus == 1000, "the jump stays: the rows on screen do not move")
        #expect(api.box.withLock { $0.afterCalls } == [1030] + (0..<9).map { 1230 + $0 * 200 })
        // At the tail the socket's rows apply again.
        s.apply(.message(row(3001, .unii, "m3001")))
        #expect(s.rows.last?.i == 3001)
        await s.loadNewer()
        #expect(api.box.withLock { $0.afterCalls }.count == 10, "the tail asks for no newer page")
    }

    @Test func aSocketRowInAWindowWaitsForTheTail() async throws {
        let (s, api, cache) = try await window()
        s.apply(.message(row(3001, .unii, "m3001")))
        #expect(s.rows.last?.i == 1030, "a socket row is not added to a window")
        // (The daemon's pages were asked before the row came: they end at 3000.)
        while s.hasMoreAfter { await s.loadNewer() }
        #expect(s.atTail)
        #expect(s.rows.last?.i == 3001, "the row of the socket joins the tail");  #expect(holes(s.rows).isEmpty)
        s.apply(.message(row(3002, .unii, "m3002")))
        #expect(s.rows.last?.i == 3002)
        try await Task.sleep(for: .milliseconds(50))
        #expect(cache.tail(limit: 1).last?.i == 3002, "the tail is cached")
    }

    @Test func aSocketRowAfterAGapInAWindowStartsAResyncAtTheTail() async throws {
        let (s, api, _) = try await window()
        s.apply(.message(row(3003, .unii, "m3003")))       // 3001 and 3002 were lost
        while s.hasMoreAfter { await s.loadNewer() }
        #expect(s.atTail);  #expect(s.rows.last?.i == 3000, "a row after a gap is not shown with a hole before it")
        api.set { $0.tail = rows(1...3003) }
        for _ in 0..<100 where s.rows.last?.i != 3003 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(s.rows.last?.i == 3003);  #expect(holes(s.rows).isEmpty)
    }

    @Test func aDaemonWithNoAfterAnswersTheTailAndTheWindowStays() async throws {
        let (s, api, _) = try await window()
        api.set { $0.ignoresAfter = true }
        await s.loadNewer()
        #expect(s.rows.map(\.i) == Array(970...1030), "the tail's rows are not put after the window");  #expect(!s.atTail)
        await s.loadNewer()
        #expect(api.box.withLock { $0.afterCalls }.count == 1, "the window asks no more")
        await s.backToLatest()
        #expect(s.atTail);  #expect(s.rows.last?.i == 3000)
    }

    @Test func aDaemonWithNoAfterNearTheTailAnswersRowsAtOrBeforeTheWindow() async throws {
        let api = FakeAPI(tail: rows(1...3000))
        api.set { $0.hasMore = true; $0.hasMoreAfter = true }
        let s = ChatStore(api: api, cache: try ChatCache(url: tmp()))
        await s.open(at: 2900)
        #expect(s.rows.last?.i == 2930)
        api.set { $0.ignoresAfter = true }         // the tail of 200: 2801...3000
        await s.loadNewer()
        #expect(s.rows.last?.i == 2930);  #expect(!s.atTail);  #expect(holes(s.rows).isEmpty)
    }

    @Test func aResyncInAWindowKeepsTheWindow() async throws {
        let (s, _, _) = try await window()
        await s.loadNewer()
        await s.resyncAfterReconnect()
        #expect(!s.atTail);  #expect(s.rows.map(\.i) == Array(970...1230));  #expect(s.hasMoreAfter)
        await s.loadNewer()
        #expect(s.rows.map(\.i) == Array(970...1430));  #expect(holes(s.rows).isEmpty)
    }

    @Test func olderAndNewerPagesAtTheSameTime() async throws {
        let (s, api, _) = try await window()
        api.set { $0.gated = true }
        async let older: Void = s.loadOlder()
        async let newer: Void = s.loadNewer()
        for _ in 0..<100 where api.box.withLock({ $0.waiting.count }) < 2 { try await Task.sleep(for: .milliseconds(5)) }
        api.release()
        _ = await (older, newer)
        #expect(s.rows.first?.i == 770);  #expect(s.rows.last?.i == 1230)
        #expect(s.rows.count == 461);  #expect(holes(s.rows).isEmpty);  #expect(s.hasMore);  #expect(s.hasMoreAfter)
    }

    @Test func aNewJumpDropsAPageOfTheOldWindow() async throws {
        let (s, api, _) = try await window()
        api.set { $0.gated = true }
        async let newer: Void = s.loadNewer()
        for _ in 0..<100 where api.box.withLock({ $0.waiting.count }) < 1 { try await Task.sleep(for: .milliseconds(5)) }
        api.set { $0.gated = false }
        await s.open(at: 2000)
        api.release()
        await newer
        #expect(s.rows.map(\.i) == Array(1970...2030), "the page of the old window is dropped")
    }
}
