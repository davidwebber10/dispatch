import XCTest
import UIKit
import Synchronization
import DispatchKit
@testable import DispatchApp

/// Security check 3, T7: "Try again" sends one request at a time with a spacing of 6 s; the `whoami` after a sign-in
/// reads at most 64 KB; the status line's texts are short.
@MainActor
final class TryAgainAndStatusTests: XCTestCase {
    // MARK: - (a) "Try again"

    /// Three presses while an attempt runs: one attempt. A press inside the spacing waits for its end, it does not
    /// send at once.
    func testThePageTryAgainSendsOneAttemptAndKeepsTheSpacing() async throws {
        let load = ThreadPageLoad(pacer: RetryPacer(spacing: .milliseconds(800)))
        var starts: [ContinuousClock.Instant] = []
        load.retry = {
            starts.append(.now)
            try? await Task.sleep(for: .milliseconds(200))
        }
        load.problem = .unreachable
        load.tryAgain(); load.tryAgain(); load.tryAgain()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(load.pacer.running, "the button is not off while the attempt runs")
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(starts.count, 1, "presses while an attempt ran sent more attempts")
        XCTAssertFalse(load.pacer.running)
        load.tryAgain()                                         // 300 ms after the first start: inside the spacing
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(starts.count, 1, "a press inside the spacing sent at once")
        XCTAssertTrue(load.pacer.running)
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(starts.count, 2)
        if starts.count == 2 { XCTAssertGreaterThanOrEqual(starts[1] - starts[0], .milliseconds(800)) }
    }

    func testTheSpacingIsSixSeconds() {
        XCTAssertEqual(RetryPacer.spacing, .seconds(6))
    }

    /// The Connection sheet's "Try again" (a failed proof): presses in a row send one proof.
    func testTheSheetTryAgainSendsOneProof() async throws {
        let t = GateTransport(scene: "not-my-mac")
        var env = try XCTUnwrap(AppEnvironment.scene(named: "not-my-mac"))
        env.transport = t
        let m = AppModel(environment: env)
        await m.start()
        await waitFor { m.proofProblem != nil }
        let before = t.count(AddressProof.path)
        t.hold(AddressProof.path)
        let presses = (0..<4).map { _ in Task { await m.tryProofAgain() } }
        await waitFor { t.count(AddressProof.path) > before }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertTrue(m.proofRetry.running)
        t.release()
        for p in presses { await p.value }
        XCTAssertEqual(t.count(AddressProof.path) - before, 1, "presses in a row sent more proofs")
    }

    // MARK: - (b) The whoami after a sign-in

    final class LimitLog: HTTPTransport {
        let inner: HTTPTransport
        let limits = Mutex<[String: Int?]>([:])
        init(scene: String) {
            inner = FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true))
        }
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let path = request.url?.path ?? ""
            limits.withLock { if $0[path] == nil { $0[path] = .some(nil) } }
            return try await inner.send(request)
        }
        func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) {
            let path = request.url?.path ?? ""
            limits.withLock { if $0[path] == nil { $0[path] = limit } }
            return try await inner.send(request, limit: limit)
        }
    }

    func testTheWhoamiAfterASignInReadsAtMost64KB() async throws {
        let t = LimitLog(scene: "pairing")
        var env = try XCTUnwrap(AppEnvironment.scene(named: "pairing"))
        env.transport = t
        let m = AppModel(environment: env)
        await m.start()
        try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")
        let first = t.limits.withLock { $0["/api/whoami"] }
        XCTAssertEqual(first, .some(65_536), "the whoami of the sign-in has no 64 KB limit")
    }

    // MARK: - (c) The status texts

    /// Each status text in one line of the status line's font, at the default size and at the largest accessibility
    /// size (the widths go to the test log). At the default size each text fits in the room before the round buttons
    /// of Chat on an iPhone 17 Pro (402 pt).
    /// Review 1, finding 11: with two servers the line names the server in every state, also when the server's name is a
    /// word of the state ("Mac", "No", "Tailscale"); a state built with the name does not say it twice.
    func testTheStatusLineNamesTheServerInEveryState() {
        for name in ["Mac", "No", "Tailscale", "Dispatch", "Studio"] {
            let states: [ConnectionStatus] = [.unreachable(mac: name, .notMyMac), .unreachable(mac: name, .noNetwork), .unreachable(mac: name, .vpnOff),
                                              .unreachable(mac: name, .notRunning), .unreachable(mac: name, .oldDaemon), .unreachable(mac: name, .oldPairing)]
            for s in states { XCTAssertEqual(StatusLine.text(s, serverName: name), "\(name) · \(s.line)") }
            XCTAssertEqual(StatusLine.text(.connected(mac: name), serverName: name), name)
            XCTAssertEqual(StatusLine.text(.connecting(mac: name), serverName: name), "Connecting to \(name)")
            XCTAssertEqual(StatusLine.text(.unreachable(mac: name, .noAnswer), serverName: name), "\(name) does not answer")
        }
        // The daemon's own name differs from the owner's name: the owner's name comes first.
        XCTAssertEqual(StatusLine.text(.connected(mac: "studio-mac"), serverName: "Studio"), "Studio · studio-mac")
        XCTAssertEqual(StatusLine.text(.unreachable(mac: "Mac", .notMyMac), serverName: nil), "Not your Mac")
    }

    func testEachStatusTextFitsBeforeTheButtons() {
        let mac = "Mac mini"
        let texts: [ConnectionStatus] = [
            .connected(mac: mac), .connecting(mac: mac), .reconnecting(mac: mac),
            .unreachable(mac: mac, .noNetwork), .unreachable(mac: mac, .vpnOff), .unreachable(mac: mac, .noAnswer),
            .unreachable(mac: mac, .notRunning), .unreachable(mac: mac, .notMyMac), .unreachable(mac: mac, .oldDaemon),
            .unreachable(mac: mac, .oldPairing), .unreachable(mac: mac, .other("")),
            .unreachable(mac: mac, classify(.badServerResponse, address: DaemonAddress("http://192.168.1.20:3456")!, route: .direct, vpnUp: false)),
            .unreachable(mac: mac, classify(.serverCertificateUntrusted, address: DaemonAddress("http://192.168.1.20:3456")!, route: .direct, vpnUp: false)),
        ]
        let room = StatusLine.room(screenWidth: 402)
        func width(_ text: String, _ size: UIContentSizeCategory) -> CGFloat {
            let font = Theme.Text.status.font(compatibleWith: UITraitCollection(preferredContentSizeCategory: size))
            return ceil((text as NSString).size(withAttributes: [.font: font, .kern: Theme.Text.status.kern(for: font)]).width)
        }
        var open = Set(texts.map(\.line))
        for status in texts {
            let line = status.line
            let normal = width(line, .large), largest = width(line, .accessibilityExtraExtraExtraLarge)
            // "Open Tailscale" takes the room of the Servers caret, which hides then.
            let extra: CGFloat = status.showsOpenTailscale
                ? width("Open Tailscale", .large) + Theme.Metric.statusDotGap - Theme.Metric.serverCaret - Theme.Metric.serverCaretGap : 0
            print("STATUS-WIDTH \"\(line)\" default=\(Int(normal)) largest=\(Int(largest)) room=\(Int(room))")
            XCTAssertLessThanOrEqual(normal + extra, room, "\"\(line)\" does not fit at the default size")
            open.remove(line)
        }
        XCTAssertTrue(open.isEmpty)
    }
}
