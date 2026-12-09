import Foundation
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A Chat API for the composer tests: it counts the calls and answers from its fields.
final class ComposerFakeAPI: ChatAPI {
    struct State {
        var settings = ChatSettings(harness: "claude", harnesses: ["claude", "codex"], model: nil, effort: nil, defaultModel: "opus", accountId: nil,
                                    fast: false, fastAvailable: true, fastReason: nil)
        var projects: [ProjectStatus] = []
        var sent: [SendBody] = []
        var puts: [SettingsPatch] = []
        var stopCalls = 0
        var putError: DaemonError?
        var stopError: DaemonError?
        var sendError: DaemonError?
        /// The send waits until it is cancelled (the phone is locked).
        var sendHangs = false
        /// Each send waits for `releaseSends()`.
        var sendGated = false
        var sendWaiting: [CheckedContinuation<Void, Never>] = []
    }
    let box = Mutex(State())
    func set(_ change: (inout State) -> Void) { box.withLock { change(&$0) } }
    var sent: [SendBody] { box.withLock { $0.sent } }
    var sendCalls: Int { box.withLock { $0.sent.count } }
    var stopCalls: Int { box.withLock { $0.stopCalls } }
    var puts: [SettingsPatch] { box.withLock { $0.puts } }
    var sendsWaiting: Int { box.withLock { $0.sendWaiting.count } }
    func releaseSends() { let w = box.withLock { s in defer { s.sendWaiting = []; s.sendGated = false }; return s.sendWaiting }; w.forEach { $0.resume() } }

    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { MessagesPage(messages: [], hasMore: false, hasMoreAfter: false) }
    func state() async throws -> ChatState { ChatState(turn: TurnState(status: .idle, error: nil), total: 0) }
    func settings() async throws -> ChatSettings { box.withLock { $0.settings } }
    func putSettings(_ patch: SettingsPatch) async throws {
        try box.withLock { s in
            s.puts.append(patch)
            if let e = s.putError { throw e }
            if let m = patch.model { s.settings.model = m }
            if let e = patch.effort { s.settings.effort = e }
            if let a = patch.accountId { s.settings.accountId = a }
            if let h = patch.harness { s.settings.harness = h }
            if let f = patch.fast { s.settings.fast = f }
        }
    }
    func send(_ body: SendBody) async throws -> SendAnswer {
        let (error, hangs, gated) = box.withLock { s in s.sent.append(body); return (s.sendError, s.sendHangs, s.sendGated) }
        if gated { await withCheckedContinuation { c in box.withLock { $0.sendWaiting.append(c) } } }
        if hangs { try await Task.sleep(for: .seconds(60)) }
        if let error { throw error }
        return .accepted
    }
    func retry() async throws {}
    func stop() async throws { try box.withLock { s in s.stopCalls += 1; if let e = s.stopError { throw e } } }
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { [] }
    func projects() async throws -> ProjectsPage { ProjectsPage(projects: box.withLock { $0.projects }, threads: [], truncated: false) }
}

func composerCacheURL() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("composer-\(UUID().uuidString).sqlite") }
