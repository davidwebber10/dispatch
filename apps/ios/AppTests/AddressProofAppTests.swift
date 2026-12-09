import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A scene's transport that records each request (its path and whether it had a cookie).
final class CookieLogTransport: HTTPTransport {
    private let inner: HTTPTransport
    private let log = Mutex<[(path: String, cookie: Bool)]>([])
    init(scene: String) {
        inner = FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true))
    }
    var entries: [(path: String, cookie: Bool)] { log.withLock { $0 } }
    func count(_ path: String) -> Int { entries.filter { $0.path == path }.count }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        log.withLock { $0.append((request.url?.path ?? "", request.value(forHTTPHeaderField: "Cookie") != nil)) }
        return try await inner.send(request)
    }
}

/// Security A1 in the app: the scenes run on plain http over the direct route, so each client proves the address
/// before the cookie goes.
@MainActor
final class AddressProofAppTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("proof-\(UUID().uuidString).sqlite")

    private func model(scene: String, transport: HTTPTransport) throws -> AppModel {
        var env = try XCTUnwrap(AppEnvironment.scene(named: scene))
        env.cacheURL = cacheURL
        env.transport = transport
        return AppModel(environment: env)
    }

    /// A machine that answers a bad proof, and 401 to everything else: no cookie leaves, and the pairing stays.
    func testAHostileMachineGetsNoCookieAndCannotEndThePairing() async throws {
        let t = CookieLogTransport(scene: "not-my-mac")
        let m = try model(scene: "not-my-mac", transport: t)
        await m.start()
        await waitFor { m.proofProblem != nil }
        XCTAssertEqual(m.proofProblem, .notMyMac)
        XCTAssertEqual(m.status, .unreachable(mac: m.macName, .notMyMac))
        XCTAssertEqual(m.phase, .ready)
        XCTAssertNotNil(try m.environment.credentials.read())
        XCTAssertFalse(t.entries.isEmpty)
        for e in t.entries {
            XCTAssertFalse(e.cookie, "\(e.path) had the cookie")
            XCTAssertEqual(e.path, AddressProof.path)
        }
        // The owner's choice ends the pairing.
        await m.pairAgain()
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertNil(try m.environment.credentials.read())
    }

    /// The Mac proves itself once at the connect; the requests after it have the cookie; each foreground and each
    /// change of the network path proves again.
    func testTheMacProvesOnceAndAgainAtAForegroundAndAPathChange() async throws {
        let t = CookieLogTransport(scene: "chat")
        let m = try model(scene: "chat", transport: t)
        await m.start()
        await waitFor { m.facts != nil }
        XCTAssertEqual(t.count(AddressProof.path), 1)
        XCTAssertNil(m.proofProblem)
        let proofs = t.entries.filter { $0.path == AddressProof.path }
        XCTAssertTrue(proofs.allSatisfy { !$0.cookie })
        XCTAssertTrue(t.entries.filter { $0.path != AddressProof.path }.allSatisfy(\.cookie))

        await m.sceneBecameActive()
        await waitFor { t.count(AddressProof.path) == 2 }
        XCTAssertEqual(t.count(AddressProof.path), 2, "a foreground")

        let wifi = PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["192.168.1.1:0"])
        await m.pathChanged(up: true, signature: wifi)            // the first answer of the monitor
        await m.check()
        let after = t.count(AddressProof.path)
        await m.pathChanged(up: true, signature: wifi)            // the same path: the proof stays
        await m.check()
        XCTAssertEqual(t.count(AddressProof.path), after)
        await m.pathChanged(up: true, signature: PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["10.0.0.1:0"]))
        await m.check()
        XCTAssertEqual(t.count(AddressProof.path), after + 1, "another gateway")
    }

    /// The client that signed in counts as proven: the first connect after a pairing makes no proof.
    func testThePairingClientIsProven() async throws {
        let t = CookieLogTransport(scene: "pairing")
        let m = try model(scene: "pairing", transport: t)
        await m.start()
        try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")
        await waitFor { m.facts != nil }
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(t.count(AddressProof.path), 0)
        XCTAssertFalse(t.entries.first { $0.path == "/api/access/login" }?.cookie ?? true)
    }
}
