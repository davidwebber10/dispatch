import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A Chat API for the Reply action: each send takes the next scripted answer (none left: no answer).
final class ReplyFakeAPI: ChatAPI {
    private let state: Mutex<(answers: [Result<SendAnswer, Error>], sent: [SendBody])>
    /// Runs inside each send, before the answer (a test reads the draft there).
    let during: @Sendable () -> Void
    init(send: [Result<SendAnswer, Error>], during: @escaping @Sendable () -> Void = {}) {
        state = Mutex((send, []))
        self.during = during
    }
    var sent: [SendBody] { state.withLock { $0.sent } }

    func send(_ body: SendBody) async throws -> SendAnswer {
        let r = state.withLock { s -> Result<SendAnswer, Error> in
            s.sent.append(body)
            return s.answers.isEmpty ? .failure(URLError(.timedOut)) : s.answers.removeFirst()
        }
        during()
        return try r.get()
    }
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { MessagesPage(messages: [], hasMore: false, hasMoreAfter: false) }
    func state() async throws -> ChatState { ChatState(turn: TurnState(status: .idle, error: nil), total: 0) }
    func settings() async throws -> ChatSettings { throw URLError(.timedOut) }
    func putSettings(_ patch: SettingsPatch) async throws {}
    func retry() async throws {}
    func stop() async throws {}
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { [] }
    func projects() async throws -> ProjectsPage { ProjectsPage(projects: [], threads: [], truncated: false) }
}

/// The local notifications that the handler showed.
@MainActor final class NoteRecorder: LocalNotifier {
    var shown: [LocalNote] = []
    func show(_ note: LocalNote) async { shown.append(note) }
}

struct LockedKeychain: Error {}

/// A Chat API whose sends wait until the test releases them (the app was suspended in the middle of the request);
/// a released send fails as URLSession does when the app runs again. It ignores a cancel (the worst case).
final class HangingReplyAPI: ChatAPI {
    private let state = Mutex<(sent: [SendBody], waiting: [CheckedContinuation<Void, Never>])>(([], []))
    var sent: [SendBody] { state.withLock { $0.sent } }
    var waiting: Int { state.withLock { $0.waiting.count } }
    func release() { let w = state.withLock { s in defer { s.waiting = [] }; return s.waiting }; w.forEach { $0.resume() } }
    func send(_ body: SendBody) async throws -> SendAnswer {
        state.withLock { $0.sent.append(body) }
        await withCheckedContinuation { c in state.withLock { $0.waiting.append(c) } }
        throw DaemonError.unreachable(.timedOut)
    }
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { MessagesPage(messages: [], hasMore: false, hasMoreAfter: false) }
    func state() async throws -> ChatState { ChatState(turn: TurnState(status: .idle, error: nil), total: 0) }
    func settings() async throws -> ChatSettings { throw URLError(.timedOut) }
    func putSettings(_ patch: SettingsPatch) async throws {}
    func retry() async throws {}
    func stop() async throws {}
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { [] }
    func projects() async throws -> ProjectsPage { ProjectsPage(projects: [], threads: [], truncated: false) }
}

@MainActor
final class ReplyHandlerTests: XCTestCase {
    private func tmp() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("reply-\(UUID().uuidString).sqlite") }

    /// Review Focus 5: a Reply from a notification when the Mac is not reachable. The text is not lost and the phone says so.
    func testFailedReplyGoesToTheDraft() async {
        let cache = try! ChatCache(url: tmp());  cache.set("draft", "half a thought")
        let recorder = NoteRecorder()
        let h = ReplyHandler(api: ReplyFakeAPI(send: [.failure(DaemonError.unreachable(.timedOut))]), cache: cache, notify: recorder)
        let sent = await h.reply("Ship it")
        XCTAssertFalse(sent)
        XCTAssertEqual(cache.value("draft"), "half a thought\nShip it")
        XCTAssertEqual(recorder.shown, [LocalNote(title: "Not sent", body: "Your reply is in the draft.")])
    }

    func testAReplyThatWorksLeavesTheDraft() async {
        let cache = try! ChatCache(url: tmp());  cache.set("draft", "half a thought")
        let recorder = NoteRecorder()
        let api = ReplyFakeAPI(send: [.success(.accepted)])
        let sent = await ReplyHandler(api: api, cache: cache, notify: recorder).reply("Ship it")
        XCTAssertTrue(sent)
        XCTAssertEqual(cache.value("draft"), "half a thought")
        XCTAssertEqual(api.sent.count, 1)
        XCTAssertEqual(api.sent.first?.text, "Ship it")
        XCTAssertNil(api.sent.first?.project)
        XCTAssertEqual(api.sent.first?.images, [])
        XCTAssertEqual(api.sent.first?.files, [])
        let id = try? XCTUnwrap(api.sent.first?.clientId)
        XCTAssertNotNil(id.flatMap { $0.range(of: #"^[A-Za-z0-9_-]{1,64}$"#, options: .regularExpression) })
        XCTAssertEqual(recorder.shown, [])
    }

    /// A send with no answer is tried one more time with the same client id: the daemon takes it one time.
    func testARetryKeepsTheClientId() async {
        let cache = try! ChatCache(url: tmp())
        let recorder = NoteRecorder()
        let api = ReplyFakeAPI(send: [.failure(DaemonError.unreachable(.networkConnectionLost)), .success(.duplicate)])
        let sent = await ReplyHandler(api: api, cache: cache, notify: recorder).reply("Ship it")
        XCTAssertTrue(sent)
        XCTAssertEqual(api.sent.count, 2)
        XCTAssertEqual(api.sent[0].clientId, api.sent[1].clientId)
        XCTAssertNil(cache.value("draft"))
        XCTAssertEqual(recorder.shown, [])
    }

    /// A 401 (the Mac revoked this iPhone) is not tried again; the text goes to the draft.
    func testA401GoesToTheDraftWithNoRetry() async {
        let cache = try! ChatCache(url: tmp())
        let recorder = NoteRecorder()
        let api = ReplyFakeAPI(send: [.failure(DaemonError.http(status: 401, error: "auth_required"))])
        let sent = await ReplyHandler(api: api, cache: cache, notify: recorder).reply("Ship it")
        XCTAssertFalse(sent)
        XCTAssertEqual(api.sent.count, 1)
        XCTAssertEqual(cache.value("draft"), "Ship it")
        XCTAssertEqual(recorder.shown, [ReplyHandler.notSent])
    }

    /// A locked Keychain (the read throws) or no credential: nothing is sent, and the text is kept.
    func testNoCredentialSendsNothing() async {
        for read in [{ () throws -> String? in throw LockedKeychain() }, { () throws -> String? in nil }] {
            let cache = try! ChatCache(url: tmp());  cache.set("draft", "a")
            let recorder = NoteRecorder()
            let api = ReplyFakeAPI(send: [.success(.accepted)])
            let sent = await ReplyHandler(api: api, cache: cache, notify: recorder, credential: read).reply("Ship it")
            XCTAssertFalse(sent)
            XCTAssertEqual(api.sent.count, 0)
            XCTAssertEqual(cache.value("draft"), "a\nShip it")
            XCTAssertEqual(recorder.shown, [ReplyHandler.notSent])
        }
    }

    /// Not paired (no client): nothing is sent, the text is kept.
    func testNoClientSendsNothing() async {
        let cache = try! ChatCache(url: tmp())
        let recorder = NoteRecorder()
        let sent = await ReplyHandler(api: nil, cache: cache, notify: recorder).reply("Ship it")
        XCTAssertFalse(sent)
        XCTAssertEqual(cache.value("draft"), "Ship it")
        XCTAssertEqual(recorder.shown, [ReplyHandler.notSent])
    }

    func testAnEmptyReplyDoesNothing() async {
        let cache = try! ChatCache(url: tmp())
        let recorder = NoteRecorder()
        let api = ReplyFakeAPI(send: [.success(.accepted)])
        let sent = await ReplyHandler(api: api, cache: cache, notify: recorder).reply("  \n ")
        XCTAssertFalse(sent)
        XCTAssertEqual(api.sent.count, 0)
        XCTAssertNil(cache.value("draft"))
        XCTAssertEqual(recorder.shown, [])
    }

    /// The text is in the draft while the send waits: if the system ends the app in the middle, it is not lost.
    func testTheTextIsInTheDraftWhileItSends() async {
        let url = tmp()
        let cache = try! ChatCache(url: url);  cache.set("draft", "half")
        let seen = Mutex<String?>(nil)
        let api = ReplyFakeAPI(send: [.success(.accepted)], during: { seen.withLock { $0 = (try? ChatCache(url: url))?.value("draft") } })
        _ = await ReplyHandler(api: api, cache: cache, notify: NoteRecorder()).reply("Ship it")
        XCTAssertEqual(seen.withLock { $0 }, "half\nShip it")
        XCTAssertEqual(cache.value("draft"), "half")
    }

    /// The owner typed in the draft while the send waited: a good send leaves the owner's text alone.
    func testAGoodSendKeepsWhatTheOwnerTyped() async {
        let cache = try! ChatCache(url: tmp())
        let api = ReplyFakeAPI(send: [.success(.accepted)], during: { cache.set("draft", "new words") })
        _ = await ReplyHandler(api: api, cache: cache, notify: NoteRecorder()).reply("Ship it")
        XCTAssertEqual(cache.value("draft"), "new words")
    }

    /// Review F5 (the reviewer's scenario, with the right result): the background time ends while the first try
    /// waits. The request is cancelled, the text is in the draft, "Not sent" shows, THEN the task ends, one time.
    /// When the app runs again (hours later), nothing is sent.
    func testAReplyIsSentLaterByItselfAfterTheBackgroundTimeEnded() async {
        let cache = try! ChatCache(url: tmp())
        let api = HangingReplyAPI(), notes = NoteRecorder(), tasks = FakeBackgroundTasks()
        let handler = ReplyHandler(api: api, cache: cache, notify: notes)
        var endedBeforeTheNote = false
        tasks.onEnd = { endedBeforeTheNote = notes.shown.isEmpty }
        let run = Task { @MainActor in
            await BackgroundWork.run(tasks, name: "reply", onExpire: { handler.expire() }) { _ = await handler.reply("Ship it") }
        }
        await waitFor { api.waiting == 1 }
        tasks.expire()                                            // the system's time is up
        await run.value
        XCTAssertEqual(notes.shown, [ReplyHandler.notSent])
        XCTAssertEqual(cache.value("draft"), "Ship it")
        XCTAssertEqual(tasks.ended, [1])
        XCTAssertFalse(endedBeforeTheNote)
        api.release()                                             // hours later the app runs again
        try? await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(api.sent.count, 1)                         // no second try after the end
        XCTAssertEqual(notes.shown, [ReplyHandler.notSent])
        XCTAssertEqual(cache.value("draft"), "Ship it")
    }

    /// Review F5: one limit of 20 s for the whole Reply: a first try of 10 s, one retry inside what is left.
    func testTheReplyHasOneLimitOfTwentySeconds() async {
        let cache = try! ChatCache(url: tmp())
        let api = HangingReplyAPI(), notes = NoteRecorder()
        let limit = AppTicker()
        let slept = Mutex<[Duration]>([])
        // The first try's 10 s end at once; the 20 s of the whole Reply end when the test says so.
        let sleep: @Sendable (Duration) async -> Void = { d in
            slept.withLock { $0.append(d) }
            if d == .seconds(20) { await limit.sleep(d) }
        }
        let handler = ReplyHandler(api: api, cache: cache, notify: notes, sleep: sleep)
        let run = Task { @MainActor in await handler.reply("Ship it") }
        await waitFor { api.sent.count == 2 }                     // the first try timed out; the retry waits
        XCTAssertEqual(api.sent.count, 2)
        XCTAssertEqual(api.sent[0].clientId, api.sent[1].clientId)
        limit.tick()
        let sent = await run.value
        XCTAssertFalse(sent)
        XCTAssertEqual(notes.shown, [ReplyHandler.notSent])
        api.release()
        try? await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(api.sent.count, 2)
        XCTAssertEqual(Set(slept.withLock { $0 }), [.seconds(10), .seconds(20)])
    }

    /// The Reply runs in a background task with an end handler; the task ends one time, also when the system ends it first.
    func testTheBackgroundTaskEndsOneTime() async {
        let tasks = FakeBackgroundTasks()
        await BackgroundWork.run(tasks, name: "reply") { }
        XCTAssertEqual(tasks.begun, 1)
        XCTAssertEqual(tasks.ended, [1])

        let late = FakeBackgroundTasks()
        await BackgroundWork.run(late, name: "reply") { late.expire() }
        XCTAssertEqual(late.ended, [1])
    }
}

@MainActor final class FakeBackgroundTasks: BackgroundTasks {
    var begun = 0
    var ended: [Int] = []
    var onEnd: (() -> Void)?
    /// Runs in `begin`, after the expiry handler is kept (a test that expires at once).
    var onBegin: (() -> Void)?
    private var handler: (@MainActor @Sendable () -> Void)?
    func begin(_ name: String, expired: @escaping @MainActor @Sendable () -> Void) -> Int { begun += 1; handler = expired; onBegin?(); return begun }
    func end(_ id: Int) { onEnd?(); ended.append(id) }
    func expire() { handler?() }
}
