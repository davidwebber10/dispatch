import Foundation
import Synchronization
@testable import DispatchKit

/// `rows(a...b)`: `unii` rows with those numbers.
func rows(_ r: ClosedRange<Int>) -> [ChatRow] { r.map { row($0, .unii, "m\($0)") } }
func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil, clientId: String? = nil) -> ChatRow {
    ChatRow(i: i, kind: kind, text: text, size: text.count, project: nil, ref: ref, media: [], createdAt: 1_796_794_787_329 + Int64(i), isError: nil, projectName: nil, clientId: clientId)
}
/// Each place where the row numbers skip, as "a->b".
func holes(_ r: [ChatRow]) -> [String] { zip(r, r.dropFirst()).filter { $1.i != $0.i + 1 }.map { "\($0.i)->\($1.i)" } }
func tmp() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("chat-cache-\(UUID().uuidString).sqlite") }

/// A Chat API that answers from its fields. `gate` holds the messages answer until `release()`.
final class FakeAPI: ChatAPI {
    struct State {
        var tail: [ChatRow]; var hasMore = false; var hasMoreAfter = false
        var turn: TurnState; var settings: ChatSettings
        var fail: DaemonError?                              // each call throws it
        var gated = false; var waiting: [CheckedContinuation<Void, Never>] = []
        var messageCalls: [(limit: Int, before: Int?, around: Int?)] = []
        var puts: [SettingsPatch] = []; var putGate = false; var putWaiting: [CheckedContinuation<Void, Never>] = []
        var afterCalls: [Int] = []; var ignoresAfter = false      // a daemon before `after`: it answers the tail
        var gateOlder = false                                       // holds only the pages with `before` until `release()`
        var olderInFlight = 0; var mostOlderInFlight = 0
    }
    let box: Mutex<State>
    init(tail: [ChatRow] = [], turn: TurnState = .init(status: .idle, error: nil), settings: ChatSettings = FakeAPI.settings(model: nil)) {
        box = Mutex(State(tail: tail, turn: turn, settings: settings))
    }
    static func settings(model: String?) -> ChatSettings {
        ChatSettings(harness: "claude", harnesses: ["claude", "codex"], model: model, effort: nil, defaultModel: "opus", accountId: nil, fast: false, fastAvailable: true, fastReason: nil)
    }
    func set(_ change: (inout State) -> Void) { box.withLock { change(&$0) } }
    var messageCalls: [(limit: Int, before: Int?, around: Int?)] { box.withLock { $0.messageCalls } }
    func release() { let w = box.withLock { s in defer { s.waiting = []; s.gated = false }; return s.waiting }; w.forEach { $0.resume() } }
    func releasePut() { let w = box.withLock { s in defer { s.putWaiting = []; s.putGate = false }; return s.putWaiting }; w.forEach { $0.resume() } }
    private func check() throws { if let e = box.withLock({ $0.fail }) { throw e } }

    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage {
        let gated = box.withLock { s in
            s.messageCalls.append((limit, before, around))
            if before != nil { s.olderInFlight += 1; s.mostOlderInFlight = max(s.mostOlderInFlight, s.olderInFlight) }
            return s.gated || (before != nil && s.gateOlder)
        }
        if gated { await withCheckedContinuation { c in box.withLock { $0.waiting.append(c) } } }
        defer { if before != nil { box.withLock { $0.olderInFlight -= 1 } } }
        try check()
        return box.withLock { s in
            if let b = before { let page = s.tail.filter { $0.i < b }.suffix(limit); return MessagesPage(messages: Array(page), hasMore: (page.first?.i ?? 0) > (s.tail.first?.i ?? 0), hasMoreAfter: false) }
            if let a = around { let page = s.tail.filter { abs($0.i - a) <= limit / 2 }; return MessagesPage(messages: page, hasMore: s.hasMore, hasMoreAfter: s.hasMoreAfter) }
            return MessagesPage(messages: Array(s.tail.suffix(limit)), hasMore: s.hasMore || s.tail.count > limit, hasMoreAfter: false)
        }
    }
    func messages(after: Int, limit: Int) async throws -> MessagesPage {
        let gated = box.withLock { s in s.afterCalls.append(after); return s.gated }
        if gated { await withCheckedContinuation { c in box.withLock { $0.waiting.append(c) } } }
        try check()
        return box.withLock { s in
            if s.ignoresAfter { return MessagesPage(messages: Array(s.tail.suffix(limit)), hasMore: true, hasMoreAfter: false) }
            let newer = s.tail.filter { $0.i > after }
            return MessagesPage(messages: Array(newer.prefix(limit)), hasMore: (s.tail.first?.i ?? 0) <= after, hasMoreAfter: newer.count > limit)
        }
    }
    func state() async throws -> ChatState { try check(); return box.withLock { ChatState(turn: $0.turn, total: $0.tail.count) } }
    func settings() async throws -> ChatSettings { try check(); return box.withLock { $0.settings } }
    func putSettings(_ patch: SettingsPatch) async throws {
        let gated = box.withLock { s in s.puts.append(patch); return s.putGate }
        if gated { await withCheckedContinuation { c in box.withLock { $0.putWaiting.append(c) } } }
        try check()
        box.withLock { s in if let m = patch.model { s.settings.model = m } }
    }
    func send(_ body: SendBody) async throws -> SendAnswer { try check(); return .accepted }
    func retry() async throws { try check() }
    func stop() async throws { try check() }
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { try check(); return [] }
    func projects() async throws -> ProjectsPage { try check(); return ProjectsPage(projects: [], threads: [], truncated: false) }
}

/// An API whose every call fails as if there were no network.
final class NeverAPI: ChatAPI {
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { throw DaemonError.unreachable(.notConnectedToInternet) }
    func state() async throws -> ChatState { throw DaemonError.unreachable(.notConnectedToInternet) }
    func settings() async throws -> ChatSettings { throw DaemonError.unreachable(.notConnectedToInternet) }
    func putSettings(_ patch: SettingsPatch) async throws { throw DaemonError.unreachable(.notConnectedToInternet) }
    func send(_ body: SendBody) async throws -> SendAnswer { throw DaemonError.unreachable(.notConnectedToInternet) }
    func retry() async throws { throw DaemonError.unreachable(.notConnectedToInternet) }
    func stop() async throws { throw DaemonError.unreachable(.notConnectedToInternet) }
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { throw DaemonError.unreachable(.notConnectedToInternet) }
    func projects() async throws -> ProjectsPage { throw DaemonError.unreachable(.notConnectedToInternet) }
}

@MainActor func store(api: ChatAPI = FakeAPI(), cached: [ChatRow] = [], rows shown: [ChatRow] = []) -> ChatStore {
    let cache = try! ChatCache(url: tmp())
    cache.upsert(cached + shown)
    let s = ChatStore(api: api, cache: cache)
    if !shown.isEmpty { s.openFromCache() }
    return s
}
