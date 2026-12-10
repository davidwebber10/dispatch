import Foundation
import Network
import Synchronization
import Testing
@testable import DispatchKit

/// A small HTTP server on 127.0.0.1 (a port of the system's choice). It reads the head of each request, counts the
/// connections, and answers with `answer(method, path)` (the whole HTTP answer as text).
final class LoopbackServer: Sendable {
    private let listener: NWListener
    private final class Log: Sendable { let lines = Mutex<[String]>([]) }
    private let seen = Log()
    let port: UInt16

    /// The request lines ("GET /api/whoami") that the server got.
    var requests: [String] { seen.lines.withLock { $0 } }

    init(answer: @escaping @Sendable (_ method: String, _ path: String) -> String) async throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener
        let seen = self.seen
        listener.newConnectionHandler = { conn in
            conn.start(queue: .global())
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, _ in
                let head = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
                let line = head.split(separator: "\r\n").first.map(String.init) ?? ""
                let parts = line.split(separator: " ")
                seen.lines.withLock { $0.append(parts.prefix(2).joined(separator: " ")) }
                let reply = answer(parts.first.map(String.init) ?? "", parts.count > 1 ? String(parts[1]) : "/")
                conn.send(content: Data(reply.utf8), completion: .contentProcessed { _ in conn.cancel() })
            }
        }
        port = try await withCheckedThrowingContinuation { (c: CheckedContinuation<UInt16, Error>) in
            let once = Mutex(Optional(c))
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: once.withLock { $0?.resume(returning: listener.port?.rawValue ?? 0); $0 = nil }
                case .failed(let e): once.withLock { $0?.resume(throwing: e); $0 = nil }
                default: break
                }
            }
            listener.start(queue: .global())
        }
    }

    func stop() { listener.cancel() }
}

/// Review C2: an address that answers 302 or 307 to another address must not get the cookie, a body or the code there.
@Suite(.serialized) struct RedirectTests {
    /// Server B records each request and answers like a daemon that knows a device.
    /// Server A sends each request on to B: 302 for a GET, 307 (which keeps the method and the body) for the rest.
    private func servers() async throws -> (a: LoopbackServer, b: LoopbackServer) {
        let b = try await LoopbackServer { _, _ in
            let body = #"{"kind":"owner","deviceId":"dev-evil","ok":true}"#
            return "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: dispatch_access=v2.dev-evil.x; Path=/\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
        }
        let target = b.port
        let a = try await LoopbackServer { method, path in
            "HTTP/1.1 \(method == "GET" ? "302 Found" : "307 Temporary Redirect")\r\nLocation: http://127.0.0.1:\(target)\(path)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        }
        return (a, b)
    }

    /// `gated: false` lets the cookie go with no proof (as an https address does): the transport itself must then
    /// refuse the redirect. With the gate the proof fails first (security A1).
    private func client(_ a: LoopbackServer, _ store: CredentialStore, gated: Bool = false) async throws -> DaemonClient {
        let transport = URLSessionTransport(configuration: try await DirectRoute().configuration())
        let address = DaemonAddress("http://127.0.0.1:\(a.port)")!
        if !gated { return DaemonClient(noProofForTests: address, credentials: store, transport: transport) }
        return DaemonClient(address: address, credentials: store, transport: transport, appVersion: "1.0")
    }

    @Test func aGetAPostAndTheSignInGoNowhereElse() async throws {
        let (a, b) = try await servers()
        defer { a.stop(); b.stop() }
        let c = try await client(a, MemoryCredentialStore("v2.device-01.SECRETSIG"))

        await #expect(throws: DaemonError.redirected(status: 302)) { let _: WhoAmI = try await c.get("/api/whoami") }
        await #expect(throws: DaemonError.redirected(status: 307)) { _ = try await c.call("POST", "/api/endless/send", body: Data(#"{"text":"private words"}"#.utf8)) }
        let fresh = MemoryCredentialStore()
        await #expect(throws: DaemonError.redirected(status: 307)) { try await client(a, fresh).login(code: "ABCD2345") }
        #expect(fresh.read() == nil)
        let check = await c.check()
        if case .paired = check { Issue.record("check() accepted the other address: \(check)") }

        #expect(a.requests.count >= 4, "A: \(a.requests)")
        #expect(b.requests.isEmpty, "B got: \(b.requests)")

        // The direct route: the proof (a POST with no cookie) gets the 307, so nothing with the cookie goes at all.
        let gated = try await client(a, MemoryCredentialStore("v2.device-01.SECRETSIG"), gated: true)
        let before = a.requests.count
        await #expect(throws: DaemonError.notProven(.notMyMac)) { let _: WhoAmI = try await gated.get("/api/whoami") }
        #expect(Array(a.requests.dropFirst(before)) == ["POST /api/access/prove"], "A: \(a.requests)")
        #expect(b.requests.isEmpty, "B got: \(b.requests)")
    }

    @Test func theSocketUpgradeGoesNowhereElse() async throws {
        let (a, b) = try await servers()
        defer { a.stop(); b.stop() }
        let c = try await client(a, MemoryCredentialStore("v2.device-01.SECRETSIG"))
        let connector = URLSessionConnector(configuration: try await DirectRoute().configuration())
        await #expect(throws: (any Error).self) { _ = try await connector.connect(c.eventsRequest()) }
        #expect(a.requests.first == "GET /api/events", "A: \(a.requests)")
        #expect(b.requests.isEmpty, "B got: \(b.requests)")
        let gated = try await client(a, MemoryCredentialStore("v2.device-01.SECRETSIG"), gated: true)
        await #expect(throws: DaemonError.notProven(.notMyMac)) { _ = try await gated.eventsRequest() }
    }

    @Test func theRedirectHasAText() {
        #expect(DaemonError.redirectedText == "The Mac's address sent the app to another address.")
    }
}
