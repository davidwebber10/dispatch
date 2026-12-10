import Foundation
import Network
import Synchronization
import Testing
@testable import DispatchKit

/// A server on 127.0.0.1 that answers each request with a head, then a large body in chunks with a pause between
/// them (a hostile machine that wants to fill the phone's memory). It counts the body bytes that the system took
/// from it before the phone closed the connection.
final class DrippingServer: Sendable {
    private let listener: NWListener
    private final class Count: Sendable { let n = Mutex(0) }
    private let sent = Count()
    let port: UInt16
    /// The body bytes that left the server (all connections).
    var bytesSent: Int { sent.n.withLock { $0 } }

    /// `contentLength`: send a Content-Length line of the whole body (else no length: the body ends at the close).
    init(bodySize: Int, chunk: Int = 16_384, pause: Duration = .milliseconds(2), contentLength: Bool) async throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener
        let sent = self.sent
        listener.newConnectionHandler = { conn in
            conn.start(queue: .global())
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                let length = contentLength ? "Content-Length: \(bodySize)\r\n" : ""
                let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\(length)Connection: close\r\n\r\n"
                conn.send(content: Data(head.utf8), completion: .contentProcessed { _ in })
                Task {
                    let piece = Data(repeating: UInt8(ascii: "A"), count: chunk)
                    var left = bodySize
                    while left > 0 {
                        let part = left >= chunk ? piece : piece.prefix(left)
                        let ok: Bool = await withCheckedContinuation { c in
                            conn.send(content: part, completion: .contentProcessed { e in c.resume(returning: e == nil) })
                        }
                        guard ok, conn.state == .ready else { break }
                        sent.n.withLock { $0 += part.count }
                        left -= part.count
                        try? await Task.sleep(for: pause)
                    }
                    conn.cancel()
                }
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

/// Security review 2, B4: a body read before a proof (the proof answer, the sign-in answer) stops at 4 KB.
@Suite(.serialized) struct AnswerLimitTests {
    static let cookie = "v2.iphone-0001.SIGNATUREsignature_-0123"
    static let twoMB = 2_000_000

    private func transport() async throws -> URLSessionTransport {
        URLSessionTransport(configuration: try await DirectRoute().configuration())
    }

    @Test func theLimitIs4KB() {
        #expect(AddressProof.answerLimit == 4096)
    }

    /// The transport stops at the limit and closes the connection: it takes at most 4 KB + 1 of 2 MB with no length.
    @Test func aBodyWithNoLengthStopsAtTheLimit() async throws {
        let server = try await DrippingServer(bodySize: Self.twoMB, contentLength: false)
        defer { server.stop() }
        let url = URL(string: "http://127.0.0.1:\(server.port)/api/access/prove")!
        let start = ContinuousClock.now
        do {
            _ = try await transport().send(URLRequest(url: url), limit: 4096)
            Issue.record("2 MB came back")
        } catch let e as AnswerTooLarge {
            #expect(e.taken <= 4097, "the transport took \(e.taken) bytes")
        }
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.bytesSent < Self.twoMB / 4, "the server sent \(server.bytesSent) bytes")
        #expect(ContinuousClock.now - start < .seconds(2))
    }

    /// A Content-Length over the limit stops before a byte of the body.
    @Test func aLengthOverTheLimitStopsAtOnce() async throws {
        let server = try await DrippingServer(bodySize: Self.twoMB, contentLength: true)
        defer { server.stop() }
        let url = URL(string: "http://127.0.0.1:\(server.port)/api/access/prove")!
        do {
            _ = try await transport().send(URLRequest(url: url), limit: 4096)
            Issue.record("2 MB came back")
        } catch let e as AnswerTooLarge {
            #expect(e.taken <= 4097, "the transport took \(e.taken) bytes")
        }
    }

    /// The proof answer of 2 MB: not the Mac, and the read stopped early.
    @Test func aProofAnswerOf2MBIsNotMyMac() async throws {
        let server = try await DrippingServer(bodySize: Self.twoMB, contentLength: false)
        defer { server.stop() }
        let store = MemoryCredentialStore(Self.cookie)
        let c = DaemonClient(address: DaemonAddress("http://127.0.0.1:\(server.port)")!, credentials: store, transport: try await transport(), appVersion: "1.0")
        #expect(await c.checkWhoami() == .notProven(.notMyMac))
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.bytesSent < Self.twoMB / 4, "the server sent \(server.bytesSent) bytes")
        #expect(store.read() == Self.cookie)
    }

    /// The sign-in answer of 2 MB: an answer that the app cannot read; no credential.
    @Test func aSignInAnswerOf2MBIsRefused() async throws {
        let server = try await DrippingServer(bodySize: Self.twoMB, contentLength: false)
        defer { server.stop() }
        let store = MemoryCredentialStore()
        let c = DaemonClient(address: DaemonAddress("http://127.0.0.1:\(server.port)")!, credentials: store, transport: try await transport(), appVersion: "1.0")
        await #expect(throws: DaemonError.badAnswer(DaemonError.tooLargeText)) { try await c.login(code: "ABCD2345") }
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.bytesSent < Self.twoMB / 4, "the server sent \(server.bytesSent) bytes")
        #expect(store.read() == nil)
    }

    /// A transport of a test (no limit of its own) still refuses an answer over the limit.
    @Test func theDefaultLimitOfATransport() async throws {
        let t = ScriptTransport { _ in (200, String(repeating: "A", count: 5000)) }
        await #expect(throws: AnswerTooLarge.self) { _ = try await t.send(URLRequest(url: URL(string: "http://x/")!), limit: 4096) }
        let (data, _) = try await t.send(URLRequest(url: URL(string: "http://x/")!), limit: 5000)
        #expect(data.count == 5000)
    }
}
