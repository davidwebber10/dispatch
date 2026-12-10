import Foundation
import Testing
import Synchronization
@testable import DispatchKit

/// A Chat API whose send waits until it is cancelled (a request that the locked phone holds).
final class HangingSendAPI: ChatAPI {
    let calls = Mutex(0)
    var sendCalls: Int { calls.withLock { $0 } }
    func send(_ body: SendBody) async throws -> SendAnswer {
        calls.withLock { $0 += 1 }
        try await Task.sleep(for: .seconds(60))
        return .accepted
    }
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { MessagesPage(messages: [], hasMore: false, hasMoreAfter: false) }
    func state() async throws -> ChatState { ChatState(turn: TurnState(status: .idle, error: nil), total: 0) }
    func settings() async throws -> ChatSettings { FakeAPI.settings(model: nil) }
    func putSettings(_ patch: SettingsPatch) async throws {}
    func retry() async throws {}
    func stop() async throws {}
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { [] }
    func projects() async throws -> ProjectsPage { ProjectsPage(projects: [], threads: [], truncated: false) }
}

/// Final review R2: the app's time in the background ran out while a send ran.
@MainActor
@Suite struct OutboxInterruptTests {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true)
    func body(_ text: String) -> SendBody { SendBody(text: text, project: nil, images: [], files: [], clientId: nil) }

    @Test func aRunningRequestIsCancelledAndTheSendIsNotConfirmed() async {
        let api = HangingSendAPI()
        let o = Outbox(api: api, folder: folder, hasClientId: { true })
        let p = o.enqueue(body("ship it"))
        let send = Task { await o.deliver(p.clientId) }
        for _ in 0..<2000 where api.sendCalls == 0 { await Task.yield() }
        o.interrupt(p.clientId)
        await send.value
        #expect(o.pending.first?.state == .unknownResult, "the daemon may have it: Not confirmed, and the same clientId makes Send again safe")
        #expect(api.sendCalls == 1)
        Outbox.waitForDisk()
        #expect(FileManager.default.fileExists(atPath: folder.appendingPathComponent("\(p.clientId).json").path), "not lost")
    }

    @Test func aSendThatWaitsForTheOneBeforeItIsNotSentLater() async {
        let api = HangingSendAPI()
        let o = Outbox(api: api, folder: folder, hasClientId: { true })
        let a = o.enqueue(body("one")), b = o.enqueue(body("two"))
        let first = Task { await o.deliver(a.clientId) }
        for _ in 0..<2000 where api.sendCalls == 0 { await Task.yield() }
        let second = Task { await o.deliver(b.clientId) }
        for _ in 0..<50 { await Task.yield() }
        o.interrupt(b.clientId)
        o.interrupt(a.clientId)
        await first.value
        await second.value
        #expect(api.sendCalls == 1, "the second send never left the phone and does not leave later by itself")
        #expect(o.pending.map(\.state) == [.unknownResult, .failed(Outbox.notSentText)])
    }

    /// Multi-server review (missing tests): a switch closes the Outbox while a send runs. The request is cancelled, the
    /// file stays (the next launch of that server finds it), and nothing goes again by itself.
    @Test func closeWithARequestInProgressKeepsTheFileAndSendsNothingMore() async {
        let api = HangingSendAPI()
        let o = Outbox(api: api, folder: folder, hasClientId: { true })
        let p = o.enqueue(body("ship it"))
        let send = Task { await o.deliver(p.clientId) }
        for _ in 0..<2000 where api.sendCalls == 0 { await Task.yield() }
        o.close()
        await send.value
        #expect(o.closed)
        await o.deliver(p.clientId)
        #expect(api.sendCalls == 1, "a closed Outbox sent again")
        Outbox.waitForDisk()
        #expect(FileManager.default.fileExists(atPath: folder.appendingPathComponent("\(p.clientId).json").path), "the send is lost")
        let again = Outbox(api: SendFakeAPI(), folder: folder, hasClientId: { true })
        #expect(again.pending.map(\.clientId) == [p.clientId])
    }

    @Test func aRetryAfterAnInterruptSendsOnce() async {
        let api = SendFakeAPI()
        let o = Outbox(api: api, folder: folder, hasClientId: { true })
        let p = o.enqueue(body("one"))
        o.interrupt(p.clientId)                       // before the request: not sent
        #expect(o.pending.first?.state == .failed(Outbox.notSentText))
        await o.deliver(p.clientId)                   // the chain's late start does not send it
        #expect(api.sent.isEmpty)
        await o.retry(p.clientId)
        #expect(api.sent.map(\.clientId) == [p.clientId])
        #expect(o.pending.first?.state == .sending)
    }

    @Test func aSendThatTheDaemonTookIsNotTouched() async {
        let api = SendFakeAPI()
        let o = Outbox(api: api, folder: folder, hasClientId: { true })
        let p = o.enqueue(body("one"))
        await o.deliver(p.clientId)
        o.interrupt(p.clientId)
        #expect(o.pending.first?.state == .sending, "202: its row comes")
    }
}
