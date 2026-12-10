import XCTest
import WebKit
import Network
import Synchronization
import DispatchKit
@testable import DispatchApp

/// Security review 2, B1: the thread page renders no byte of a document from an address that did not prove that it
/// is the Mac, a drop of the proof discards the document and the cookie, and the cookie goes into a store only for a
/// new document after a good proof. A real `WKWebView` against `HostileServer` on 127.0.0.1.
@MainActor
final class ThreadPageTests: XCTestCase {
    static let cookie = "v2.iphone-0001.SIGNATUREsignature_-0123"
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

    /// A clock that a test moves (the proof's 10 minutes).
    final class Clock: Sendable {
        private let t = Mutex<Duration>(.zero)
        var now: Duration { t.withLock { $0 } }
        func advance(_ d: Duration) { t.withLock { $0 += d } }
    }

    private func server(_ prove: HostileServer.Prove, host: String = "127.0.0.1") async throws -> HostileServer {
        let s = try await HostileServer(prove: prove, cookie: Self.cookie, host: host)
        servers.append(s)
        return s
    }

    private func client(_ s: HostileServer, route: RouteKind = .direct, clock: Clock? = nil) async throws -> DaemonClient {
        let options = clock.map { c in ProofGate.Options(now: { c.now }) } ?? ProofGate.Options()
        let direct = URLSessionTransport(configuration: try await DirectRoute().configuration())
        return DaemonClient(address: DaemonAddress("http://\(s.host):\(s.port)")!, credentials: MemoryCredentialStore(Self.cookie),
                            transport: route == .tailscale ? NodeProofTransport(inner: direct, cookie: Self.cookie) : direct,
                            appVersion: "1.0", route: route, proofOptions: options)
    }

    /// A page in a visible window (a page out of a window may run its timers slowly).
    /// `webProxy`: the proxy of the client's plan (a client on the built-in route).
    private func page(_ client: @escaping @MainActor () -> DaemonClient?, webProxy: ProxyConfiguration? = nil) -> ThreadPage {
        let p = ThreadPage(source: .init(connection: { client().map { RoutePlan.standIn(for: $0, webProxy: webProxy) } },
                                         url: { ThreadGroups.pageURL(address: $0, sessionId: "s1", terminalId: "t1") }))
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let w = window ?? UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        w.isHidden = false
        p.holder.frame = w.bounds
        w.addSubview(p.holder)
        window = w
        pages.append(p)
        return p
    }

    private func wait(_ limit: Duration = .seconds(5), step: Duration = .milliseconds(20), _ condition: () async -> Bool) async {
        let end = ContinuousClock.now + limit
        while ContinuousClock.now < end { if await condition() { return }; try? await Task.sleep(for: step) }
    }

    private func title(_ web: WKWebView?) async -> String? {
        guard let web else { return nil }
        return try? await web.evaluateJavaScript("document.title") as? String
    }

    private func accessCookies(_ web: WKWebView) async -> [HTTPCookie] {
        await web.configuration.websiteDataStore.httpCookieStore.allCookies().filter { $0.name == "dispatch_access" }
    }

    /// The page of the hostile script loaded with the cookie. `discarded`: a web view was discarded on the way (a
    /// suspension): its load, if it had started, may leave with no cookie after its store was emptied; the load of the
    /// live page is the last one.
    private func loaded(_ p: ThreadPage, _ s: HostileServer, discarded: Bool = false) async {
        await wait { await self.title(p.web) == "hostile" }
        let t = await title(p.web)
        XCTAssertEqual(t, "hostile", "the page did not load")
        let cookie = "dispatch_access=\(Self.cookie)"
        let order = "the page loads, in order: \(s.pageLoads.map { $0.cookie == nil ? "no cookie" : "cookie" })"
        XCTAssertEqual((discarded ? s.pageLoads.last : s.pageLoads.first)?.cookie, cookie, order)
        XCTAssertTrue(s.pageLoads.allSatisfy { $0.cookie == nil || $0.cookie == cookie }, order)
    }

    // MARK: - (a) A failed proof: no document, no cookie, the error state

    func testAFailedProofLoadsNoDocumentAndSendsNoCookie() async throws {
        let s = try await server(.junk)
        let c = try await client(s)
        let p = page({ c })
        await p.start()
        await wait { p.load.problem != nil }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        XCTAssertTrue(s.pageLoads.isEmpty, "a GET of the page reached the machine: \(s.requests.map(\.path))")
        XCTAssertTrue(s.requests.allSatisfy { $0.method == "POST" && $0.path == AddressProof.path }, "\(s.requests.map(\.path))")
        XCTAssertTrue(s.withCookie.isEmpty, "the machine got the cookie")
        XCTAssertNil(p.web, "a web view was made before a proof")
    }

    // MARK: - (b) A drop discards the document and the cookie

    func testADropDiscardsTheDocumentAndTheCookie() async throws {
        let s = try await server(.good)
        let c = try await client(s)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let old = try XCTUnwrap(p.web)
        s.setProve(.junk)
        await c.forgetProof()                                       // the path monitor's call
        await wait { p.web !== old && p.load.problem != nil }
        XCTAssertFalse(p.web === old, "the old document stays in the screen")
        XCTAssertNil(p.web)
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        let url = old.url?.absoluteString
        XCTAssertTrue(url == nil || url == "about:blank", "the old web view still holds \(url ?? "")")
        let left = await accessCookies(old)
        XCTAssertTrue(left.isEmpty, "the old store keeps the cookie")
        let mark = s.withCookie.count
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(s.withCookie.count, mark, "a request with the cookie after the drop")
        XCTAssertEqual(s.pageLoads.count, 1)
    }

    /// The same drop while the machine proves again: a fresh document in a fresh web view (the calm reload); the old
    /// document's fragment changes do not bring the cookie back into the old store.
    func testADropWithAGoodProofLoadsAFreshDocument() async throws {
        let s = try await server(.good)
        let c = try await client(s)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let old = try XCTUnwrap(p.web)
        await c.forgetProof()
        await wait { p.web !== old && p.web != nil }
        XCTAssertFalse(p.web === old, "the old document stays in the screen")
        await wait { await self.title(p.web) == "hostile" }
        let t = await title(p.web)
        XCTAssertEqual(t, "hostile", "no new document after a good proof")
        try await Task.sleep(for: .milliseconds(500))
        let left = await accessCookies(old)
        XCTAssertTrue(left.isEmpty, "the old store got the cookie back")
        XCTAssertEqual(p.cookieWrites.filter { $0 == ObjectIdentifier(old) }.count, 1, "the old document got the cookie again")
        XCTAssertEqual(s.pageLoads.count, 2)
        XCTAssertNil(p.load.problem)
    }

    // MARK: - (c) A navigation that keeps the document never writes the cookie

    func testAFragmentNavigationNeverWritesTheCookie() async throws {
        let s = try await server(.good)
        let clock = Clock()
        let c = try await client(s, clock: clock)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let web = try XCTUnwrap(p.web)
        XCTAssertEqual(p.cookieWrites, [ObjectIdentifier(web)])
        try await Task.sleep(for: .milliseconds(500))             // some 10 fragment changes with a good proof
        XCTAssertEqual(p.cookieWrites, [ObjectIdentifier(web)], "a fragment change wrote the cookie")
        // The proof gets old (10 minutes): the next fragment change of the same document does not prove and write.
        clock.advance(.seconds(601))
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(p.cookieWrites.filter { $0 == ObjectIdentifier(web) }.count, 1, "the same document got the cookie again")
    }

    /// A proof that gets old (the gate's 10 minutes) is a drop: the page is discarded and loads fresh.
    func testAnOldProofDiscardsThePage() async throws {
        let s = try await server(.good)
        let clock = Clock()
        let c = try await client(s, clock: clock)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let old = try XCTUnwrap(p.web)
        clock.advance(.seconds(601))
        await wait { p.web !== old && p.web != nil }
        XCTAssertFalse(p.web === old)
        let left = await accessCookies(old)
        XCTAssertTrue(left.isEmpty)
    }

    /// A new client (a route or an address change) is a drop too: the old document goes, a fresh one loads with the
    /// new client after its own proof.
    func testANewClientDiscardsTheDocument() async throws {
        let a = try await server(.good), b = try await server(.good)
        let ca = try await client(a), cb = try await client(b)
        var current = ca
        let p = page({ current })
        await p.start()
        await loaded(p, a)
        let old = try XCTUnwrap(p.web)
        current = cb
        await p.clientChanged()
        await wait { await self.title(p.web) == "hostile" && !b.pageLoads.isEmpty }
        XCTAssertFalse(p.web === old)
        XCTAssertEqual(b.pageLoads.first?.cookie, "dispatch_access=\(Self.cookie)")
        let left = await accessCookies(old)
        XCTAssertTrue(left.isEmpty)
        let mark = a.withCookie.count
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(a.withCookie.count, mark, "the old address still gets the cookie")
    }

    // MARK: - B6: an open page keeps its proof (a renewal at minute 9, no drop)

    private func run(_ clock: ManualClock, from: Int = 0, to minutes: Int) async {
        for _ in (from * 2)..<(minutes * 2) {
            clock.advance(.seconds(30))
            try? await Task.sleep(for: .milliseconds(40))
        }
    }

    private func client(_ s: HostileServer, manual clock: ManualClock) async throws -> DaemonClient {
        DaemonClient(address: DaemonAddress("http://\(s.host):\(s.port)")!, credentials: MemoryCredentialStore(Self.cookie),
                     transport: URLSessionTransport(configuration: try await DirectRoute().configuration()),
                     appVersion: "1.0", proofOptions: clock.options)
    }

    func testAnOpenPageKeepsItsDocumentFor25Minutes() async throws {
        let s = try await server(.good)
        let clock = ManualClock()
        let c = try await client(s, manual: clock)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let web = try XCTUnwrap(p.web)
        let proofs = s.requests.filter { $0.path == AddressProof.path }.count
        await run(clock, to: 25)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(p.web === web, "the page was discarded")
        XCTAssertEqual(s.pageLoads.count, 1, "the page loaded again")
        let extra = s.requests.filter { $0.path == AddressProof.path }.count - proofs
        XCTAssertLessThanOrEqual(extra, 3)
        XCTAssertGreaterThanOrEqual(extra, 2, "no renewal")
        let kept = await accessCookies(web)
        XCTAssertEqual(kept.count, 1, "the cookie left the open page")
        XCTAssertNil(p.load.problem)
    }

    /// Security check 3, T5: a renewal that another machine answers with junk discards the page at once (before the
    /// proof's 10 minutes end); no request with the cookie reaches that machine after its answer.
    func testAWrongRenewalDropsThePageAtOnce() async throws {
        let s = try await server(.good)
        let clock = ManualClock()
        let c = try await client(s, manual: clock)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let web = try XCTUnwrap(p.web)
        s.setProve(.junk)
        await run(clock, to: 8)
        XCTAssertTrue(p.web === web, "a drop before the renewal")
        let proofs = s.requests.filter { $0.path == AddressProof.path }.count
        await run(clock, from: 8, to: 9)
        clock.advance(.seconds(30))                                  // 9:30, before the proof's own end
        await wait { s.requests.filter { $0.path == AddressProof.path }.count > proofs }
        let answered = s.requests.count
        await wait { p.web !== web }
        XCTAssertFalse(p.web === web, "no drop after a renewal that another machine answered")
        await wait { p.load.problem != nil }
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertFalse(s.requests.dropFirst(answered).contains { $0.cookie != nil }, "a request with the cookie after the junk answer")
    }

    func testAClosedPageMakesNoRenewal() async throws {
        let s = try await server(.good)
        let clock = ManualClock()
        let c = try await client(s, manual: clock)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        await p.close()
        let proofs = s.requests.filter { $0.path == AddressProof.path }.count
        await run(clock, to: 25)
        XCTAssertEqual(s.requests.filter { $0.path == AddressProof.path }.count, proofs, "a renewal with no page open")
    }

    // MARK: - Security check 3, T3: a close while the page opens

    /// The screen closes at 12 timings after the proof left (the reviewer's probe T1): each ends with no web view,
    /// no cookie in any store that the page made, no document, and no hold of the proof (no renewal in 20 minutes).
    func testACloseWhileThePageOpensEndsClean() async throws {
        for delay in [0, 0, 1, 2, 3, 5, 8, 12, 20, 40, 80, 150] {
            let s = try await server(.good)
            let clock = ManualClock()
            let c = try await client(s, manual: clock)
            let p = page({ c })
            var made: [WKWebView] = []
            p.onWebView = { made.append($0) }
            let t = Task { await p.start() }
            await wait(step: .milliseconds(1)) { !s.requests.isEmpty }          // the proof left
            if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
            await p.close()
            await t.value
            try? await Task.sleep(for: .milliseconds(1000))
            XCTAssertNil(p.web, "close \(delay) ms after the proof left: a web view stays")
            for w in made {
                let left = await accessCookies(w)
                XCTAssertTrue(left.isEmpty, "close \(delay) ms after the proof left: a store keeps the cookie")
                let url = w.url?.absoluteString
                XCTAssertTrue(url == nil || url == "about:blank", "close \(delay) ms after the proof left: a web view holds \(url ?? "")")
            }
            let proofs = s.requests.filter { $0.path == AddressProof.path }.count
            await run(clock, to: 20)
            try? await Task.sleep(for: .milliseconds(100))
            let renewals = s.requests.filter { $0.path == AddressProof.path }.count - proofs
            XCTAssertEqual(renewals, 0, "close \(delay) ms after the proof left: \(renewals) renewals in the 20 minutes after the close")
            XCTAssertNil(p.web, "close \(delay) ms after the proof left: a web view after 20 minutes")
        }
    }

    /// Security check 4, F5: a suspension and a resume while the web view proves the address. The old `open` ends with
    /// nothing; exactly one web view lives, and it holds the cookie only after its own proof.
    func testASuspendAndAResumeDuringTheWebViewsProof() async throws {
        for delay in [0, 790, 798, 802, 806, 810, 815, 820, 830, 850] {
            try await suspendAndResume(after: delay)
        }
    }

    private func suspendAndResume(after delay: Int) async throws {
        let s = try await server(.good)
        let c = try await client(s)
        _ = try await c.cookieValue()                                       // the client's proof is good
        s.setProve(.slow)
        let p = page({ c })
        var made: [WKWebView] = []
        p.onWebView = { made.append($0) }
        let proofs = s.proofs.count
        let t = Task { await p.start() }
        await wait(step: .milliseconds(1)) { s.proofs.count > proofs }      // the web view's proof left
        if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }   // around its answer (800 ms)
        await p.suspend()
        await p.resume()
        await t.value
        await loaded(p, s, discarded: true)
        try? await Task.sleep(for: .milliseconds(1000))
        let live = try XCTUnwrap(p.web)
        XCTAssertEqual(made.count, 2, "\(delay) ms: web views made: \(made.count)")
        for w in made where w !== live {
            let left = await accessCookies(w)
            XCTAssertTrue(left.isEmpty, "\(delay) ms: the discarded web view holds the cookie")
            XCTAssertNil(w.superview, "\(delay) ms: the discarded web view is still on screen")
            let url = w.url?.absoluteString
            XCTAssertTrue(url == nil || url == "about:blank", "\(delay) ms: the discarded web view holds \(url ?? "")")
        }
        XCTAssertEqual(p.cookieWrites.filter { $0 == ObjectIdentifier(live) }.count, 1)
        XCTAssertGreaterThanOrEqual(s.proofs.count - proofs, 2, "\(delay) ms: the new web view did not make its own proof")
    }

    // MARK: - Point 5

    /// An http redirect of the page to another host is cancelled: the other host gets no request.
    func testARedirectToAnotherHostIsCancelled() async throws {
        let s = try await server(.good)
        let other = try await server(.good)
        s.setRedirect("http://localhost:\(other.port)/p/s1/t/t1")
        let c = try await client(s)
        let p = page({ c })
        await p.start()
        await wait { !s.pageLoads.isEmpty }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(s.pageLoads.isEmpty)
        XCTAssertTrue(other.requests.isEmpty, "the other host got \(other.requests.map(\.path))")
    }

    /// The built-in Tailscale route, with no proxy (the node is down): nothing loads
    /// and nothing goes direct.
    func testTheBuiltInRouteWithNoProxyLoadsNothing() async throws {
        let s = try await server(.good)
        let c = try await client(s, route: .tailscale)
        let p = page({ c }, webProxy: nil)
        await p.start()
        await wait { p.load.problem != nil }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(p.load.problem, .unreachable)
        XCTAssertTrue(s.requests.isEmpty, "the page went direct: \(s.requests.map(\.path))")
    }

    /// The built-in route's proxy is dead, and the Mac's address is off-link (TEST-NET-3: nothing answers there; this
    /// machine's own LAN address would skip a proxy, probe P2 of security check 3). The web view's own proof gets no
    /// answer: the error state, and no cookie ever went into a store. Where WebKit uses the store's proxy (an iPhone),
    /// the proof's fetch fails at the dead proxy at once; on the simulator WebKit ignores that proxy (WebKit bug 268888),
    /// the fetch goes direct to an address where nothing answers, and the 3 s limit ends it. That WebKit sends the page
    /// through the proxy and never direct is the device check of docs/ios-app.md, section 9.
    func testTheBuiltInRouteWithADeadProxyNeverGoesDirect() async throws {
        let c = DaemonClient(address: DaemonAddress("http://203.0.113.1:3456")!, credentials: MemoryCredentialStore(Self.cookie),
                             transport: NodeProofTransport(inner: URLSessionTransport(configuration: try await DirectRoute().configuration()), cookie: Self.cookie),
                             appVersion: "1.0", route: .tailscale)
        let dead = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: 9))   // nothing listens on port 9
        let p = page({ c }, webProxy: dead)
        await p.start()
        await wait(.seconds(10)) { p.load.problem != nil }
        XCTAssertEqual(p.load.problem, .unreachable)
        XCTAssertTrue(p.cookieWrites.isEmpty, "the cookie went into a store")
        XCTAssertNil(p.web)
    }

    /// No new window, no back-forward gesture, a store of its own that is not kept.
    func testTheWebViewOpensNoWindowAndKeepsNothing() async throws {
        let s = try await server(.good)
        let c = try await client(s)
        let p = page({ c })
        await p.start()
        await loaded(p, s)
        let web = try XCTUnwrap(p.web)
        XCTAssertFalse(web.allowsBackForwardNavigationGestures)
        XCTAssertFalse(web.configuration.preferences.javaScriptCanOpenWindowsAutomatically)
        XCTAssertFalse(web.configuration.websiteDataStore.isPersistent)
        XCTAssertFalse(web.configuration.websiteDataStore === WKWebsiteDataStore.default())
        let before = s.requests.count
        _ = try? await web.evaluateJavaScript("window.open('/p/s1/t/t2'); 1")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(p.web === web)
        XCTAssertFalse(s.requests.dropFirst(before).contains { $0.path == "/p/s1/t/t2" }, "window.open loaded a page")
    }

    // MARK: - (4) A tap on a thread notification when the address did not prove

    func testANotificationOfAMachineThatDidNotProveOpensNoDocument() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "not-my-mac"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("page-\(UUID().uuidString).sqlite")
        let m = AppModel(environment: env)
        await m.start()
        await waitFor { m.proofProblem != nil }
        let t = await m.threadPage(terminalId: "t1", sessionId: "s1")
        XCTAssertNotNil(t, "the thread screen opens (with the error state)")
        let p = page({ [weak m] in m?.client })
        await p.start()
        await wait { p.load.problem != nil }
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        XCTAssertNil(p.web, "the thread page made a web view for a machine that did not prove")
    }
}

extension RoutePlan {
    /// The plan of a test's client: its route kind, a direct configuration, and `webProxy` for the web view. One plan
    /// object for each client (a new call makes the same values).
    @MainActor static func standIn(for client: DaemonClient, webProxy: ProxyConfiguration? = nil) -> PlannedClient {
        let c = URLSessionConfiguration.ephemeral
        return PlannedClient(client: client, plan: RoutePlan(kind: client.route, configuration: c, transport: URLSessionTransport(configuration: c),
                                                             connector: URLSessionConnector(configuration: c), webProxy: webProxy))
    }
}

/// A clock that a test moves, with the gate's long waits on it (a wait under 30 s, the 3 s limit of a proof, is real).
final class ManualClock: Sendable {
    private struct Sleeper { let until: Duration; let go: CheckedContinuation<Void, Never> }
    private let state = Mutex<(now: Duration, sleepers: [UUID: Sleeper])>((.zero, [:]))
    var now: Duration { state.withLock { $0.now } }

    func sleep(_ d: Duration) async {
        if d < .seconds(30) { try? await Task.sleep(for: d); return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                let due: Bool = state.withLock { s in
                    if Task.isCancelled { return true }
                    s.sleepers[id] = Sleeper(until: s.now + d, go: c)
                    return false
                }
                if due { c.resume() }
            }
        } onCancel: {
            state.withLock { $0.sleepers.removeValue(forKey: id) }?.go.resume()
        }
    }

    func advance(_ d: Duration) {
        let due: [Sleeper] = state.withLock { s in
            s.now += d
            let ready = s.sleepers.filter { $0.value.until <= s.now }
            for k in ready.keys { s.sleepers.removeValue(forKey: k) }
            return Array(ready.values)
        }
        for s in due { s.go.resume() }
    }

    var options: ProofGate.Options { ProofGate.Options(now: { self.now }, sleep: { await self.sleep($0) }) }
}
