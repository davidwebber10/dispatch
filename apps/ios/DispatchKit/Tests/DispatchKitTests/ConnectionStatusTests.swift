import Foundation
import Testing
@testable import DispatchKit

@Suite struct ConnectionStatusTests {
    @Test func eachStateHasALineWithText() {
        #expect(ConnectionStatus.connected(mac: "Mac mini").line == "Mac mini")
        #expect(ConnectionStatus.connecting(mac: "Mac mini").line == "Connecting to Mac mini")
        #expect(ConnectionStatus.reconnecting(mac: "Mac mini").line == "Reconnecting to Mac mini")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .noNetwork).line == "No network")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .vpnOff).line == "Tailscale off")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .noAnswer).line == "Mac mini does not answer")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .notRunning).line == "Dispatch is not running")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .vpnOff).showsOpenTailscale)
        #expect(!ConnectionStatus.unreachable(mac: "Mac mini", .noAnswer).showsOpenTailscale)
        #expect(!ConnectionStatus.connected(mac: "Mac mini").showsOpenTailscale)
    }

    /// Security A1: an address that did not prove that it is the Mac.
    @Test func aFailedProofHasItsOwnLine() {
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .notMyMac).line == "Not your Mac")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .oldDaemon).line == "Update Dispatch")
        #expect(ConnectionStatus.unreachable(mac: "Mac mini", .oldPairing).line == "Pair again")
        #expect(UnreachableReason(proof: .notMyMac) == .notMyMac)
        #expect(UnreachableReason(proof: .oldDaemon) == .oldDaemon)
        #expect(UnreachableReason(proof: .oldPairing) == .oldPairing)
        #expect(UnreachableReason(proof: .unreachable(.timedOut)) == nil)
    }

    @Test func noLineIsEmpty() {
        let all: [ConnectionStatus] = [.connected(mac: "m"), .connecting(mac: "m"), .reconnecting(mac: "m"),
                                       .unreachable(mac: "m", .noNetwork), .unreachable(mac: "m", .vpnOff), .unreachable(mac: "m", .noAnswer),
                                       .unreachable(mac: "m", .notRunning), .unreachable(mac: "m", .other("")), .unreachable(mac: "m", .other("Odd"))]
        for s in all { #expect(!s.line.trimmingCharacters(in: .whitespaces).isEmpty, "\(s)") }
        #expect(ConnectionStatus.unreachable(mac: "m", .other("")).line == "m does not answer")
        #expect(ConnectionStatus.unreachable(mac: "m", .other("Odd")).line == "Odd")
    }

    /// Security check 3, T7c: the status line is one short line (the whole text and the Connection sheet say more).
    @Test func theReasonsOfTheMacAreShort() {
        let A = DaemonAddress("http://192.168.1.20:3456")!
        #expect(classify(.badServerResponse, address: A, route: .direct, vpnUp: false) == .other("Unreadable answer"))
        #expect(classify(.serverCertificateUntrusted, address: A, route: .direct, vpnUp: false) == .other("Certificate not trusted"))
    }

    @Test func classifyRules() {
        let ts = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, lan = DaemonAddress("http://192.168.1.20:3456")!
        #expect(classify(.timedOut, address: ts, route: .direct, vpnUp: false) == .vpnOff)
        #expect(classify(.timedOut, address: ts, route: .direct, vpnUp: true) == .noAnswer)
        #expect(classify(.timedOut, address: ts, route: .tailscale, vpnUp: false) == .noAnswer)
        #expect(classify(.cannotConnectToHost, address: lan, route: .direct, vpnUp: false) == .notRunning)
        #expect(classify(.notConnectedToInternet, address: ts, route: .direct, vpnUp: false) == .noNetwork)
    }

    @Test func classifyTheOtherCases() {
        let ts = DaemonAddress("http://100.101.102.103:3456")!, lan = DaemonAddress("http://192.168.1.20:3456")!
        #expect(classify(.cannotConnectToHost, address: ts, route: .direct, vpnUp: true) == .notRunning)
        #expect(classify(.cannotConnectToHost, address: ts, route: .direct, vpnUp: false) == .vpnOff)
        #expect(classify(.cannotFindHost, address: ts, route: .direct, vpnUp: false) == .vpnOff)
        #expect(classify(.networkConnectionLost, address: ts, route: .direct, vpnUp: false) == .vpnOff)
        #expect(classify(.timedOut, address: lan, route: .direct, vpnUp: false) == .noAnswer)
        #expect(classify(.cannotFindHost, address: lan, route: .direct, vpnUp: true) == .noAnswer)
        guard case .other(let text) = classify(.badServerResponse, address: lan, route: .direct, vpnUp: false) else { Issue.record("not other"); return }
        #expect(!text.isEmpty)
    }

    @Test func theDirectRouteHasNoProxy() async throws {
        let r = DirectRoute()
        #expect(r.kind == .direct)
        #expect(await r.proxy() == nil)
        let c = try await r.configuration()
        #expect(c.httpCookieStorage == nil || c.httpShouldSetCookies == false)
    }

    @Test func theStatusComesFromTheLinkAndTheLastCheck() {
        #expect(ConnectionStatus.from(link: .open, hasOpened: true, unreachable: nil, mac: "m") == .connected(mac: "m"))
        #expect(ConnectionStatus.from(link: .connecting, hasOpened: false, unreachable: nil, mac: "m") == .connecting(mac: "m"))
        #expect(ConnectionStatus.from(link: .closed, hasOpened: false, unreachable: nil, mac: "m") == .connecting(mac: "m"))
        #expect(ConnectionStatus.from(link: .connecting, hasOpened: true, unreachable: nil, mac: "m") == .reconnecting(mac: "m"))
        #expect(ConnectionStatus.from(link: .closed, hasOpened: true, unreachable: .noAnswer, mac: "m") == .unreachable(mac: "m", .noAnswer))
        // An open socket wins over an older check that got no answer.
        #expect(ConnectionStatus.from(link: .open, hasOpened: true, unreachable: .noAnswer, mac: "m") == .connected(mac: "m"))
    }
}
