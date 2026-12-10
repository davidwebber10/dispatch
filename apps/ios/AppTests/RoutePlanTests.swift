import XCTest
import Network
import Synchronization
import DispatchKit
@testable import DispatchApp

/// The route of a node that is "connected" but whose proxy is dead: a request through it never arrives anywhere.
/// `delay`: its configuration comes this late (a route change can come while a connect reads it).
struct DeadNodeRoute: DaemonRoute {
    var delay: Duration = .zero
    var kind: RouteKind { .tailscale }
    func configuration() async throws -> URLSessionConfiguration {
        if delay > .zero { try? await Task.sleep(for: delay) }
        let c = URLSessionConfiguration.ephemeral
        c.proxyConfigurations = [ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: 9))]
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.waitsForConnectivity = false
        return c
    }
    func proxy() async -> ProxyConfiguration? { nil }
}

/// Security check 3, T1: a client, its gate, its socket, its downloads and its thread page take their network from
/// one plan, made one time per connect from one read of the route. A route change retires the old client as a whole.
///
/// The machine at the Mac's address is `HostileServer` on a 100.64/10 address of this Mac (the Tailscale app): it
/// never proves. HTTP answers from the scene (as the Mac through the node), and it answers each proof with junk, so a
/// client on the direct route never sends the cookie. The socket is real: it takes the configuration of its plan.
/// The built-in route of a test: the Mac answers the proof; every other request goes to the gate (its holds and counts).
final class MacThroughTheNode: HTTPTransport, @unchecked Sendable {
    let gate: GateTransport, mac: HTTPTransport
    init(gate: GateTransport, mac: HTTPTransport) { self.gate = gate; self.mac = mac }
    private func to(_ r: URLRequest) -> HTTPTransport { r.url?.path == AddressProof.path ? mac : gate }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await to(request).send(request) }
    func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) { try await to(request).send(request, limit: limit) }
    func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse) {
        try await to(request).send(request, sent: sent)
    }
}

/// A route as `TailscaleRoute`: its configuration throws while the node is not signed in.
struct SwitchedNodeRoute: DaemonRoute {
    final class Flag: Sendable { let up = Mutex(true) }
    let flag: Flag
    var kind: RouteKind { .tailscale }
    func configuration() async throws -> URLSessionConfiguration {
        guard flag.up.withLock({ $0 }) else { throw URLError(.notConnectedToInternet) }
        return try await DeadNodeRoute().configuration()
    }
    func proxy() async -> ProxyConfiguration? { nil }
}

@MainActor
final class RoutePlanTests: XCTestCase {
    /// Security check 4, F4: "Pair again" or a revoke on the built-in route sets the direct route, so the next
    /// pairing (a Wi-Fi address) works with no new launch.
    func testPairAgainOnTheBuiltInRouteThenANewPairingOnTheDirectRoute() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("f4-\(UUID().uuidString).sqlite")
        env.transport = AppEnvironment.scene(named: "pairing")?.transport      // the Mac's routes and its sign-in
        env.defaults.set(true, forKey: TailscaleController.wantedKey)
        env.defaults.set(true, forKey: TailscaleController.signedInKey)
        let m = AppModel(environment: env)
        let node = TestTailscaleNode(runs: true), defaults = env.defaults
        let flag = SwitchedNodeRoute.Flag()
        m.makeTailscale = { (TailscaleController(node: node, defaults: defaults), SwitchedNodeRoute(flag: flag)) }
        await m.start()
        await waitFor(.seconds(5)) { m.clientRouteKind == .tailscale }
        XCTAssertEqual(m.clientRouteKind, .tailscale)
        await m.pairAgain()                                          // the node signs out
        flag.up.withLock { $0 = false }                              // as TailscaleRoute after a sign-out: no node
        XCTAssertEqual(m.route.kind, .direct, "the route stays built-in after Pair again")
        try await m.pair(address: DaemonAddress("192.168.1.20:3456")!, code: "ABCD2345", plainHTTPConfirmed: true)
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(m.route.kind, .direct)
    }

    static let junkProof = #"{"proof":"\#(String(repeating: "00", count: 32))"}"#
    /// The direct route reaches the machine that never proves (its proof is junk from the start: `model`).
    static func nodeDown(_ gate: GateTransport) { gate.answer(AddressProof.path, junkProof) }

    static func tailnetAddress() -> String? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return nil }
        defer { freeifaddrs(list) }
        for p in sequence(first: first, next: { $0.pointee.ifa_next }) {
            guard let a = p.pointee.ifa_addr, a.pointee.sa_family == UInt8(AF_INET), Int32(p.pointee.ifa_flags) & IFF_UP != 0 else { continue }
            var buf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(a, socklen_t(a.pointee.sa_len), &buf, socklen_t(buf.count), nil, 0, NI_NUMERICHOST) == 0 {
                let ip = String(decoding: buf.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
                if DaemonAddress("http://\(ip):3456")?.isTailnet == true { return ip }
            }
        }
        return nil
    }

    private func machine() async throws -> HostileServer {
        guard let ip = Self.tailnetAddress() else {
            throw XCTSkip("this Mac has no 100.64/10 address (the Tailscale app): the built-in route needs a tailnet address")
        }
        return try await HostileServer(prove: .junk, cookie: FixtureTransport.sceneCookie, host: ip)
    }

    /// The scene "chat" at the machine's address, the switch on and signed in, the node `node` on `route`.
    private func model(_ s: HostileServer, node: TestTailscaleNode, route: DaemonRoute = DeadNodeRoute()) throws -> (AppModel, GateTransport) {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("plan-\(UUID().uuidString).sqlite")
        let gate = GateTransport(scene: "chat")
        // The direct route reaches the machine that never proves: its proof is junk, so no client on it ever proves.
        // The built-in route reaches the Mac (multi-server review A9: plain http proves on the built-in route too).
        gate.answer(AddressProof.path, Self.junkProof)
        env.transport = gate
        env.nodeTransport = MacThroughTheNode(gate: gate, mac: FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent("chat", isDirectory: true)))
        env.connector = nil                                         // the socket: a real one
        env.defaults.set("http://\(s.host):\(s.port)", forKey: AppModel.addressKey)
        env.defaults.set(true, forKey: TailscaleController.wantedKey)
        env.defaults.set(true, forKey: TailscaleController.signedInKey)
        let m = AppModel(environment: env)
        let defaults = env.defaults
        m.makeTailscale = { (TailscaleController(node: node, defaults: defaults), route) }
        return (m, gate)
    }

    private func cookies(_ s: HostileServer) -> String {
        s.withCookie.map { "\($0.method) \($0.path)" }.joined(separator: ", ")
    }

    /// The reviewer's probe T5: the node goes down while a connect on the built-in route waits in its check. The
    /// client of that connect asks no proof; its socket must not take the direct route of now.
    func testTheNodeGoesDownDuringAConnect() async throws {
        let s = try await machine()
        defer { s.stop() }
        let node = TestTailscaleNode(runs: true)
        let (m, gate) = try model(s, node: node)
        gate.hold("/api/whoami")
        let start = Task { await m.start() }
        await waitFor(.seconds(5)) { m.clientRouteKind == .tailscale && gate.count("/api/whoami") >= 1 }
        XCTAssertEqual(m.clientRouteKind, .tailscale, "no client on the built-in route")
        Self.nodeDown(gate)
        await node.send(.needsLogin)                                 // the node is not connected any more
        await waitFor(.seconds(3)) { m.route.kind == .direct }
        XCTAssertEqual(m.route.kind, .direct)
        gate.release()                                               // the check of the built-in client ends
        try await Task.sleep(for: .seconds(2))
        XCTAssertTrue(s.withCookie.isEmpty, "the machine that never proved got the cookie: \(cookies(s))")
        XCTAssertEqual(s.requests.filter { $0.path == AddressProof.path }.count, 0)
        gate.release()
        await start.value
    }

    /// The route changes at each step of a connect of a client on the built-in route: during the read of its plan,
    /// before its check, during its check, after its check, and during the start of its socket. The machine that holds
    /// the address never gets a request with the cookie, and the client of the old plan does not stay.
    func testARouteChangeAtEachStepOfAConnectSendsNoCookie() async throws {
        enum Moment: String, CaseIterable { case reading, beforeCheck, duringCheck, afterCheck, socketStart }
        for moment in Moment.allCases {
            let s = try await machine()
            let node = TestTailscaleNode(runs: true)
            let (m, gate) = try model(s, node: node, route: DeadNodeRoute(delay: moment == .reading ? .milliseconds(500) : .zero))
            var fired = false
            let goDown: @MainActor () async -> Void = {
                Self.nodeDown(gate)
                await node.send(.needsLogin)
                await waitFor(.seconds(3)) { m.route.kind == .direct }
            }
            if moment == .duringCheck { gate.hold("/api/whoami") }
            m.onConnectStep = { step, kind in
                guard kind == .tailscale, !fired else { return }
                switch (moment, step) {
                case (.reading, .reading):
                    fired = true
                    Task { try? await Task.sleep(for: .milliseconds(150)); await goDown() }   // while the plan is read
                case (.beforeCheck, .planned), (.afterCheck, .checked), (.socketStart, .socket):
                    fired = true
                    await goDown()
                case (.duringCheck, .planned):
                    fired = true
                    let before = gate.count("/api/whoami")
                    Task {
                        await waitFor(.seconds(3)) { gate.count("/api/whoami") > before }      // the check waits for its answer
                        await goDown()
                        gate.release()
                    }
                default:
                    break
                }
            }
            let start = Task { await m.start() }
            await waitFor(.seconds(6)) { fired && m.route.kind == .direct }
            XCTAssertTrue(fired, "\(moment.rawValue): no connect on the built-in route reached the step")
            gate.release()
            try await Task.sleep(for: .seconds(2))
            gate.release()
            XCTAssertTrue(s.withCookie.isEmpty, "\(moment.rawValue): the machine that never proved got the cookie: \(cookies(s))")
            XCTAssertNotEqual(m.clientRouteKind, .tailscale, "\(moment.rawValue): the client of the old route stays")
            await start.value
            s.stop()
        }
    }
}
