import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// Security check 4, F1: while the app is not active (from `.background` until `.active`) the gate keeps no proof.
/// Each request that needs a proof makes its own fresh proof first, and a good proof allows only that request.
@Suite struct InactiveGateTests {
    static let cookie = "v2.iphone-0001.SIGNATUREsignature_-0123"

    /// The Mac until `hostile` is set; then a machine that answers each proof with a wrong one. It keeps each request.
    final class Machine: Sendable {
        final class Flag: Sendable { let on = Mutex(false) }
        let flag = Flag()
        let transport: ScriptTransport
        func turnHostile() { flag.on.withLock { $0 = true } }
        init() {
            let flag = flag
            transport = ScriptTransport { r in
                guard r.url?.path == AddressProof.path else { return (200, #"{"kind":"owner","deviceId":"iphone-0001"}"#) }
                if flag.on.withLock({ $0 }) { return (200, #"{"proof":"\#(String(repeating: "00", count: 32))"}"#) }
                struct B: Decodable { var nonce: String }
                let nonce = (try? JSONDecoder().decode(B.self, from: r.httpBody ?? Data()))?.nonce ?? ""
                return (200, #"{"proof":"\#(AddressProof.proofHex(cookieValue: InactiveGateTests.cookie, nonce: nonce) ?? "")"}"#)
            }
        }
        var paths: [String] { transport.requests.map { ($0.url?.path ?? "") + ($0.value(forHTTPHeaderField: "Cookie") != nil ? " [COOKIE]" : "") } }
    }

    static func client(_ m: Machine, address: DaemonAddress = A, route: RouteKind = .direct) -> DaemonClient {
        DaemonClient(address: address, credentials: MemoryCredentialStore(cookie), transport: m.transport, appVersion: "1.0", route: route)
    }

    @Test func notActiveEachRequestProvesFirst() async throws {
        let m = Machine()
        let c = Self.client(m)
        _ = try await c.call("GET", "/api/whoami")                 // active: one proof, kept
        await c.setProofActive(false)
        #expect(await c.proofIsGood == false, "the gate keeps its proof when it is not active")
        let mark = m.transport.requests.count
        for _ in 0..<3 { _ = try await c.call("POST", "/api/endless/send") }
        let late = Array(m.paths.dropFirst(mark))
        #expect(late == [AddressProof.path, "/api/endless/send [COOKIE]", AddressProof.path, "/api/endless/send [COOKIE]",
                         AddressProof.path, "/api/endless/send [COOKIE]"], "\(late)")
        #expect(await c.proofIsGood == false, "a proof of a request that is not active was kept")
    }

    @Test func notActiveAMachineThatTurnsHostileGetsNoSecondCookie() async throws {
        let m = Machine()
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: m.transport, appVersion: "1.0", proofActive: false)
        _ = try await c.call("POST", "/api/endless/send")           // it proves once
        m.turnHostile()                            // another machine at the address now
        let before = m.transport.requests.filter { $0.value(forHTTPHeaderField: "Cookie") != nil }.count
        for _ in 0..<3 { _ = try? await c.call("POST", "/api/endless/send") }
        let after = m.transport.requests.filter { $0.value(forHTTPHeaderField: "Cookie") != nil }.count
        #expect(before == 1)
        #expect(after == before, "\(after - before) requests with the cookie went to the hostile machine: \(m.paths)")
    }

    @Test func activeAgainStartsWithNoProof() async throws {
        let m = Machine()
        let c = Self.client(m)
        _ = try await c.call("GET", "/api/whoami")
        await c.setProofActive(false)
        _ = try await c.call("GET", "/api/whoami")
        await c.setProofActive(true)
        #expect(await c.proofIsGood == false, "a proof is kept at the return to active")
        let mark = m.transport.requests.count
        _ = try await c.call("GET", "/api/whoami")
        _ = try await c.call("GET", "/api/whoami")
        #expect(Array(m.paths.dropFirst(mark)) == [AddressProof.path, "/api/whoami [COOKIE]", "/api/whoami [COOKIE]"], "\(m.paths.dropFirst(mark))")
    }

    /// Not active: an open socket stays open, a closed one does not connect again until `.active`.
    @Test func theSocketWaitsForActiveToConnectAgain() async {
        let first = FakeConnection()
        let connector = FakeConnector([.open(first), .open(FakeConnection())])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: Sleeper().function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        await s.setActive(false)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(!first.cancelled, "the open socket closed when the app went to the background")
        first.close()
        await states.wait { $0.count >= 3 }
        try? await Task.sleep(for: .milliseconds(200))
        #expect(connector.connects == 1, "the socket connected again while the app is not active")
        await s.reconnect()
        try? await Task.sleep(for: .milliseconds(100))
        #expect(connector.connects == 1, "a reconnect connected while the app is not active")
        await s.setActive(true)
        await waitUntil { connector.connects == 2 }
        #expect(connector.connects == 2, "no connect at .active")
        await s.stop()
    }

    @Test func httpsAndTheBuiltInRouteMakeNoProofWhenNotActive() async throws {
        for (text, route) in [("https://mac.example.com", RouteKind.direct), ("http://100.101.102.103:3456", .tailscale)] {
            let m = Machine()
            let c = Self.client(m, address: DaemonAddress(text)!, route: route)
            await c.setProofActive(false)
            for _ in 0..<3 { _ = try await c.call("POST", "/api/endless/send") }
            await c.setProofActive(true)
            _ = try await c.call("GET", "/api/whoami")
            #expect(m.transport.requests.filter { $0.url?.path == AddressProof.path }.count == 0, "\(text): a proof")
            #expect(m.transport.requests.filter { $0.value(forHTTPHeaderField: "Cookie") != nil }.count == 4)
        }
    }
}
