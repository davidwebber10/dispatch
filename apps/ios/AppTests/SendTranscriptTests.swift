import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// Task 26 in the transcript: the bubble of a send, its row, "Not sent" with Retry, the line of a failed turn, Stop and
/// the haptics.
@MainActor
final class SendTranscriptTests: XCTestCase {
    private var chat: ChatInWindow?
    private var haptics: [Haptic] = []

    override func setUp() async throws {
        haptics = []
        Haptics.shared.observer = { [weak self] in self?.haptics.append($0) }
    }

    override func tearDown() async throws {
        Haptics.shared.observer = nil
        chat?.close()
        chat = nil
    }

    private func make() async throws -> ChatInWindow {
        let c = try await ChatInWindow.make()
        chat = c
        return c
    }

    /// A user row 1 s after the last row of the scene: the same day as the rows before it, whatever the date of the run
    /// (a row with the real time gets a day row before it from the next day on: final review R6).
    private func userRow(_ i: Int, _ text: String, clientId: String?) -> ChatRow {
        let last = chat?.model.chat.rows.last?.createdAt ?? 1_796_827_200_000
        return ChatRow(i: i, kind: .user, text: text, size: text.count, project: nil, ref: nil, media: [],
                       createdAt: last + 1000, isError: nil, projectName: nil, clientId: clientId)
    }

    private func cell<T: UICollectionViewCell>(_ id: String, in c: TranscriptController) -> T? {
        guard let k = c.rows.firstIndex(where: { $0.id == id }) else { return nil }
        return c.collectionView.cellForItem(at: IndexPath(item: k, section: 0)) as? T
    }

    func testTheRowTakesThePlaceOfTheBubbleWithNoJump() async throws {
        let chat = try await make();  let c = chat.controller
        chat.composer.text = "Notify me when the release note is done."
        await chat.composer.submit()
        let p = try XCTUnwrap(chat.model.outbox.pending.first)
        XCTAssertEqual(p.state, .sending)
        let bubble = try XCTUnwrap(c.frameOfRow("pending:\(p.clientId)"))
        let height = c.collectionView.contentSize.height, offset = c.collectionView.contentOffset.y
        let pendingCell: PendingBubbleCell? = cell("pending:\(p.clientId)", in: c)
        XCTAssertNotNil(pendingCell);  XCTAssertTrue(c.isPinnedToBottom)

        let i = try XCTUnwrap(chat.model.chat.rows.last?.i) + 1
        chat.model.chat.apply(.message(userRow(i, p.body.text, clientId: p.clientId)))
        await chat.until { c.frameOfRow("e\(i)") != nil }
        XCTAssertTrue(chat.model.outbox.pending.isEmpty)
        XCTAssertNil(c.frameOfRow("pending:\(p.clientId)"))
        XCTAssertEqual(try XCTUnwrap(c.frameOfRow("e\(i)")), bubble)               // the same place and size
        XCTAssertEqual(c.collectionView.contentSize.height, height, accuracy: 0.5)   // nothing under it moved
        XCTAssertEqual(c.collectionView.contentOffset.y, offset, accuracy: 0.5)
        let rowCell: UserBubbleCell? = cell("e\(i)", in: c)
        XCTAssertNotNil(rowCell)
    }

    func testTheRowBeforeTheAnswer() async throws {
        let chat = try await make();  let c = chat.controller
        chat.transport.box.withLock { $0.mode = .gated }
        chat.composer.text = "first"
        let submit = Task { await chat.composer.submit() }
        await chat.until { chat.transport.bodies.count == 1 }
        let p = try XCTUnwrap(chat.model.outbox.pending.first)
        let i = try XCTUnwrap(chat.model.chat.rows.last?.i) + 1
        chat.model.chat.apply(.message(userRow(i, "first", clientId: p.clientId)))
        chat.transport.release()
        await submit.value
        await chat.until { c.frameOfRow("e\(i)") != nil }
        XCTAssertTrue(chat.model.outbox.pending.isEmpty)
        XCTAssertFalse(c.rows.contains { $0.id.hasPrefix("pending:") })
        XCTAssertEqual(chat.model.chat.rows.filter { $0.kind == .user && $0.clientId == p.clientId }.count, 1)
    }

    func testARowAfterAGapKeepsTheBubbleUntilItIsDrawn() async throws {
        let chat = try await make();  let c = chat.controller
        chat.composer.text = "after a gap"
        await chat.composer.submit()
        let p = try XCTUnwrap(chat.model.outbox.pending.first)
        let i = try XCTUnwrap(chat.model.chat.rows.last?.i) + 5                   // frames were lost: the row waits for a resync
        chat.model.chat.apply(.message(userRow(i, "after a gap", clientId: p.clientId)))
        XCTAssertTrue(chat.model.outbox.pending.isEmpty)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertNotNil(c.frameOfRow("pending:\(p.clientId)"))                     // no flash while the row is not drawn
    }

    func testNoNetworkShowsNotSentAndRetryUsesTheSameId() async throws {
        let chat = try await make();  let c = chat.controller
        chat.transport.box.withLock { $0.mode = .offline }
        chat.composer.text = "hello"
        await chat.composer.submit()
        let p = try XCTUnwrap(chat.model.outbox.pending.first)
        XCTAssertEqual(p.state, .unknownResult)
        XCTAssertEqual(chat.composer.text, "")                                     // the text stays on the bubble, not in the box
        await chat.until { (self.cell("pending:\(p.clientId)", in: c) as PendingBubbleCell?)?.send?.state == .unknownResult }
        let failed: PendingBubbleCell = try XCTUnwrap(cell("pending:\(p.clientId)", in: c))
        XCTAssertEqual(failed.send?.state.text, "Not confirmed")
        XCTAssertTrue(haptics.contains(.send));  XCTAssertTrue(haptics.contains(.error))

        chat.transport.box.withLock { $0.mode = .accept }
        c.retrySend(p.clientId)
        await chat.until { chat.transport.bodies.count == 2 }
        XCTAssertEqual(chat.transport.bodies.map(\.clientId), [p.clientId, p.clientId])
        await chat.until { chat.model.outbox.pending.first?.state == .sending }
        XCTAssertEqual(chat.model.outbox.pending.first?.state, .sending)
    }

    func testTwoSendsKeepTheirOrder() async throws {
        let chat = try await make();  let c = chat.controller
        chat.composer.text = "one";  await chat.composer.submit()
        chat.composer.text = "two";  await chat.composer.submit()
        XCTAssertEqual(chat.transport.bodies.map(\.text), ["one", "two"])
        let ids = c.rows.map(\.id).filter { $0.hasPrefix("pending:") }
        XCTAssertEqual(ids, chat.model.outbox.pending.map { "pending:\($0.clientId)" })
    }

    func testAFailedTurnShowsItsLineAndRetry() async throws {
        let chat = try await make();  let c = chat.controller
        chat.model.chat.apply(.turn(TurnState(status: .failed, error: "The model is overloaded.")))
        await chat.until { c.frameOfRow("turn-error") != nil }
        XCTAssertEqual(c.rows.last?.id, "turn-error")
        c.retryTurn()
        await chat.until { chat.transport.box.withLock { $0.retries } == 1 }
        XCTAssertEqual(chat.transport.box.withLock { $0.retries }, 1)

        chat.transport.box.withLock { $0.retryStatus = 409 }
        c.retryTurn()
        await chat.until { if case .turnError(let t)? = c.rows.last { return t.contains("Retry failed:") } else { return false } }
        guard case .turnError(let text)? = c.rows.last else { return XCTFail("no line") }
        XCTAssertTrue(text.hasPrefix("The last turn failed: The model is overloaded."));  XCTAssertTrue(text.contains("Retry failed: a turn is running"))

        chat.model.chat.apply(.turn(TurnState(status: .interrupted, error: nil)))
        await chat.until { c.frameOfRow("turn-error") == nil }
        XCTAssertNil(c.frameOfRow("turn-error"))                                    // a Stop has no such line
    }

    func testStopFollowsTheTurnNotTheTap() async throws {
        let chat = try await make();  let composer = chat.composer
        chat.model.chat.apply(.turn(TurnState(status: .running, error: nil)))
        XCTAssertEqual(composer.rightButton, .stop)
        await composer.tapRightButton()
        XCTAssertEqual(chat.transport.box.withLock { $0.stops }, 1)
        XCTAssertEqual(composer.rightButton, .stop)                                // until the daemon says the turn ended
        chat.model.chat.apply(.turn(TurnState(status: .interrupted, error: nil)))
        XCTAssertEqual(composer.rightButton, .voice)
        chat.transport.box.withLock { $0.stopStatus = 409 }
        await composer.stop()                                                      // nothing runs: nothing happens
        XCTAssertNil(composer.notice)
        XCTAssertFalse(haptics.contains(.error))
    }

    func testTheEndOfAReplyPlaysTheSuccessHaptic() async throws {
        let env = try XCTUnwrap(AppEnvironment.scene(named: "streaming"))
        let model = AppModel(environment: env)
        await model.start()
        for _ in 0..<800 where !haptics.contains(.turnEnded) { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(haptics.filter { $0 == .turnEnded }.count, 1)
        XCTAssertFalse(haptics.contains(.error))
    }

    func testASendLeftOnTheDiskIsNotSentAgain() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        let transport = SendTransport(scene: dir)
        env.transport = transport
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("send-\(UUID().uuidString).sqlite")
        let before = Outbox(api: NeverAPI(), folder: env.outboxURL, hasClientId: { true })
        let p = before.enqueue(SendBody(text: "written before the app was closed", project: nil, images: [], files: [], clientId: nil))
        Outbox.waitForDisk()
        let model = AppModel(environment: env)
        await model.start()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.outbox.pending.map(\.clientId), [p.clientId])
        XCTAssertEqual(model.outbox.pending.first?.state, .unknownResult)                // an earlier launch: not confirmed
        XCTAssertTrue(transport.bodies.isEmpty)                                    // only the owner's tap sends it
    }

    // MARK: - Review E11 (d): Retry and Discard take a touch of at least 44 x 44 pt

    func testRetryAndDiscardHaveAHitAreaOf44Points() throws {
        let chatCell = PendingBubbleCell(frame: CGRect(x: 0, y: 0, width: 390, height: 200))
        chatCell.show(SendRow(PendingSend(clientId: "c1", body: SendBody(text: "hi", project: nil, images: [], files: [], clientId: "c1"),
                                          state: .unknownResult, createdAt: Date())))
        chatCell.layoutIfNeeded()
        for id in ["send-retry", "send-discard"] {
            let b = try XCTUnwrap(chatCell.contentView.subviews.first { $0.accessibilityIdentifier == id })
            XCTAssertLessThan(b.frame.height, 44)                                           // the look stays: 30 pt
            let above = CGPoint(x: b.frame.midX, y: b.frame.minY - 6)                       // 6 pt above it, inside the cell
            XCTAssertTrue(chatCell.contentView.hitTest(above, with: nil) === b, "\(id) takes no touch 6 pt above it")
        }
    }
}

/// An API with no network.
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
