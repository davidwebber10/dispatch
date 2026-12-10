import XCTest
import WebKit
import Network
import DispatchKit
@testable import DispatchApp

/// Security check 3, T4: on plain http the thread page's web view proves the address itself, on its own network path,
/// before its store gets the cookie. A new web view (an empty store, the proxy of the plan, no cookie) loads an empty
/// document of the Mac's origin and sends the proof with `fetch`; only a good proof lets the cookie into that web
/// view's store, and that web view loads the page. On the direct route this comes after the client's own proof; on the
/// built-in route it is the only proof. A real `WKWebView` against `HostileServer` on 127.0.0.1.
@MainActor
final class WebViewProofTests: XCTestCase {
    static let cookie = "v2.iphone-0001.SIGNATUREsignature_-0123"
    /// A stand-in for the node's proxy that nothing serves. WebKit uses no proxy for loopback (and on the simulator it
    /// ignores the store's proxy, WebKit bug 268888): whether WebKit sends the page through the node's proxy is a
    /// device check (docs/ios-app.md, section 9). These tests assert what the web view's own proof decides.
    static let deadProxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: 9))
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

    private func server(_ prove: HostileServer.Prove, host: String = "127.0.0.1", port: UInt16? = nil) async throws -> HostileServer {
        let s = try await HostileServer(prove: prove, cookie: Self.cookie, host: host)
        servers.append(s)
        return s
    }

    private func client(_ s: HostileServer, route: RouteKind) async throws -> DaemonClient {
        let direct = URLSessionTransport(configuration: try await DirectRoute().configuration())
        // The built-in route: the client's own proof (multi-server review A9) goes through the node in the app, to the
        // Mac; here a stand-in answers it as the Mac. The web view's proof goes to the machine under test.
        let transport: HTTPTransport = route == .tailscale ? NodeProofTransport(inner: direct, cookie: Self.cookie) : direct
        return DaemonClient(address: DaemonAddress("http://\(s.host):\(s.port)")!, credentials: MemoryCredentialStore(Self.cookie),
                            transport: transport, appVersion: "1.0", route: route)
    }

    /// What the page did with each web view: the cookies of its store just before its release.
    @MainActor final class Watch {
        var made: [WKWebView] = []
        var cookiesAtRelease: [[HTTPCookie]] = []
    }

    private func page(_ c: DaemonClient, webProxy: ProxyConfiguration? = nil) -> (ThreadPage, Watch) {
        let p = ThreadPage(source: .init(connection: { RoutePlan.standIn(for: c, webProxy: webProxy) },
                                         url: { ThreadGroups.pageURL(address: $0, sessionId: "s1", terminalId: "t1") }))
        let watch = Watch()
        p.onWebView = { watch.made.append($0) }
        p.onRelease = { web in
            watch.cookiesAtRelease.append(await web.configuration.websiteDataStore.httpCookieStore.allCookies().filter { $0.name == "dispatch_access" })
        }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let w = window ?? UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        w.isHidden = false
        p.holder.frame = w.bounds
        w.addSubview(p.holder)
        window = w
        pages.append(p)
        return (p, watch)
    }

    private func wait(_ limit: Duration = .seconds(6), _ condition: () async -> Bool) async {
        let end = ContinuousClock.now + limit
        while ContinuousClock.now < end { if await condition() { return }; try? await Task.sleep(for: .milliseconds(20)) }
    }

    private func title(_ web: WKWebView?) async -> String? {
        guard let web else { return nil }
        return try? await web.evaluateJavaScript("document.title") as? String
    }

    private func origin(_ s: HostileServer) -> String { "http://\(s.host):\(s.port)" }

    // MARK: - (a) A good proof by the web view, then the page with the cookie

    func testTheBuiltInRouteProvesInTheWebViewBeforeTheCookie() async throws {
        let s = try await server(.good)
        let c = try await client(s, route: .tailscale)
        let (p, _) = page(c, webProxy: Self.deadProxy)
        await p.start()
        await wait { await self.title(p.web) == "hostile" }
        let t = await title(p.web)
        XCTAssertEqual(t, "hostile", "the page did not load")
        let firstGet = try XCTUnwrap(s.requests.firstIndex { $0.path.hasPrefix("/p/") })
        let before = Array(s.requests[..<firstGet])
        XCTAssertEqual(before.map(\.path), [AddressProof.path], "the requests before the page: \(before.map(\.path))")
        XCTAssertNil(before.first?.cookie, "the web view's proof carried the cookie")
        XCTAssertEqual(before.first?.origin, origin(s), "the proof did not come from the web view (no Origin of the page)")
        XCTAssertEqual(s.requests[firstGet].cookie, "dispatch_access=\(Self.cookie)")
        try await Task.sleep(for: .milliseconds(600))                // some 10 fragment changes: no new proof
        XCTAssertEqual(s.proofs.count, 1, "fragment changes proved again")
    }

    /// Security check 4, F3: on the built-in route a change of the network path starts the open page again: the old
    /// document goes, and a machine that does not prove gets no request with the cookie.
    func testAPathChangeOnTheBuiltInRouteChecksTheDocumentAgain() async throws {
        let s = try await server(.good)
        let c = try await client(s, route: .tailscale)
        let (p, watch) = page(c, webProxy: Self.deadProxy)
        let m = AppModel(environment: try XCTUnwrap(AppEnvironment.scene(named: "chat")))
        m.register(p)
        await m.pathChanged(up: true, signature: PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["192.168.1.1:0"]))
        await p.start()
        await wait { await self.title(p.web) == "hostile" }
        let old = try XCTUnwrap(p.web, "the page did not load")
        s.setProve(.junk)                                            // another network: another machine at the address
        let mark = s.requests.count
        await m.pathChanged(up: true, signature: PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["10.0.0.1:0"]))
        await wait { p.load.problem != nil }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(p.web === old, "the old document stays after a path change")
        XCTAssertTrue(old.url == nil || old.url?.absoluteString == "about:blank", "the old web view holds \(old.url?.absoluteString ?? "")")
        let late = Array(s.requests.dropFirst(mark))
        XCTAssertFalse(late.contains { $0.cookie != nil }, "a request with the cookie after the path change: \(late.map(\.path))")
        XCTAssertNotNil(p.load.problem, "no error state")
        XCTAssertEqual(watch.made.count, 2)
    }

    func testTheDirectRouteProvesTwoTimesBeforeTheCookie() async throws {
        let s = try await server(.good)
        let c = try await client(s, route: .direct)
        let (p, _) = page(c)
        await p.start()
        await wait { await self.title(p.web) == "hostile" }
        let firstGet = try XCTUnwrap(s.requests.firstIndex { $0.path.hasPrefix("/p/") }, "the page did not load")
        let before = Array(s.requests[..<firstGet])
        XCTAssertEqual(before.map(\.path), [AddressProof.path, AddressProof.path], "the requests before the page: \(before.map(\.path))")
        XCTAssertNil(before[0].origin, "the client's proof (URLSession) is the first check")
        XCTAssertEqual(before[1].origin, origin(s), "no proof by the web view")
        XCTAssertTrue(before.allSatisfy { $0.cookie == nil })
        XCTAssertEqual(s.requests[firstGet].cookie, "dispatch_access=\(Self.cookie)")
    }

    // MARK: - (b) A bad answer to the web view's proof: no cookie, the error state

    func testABadAnswerToTheWebViewsProofWritesNoCookie() async throws {
        let cases: [(HostileServer.Prove, ThreadPageProblem)] = [
            (.junk, .proof(.notMyMac)), (.garbage, .proof(.notMyMac)), (.notFound, .proof(.oldDaemon)),
            (.redirect, .unreachable), (.silent, .unreachable), (.huge, .proof(.notMyMac)),
        ]
        for (mode, problem) in cases {
            let s = try await server(mode)
            let c = try await client(s, route: .tailscale)
            let (p, watch) = page(c, webProxy: Self.deadProxy)
            let t0 = ContinuousClock.now
            await p.start()
            await wait { p.load.problem != nil }
            let took = ContinuousClock.now - t0
            try await Task.sleep(for: .milliseconds(400))
            XCTAssertEqual(p.load.problem, problem, "\(mode): the error state")
            XCTAssertLessThan(took, .seconds(5), "\(mode): the 3 s limit")
            XCTAssertTrue(s.withCookie.isEmpty, "\(mode): the machine got the cookie: \(s.withCookie.map(\.path))")
            XCTAssertTrue(s.pageLoads.isEmpty, "\(mode): the page loaded")
            XCTAssertEqual(s.proofs.count, 1, "\(mode): \(s.proofs.count) proofs")
            XCTAssertEqual(s.proofs.first?.origin, origin(s), "\(mode): the proof did not come from the web view")
            XCTAssertNil(p.web, "\(mode): the web view was not released")
            XCTAssertTrue(p.cookieWrites.isEmpty, "\(mode): the cookie went into a store")
            XCTAssertEqual(watch.made.count, 1)
            XCTAssertEqual(watch.cookiesAtRelease.count, watch.made.count, "\(mode): a web view was not released through the page")
            XCTAssertTrue(watch.cookiesAtRelease.allSatisfy(\.isEmpty), "\(mode): a store held the cookie")
            await p.close()
            s.stop()
        }
    }

    /// The direct route: the client's proof (URLSession) passes, the web view's proof fails (the two paths reach
    /// different machines). No cookie, the error state.
    func testTheDirectRouteNeedsTheWebViewsProofToo() async throws {
        let s = try await server(.goodWithoutOrigin)
        let c = try await client(s, route: .direct)
        let (p, watch) = page(c)
        await p.start()
        await wait { p.load.problem != nil }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        XCTAssertEqual(s.proofs.map { $0.origin == nil }, [true, false], "the order of the two proofs")
        XCTAssertTrue(s.withCookie.isEmpty, "the machine got the cookie: \(s.withCookie.map(\.path))")
        XCTAssertNil(p.web)
        XCTAssertTrue(watch.cookiesAtRelease.allSatisfy(\.isEmpty))
    }

    /// A hostile address gets no web view at all on the direct route: the client's proof is the first check (B1).
    func testTheDirectRouteMakesNoWebViewForAMachineThatDidNotProve() async throws {
        let s = try await server(.junk)
        let c = try await client(s, route: .direct)
        let (p, watch) = page(c)
        await p.start()
        await wait { p.load.problem != nil }
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        XCTAssertTrue(watch.made.isEmpty, "a web view for a machine that did not prove")
        XCTAssertEqual(s.proofs.count, 1)
        XCTAssertNil(s.proofs.first?.origin)
    }

    // MARK: - The built-in route proves again before each new document

    func testTheBuiltInRouteProvesAgainBeforeANewDocument() async throws {
        let s = try await server(.good)
        let c = try await client(s, route: .tailscale)
        let (p, watch) = page(c, webProxy: Self.deadProxy)
        await p.start()
        await wait { await self.title(p.web) == "hostile" }
        let first = try XCTUnwrap(p.web)
        XCTAssertEqual(s.proofs.count, 1)
        _ = try? await first.evaluateJavaScript("location.reload(); 1")
        await wait { p.web !== first && s.pageLoads.count == 2 }
        await wait { await self.title(p.web) == "hostile" }
        XCTAssertEqual(s.pageLoads.count, 2, "the reload did not load")
        XCTAssertEqual(s.proofs.count, 2, "the reload did not prove again")
        let second = try XCTUnwrap(s.requests.lastIndex { $0.path.hasPrefix("/p/") })
        let lastProof = try XCTUnwrap(s.requests.lastIndex { $0.path == AddressProof.path })
        XCTAssertLessThan(lastProof, second, "the new document loaded before its proof")
        XCTAssertFalse(p.web === first, "the new document is in the old web view")
        XCTAssertEqual(watch.made.count, 2)

        // A new document after a failed proof: the error state, and no cookie for it.
        s.setProve(.junk)
        let marked = s.requests.count
        _ = try? await p.web?.evaluateJavaScript("location.reload(); 1")
        await wait { p.load.problem != nil }
        XCTAssertEqual(p.load.problem, .proof(.notMyMac))
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertFalse(s.requests.dropFirst(marked).contains { $0.path.hasPrefix("/p/") }, "a page loaded after a failed proof")
    }

    /// "Try again" on the built-in route proves again in a new web view.
    func testTryAgainOnTheBuiltInRouteProvesAgain() async throws {
        let s = try await server(.junk)
        let c = try await client(s, route: .tailscale)
        let (p, _) = page(c, webProxy: Self.deadProxy)
        await p.start()
        await wait { p.load.problem != nil }
        XCTAssertEqual(s.proofs.count, 1)
        s.setProve(.good)
        await p.tryAgain()
        await wait { await self.title(p.web) == "hostile" }
        XCTAssertEqual(s.proofs.count, 2)
        XCTAssertEqual(s.pageLoads.count, 1)
        XCTAssertNil(p.load.problem)
    }
}

/// The node's path to the Mac, for the client's own proof (multi-server review A9): `POST /api/access/prove` gets the
/// Mac's answer, made here from the cookie; every other request goes to `inner`.
struct NodeProofTransport: HTTPTransport {
    let inner: HTTPTransport
    let cookie: String

    private func proof(_ r: URLRequest) -> (Data, HTTPURLResponse)? {
        guard r.httpMethod == "POST", r.url?.path == AddressProof.path, let body = r.httpBody,
              let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let nonce = json["nonce"] as? String,
              let hex = AddressProof.proofHex(cookieValue: cookie, nonce: nonce) else { return nil }
        let response = HTTPURLResponse(url: r.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        return (Data(#"{"proof":"\#(hex)"}"#.utf8), response)
    }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if let p = proof(request) { return p }
        return try await inner.send(request)
    }
    func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) {
        if let p = proof(request) { return p }
        return try await inner.send(request, limit: limit)
    }
    func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse) {
        if let p = proof(request) { return p }
        return try await inner.send(request, sent: sent)
    }
}
