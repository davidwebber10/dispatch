import XCTest
import DispatchKit
@testable import DispatchApp

/// Final review R2: each path that sends (text, attachments, Send again) runs inside a background task, so a lock of the
/// phone does not stop it; on expiry the send is interrupted (not lost, not sent twice).
@MainActor
final class SendBackgroundTests: XCTestCase {
    private let api = ComposerFakeAPI()
    private let tasks = FakeBackgroundTasks()
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true)

    private func composer() -> (ComposerModel, Outbox) {
        let cache = try! ChatCache(url: composerCacheURL())
        let outbox = Outbox(api: api, folder: folder, hasClientId: { true })
        let m = ComposerModel(chat: ChatStore(api: api, cache: cache), api: api, cache: cache, outbox: outbox, tasks: tasks)
        return (m, outbox)
    }

    func testATextSendRunsInOneBackgroundTask() async {
        let (m, outbox) = composer()
        m.text = "ship it"
        await m.submit()
        XCTAssertEqual(api.sendCalls, 1)
        XCTAssertEqual(tasks.begun, 1)
        XCTAssertEqual(tasks.ended, [1])
        XCTAssertEqual(outbox.pending.first?.state, .sending)
    }

    func testASendWithAttachmentsRunsInOneBackgroundTask() async {
        let (m, _) = composer()
        m.text = "the table"
        m.add(data: Data("a,b".utf8), name: "t.csv", mediaType: "text/csv")
        await m.submit()
        XCTAssertEqual(api.sent.first?.files.map(\.name), ["t.csv"])
        XCTAssertEqual(tasks.begun, 1)
        XCTAssertEqual(tasks.ended, [1])
    }

    func testARefusedSendEndsItsTaskOnce() async {
        api.set { $0.sendError = .http(status: 400, error: "too big") }
        let (m, outbox) = composer()
        m.text = "ship it"
        await m.submit()
        XCTAssertEqual(outbox.pending.first?.state, .failed("too big"))
        XCTAssertEqual(tasks.begun, 1)
        XCTAssertEqual(tasks.ended, [1])
    }

    func testAnExpiryInterruptsTheSendOnce() async {
        api.set { $0.sendHangs = true }
        let (m, outbox) = composer()
        m.text = "ship it"
        let send = Task { await m.submit() }
        for _ in 0..<5000 where api.sendCalls == 0 { await Task.yield() }
        XCTAssertEqual(api.sendCalls, 1)
        tasks.expire()
        await send.value
        XCTAssertEqual(outbox.pending.first?.state, .unknownResult, "Not confirmed: the daemon may have it")
        XCTAssertEqual(api.sendCalls, 1, "not sent twice")
        XCTAssertEqual(tasks.begun, 1)
        XCTAssertEqual(tasks.ended, [1])
        try? await Task.sleep(for: .seconds(2.5))            // the expiry's own end does not end it a second time
        XCTAssertEqual(tasks.ended, [1])
    }

    func testAnExpiryBeforeTheRequestKeepsTheSendUnsent() async {
        let (m, outbox) = composer()
        m.text = "ship it"
        m.add(data: Data("a,b".utf8), name: "t.csv", mediaType: "text/csv")    // the body is made off the main thread
        let send = Task { await m.submit() }
        tasks.onBegin = { [tasks] in tasks.expire() }     // the time runs out at once
        await send.value
        XCTAssertEqual(api.sendCalls, 0)
        XCTAssertEqual(outbox.pending.first?.state, .failed(Outbox.notSentText))
        XCTAssertEqual(tasks.ended, [1])
    }

    func testSendAgainRunsInOneBackgroundTask() async {
        api.set { $0.sendError = .http(status: 502, error: "502") }
        let (m, outbox) = composer()
        m.text = "ship it"
        await m.submit()
        XCTAssertEqual(outbox.pending.first?.state, .unknownResult)
        api.set { $0.sendError = nil }
        let id = outbox.pending[0].clientId
        await SendWork.retry(outbox, id, tasks: tasks)
        XCTAssertEqual(api.sent.map(\.clientId), [id, id], "the same clientId")
        XCTAssertEqual(tasks.begun, 2)
        XCTAssertEqual(tasks.ended, [1, 2])
    }

    /// Final review R8e: the app's call site keeps the order of the taps. Two taps in a row (each a task of the main actor,
    /// as the Send button makes it): the Outbox gets them in that order, and the daemon gets them in that order, many times.
    func testTwoTapsAreSentInTheirOrder() async {
        for round in 0..<100 {
            let api = ComposerFakeAPI()
            api.set { $0.sendGated = true }
            let cache = try! ChatCache(url: composerCacheURL())
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true)
            let outbox = Outbox(api: api, folder: folder, hasClientId: { true })
            let m = ComposerModel(chat: ChatStore(api: api, cache: cache), api: api, cache: cache, outbox: outbox, tasks: FakeBackgroundTasks())
            m.text = "one"
            let first = Task { await m.submit() }
            for _ in 0..<10_000 where !m.text.isEmpty { await Task.yield() }
            m.text = "two"
            let second = Task { await m.submit() }
            for _ in 0..<10_000 where outbox.pending.count < 2 { await Task.yield() }
            XCTAssertEqual(outbox.pending.map(\.body.text), ["one", "two"], "round \(round)")
            for _ in 0..<10_000 where api.sendsWaiting == 0 { await Task.yield() }
            api.releaseSends()
            await first.value
            await second.value
            XCTAssertEqual(api.sent.map(\.text), ["one", "two"], "round \(round)")
            if api.sent.map(\.text) != ["one", "two"] { break }
        }
    }
}
