import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A built-in node whose sign-out answers `result`, or never (`hangs`).
actor WipeTestNode: TailscaleNodeDriver {
    private(set) var signOuts = 0
    private var out: AsyncStream<TailscaleNodeEvent>.Continuation?
    private let result: Bool, hangs: Bool
    init(result: Bool = true, hangs: Bool = false) { self.result = result; self.hangs = hangs }
    func start() async throws -> AsyncStream<TailscaleNodeEvent> {
        let (s, c) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        out = c
        c.yield(.running(tailnet: "example.ts.net", address: "100.64.0.9"))
        return s
    }
    func stop() async { out?.finish(); out = nil }
    func signOut() async -> Bool {
        signOuts += 1
        out?.finish(); out = nil
        if hangs { try? await Task.sleep(for: .seconds(3600)) }
        return result
    }
}

/// Every path that ends on the pairing screen (Disconnect, a revoke, "Pair again") forgets this Mac on the phone:
/// the built-in node leaves the tailnet (security A4), and the files of that Mac go (security A5).
@MainActor
final class WipeLocalTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("wipe-\(UUID().uuidString).sqlite")

    private func model(scene: String = "chat", node: WipeTestNode) throws -> AppModel {
        var env = try XCTUnwrap(AppEnvironment.scene(named: scene))
        env.cacheURL = cacheURL
        env.defaults.set(true, forKey: TailscaleController.wantedKey)
        env.defaults.set(true, forKey: TailscaleController.signedInKey)
        let m = AppModel(environment: env)
        let defaults = env.defaults
        m.makeTailscale = { (TailscaleController(node: node, defaults: defaults), StandInTailscaleRoute()) }
        return m
    }

    // MARK: - A4

    func testADisconnectSignsTheNodeOut() async throws {
        let node = WipeTestNode()
        let m = try model(node: node)
        await m.start()
        await m.disconnect()
        let count = await node.signOuts
        XCTAssertEqual(count, 1)
        XCTAssertEqual(m.tailscale?.signedIn, false)
        XCTAssertNil(m.tailscaleRemoveNotice)
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
    }

    func testARevokeSignsTheNodeOut() async throws {
        let node = WipeTestNode()
        let m = try model(scene: "revoked", node: node)
        await m.start()
        // The node comes up during the first connect: that connect stops, and the connect on the node's route gets the
        // revoke (security check 3, T1).
        await waitFor { m.phase != .ready }
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        await waitFor { m.tailscale?.signedIn == false }
        let count = await node.signOuts
        XCTAssertEqual(count, 1)
    }

    func testALogoutThatTheServerDidNotTakeAsksTheOwnerToRemoveTheNode() async throws {
        let m = try model(node: WipeTestNode(result: false))
        await m.start()
        await m.pairAgain()
        XCTAssertEqual(m.tailscaleRemoveNotice, "Remove dispatch-iphone in the Tailscale admin console.")
    }

    func testALogoutThatHangsEndsAtTheLimit() async throws {
        let m = try model(node: WipeTestNode(hangs: true))
        m.wipeSleep = { _ in }                              // the limit comes at once
        await m.start()
        let done = Task { await m.disconnect() }
        let timer = Task { try? await Task.sleep(for: .seconds(2)); done.cancel() }
        await done.value
        timer.cancel()
        XCTAssertEqual(m.tailscaleRemoveNotice, "Remove dispatch-iphone in the Tailscale admin console.")
        XCTAssertEqual(AppModel.tailscaleWipeLimit, .seconds(5))
    }

    // MARK: - A5

    /// The files of that Mac go: Chat's media (Caches/media), the Inbox files and their Quick Look copies (tmp/inbox-files),
    /// the Outbox's files, and the SQLite cache's rows.
    func testADisconnectRemovesEveryFileOfThatMac() async throws {
        let m = try model(node: WipeTestNode())
        await m.start()
        await waitFor { !m.chat.rows.isEmpty }
        let fm = FileManager.default
        let media = m.environment.mediaURL.appendingPathComponent("photo.png")
        let inbox = m.environment.inboxFilesURL.appendingPathComponent("drop-1/file-1/report.pdf")
        let quickLook = m.environment.inboxFilesURL.appendingPathComponent("drop-1/file-1/quicklook/report.pdf")
        let outbox = m.environment.outboxURL.appendingPathComponent("c-1.json")
        for url in [media, inbox, quickLook, outbox] {
            try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("x".utf8).write(to: url)
        }
        await m.disconnect()
        for url in [media, inbox, quickLook, outbox] { XCTAssertFalse(fm.fileExists(atPath: url.path), url.path) }
        XCTAssertTrue(try ChatCache(url: cacheURL).tail(limit: 10).isEmpty)
    }

    func testARevokeRemovesTheMedia() async throws {
        let m = try model(scene: "revoked", node: WipeTestNode())
        let media = m.environment.mediaURL.appendingPathComponent("revoked.png")
        try FileManager.default.createDirectory(at: m.environment.mediaURL, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: media)
        await m.start()
        await waitFor { m.phase != .ready }                 // the revoke can come in the connect on the node's route
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: media.path))
    }
}
