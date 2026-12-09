import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// `unii` rows with those numbers.
func appRows(_ r: ClosedRange<Int>) -> [ChatRow] {
    r.map { ChatRow(i: $0, kind: .unii, text: "old reply \($0)", size: 12, project: nil, ref: nil, media: [], createdAt: 1_796_794_787_329, isError: nil, projectName: nil, clientId: nil) }
}

/// A transport that throws one URL error for each request, or holds each request until `release()`.
final class StuckTransport: HTTPTransport {
    private let state = Mutex<(code: URLError.Code?, waiting: [CheckedContinuation<Void, Never>], held: Bool)>((nil, [], false))
    init(failing code: URLError.Code) { state.withLock { $0.code = code } }
    init(holding: Bool) { state.withLock { $0.held = holding } }
    func release() { let w = state.withLock { s in defer { s.waiting = []; s.held = false }; return s.waiting }; w.forEach { $0.resume() } }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if state.withLock({ $0.held }) { await withCheckedContinuation { c in state.withLock { $0.waiting.append(c) } } }
        throw URLError(state.withLock { $0.code } ?? .timedOut)
    }
}

/// A scene's transport that counts each path and can hold the requests of chosen paths (until `release()`)
/// or never answer them (`never`).
final class GateTransport: HTTPTransport {
    private let inner: HTTPTransport
    private let state = Mutex<(counts: [String: Int], held: Set<String>, never: Set<String>, waiting: [CheckedContinuation<Void, Never>])>(([:], [], [], []))
    init(scene: String, never: Set<String> = []) {
        inner = FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true))
        state.withLock { $0.never = never }
    }
    func count(_ path: String) -> Int { state.withLock { $0.counts[path] ?? 0 } }
    func hold(_ path: String) { state.withLock { _ = $0.held.insert(path) } }
    func release() { let w = state.withLock { s in defer { s.waiting = []; s.held = [] }; return s.waiting }; w.forEach { $0.resume() } }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        let (held, never) = state.withLock { s in s.counts[path, default: 0] += 1; return (s.held.contains(path), s.never.contains(path)) }
        if never { try await Task.sleep(for: .seconds(3600)); throw CancellationError() }
        if held { await withCheckedContinuation { c in state.withLock { $0.waiting.append(c) } } }
        return try await inner.send(request)
    }
}

@MainActor
final class AppModelTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("app-model-\(UUID().uuidString).sqlite")

    /// A model on a scene of the app bundle, with its own cache (seeded with `cached`).
    private func model(scene: String, cached: [ChatRow] = [], transport: HTTPTransport? = nil) throws -> AppModel {
        var env = try XCTUnwrap(AppEnvironment.scene(named: scene))
        env.cacheURL = cacheURL
        if let transport { env.transport = transport }
        try ChatCache(url: cacheURL).upsert(cached)
        return AppModel(environment: env)
    }

    private var cache: ChatCache { try! ChatCache(url: cacheURL) }

    /// Review Focus 4: the Mac revoked this iPhone while the app was in the background.
    func testARevokedPhoneGoesToPairingWithTheAddressKeptAndNoOldRows() async throws {
        let m = try model(scene: "revoked", cached: appRows(1...60))            // whoami answers {"kind":"owner"}
        await m.start()
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"));  XCTAssertTrue(m.chat.rows.isEmpty)
        XCTAssertTrue(cache.tail(limit: 60).isEmpty)
        XCTAssertNil(m.environment.credentials.read())
        XCTAssertNil(m.facts)
    }

    func testAnUnreachableMacKeepsTheCachedRows() async throws {
        let m = try model(scene: "chat", cached: appRows(1...60), transport: StuckTransport(failing: .timedOut))
        await m.start()
        XCTAssertEqual(m.phase, .ready);  XCTAssertEqual(m.chat.rows.count, 60)
        XCTAssertEqual(m.lastUnreachable, .timedOut)
        XCTAssertNotNil(m.environment.credentials.read())
    }

    func testStartDrawsTheCacheBeforeAnyAnswer() async throws {
        let held = StuckTransport(holding: true)
        let m = try model(scene: "chat", cached: appRows(1...80), transport: held)
        let started = Task { await m.start() }
        for _ in 0..<200 where m.chat.rows.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(m.chat.rows.map(\.i), Array(21...80))                     // no answer yet
        held.release()
        await started.value
    }

    func testAPairedSceneIsReadyWithItsFactsAndRows() async throws {
        let m = try model(scene: "chat")
        await m.start()
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(m.facts?.deviceId, "dev-scene")
        XCTAssertFalse(m.chat.rows.isEmpty)
        XCTAssertNotNil(m.client)
    }

    func testPairingKeepsTheCredentialInTheStoreAndTheAddressInTheDefaults() async throws {
        let m = try model(scene: "pairing")
        await m.start()
        XCTAssertEqual(m.phase, .pairing(address: nil))
        try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(m.environment.credentials.read(), "v2.dev-scene.sig")
        XCTAssertEqual(m.environment.defaults.string(forKey: AppModel.addressKey), "http://mini.tail1a2b.ts.net:3456")
        // The credential is never in the defaults or the cache.
        for (_, value) in m.environment.defaults.dictionaryRepresentation() { XCTAssertFalse("\(value)".contains("v2.dev-scene.sig")) }
        XCTAssertFalse(try Data(contentsOf: cacheURL).range(of: Data("v2.dev-scene.sig".utf8)) != nil)
    }

    func testAWrongCodeThrowsAndStaysOnPairing() async throws {
        let m = try model(scene: "pairing")
        await m.start()
        do {
            try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ZZZZ2222")
            XCTFail("no error")
        } catch {
            XCTAssertEqual(AppModel.pairingMessage(for: error, address: DaemonAddress("mini.tail1a2b.ts.net:3456")!),
                           "That code is not correct, or it is too old. Make a new code on the Mac.")
        }
        XCTAssertEqual(m.phase, .pairing(address: nil))
        XCTAssertNil(m.environment.credentials.read())
    }

    func testThePairingMessages() {
        let a = DaemonAddress("mini.tail1a2b.ts.net:3456")!
        XCTAssertEqual(AppModel.pairingMessage(for: DaemonError.http(status: 429, error: "too_many_tries"), address: a), "Too many tries. Wait one minute.")
        XCTAssertEqual(AppModel.pairingMessage(for: DaemonError.unreachable(.cannotConnectToHost), address: a), "Cannot reach mini.tail1a2b.ts.net.")
        XCTAssertEqual(AppModel.pairingMessage(for: PairingInput.Problem.badCode, address: a), "That code is not correct, or it is too old. Make a new code on the Mac.")
        XCTAssertEqual(AppModel.pairingMessage(for: DaemonError.redirected(status: 302), address: a), "The Mac's address sent the app to another address.")
        XCTAssertEqual(AppModel.plainHTTPWarning(DaemonAddress("http://203.0.113.9:3456")!), "This address uses plain HTTP on a public network. Other people can read the traffic.")
        XCTAssertNil(AppModel.plainHTTPWarning(a))
    }

    /// Review C3: a check runs in its own task, one at a time. Ten `.closed` in a row while one runs give no other.
    func testTenClosedLinksInARowGiveOneCheck() async throws {
        let gate = GateTransport(scene: "chat")
        let m = try model(scene: "chat", transport: gate)
        await m.start()
        let before = gate.count("/api/whoami")
        gate.hold("/api/whoami")
        for _ in 0..<10 { m.linkChanged(.closed) }
        for _ in 0..<200 where gate.count("/api/whoami") == before { try await Task.sleep(for: .milliseconds(5)) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(gate.count("/api/whoami"), before + 1)
        gate.release()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(gate.count("/api/whoami"), before + 1)
        XCTAssertEqual(m.phase, .ready)
    }

    func testDisconnectWipesTheCacheAndKeepsTheAddress() async throws {
        let m = try model(scene: "chat")
        await m.start()
        XCTAssertFalse(cache.tail(limit: 60).isEmpty)
        await m.disconnect()
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertTrue(m.chat.rows.isEmpty);  XCTAssertTrue(cache.tail(limit: 60).isEmpty)
        XCTAssertNil(m.environment.credentials.read());  XCTAssertNil(m.client)
    }
}
