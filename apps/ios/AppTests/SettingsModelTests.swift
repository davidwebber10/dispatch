import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A scene's answers, with some routes answered otherwise (`"<METHOD> <path>"` to a status and a body, or a URL
/// error), the hosts that give no answer, and a record of each request (method, host, path, body).
final class SettingsTransport: HTTPTransport {
    struct Seen: Equatable { var method: String; var host: String; var path: String; var body: String? }
    private let inner: HTTPTransport
    private let state = Mutex<(seen: [Seen], answers: [String: (Int, String)], failing: [String: URLError.Code], deadHosts: [String: URLError.Code])>(([], [:], [:], [:]))
    private let hostAnswers = Mutex<[String: (Int, String)]>([:])

    init(scene: String) {
        inner = FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true))
    }
    var seen: [Seen] { state.withLock { $0.seen } }
    func answer(_ key: String, _ status: Int, _ body: String) { state.withLock { $0.answers[key] = (status, body) } }
    func fail(_ key: String, _ code: URLError.Code) { state.withLock { $0.failing[key] = code } }
    /// `"<host> <METHOD> <path>"`: an answer of one host only.
    func answer(host: String, _ key: String, _ status: Int, _ body: String) { hostAnswers.withLock { $0["\(host) \(key)"] = (status, body) } }
    func noAnswer(from host: String, _ code: URLError.Code = .timedOut) { state.withLock { $0.deadHosts[host] = code } }
    func answerAgain(from host: String) { state.withLock { _ = $0.deadHosts.removeValue(forKey: host) } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let method = request.httpMethod ?? "GET", host = request.url?.host() ?? "", path = request.url?.path ?? ""
        let key = "\(method) \(path)"
        let (answer, code, dead) = state.withLock { s in
            s.seen.append(Seen(method: method, host: host, path: path, body: request.httpBody.map { String(decoding: $0, as: UTF8.self) }))
            return (s.answers[key], s.failing[key], s.deadHosts[host])
        }
        if let dead { throw URLError(dead) }
        if let (status, body) = hostAnswers.withLock({ $0["\(host) \(key)"] }) {
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        if let code { throw URLError(code) }
        if let (status, body) = answer {
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        return try await inner.send(request)
    }
}

@MainActor
final class SettingsModelTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("settings-\(UUID().uuidString).sqlite")

    private func app(_ transport: SettingsTransport) throws -> AppModel {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "settings"))
        env.cacheURL = cacheURL
        env.transport = transport
        return AppModel(environment: env)
    }

    private func started(_ transport: SettingsTransport = SettingsTransport(scene: "settings")) async throws -> (AppModel, SettingsModel) {
        let a = try app(transport)
        await a.start()
        await waitFor { a.facts != nil }
        let s = SettingsModel(app: a)
        await s.load()
        return (a, s)
    }

    // MARK: Show message text (the daemon owns it)

    func testShowTextWritesOneField() async throws {
        let t = SettingsTransport(scene: "settings")
        let (_, s) = try await started(t)
        XCTAssertEqual(s.showText, true)                                  // read from the daemon
        await s.setShowText(false)
        let puts = t.seen.filter { $0.method == "PUT" }
        XCTAssertEqual(puts.map(\.path), ["/api/settings/usage-limits"])
        XCTAssertEqual(puts.first?.body, #"{"notificationText":false}"#)
        XCTAssertEqual(s.showText, false)
        XCTAssertNil(s.showTextError)
    }

    func testAWriteThatFailsPutsTheSwitchBackAndSaysWhy() async throws {
        let t = SettingsTransport(scene: "settings")
        t.answer("PUT /api/settings/usage-limits", 500, #"{"error":"disk full"}"#)
        let (_, s) = try await started(t)
        await s.setShowText(false)
        XCTAssertEqual(s.showText, true)
        XCTAssertEqual(s.showTextError, "Not changed: disk full")
        t.fail("PUT /api/settings/usage-limits", .timedOut)
        await s.setShowText(false)
        XCTAssertEqual(s.showText, true)
        XCTAssertEqual(s.showTextError, "Not changed: the Mac does not answer.")
    }

    // MARK: The fallback address

    func testABadFallbackAddressIsRefused() async throws {
        let (a, s) = try await started()
        s.submitFallback("https://mac.example.com:3456")
        XCTAssertEqual(s.fallbackAddress, "https://mac.example.com:3456")
        XCTAssertNil(s.fallbackError)
        s.submitFallback("   ")
        XCTAssertEqual(s.fallbackAddress, "https://mac.example.com:3456")
        XCTAssertNotNil(s.fallbackError)
        s.submitFallback("https://mac.example.com:3456/dispatch")
        XCTAssertEqual(s.fallbackAddress, "https://mac.example.com:3456")
        XCTAssertEqual(s.fallbackError, AddressProblem.hasPath.text)
        s.submitFallback("mini.tail1a2b.ts.net:3456")                       // the first address again
        XCTAssertEqual(s.fallbackAddress, "https://mac.example.com:3456")
        XCTAssertEqual(s.fallbackError, SettingsModel.sameAddressText)
        s.submitFallback("")                                                // empty: no fallback
        XCTAssertEqual(s.fallbackAddress, "")
        XCTAssertNil(a.fallbackAddress)
    }

    /// Review F3: a Wi-Fi address, a `.local` name or plain http to a public host is refused, with its reason, and
    /// nothing is saved.
    func testAFallbackThatIsNotHTTPSOrTailscaleIsRefused() async throws {
        let (a, s) = try await started()
        for t in ["192.168.1.20:3456", "mini.local:3456", "http://203.0.113.9:3456"] {
            s.submitFallback(t)
            XCTAssertEqual(s.fallbackError, AddressProblem.fallbackNotSafe.text, t)
            XCTAssertNil(a.fallbackAddress, t)
            XCTAssertNil(a.environment.defaults.string(forKey: AppModel.fallbackKey), t)
        }
        s.submitFallback("100.100.1.2:3456")
        XCTAssertEqual(a.fallbackAddress?.url.absoluteString, "http://100.100.1.2:3456")
    }

    /// A Wi-Fi fallback kept by an older build is not used.
    func testAnOldWiFiFallbackIsDroppedAtLaunch() async throws {
        let (a, _) = try await started()
        a.environment.defaults.set("http://192.168.1.20:3456", forKey: AppModel.fallbackKey)
        XCTAssertNil(AppModel(environment: a.environment).fallbackAddress)
    }

    func testTheFallbackIsTriedAfterTwoChecksWithNoAnswer() async throws {
        let t = SettingsTransport(scene: "settings")
        let (a, s) = try await started(t)
        s.submitFallback("https://mac.example.com:3456")
        t.noAnswer(from: "mini.tail1a2b.ts.net")
        await a.check()
        XCTAssertEqual(a.client?.address.url.host(), "mini.tail1a2b.ts.net")     // one miss is not enough
        await a.check()
        await waitFor(.seconds(3)) { a.client?.address.url.host() == "mac.example.com" && a.lastUnreachable == nil }
        XCTAssertEqual(a.client?.address.url.host(), "mac.example.com")
        XCTAssertEqual(a.phase, .ready)
        XCTAssertTrue(a.usingFallback)
        XCTAssertTrue(t.seen.contains { $0.host == "mac.example.com" && $0.path == "/api/whoami" })
        XCTAssertNotNil(a.client)
        // Back to the first address at the next foreground.
        t.answerAgain(from: "mini.tail1a2b.ts.net")
        await a.sceneBecameActive()
        await waitFor(.seconds(3)) { a.client?.address.url.host() == "mini.tail1a2b.ts.net" }
        XCTAssertFalse(a.usingFallback)
    }

    /// Review F3: a 401 or another device id from the fallback address is "not my Mac": the credential, the cache
    /// and the screen stay, the app goes back to the first address and stops using the fallback for this launch.
    func testAnAnswerFromTheFallbackNeverClearsTheCredential() async throws {
        for answer in [(401, #"{"error":"auth_required"}"#), (200, #"{"kind":"owner","deviceId":"dev-other"}"#)] {
            let t = SettingsTransport(scene: "settings")
            let (a, s) = try await started(t)
            await waitFor { !a.chat.rows.isEmpty }
            let rows = a.chat.rows
            s.submitFallback("https://mac.example.com:3456")
            t.answer(host: "mac.example.com", "GET /api/whoami", answer.0, answer.1)
            t.noAnswer(from: "mini.tail1a2b.ts.net")
            await a.check()
            await a.check()
            await waitFor(.seconds(3)) { t.seen.contains { $0.host == "mac.example.com" && $0.path == "/api/whoami" } && !a.usingFallback && a.fallbackNotice != nil }
            XCTAssertEqual(a.phase, .ready)
            XCTAssertNotNil(try a.environment.credentials.read())
            XCTAssertEqual(a.chat.rows, rows)
            XCTAssertFalse(a.usingFallback)
            XCTAssertEqual(a.client?.address.url.host(), "mini.tail1a2b.ts.net")
            XCTAssertEqual(a.fallbackNotice, "The fallback address did not answer as your Mac.")
            // Not again in this launch.
            let before = t.seen.filter { $0.host == "mac.example.com" }.count
            await a.check()
            await a.check()
            try await Task.sleep(for: .milliseconds(200))
            XCTAssertEqual(t.seen.filter { $0.host == "mac.example.com" }.count, before)
        }
    }

    /// Review F3: the fallback goes at "Disconnect this iPhone", at a revoke, and at a new pairing.
    func testTheFallbackIsClearedAtDisconnectRevokeAndANewPairing() async throws {
        let (a, s) = try await started()
        s.submitFallback("https://mac.example.com:3456")
        await a.disconnectThisIPhone()
        XCTAssertNil(a.fallbackAddress)
        XCTAssertNil(a.environment.defaults.string(forKey: AppModel.fallbackKey))

        let t = SettingsTransport(scene: "settings")
        let (b, s2) = try await started(t)
        s2.submitFallback("https://mac.example.com:3456")
        t.answer("GET /api/whoami", 200, #"{"kind":"owner"}"#)              // revoked
        await b.check()
        XCTAssertEqual(b.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertNil(b.fallbackAddress)

        var env = try XCTUnwrap(AppEnvironment.scene(named: "pairing"))
        env.cacheURL = cacheURL
        let c = AppModel(environment: env)
        c.setFallbackAddress(DaemonAddress("https://mac.example.com:3456"))
        try await c.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")
        XCTAssertNil(c.fallbackAddress)
        XCTAssertNil(env.defaults.string(forKey: AppModel.fallbackKey))
    }

    /// Review F3: no network: the fallback is not tried.
    func testNoFallbackWithNoNetwork() async throws {
        let t = SettingsTransport(scene: "settings")
        let (a, s) = try await started(t)
        s.submitFallback("https://mac.example.com:3456")
        a.networkAvailable = false
        t.noAnswer(from: "mini.tail1a2b.ts.net")
        for _ in 0..<4 { await a.check() }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertFalse(t.seen.contains { $0.host == "mac.example.com" })
    }

    /// Review F4: the switches between the first and the fallback address. Each failed check of 100 (one each
    /// second of a stand-in clock) with no network gives no switch; with a network the switches keep at least 5 s
    /// apart, then two times longer up to 60 s.
    func testTheSwitchesKeepTheirPace() async throws {
        for (code, network) in [(URLError.Code.notConnectedToInternet, false), (.dataNotAllowed, false), (.timedOut, true)] {
            let t = SettingsTransport(scene: "settings")
            let (a, s) = try await started(t)
            var clock: Duration = .zero
            a.now = { clock }
            s.submitFallback("https://mac.example.com:3456")
            t.noAnswer(from: "mini.tail1a2b.ts.net", code)
            t.noAnswer(from: "mac.example.com", code)
            // A switch: a whoami (or a proof) to the other host (all that happened in one second of the clock has its time).
            var host = a.client?.address.url.host() ?? ""
            var read = t.seen.count
            var switches: [Duration] = []
            for _ in 0..<100 {
                clock += .seconds(1)
                await a.check()
                try await Task.sleep(for: .milliseconds(15))
                let seen = t.seen
                // On plain http the first request to an address is its proof (security A1).
                for r in seen[read...] where (r.path == "/api/whoami" || r.path == AddressProof.path) && r.host != host { switches.append(clock); host = r.host }
                read = seen.count
            }
            if !network {
                XCTAssertEqual(switches, [], "\(code)")
                continue
            }
            XCTAssertGreaterThan(switches.count, 2)
            for (i, pair) in zip(switches, switches.dropFirst()).enumerated() {
                let limit = min(Duration.seconds(5) * (1 << i), .seconds(60))
                XCTAssertGreaterThanOrEqual(pair.1 - pair.0, limit, "switch \(i + 1)")
            }
        }
    }

    // MARK: The name of the Mac

    func testTheNameOverride() async throws {
        let (a, s) = try await started()
        await waitFor { a.status == .connected(mac: "Mac mini") }
        s.macName = "Studio"
        XCTAssertEqual(a.status.line, "Studio")
        XCTAssertEqual(AppModel(environment: a.environment).macName, "Studio")   // it survives a restart
        s.macName = ""
        XCTAssertEqual(a.status.line, "Mac mini")
        XCTAssertEqual(s.macNamePlaceholder, "Mac mini")
    }

    // MARK: Tool calls

    func testToolCallsShownSurvivesARestart() async throws {
        let (a, s) = try await started()
        XCTAssertEqual(s.toolCalls, .hidden)
        s.toolCalls = .shown
        XCTAssertEqual(a.toolCalls, .shown)
        XCTAssertEqual(a.environment.defaults.string(forKey: AppModel.toolCallsKey), "shown")
        XCTAssertEqual(AppModel(environment: a.environment).toolCalls, .shown)
    }

    // MARK: Notifications

    func testTheNotificationStateTexts() {
        XCTAssertEqual(SettingsModel.notificationState(rowText: "On", buildHasPush: false, apnsConfigured: true),
                       "This build has no notifications. They need a paid Apple Developer team.")
        XCTAssertEqual(SettingsModel.notificationState(rowText: updateText, buildHasPush: true, apnsConfigured: nil), updateText)
        XCTAssertEqual(SettingsModel.notificationState(rowText: "On", buildHasPush: true, apnsConfigured: false),
                       "The Mac has no APNs key. Add it in Settings > Notifications on the Mac.")
        XCTAssertEqual(SettingsModel.notificationState(rowText: "Off", buildHasPush: true, apnsConfigured: true), "Off")
    }

    func testTheAPNsKeyStateIsReadFromTheMac() async throws {
        let t = SettingsTransport(scene: "settings")
        t.answer("GET /api/push/apns", 200, #"{"configured":false}"#)
        let (_, s) = try await started(t)
        XCTAssertEqual(s.apnsConfigured, false)
    }

    func testATestNotificationNamesEachDevice() async throws {
        let (_, s) = try await started()
        await s.sendTest()
        XCTAssertEqual(s.testResult, ["Sent to 1 device.", "iPad: Apple does not know this device's token any more. Open the app on it again."])
    }

    func testATestWithNoAPNsKeySaysWhatToDo() async throws {
        let t = SettingsTransport(scene: "settings")
        t.answer("POST /api/push/apns/test", 409, #"{"error":"apns_not_configured"}"#)
        let (_, s) = try await started(t)
        await s.sendTest()
        XCTAssertEqual(s.testResult, ["The Mac has no APNs key yet. Add one in Dispatch on the Mac: Settings › iPhone app."])
    }

    func testATestThatGetsNoAnswerSaysSo() async throws {
        let t = SettingsTransport(scene: "settings")
        t.fail("POST /api/push/apns/test", .timedOut)
        let (_, s) = try await started(t)
        await s.sendTest()
        XCTAssertEqual(s.testResult, ["Not sent: the Mac does not answer."])
    }

    // MARK: About

    func testTheVersions() async throws {
        let (_, s) = try await started()
        XCTAssertEqual(s.macVersion, "4.22.0")
        XCTAssertNil(s.macUpdateText)
        XCTAssertFalse(s.appVersion.isEmpty)
    }

    func testTheLicencesAreInTheBundle() throws {
        let text = try XCTUnwrap(LicensesView.text(includeTailscale: true))
        for name in ["Phosphor Icons", "WebRTC", "swift-markdown", "libtailscale"] { XCTAssertTrue(text.contains(name), name) }
        XCTAssertTrue(text.contains("MIT License"))
        XCTAssertTrue(text.contains("Apache License"))
        XCTAssertFalse(try XCTUnwrap(LicensesView.text(includeTailscale: false)).contains("libtailscale"))
        // Review F10g: the Go code that libtailscale builds in has its licences too.
        for name in ["The Go standard library", "\ntailscale.com v1.106.3 (LICENSE)", "golang.org/x/crypto", "golang.org/x/net", "gvisor.dev/gvisor",
                     "github.com/tailscale/wireguard-go", "PATENTS"] {
            XCTAssertTrue(text.contains(name), name)
        }
        XCTAssertFalse(text.contains("/Users/"))
    }
}
