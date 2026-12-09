import XCTest
import DispatchKit
@testable import DispatchApp

@MainActor
final class ComposerModelTests: XCTestCase {
    private var api = ComposerFakeAPI()
    private var cacheURL = composerCacheURL()

    private func composer(turn: TurnStatus = .idle, cache: ChatCache? = nil) -> ComposerModel {
        let cache = cache ?? (try! ChatCache(url: cacheURL))
        let chat = ChatStore(api: api, cache: cache)
        chat.apply(.turn(TurnState(status: turn, error: nil)))
        return ComposerModel(chat: chat, api: api, cache: cache)
    }

    func testTheRightButton() {
        let m = composer(turn: .idle);  XCTAssertEqual(m.rightButton, .voice);  m.text = "hi";  XCTAssertEqual(m.rightButton, .send)
        let r = composer(turn: .running);  XCTAssertEqual(r.rightButton, .stop);  r.text = "one more";  XCTAssertEqual(r.rightButton, .send)
        let w = composer(turn: .waiting);  XCTAssertEqual(w.rightButton, .stop)
        let s = composer(turn: .idle);  s.text = "   ";  XCTAssertEqual(s.rightButton, .voice)          // spaces are nothing to send
    }

    func testTheDraftComesBack() throws {
        let cache = try ChatCache(url: cacheURL)
        let m = composer(cache: cache);  m.text = "half a thought";  m.saveDraft()
        let again = composer(cache: try ChatCache(url: cacheURL))
        XCTAssertEqual(again.text, "half a thought")
        XCTAssertEqual(cache.value(ComposerModel.draftKey), "half a thought")
    }

    func testTheDraftIsWrittenAfterThePause() async throws {
        let cache = try ChatCache(url: cacheURL)
        let m = composer(cache: cache);  m.text = "typed";  XCTAssertNil(cache.value("draft"))             // not at each key
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(cache.value("draft"), "typed")
        m.text = "";  m.saveDraft();  XCTAssertNil(cache.value("draft"))                                      // an empty box has no draft
    }

    func testSlashStopCallsStopAndSendsNothing() async {
        let m = composer(turn: .running);  m.text = "/stop"
        await m.submit()
        XCTAssertEqual(api.stopCalls, 1);  XCTAssertEqual(api.sendCalls, 0);  XCTAssertEqual(m.text, "")
    }

    func testAStopThatFindsNoTurnIsNotAnError() async {
        api.set { $0.stopError = .http(status: 409, error: "nothing to stop") }
        let m = composer();  m.text = "/stop"
        await m.submit()
        XCTAssertNil(m.notice)
    }

    func testSlashModelSavesTheModelForAllOfChat() async {
        let m = composer();  m.text = "/model sonnet"
        await m.submit()
        XCTAssertEqual(api.puts, [SettingsPatch(model: .some("sonnet"))]);  XCTAssertEqual(api.sendCalls, 0);  XCTAssertEqual(m.text, "")
        XCTAssertEqual(m.notice, "Saved for all of Chat. Applies from the next message.");  XCTAssertFalse(m.noticeIsError)
    }

    func testSlashEffortSavesTheEffort() async {
        let m = composer();  m.text = "/effort high"
        await m.submit()
        XCTAssertEqual(api.puts, [SettingsPatch(effort: .some("high"))]);  XCTAssertEqual(api.sendCalls, 0)
    }

    func testABareModelOpensTheSheet() async {
        let m = composer();  m.text = "/model"
        await m.submit()
        XCTAssertTrue(m.showModelSheet);  XCTAssertTrue(api.puts.isEmpty);  XCTAssertEqual(m.text, "")
    }

    func testARefusedChangeKeepsTheText() async {
        api.set { $0.putError = .http(status: 503, error: "Chat is unavailable") }
        let m = composer();  m.text = "/model haiku"
        await m.submit()
        XCTAssertEqual(m.notice, "Model change refused: Chat is unavailable");  XCTAssertTrue(m.noticeIsError);  XCTAssertEqual(m.text, "/model haiku")
    }

    func testATypedModelIsCheckedAgainstTheCatalog() async {
        let m = composer()
        await m.chat.loadSettings()
        m.text = "/model Sonnet"
        await m.submit()
        XCTAssertEqual(api.puts, [SettingsPatch(model: .some("sonnet"))])
        m.text = "/model gpt"
        await m.submit()
        XCTAssertEqual(m.notice, "Model change refused: Unknown model \"gpt\". Choose one of: fable, opus, sonnet, haiku.")
        XCTAssertEqual(m.text, "/model gpt");  XCTAssertEqual(api.puts.count, 1)
        m.text = "/effort turbo"
        await m.submit()
        XCTAssertEqual(m.notice, "Model change refused: Unknown effort \"turbo\". Choose one of: low, medium, high, xhigh, max.")
    }

    func testAThreadCommandIsRefusedNotSent() async {
        let m = composer();  m.text = "/compact"
        await m.submit()
        XCTAssertEqual(m.notice, "/compact is not available here.");  XCTAssertEqual(api.sendCalls, 0);  XCTAssertEqual(m.text, "/compact")
    }

    func testAnUnknownCommandIsSentAsText() async {
        let m = composer();  m.text = "/deploy now"
        await m.submit()
        XCTAssertEqual(api.sent.map(\.text), ["/deploy now"]);  XCTAssertEqual(m.text, "")
    }

    func testThePickedProjectIsInTheBody() async {
        api.set { $0.projects = [ProjectStatus(id: "p1", name: "Reports"), ProjectStatus(id: "p2", name: "Dispatch")] }
        let m = composer()
        await m.loadProjects()
        XCTAssertEqual(m.projects.map(\.name), ["Reports", "Dispatch"])
        m.project = m.projects[1];  m.text = "  check the exporter  "
        await m.submit()
        XCTAssertEqual(api.sent.first?.project, "p2");  XCTAssertEqual(api.sent.first?.text, "check the exporter")
        XCTAssertNil(m.project)                                                                               // as the web: the pick is for one message
        m.text = "no project";  await m.submit()
        XCTAssertNil(api.sent.last?.project)
    }

    // MARK: - Review E11 (b): the Outbox file exists before the draft is cleared

    /// A kill after the tap loses no text: while the saved draft has no text, the send's file is on the disk.
    func testTheOutboxFileExistsBeforeTheDraftIsCleared() async throws {
        let cache = try ChatCache(url: cacheURL)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true)
        let outbox = Outbox(api: NeverAPI(), folder: folder, hasClientId: { true })
        let chat = ChatStore(api: api, cache: cache)
        let m = ComposerModel(chat: chat, api: api, cache: cache, outbox: outbox)
        m.text = "deploy the build";  m.saveDraft()
        m.add(data: Data("a,b".utf8), name: "t.csv", mediaType: "text/csv")      // an attachment: the body is made off the main thread
        let send = Task { await m.submit() }
        var seen: (draft: String?, files: [String])?
        for _ in 0..<2000 {
            let draft = cache.value(ComposerModel.draftKey)
            if draft == nil { seen = (draft, (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []); break }
            await Task.yield()
        }
        await send.value
        XCTAssertNotNil(seen, "the draft was never cleared")
        XCTAssertEqual(seen?.files.count, 1, "the draft was cleared before the send's file was on the disk")
    }
}
