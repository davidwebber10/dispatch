import XCTest
import SwiftUI
import WebKit
import DispatchKit
@testable import DispatchApp

/// Security check 3, T2: nothing that carries the cookie stays alive while the app is suspended. At `.background` the
/// app drops the client's proof and discards the open thread page (its store's data, `about:blank`, release) inside a
/// background task; at `.active` the page opens again by the normal path (a proof first). `.inactive` (the app
/// switcher, a system alert, Face ID) keeps the page. A real `WKWebView` against `HostileServer` (the Mac at a plain
/// http address on the direct route).
@MainActor
final class SuspensionTests: XCTestCase {
    private var window: UIWindow?
    private var servers: [HostileServer] = []
    private var pages: [ThreadPage] = []

    override func tearDown() async throws {
        for p in pages { await p.close() }
        pages = []
        for s in servers { s.stop() }
        servers = []
        window?.isHidden = true
        window = nil
    }

    /// The scene "chat" at the server's plain http address, with the real transport (so the client's gate proves the
    /// address) and a socket that never connects.
    private func model() async throws -> (AppModel, HostileServer) {
        let s = try await HostileServer(prove: .good, cookie: FixtureTransport.sceneCookie)
        servers.append(s)
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("suspend-\(UUID().uuidString).sqlite")
        env.transport = nil
        env.connector = SilentConnector()
        env.defaults.set("http://\(s.host):\(s.port)", forKey: AppModel.addressKey)
        let m = AppModel(environment: env)
        m.makeTailscale = { nil }
        return (m, s)
    }

    private func page(_ m: AppModel) -> (ThreadPage, () -> [WKWebView]) {
        let p = ThreadPage(source: .init(connection: { [weak m] in m?.connection },
                                         url: { ThreadGroups.pageURL(address: $0, sessionId: "s1", terminalId: "t1") }))
        var made: [WKWebView] = []
        p.onWebView = { made.append($0) }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let w = window ?? UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        w.isHidden = false
        p.holder.frame = w.bounds
        w.addSubview(p.holder)
        window = w
        pages.append(p)
        m.register(p)
        return (p, { made })
    }

    private func wait(_ limit: Duration = .seconds(5), _ condition: () async -> Bool) async {
        let end = ContinuousClock.now + limit
        while ContinuousClock.now < end { if await condition() { return }; try? await Task.sleep(for: .milliseconds(20)) }
    }

    private func title(_ web: WKWebView?) async -> String? {
        guard let web else { return nil }
        return try? await web.evaluateJavaScript("document.title") as? String
    }

    private func accessCookies(_ web: WKWebView) async -> [HTTPCookie] {
        await web.configuration.websiteDataStore.httpCookieStore.allCookies().filter { $0.name == "dispatch_access" }
    }

    /// The requests after `mark`: the first one is a proof with no cookie, and each request with the cookie comes
    /// after a proof.
    private func provedFirst(_ s: HostileServer, after mark: Int, _ text: String) {
        let late = Array(s.requests.dropFirst(mark))
        XCTAssertEqual(late.first?.path, AddressProof.path, "\(text): the first request is not a proof: \(late.map(\.path))")
        XCTAssertNil(late.first?.cookie, "\(text): the proof carried the cookie")
        let firstCookie = late.firstIndex { $0.cookie != nil }
        let firstProof = late.firstIndex { $0.path == AddressProof.path }
        if let firstCookie { XCTAssertLessThan(firstProof ?? .max, firstCookie, "\(text): the cookie went before a proof") }
    }

    func testTheBackgroundDiscardsThePageAndTheForegroundOpensItAfterAProof() async throws {
        let (m, s) = try await model()
        await m.start()
        XCTAssertEqual(m.clientRouteKind, .direct)
        let (p, made) = page(m)
        await p.start()
        await wait { await self.title(p.web) == "hostile" }
        let first = try XCTUnwrap(p.web, "the page did not load")
        let tasks = FakeBackgroundTasks()
        let mark = s.requests.count
        await m.scenePhaseChanged(.background, tasks: tasks).value
        XCTAssertNil(p.web, "a web view stays in the background")
        XCTAssertEqual(tasks.begun, 1, "the discard ran outside a background task")
        XCTAssertEqual(tasks.ended, [1])
        let good = await m.client?.proofIsGood
        XCTAssertEqual(good, false, "the client keeps its proof in the background")
        for w in made() {
            let left = await accessCookies(w)
            XCTAssertTrue(left.isEmpty, "a store keeps the cookie in the background")
        }
        XCTAssertTrue(first.url == nil || first.url?.absoluteString == "about:blank", "the old document stays: \(first.url?.absoluteString ?? "")")
        try await Task.sleep(for: .seconds(1))
        XCTAssertFalse(s.requests.dropFirst(mark).contains { $0.cookie != nil }, "a request with the cookie after the background: \(s.requests.dropFirst(mark).map(\.path))")
        XCTAssertNil(p.web, "the page opened again in the background")
        let back = s.requests.count
        await m.scenePhaseChanged(.active, tasks: tasks).value
        await wait { await self.title(p.web) == "hostile" }
        let again = await title(p.web)
        XCTAssertEqual(again, "hostile", "the page did not open again at the foreground")
        XCTAssertFalse(p.web === first)
        provedFirst(s, after: back, "the foreground")
    }

    /// `.inactive` (the app switcher, a system alert, Face ID) keeps the page and its document.
    func testInactiveKeepsThePage() async throws {
        let (m, s) = try await model()
        await m.start()
        let (p, _) = page(m)
        await p.start()
        await wait { await self.title(p.web) == "hostile" }
        let web = try XCTUnwrap(p.web)
        let tasks = FakeBackgroundTasks()
        let loads = s.pageLoads.count
        await m.scenePhaseChanged(.inactive, tasks: tasks).value
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertTrue(p.web === web, "an inactive phase discarded the page")
        XCTAssertEqual(s.pageLoads.count, loads)
        XCTAssertEqual(tasks.begun, 0)
    }

    /// A wake in the background (a notification Reply) after a suspension: the client has no proof, so the Reply's
    /// send proves the address first.
    func testAReplyAfterTheBackgroundProvesFirst() async throws {
        let (m, s) = try await model()
        await m.start()
        let good = await m.client?.proofIsGood
        XCTAssertEqual(good, true)
        await m.scenePhaseChanged(.background, tasks: FakeBackgroundTasks()).value
        let mark = s.requests.count
        let made = await m.replyHandler()
        let handler = try XCTUnwrap(made)
        _ = await handler.reply("Ship it")
        XCTAssertTrue(s.requests.dropFirst(mark).contains { $0.method == "POST" && $0.path == "/api/endless/send" }, "the Reply sent nothing")
        provedFirst(s, after: mark, "the Reply")
    }

    /// Security check 4, F1, the reviewer's sequence: a glance at the app (the ping gets no pong), the background, the
    /// socket's reconnect time (fake: 1/100), then another network where another machine holds the address. The Reply
    /// sends no cookie to it; against the Mac it makes exactly one proof, then the send.
    func testAReplyAfterTheSocketsReconnectTimeInTheBackground() async throws {
        for hostile in [true, false] {
            let (m, s) = try await model()
            m.socketSleep = { try? await Task.sleep(for: $0 / 100) }
            await m.start()
            await m.scenePhaseChanged(.active).value
            await m.scenePhaseChanged(.inactive).value
            await m.scenePhaseChanged(.background, tasks: FakeBackgroundTasks()).value
            try await Task.sleep(for: .milliseconds(500))                 // 50 s of the socket's time: the glance's work ends
            let quiet = s.requests.count
            try await Task.sleep(for: .milliseconds(500))                 // 50 s more: nothing by itself in the background
            XCTAssertEqual(s.requests.count, quiet, "requests in the background: \(s.requests.dropFirst(quiet).map(\.path))")
            if hostile { s.setProve(.junk) }
            let mark = s.requests.count
            let made = await m.replyHandler()
            _ = await try XCTUnwrap(made).reply("Ship it")
            try await Task.sleep(for: .milliseconds(300))
            let late = Array(s.requests.dropFirst(mark))
            if hostile {
                XCTAssertFalse(late.contains { $0.cookie != nil }, "a cookie went to another machine: \(late.map(\.path))")
            } else {
                XCTAssertEqual(late.map(\.path), [AddressProof.path, "/api/endless/send"], "the Reply against the Mac")
                XCTAssertNil(late.first?.cookie)
            }
        }
    }

    /// A launch in the background (a Reply or a push wakes a process that never was active): the gate is not active.
    func testALaunchInTheBackgroundStartsNotActive() async throws {
        let s = try await HostileServer(prove: .good, cookie: FixtureTransport.sceneCookie)
        servers.append(s)
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("suspend-\(UUID().uuidString).sqlite")
        env.transport = nil
        env.connector = SilentConnector()
        env.defaults.set("http://\(s.host):\(s.port)", forKey: AppModel.addressKey)
        let m = AppModel(environment: env, active: false)
        m.makeTailscale = { nil }
        await m.start()
        try await Task.sleep(for: .milliseconds(300))
        let mark = s.requests.count
        for _ in 0..<2 {
            let made = await m.replyHandler()
            _ = await try XCTUnwrap(made).reply("Ship it")
        }
        XCTAssertEqual(s.requests.dropFirst(mark).map(\.path), [AddressProof.path, "/api/endless/send", AddressProof.path, "/api/endless/send"])
    }

    /// A launch in the background for a Reply (no client yet): its own client proves the address first.
    func testAReplyOfALaunchInTheBackgroundProvesFirst() async throws {
        let (m, s) = try await model()
        XCTAssertNil(m.client)
        let made = await m.replyHandler()
        let handler = try XCTUnwrap(made)
        _ = await handler.reply("Ship it")
        XCTAssertTrue(s.requests.contains { $0.method == "POST" && $0.path == "/api/endless/send" }, "the Reply sent nothing")
        provedFirst(s, after: 0, "the Reply of a background launch")
    }
}
