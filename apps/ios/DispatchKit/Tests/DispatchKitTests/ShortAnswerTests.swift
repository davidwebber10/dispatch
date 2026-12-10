import Foundation
import Network
import Testing
@testable import DispatchKit

/// Security check 4, F7: the node's proxy never falls back to a direct connection, and a DELETE reads its answer
/// with a limit.
@Suite struct ShortAnswerTests {
    @Test func theNodesProxyHasNoFailover() throws {
        let p = try #require(DaemonProxy.socks(ip: "127.0.0.1", port: 41641, credential: "secret"))
        #expect(p.allowFailover == false)
        #expect(DaemonProxy.socks(ip: nil, port: 41641, credential: "secret") == nil)
        #expect(DaemonProxy.socks(ip: "127.0.0.1", port: nil, credential: "secret") == nil)
    }

    @Test func aCallStopsAtItsLimit() async throws {
        let t = RecordingTransport(byPath: ["/api/access/devices/d1": .json(200, String(repeating: "a", count: 10_000))])
        let c = DaemonClient(address: DaemonAddress("https://mac.example.com")!, credentials: MemoryCredentialStore(testCookie), transport: t, appVersion: "1.0")
        await #expect(throws: DaemonError.badAnswer(DaemonError.tooLargeText)) {
            _ = try await c.call("DELETE", "/api/access/devices/d1", limit: 4096)
        }
        _ = try await c.call("DELETE", "/api/access/devices/d1", limit: 64 * 1024)
    }
}
