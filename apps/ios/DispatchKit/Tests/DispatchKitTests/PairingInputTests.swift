import Foundation
import Testing
@testable import DispatchKit

@Suite struct PairingInputTests {
    @Test func aTypedAddressAndCode() {
        let r = PairingInput.resolve(address: "mini.tail1a2b.ts.net:3456", code: "abcd-2345")
        #expect(r == .success(PairingLink(address: DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")))
    }

    @Test func aPairingLinkPastedInTheAddressFieldGivesBoth() {
        let r = PairingInput.resolve(address: " http://mini.tail1a2b.ts.net:3456/#code=WXYZ-2345 ", code: "")
        #expect(r == .success(PairingLink(address: DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, code: "WXYZ2345")))
    }

    @Test func aPairingLinkPastedInTheCodeFieldGivesBoth() {
        let r = PairingInput.resolve(address: "", code: "https://d.example.com/#code=ABCD-2345")
        #expect(r == .success(PairingLink(address: DaemonAddress("https://d.example.com")!, code: "ABCD2345")))
    }

    @Test func theProblemsAreNamed() {
        #expect(PairingInput.resolve(address: "  ", code: "ABCD-2345") == .failure(.noAddress))
        #expect(PairingInput.resolve(address: "mini:3456", code: "ABCD-234") == .failure(.badCode))
        #expect(PairingInput.resolve(address: "mini:3456", code: "ABCD-2340") == .failure(.badCode))
        #expect(PairingInput.resolve(address: "ftp://mini", code: "ABCD-2345") == .failure(.noAddress))
    }

    @Test func aScannedCodeIsALink() {
        #expect(PairingInput.scanned("http://192.168.1.20:3456/#code=ABCD-2345")?.code == "ABCD2345")
        #expect(PairingInput.scanned("hello") == nil)
    }

    @Test func theFixtureTransportCanAnswerByBody() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("fixture-body-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data(#"""
        {"POST /api/access/login":{"status":200,"body":{"ok":true},"headers":{"Set-Cookie":"dispatch_access=v2.scene.sig; Path=/"}},
         "POST /api/access/login {\"code\":\"ZZZZ2222\"}":{"status":401,"body":{"error":"bad_code"}}}
        """#.utf8).write(to: dir.appendingPathComponent("routes.json"))
        let store = MemoryCredentialStore()
        let c = DaemonClient(address: A, credentials: store, transport: FixtureTransport(directory: dir), appVersion: "1.0")
        await #expect(throws: DaemonError.http(status: 401, error: "bad_code")) { try await c.login(code: "ZZZZ2222") }
        #expect(store.read() == nil)
        try await c.login(code: "ABCD2345")
        #expect(store.read() == "v2.scene.sig")
    }

    @Test func theCheckTimesTheWhoami() async {
        guard case .paired(let f) = await client(MemoryCredentialStore("v2.device-01.sig")).check() else { Issue.record("not paired"); return }
        #expect(f.responseTime != nil)
    }
}
