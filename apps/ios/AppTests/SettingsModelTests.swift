import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A scene's answers, with some routes answered otherwise (`"<METHOD> <path>"` to a status and a body, or a URL
/// error), the hosts that give no answer, and a record of each request (method, host, path, body).
final class SettingsTransport: HTTPTransport {
    struct Seen: Equatable { var method: String; var host: String; var path: String; var body: String? }
    private let inner: HTTPTransport
    private let state = Mutex<(seen: [Seen], answers: [String: (Int, String)], failing: [String: URLError.Code], deadHosts: Set<String>)>(([], [:], [:], []))

    init(scene: String) {
        inner = FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true))
    }
    var seen: [Seen] { state.withLock { $0.seen } }
    func answer(_ key: String, _ status: Int, _ body: String) { state.withLock { $0.answers[key] = (status, body) } }
    func fail(_ key: String, _ code: URLError.Code) { state.withLock { $0.failing[key] = code } }
    func noAnswer(from host: String) { state.withLock { _ = $0.deadHosts.insert(host) } }
    func answerAgain(from host: String) { state.withLock { _ = $0.deadHosts.remove(host) } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let method = request.httpMethod ?? "GET", host = request.url?.host() ?? "", path = request.url?.path ?? ""
        let key = "\(method) \(path)"
        let (answer, code, dead) = state.withLock { s in
            s.seen.append(Seen(method: method, host: host, path: path, body: request.httpBody.map { String(decoding: $0, as: UTF8.self) }))
            return (s.answers[key], s.failing[key], s.deadHosts.contains(host))
        }
        if dead { throw URLError(.timedOut) }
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
        s.fallbackAddress = "192.168.1.20:3456"
        XCTAssertEqual(s.fallbackAddress, "http://192.168.1.20:3456")
        XCTAssertNil(s.fallbackError)
        s.fallbackAddress = "   "
        XCTAssertEqual(s.fallbackAddress, "http://192.168.1.20:3456")
        XCTAssertNotNil(s.fallbackError)
        s.fallbackAddress = "http://192.168.1.20:3456/dispatch"
        XCTAssertEqual(s.fallbackAddress, "http://192.168.1.20:3456")
        XCTAssertEqual(s.fallbackError, AddressProblem.hasPath.text)
        s.fallbackAddress = "mini.tail1a2b.ts.net:3456"                     // the first address again
        XCTAssertEqual(s.fallbackAddress, "http://192.168.1.20:3456")
        XCTAssertEqual(s.fallbackError, SettingsModel.sameAddressText)
        s.fallbackAddress = ""                                              // empty: no fallback
        XCTAssertEqual(s.fallbackAddress, "")
        XCTAssertNil(a.fallbackAddress)
    }

    func testAPublicPlainHTTPFallbackAsksFirst() async throws {
        let (a, s) = try await started()
        s.fallbackAddress = "http://203.0.113.9:3456"
        XCTAssertEqual(s.fallbackAddress, "")
        XCTAssertEqual(s.plainHTTPPending?.url.absoluteString, "http://203.0.113.9:3456")
        s.cancelPlainHTTP()
        XCTAssertNil(a.fallbackAddress)
        s.fallbackAddress = "http://203.0.113.9:3456"
        s.confirmPlainHTTP()
        XCTAssertEqual(a.fallbackAddress?.url.absoluteString, "http://203.0.113.9:3456")
        XCTAssertNil(s.plainHTTPPending)
    }

    func testTheFallbackIsTriedAfterTwoChecksWithNoAnswer() async throws {
        let t = SettingsTransport(scene: "settings")
        let (a, s) = try await started(t)
        s.fallbackAddress = "192.168.1.20:3456"
        t.noAnswer(from: "mini.tail1a2b.ts.net")
        await a.check()
        XCTAssertEqual(a.client?.address.url.host(), "mini.tail1a2b.ts.net")     // one miss is not enough
        await a.check()
        await waitFor(.seconds(3)) { a.client?.address.url.host() == "192.168.1.20" && a.lastUnreachable == nil }
        XCTAssertEqual(a.client?.address.url.host(), "192.168.1.20")
        XCTAssertEqual(a.phase, .ready)
        XCTAssertTrue(a.usingFallback)
        XCTAssertTrue(t.seen.contains { $0.host == "192.168.1.20" && $0.path == "/api/whoami" })
        // The same credential goes to the fallback.
        XCTAssertNotNil(a.client)
    }

    func testAFallbackSurvivesARestart() async throws {
        let (a, s) = try await started()
        s.fallbackAddress = "192.168.1.20:3456"
        let again = AppModel(environment: a.environment)
        XCTAssertEqual(again.fallbackAddress?.url.absoluteString, "http://192.168.1.20:3456")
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
    }
}
