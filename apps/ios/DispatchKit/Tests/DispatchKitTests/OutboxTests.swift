import Foundation
import Testing
import Synchronization
@testable import DispatchKit

/// A Chat API for the Outbox: each send takes the next answer of its list (a send past the list is accepted). A gate holds
/// the sends until `release()`. It keeps each body that it got, in order.
final class SendFakeAPI: ChatAPI {
    struct State { var answers: [Result<SendAnswer, Error>]; var sent: [SendBody] = []; var gated = false; var waiting: [CheckedContinuation<Void, Never>] = []
        var inFlight = 0; var mostInFlight = 0
        /// The rows of `messages` (the tail), and the count of its calls.
        var tail: [ChatRow] = []; var pages = 0 }
    let box: Mutex<State>
    init(send answers: [Result<SendAnswer, Error>] = [], gated: Bool = false) { box = Mutex(State(answers: answers, gated: gated)) }
    var sent: [SendBody] { box.withLock { $0.sent } }
    var mostInFlight: Int { box.withLock { $0.mostInFlight } }
    var waitingCount: Int { box.withLock { $0.waiting.count } }
    func release() { let w = box.withLock { s in defer { s.waiting = []; s.gated = false }; return s.waiting }; w.forEach { $0.resume() } }
    /// Lets one held send go.
    func releaseOne() { let c = box.withLock { s in s.waiting.isEmpty ? nil : s.waiting.removeFirst() }; c?.resume() }

    func send(_ body: SendBody) async throws -> SendAnswer {
        let gated = box.withLock { s in s.sent.append(body); s.inFlight += 1; s.mostInFlight = max(s.mostInFlight, s.inFlight); return s.gated }
        if gated { await withCheckedContinuation { c in box.withLock { $0.waiting.append(c) } } }
        let answer = box.withLock { s in s.inFlight -= 1; return s.answers.isEmpty ? .success(.accepted) : s.answers.removeFirst() }
        return try answer.get()
    }
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage {
        let rows = box.withLock { s in s.pages += 1; return s.tail }
        return MessagesPage(messages: Array(rows.suffix(limit)), hasMore: false, hasMoreAfter: false)
    }
    func state() async throws -> ChatState { ChatState(turn: TurnState(status: .idle, error: nil), total: 0) }
    func settings() async throws -> ChatSettings { FakeAPI.settings(model: nil) }
    func putSettings(_ patch: SettingsPatch) async throws {}
    func retry() async throws {}
    func stop() async throws {}
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { [] }
    func projects() async throws -> ProjectsPage { ProjectsPage(projects: [], threads: [], truncated: false) }
}

/// A clock that a test moves: the wall time (`now`) and a clock that never goes back (`uptime`, the seconds of this launch).
final class TestClock: Sendable {
    private let t = Mutex((wall: Date(timeIntervalSince1970: 1_796_794_787), up: TimeInterval(1000)))
    var now: Date { t.withLock { $0.wall } }
    var uptime: TimeInterval { t.withLock { $0.up } }
    /// Both clocks move by `s`.
    func advance(_ s: TimeInterval) { advance(wall: s, real: s) }
    /// The wall time moves by `wall` (it can go back: a time zone fix, a manual change); the real time by `real`.
    func advance(wall: TimeInterval, real: TimeInterval) { t.withLock { $0.wall += wall; $0.up += real } }
}

@MainActor
@Suite struct OutboxTests {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true)
    let clock = TestClock()

    func outbox(api: ChatAPI, capability: Bool = true) -> Outbox {
        let clock = clock
        return Outbox(api: api, folder: folder, hasClientId: { capability }, now: { clock.now }, uptime: { clock.uptime })
    }
    func body(_ text: String, images: [SendImage] = [], files: [SendFile] = []) -> SendBody {
        SendBody(text: text, project: nil, images: images, files: files, clientId: nil)
    }
    /// A user row made at the test clock's time (ms), `afterSeconds` later.
    func userRow(_ i: Int, _ text: String, clientId: String? = nil, afterSeconds: Double = 1) -> ChatRow {
        ChatRow(i: i, kind: .user, text: text, size: text.count, project: nil, ref: nil, media: [],
                createdAt: Int64((clock.now.timeIntervalSince1970 + afterSeconds) * 1000), isError: nil, projectName: nil, clientId: clientId)
    }
    var files: [String] { ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []).sorted() }
    /// The disk writes run on the Outbox's own queue: wait for them.
    func settled() { Outbox.waitForDisk() }

    @Test func theRowIsThereBeforeAnyNetwork() {
        let o = outbox(api: NeverAPI());  let p = o.enqueue(body("hi"))
        #expect(o.pending == [p]);  #expect(p.body.clientId == p.clientId);  #expect(p.clientId.wholeMatch(of: /[A-Za-z0-9_-]{1,64}/) != nil)
        #expect(p.state == .sending)
    }

    @Test func retryKeepsTheClientId() async {
        let api = SendFakeAPI(send: [.failure(URLError(.networkConnectionLost)), .success(.duplicate)]);  let o = outbox(api: api)
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId);  #expect(o.pending[0].state == .unknownResult)
        await o.retry(p.clientId)
        #expect(api.sent.map(\.clientId) == [p.clientId, p.clientId]);  #expect(o.pending[0].state == .sending)        // the daemon had it: no second turn
        o.confirm([userRow(9, "hi", clientId: p.clientId)]);  #expect(o.pending.isEmpty)
    }

    @Test func lateEchoConfirmsAFailedRow() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(URLError(.timedOut))]));  let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        #expect(o.pending[0].state == .unknownResult)
        o.confirm([userRow(9, "hi", clientId: p.clientId)]);  #expect(o.pending.isEmpty)
        settled();  #expect(files.isEmpty)
    }

    @Test func aNetworkErrorOfTheClientIsAnUnknownResult() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(DaemonError.unreachable(.notConnectedToInternet))]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        #expect(o.pending[0].state == .unknownResult)
        #expect(o.pending[0].state.text == "Not confirmed")
    }

    @Test func aRefusedMessageSaysWhy() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(DaemonError.http(status: 400, error: "unsupported image type: image/tiff"))]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        #expect(o.pending[0].state == .failed("unsupported image type: image/tiff"))
    }

    @Test func chatThatStartsSaysSo() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(DaemonError.http(status: 503, error: "Chat is unavailable"))]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        #expect(o.pending[0].state == .failed("Chat is unavailable"))
    }

    @Test func theAnswerThenTheRow() async {
        let o = outbox(api: SendFakeAPI(send: [.success(.accepted)]));  let p = o.enqueue(body("hi"))
        settled();  #expect(files == ["\(p.clientId).json"])
        await o.deliver(p.clientId)
        #expect(o.pending[0].state == .sending)                                   // it waits for its row
        settled();  #expect(files == ["\(p.clientId).json"])                     // the daemon took it; only its row proves that it has it
        o.confirm([userRow(9, "hi", clientId: p.clientId)]);  #expect(o.pending.isEmpty)
        settled();  #expect(files.isEmpty)
    }

    // MARK: - Review E1: 202 and duplicate mean "the daemon took it"; only the row confirms

    /// P1 of review E. The daemon answers 202 and writes the user row up to 30 s later; it can restart in between.
    @Test func aSendThatGot202AndNoRowIsBackAfterARestart() async {
        let o = outbox(api: SendFakeAPI(send: [.success(.accepted)]))
        let p = o.enqueue(body("deploy it"));  await o.deliver(p.clientId);  settled()
        let again = outbox(api: SendFakeAPI())
        #expect(again.pending.map(\.clientId) == [p.clientId], "the file went at the 202: the message is lost with no word")
        #expect(again.pending.first?.state == .unknownResult)                     // an item of an earlier launch: not confirmed at once
        #expect(again.pending.first?.state.text == "Not confirmed")
    }

    /// P2 of review E. A 202 and no row for 45 s: the bubble no longer looks sent.
    @Test func aSendThatGot202AndNoRowIsNotConfirmedAfter45Seconds() async {
        let o = outbox(api: SendFakeAPI(send: [.success(.accepted)]))
        var failed: [String] = []
        o.onFailure = { failed.append($0.clientId) }
        let p = o.enqueue(body("deploy it"));  await o.deliver(p.clientId)
        clock.advance(44);  o.expireUnconfirmed()
        #expect(o.pending.first?.state == .sending)
        clock.advance(2);  o.confirm([])                                         // a page with no row for it
        #expect(o.pending.first?.state == .unknownResult, "after 46 s with no row the send still shows as a sent bubble")
        #expect(failed == [p.clientId])
        o.confirm([userRow(9, "deploy it", clientId: p.clientId)])               // the row comes late: it confirms
        #expect(o.pending.isEmpty);  settled();  #expect(files.isEmpty)
    }

    /// The 45 s count from the answer, on the clock that does not go back.
    @Test func theLimitUsesTheRealTimeNotTheWallClock() async {
        let o = outbox(api: SendFakeAPI(send: [.success(.accepted)]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        clock.advance(wall: 3600, real: 10);  o.expireUnconfirmed()
        #expect(o.pending.first?.state == .sending)
    }

    /// P3 of review E. `duplicate`: the app asks the daemon for the tail; the row there confirms the send.
    @Test func aDuplicateLooksForItsRowInTheTail() async {
        let api = SendFakeAPI(send: [.failure(URLError(.timedOut)), .success(.duplicate)]);  let o = outbox(api: api)
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        api.box.withLock { $0.tail = [userRow(40, "hi", clientId: p.clientId), userRow(41, "the reply")] }
        await o.retry(p.clientId)
        #expect(api.box.withLock { $0.pages } == 1)
        #expect(o.pending.isEmpty, "duplicate: the daemon has the row, but the bubble stays as .sending")
        settled();  #expect(files.isEmpty)
    }

    /// `duplicate` with no row in the tail (the daemon took it and has not written its row): it waits like a 202.
    @Test func aDuplicateWithNoRowWaitsForIt() async {
        let api = SendFakeAPI(send: [.failure(URLError(.timedOut)), .success(.duplicate)]);  let o = outbox(api: api)
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId);  await o.retry(p.clientId)
        #expect(o.pending.first?.state == .sending);  settled();  #expect(files == ["\(p.clientId).json"])
        clock.advance(46);  o.expireUnconfirmed()
        #expect(o.pending.first?.state == .unknownResult)
    }

    @Test func theRowBeforeTheAnswer() async {
        let api = SendFakeAPI(gated: true);  let o = outbox(api: api);  let p = o.enqueue(body("hi"))
        async let done: Void = o.deliver(p.clientId)
        while api.waitingCount == 0 { await Task.yield() }
        o.confirm([userRow(9, "hi", clientId: p.clientId)]);  #expect(o.pending.isEmpty)
        api.release();  await done
        #expect(o.pending.isEmpty);  settled();  #expect(files.isEmpty)
    }

    @Test func aRowThatComesTwoTimesConfirmsOneTime() async {
        let o = outbox(api: SendFakeAPI());  let a = o.enqueue(body("hi"));  let b = o.enqueue(body("hi"))
        await o.deliver(a.clientId);  await o.deliver(b.clientId)
        let rowA = userRow(9, "hi", clientId: a.clientId)
        o.confirm([rowA]);  o.confirm([rowA])                                     // the socket, then a page
        #expect(o.pending.map(\.clientId) == [b.clientId])
    }

    @Test func aPendingSendIsBackAfterARestart() async {
        let o = outbox(api: NeverAPI());  let p = o.enqueue(body("hi", files: [SendFile(name: "q4.pdf", media_type: "application/pdf", data: "JVBERi0=")]))
        settled()
        let again = outbox(api: NeverAPI())
        #expect(again.pending.count == 1);  #expect(again.pending[0].clientId == p.clientId);  #expect(again.pending[0].state == .unknownResult)
        #expect(again.pending[0].body == p.body)                                  // the text and the attachment, with the same id
        again.discard(p.clientId);  #expect(again.pending.isEmpty)
        settled();  #expect(files.isEmpty)
        #expect(outbox(api: NeverAPI()).pending.isEmpty)
    }

    @Test func aBrokenFileIsDropped() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("{not json".utf8).write(to: folder.appendingPathComponent("abc.json"))
        #expect(outbox(api: NeverAPI()).pending.isEmpty)
        settled();  #expect(files.isEmpty)
    }

    @Test func aRestoredSendIsNeverSentByItself() async {
        let api = SendFakeAPI()
        _ = outbox(api: NeverAPI()).enqueue(body("hi"));  settled()
        let again = outbox(api: api)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(api.sent.isEmpty);  #expect(again.pending[0].state == .unknownResult)
    }

    @Test func afterTenMinutesARetryAsksFirst() async {
        let p = outbox(api: NeverAPI()).enqueue(body("hi"));  settled()
        let again = outbox(api: SendFakeAPI())
        #expect(!again.retryNeedsConfirmation(p.clientId))                       // inside the window the daemon answers duplicate
        clock.advance(9 * 60 + 1)
        #expect(again.retryNeedsConfirmation(p.clientId))                        // past it the daemon may take it as new
    }

    @Test func aRefusalNeedsNoQuestion() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(DaemonError.http(status: 400, error: "a message needs text or an attachment"))]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId);  clock.advance(3600)
        #expect(!o.retryNeedsConfirmation(p.clientId))                           // the daemon refused it: it has no row to repeat
    }

    /// Review E13: with no capability the body still carries its `clientId`, and only a row with that id confirms the
    /// send. A row with the same text and no id (an old "hi", or the same text typed in the web) confirms nothing.
    @Test func withNoCapabilityTheSendStillConfirmsByItsId() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(URLError(.timedOut))]), capability: false)
        let a = o.enqueue(body("hi"));  let b = o.enqueue(body("hi"))
        #expect(a.body.clientId == a.clientId);  #expect(b.body.clientId == b.clientId)
        await o.deliver(a.clientId)
        #expect(o.retryNeedsConfirmation(a.clientId))                            // the daemon cannot tell a Retry from a new send
        o.confirm([userRow(9, "hi")])
        #expect(o.pending.map(\.clientId) == [a.clientId, b.clientId], "a row with the same text and no id confirmed a send")
        o.confirm([userRow(10, "hi", clientId: b.clientId)])
        #expect(o.pending.map(\.clientId) == [a.clientId])
    }

    @Test func aLongTextConfirmsOneTime() async {
        let long = String(repeating: "a", count: 30_000) + String(repeating: "b", count: 5_000)
        let o = outbox(api: SendFakeAPI());  let a = o.enqueue(body(long));  let b = o.enqueue(body("next"))
        await o.deliver(a.clientId);  await o.deliver(b.clientId)
        o.confirm([userRow(9, String(long.prefix(30_000)), clientId: a.clientId), userRow(10, String(long.suffix(5_000)))])
        #expect(o.pending.map(\.clientId) == [b.clientId])                         // the rows after the first carry no id and touch no other send
    }

    /// Review E13: a send of an earlier version (its file has no `clientId` in the body) gets its id at the load, so a
    /// Retry carries it and only its row confirms it.
    @Test func aRestoredSendWithNoIdInItsBodyGetsOne() async throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let old = PendingSend(clientId: "c-old", body: body("hi"), state: .sending, createdAt: clock.now)
        try JSONEncoder().encode(old).write(to: folder.appendingPathComponent("c-old.json"))
        let api = SendFakeAPI();  let o = outbox(api: api)
        #expect(o.pending.first?.body.clientId == "c-old")
        o.confirm([userRow(9, "hi")])
        #expect(o.pending.count == 1, "a row with the same text and no id confirmed a send")
        await o.retry("c-old")
        #expect(api.sent.map(\.clientId) == ["c-old"])
    }

    @Test func twoSendsKeepTheirOrder() async {
        let api = SendFakeAPI(gated: true);  let o = outbox(api: api)
        let a = o.enqueue(body("one"));  let b = o.enqueue(body("two"))
        // In the order of the taps, as the composer calls it (final review R8e: two `async let` do not fix an order).
        let first = Task { await o.deliver(a.clientId) }
        for _ in 0..<10_000 where api.waitingCount == 0 { await Task.yield() }
        #expect(api.waitingCount == 1)
        let second = Task { await o.deliver(b.clientId) }
        try? await Task.sleep(for: .milliseconds(30))
        #expect(api.sent.map(\.text) == ["one"])                                   // the second waits for the answer to the first
        api.releaseOne()
        for _ in 0..<10_000 where api.waitingCount == 0 { await Task.yield() }
        api.releaseOne()
        await first.value
        await second.value
        #expect(api.sent.map(\.text) == ["one", "two"]);  #expect(api.mostInFlight == 1)
        #expect(o.pending.map(\.body.text) == ["one", "two"])
    }

    @Test func aRetryOfAnAttachmentSendsTheSameBody() async {
        let image = SendImage(media_type: "image/png", data: "iVBORw0KGgo=")
        let api = SendFakeAPI(send: [.failure(URLError(.networkConnectionLost)), .success(.duplicate)]);  let o = outbox(api: api)
        let p = o.enqueue(body("look", images: [image]));  await o.deliver(p.clientId);  await o.retry(p.clientId)
        #expect(api.sent.count == 2);  #expect(api.sent[0] == api.sent[1]);  #expect(api.sent[1].images == [image])
    }

    @Test func aFailureIsReported() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(URLError(.timedOut))]))
        var failed: [String] = []
        o.onFailure = { failed.append($0.clientId) }
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        #expect(failed == [p.clientId])
    }

    @Test func aRetryShowsSendingAtOnce() async {
        let api = SendFakeAPI(send: [.failure(URLError(.timedOut))]);  let o = outbox(api: api)
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        api.box.withLock { $0.gated = true }
        async let done: Void = o.retry(p.clientId)
        while api.waitingCount == 0 { await Task.yield() }
        #expect(o.pending[0].state == .sending)
        api.release();  await done
    }

    @Test func wipeForgetsEverySend() {
        let o = outbox(api: NeverAPI());  _ = o.enqueue(body("a"));  let b = o.enqueue(body("b"))
        o.confirm([userRow(9, "b", clientId: b.clientId)])
        o.wipe();  #expect(o.pending.isEmpty);  #expect(o.recentlyConfirmed.isEmpty);  settled();  #expect(files.isEmpty)
    }

    @Test func aConfirmIsRememberedAndADiscardIsNot() {
        let o = outbox(api: NeverAPI());  let a = o.enqueue(body("a"));  let b = o.enqueue(body("b"))
        o.discard(a.clientId);  o.confirm([userRow(9, "b", clientId: b.clientId)])
        #expect(o.recentlyConfirmed.map(\.clientId) == [b.clientId])
    }

    @Test func aDiscardDuringTheSendStaysDiscarded() async {
        let api = SendFakeAPI(send: [.failure(URLError(.timedOut))], gated: true);  let o = outbox(api: api)
        let p = o.enqueue(body("hi"))
        async let done: Void = o.deliver(p.clientId)
        while api.waitingCount == 0 { await Task.yield() }
        o.discard(p.clientId);  api.release();  await done
        #expect(o.pending.isEmpty)
    }

    // MARK: - Review E5: a confirmed send keeps no attachment data

    /// The bytes of every text inside a value (its fields, their fields, the elements of each list).
    func textBytes(_ value: Any) -> Int {
        if let s = value as? String { return s.utf8.count }
        return Mirror(reflecting: value).children.reduce(0) { $0 + textBytes($1.value) }
    }

    /// P9 of review E. Eight confirmed sends with 4 MB of base64 each: the Outbox must not hold 32 MB for an hour.
    @Test func aConfirmedSendKeepsNoAttachmentData() async {
        let big = String(repeating: "A", count: 4_000_000)
        let o = outbox(api: SendFakeAPI())
        for k in 0..<8 {
            let p = o.enqueue(body("photo \(k)", images: [SendImage(media_type: "image/jpeg", data: big)]));  await o.deliver(p.clientId)
            o.confirm([userRow(k, "photo \(k)", clientId: p.clientId)])
        }
        let held = textBytes(o.recentlyConfirmed)
        #expect(held < 100_000, "the Outbox still holds \(held / 1_000_000) MB of base64 of sends that have their rows")
        #expect(o.recentlyConfirmed.count == 8)
    }

    // MARK: - Review E6: a gateway error may hide a send that the daemon took; the age does not trust the wall clock

    /// P6 of review E. A 502 or 504 of a proxy in front of the Mac: the daemon may have the message.
    @Test func aGatewayErrorIsAnUnknownResultAndAsksAfterTheWindow() async {
        for status in [502, 504, 520, 524] {
            let o = outbox(api: SendFakeAPI(send: [.failure(DaemonError.http(status: status, error: String(status)))]))
            let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
            #expect(o.pending.first?.state == .unknownResult, "\(status) gave \(String(describing: o.pending.first?.state))")
            #expect(!o.retryNeedsConfirmation(p.clientId))
            clock.advance(20 * 60)
            #expect(o.retryNeedsConfirmation(p.clientId), "a \(status) is no proof that the daemon did not take the message")
        }
    }

    /// A 503 with no JSON body is a proxy's (the Mac is not reachable behind it); the daemon's own 503 says why.
    @Test func a503OfAProxyIsAnUnknownResult() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(DaemonError.http(status: 503, error: "503")),
                                               .failure(DaemonError.http(status: 503, error: "Chat is unavailable"))]))
        let a = o.enqueue(body("a"));  await o.deliver(a.clientId)
        let b = o.enqueue(body("b"));  await o.deliver(b.clientId)
        #expect(o.pending.map(\.state) == [.unknownResult, .failed("Chat is unavailable")])
    }

    /// P5 of review E. The wall clock goes back one hour after the tap; 20 real minutes later the window is over.
    @Test func aClockThatWentBackStillAsksAfterTheWindow() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(URLError(.timedOut))]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        clock.advance(wall: -3600 + 20 * 60, real: 20 * 60)
        #expect(o.retryNeedsConfirmation(p.clientId), "a wall clock that went back hides the end of the daemon's window")
    }

    /// The wall clock goes forward (a time zone fix) inside the window: the real time decides, no question.
    @Test func aClockThatJumpedForwardDoesNotAskInsideTheWindow() async {
        let o = outbox(api: SendFakeAPI(send: [.failure(URLError(.timedOut))]))
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        clock.advance(wall: 3600, real: 60)
        #expect(!o.retryNeedsConfirmation(p.clientId))
    }

    /// A send of an earlier launch: the wall time is all there is. A wall time before the send's time asks.
    @Test func aSendOfAnEarlierLaunchWithAWallClockBeforeItAsks() async {
        let p = outbox(api: NeverAPI()).enqueue(body("hi"));  settled()
        clock.advance(wall: -120, real: 0)
        let again = outbox(api: SendFakeAPI())
        #expect(again.retryNeedsConfirmation(p.clientId))
    }

    // MARK: - Review E11

    /// P4 of review E. Two taps on Retry in one run of the loop (two Tasks): one more request, not two.
    @Test func retryTappedTwiceSendsOneRequest() async {
        let api = SendFakeAPI(send: [.failure(URLError(.timedOut))]);  let o = outbox(api: api)
        let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
        #expect(api.sent.count == 1)
        async let a: Void = o.retry(p.clientId)
        async let b: Void = o.retry(p.clientId)
        _ = await (a, b)
        #expect(api.sent.count == 2, "first send + one retry; got \(api.sent.count) requests")
    }

    /// The file of a send is on the disk when `written()` returns.
    @Test func theFileIsOnTheDiskWhenWrittenReturns() async {
        let o = outbox(api: NeverAPI())
        let p = o.enqueue(body("hi"))
        await o.written()
        #expect(files == ["\(p.clientId).json"])
    }
}
