import XCTest
import WebKit
import Network
import DispatchKit
@testable import DispatchApp

/// The one web view of the app: one cookie, for the Mac's host only, in a store that is not kept.
@MainActor
final class ThreadWebTests: XCTestCase {
    private let A = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!

    /// The cookies of a web view's store, after the cookie that `makeWebView` set arrived there (2 s at most).
    private func cookies(_ web: WKWebView, atLeast n: Int = 1) async -> [HTTPCookie] {
        var all: [HTTPCookie] = []
        for _ in 0..<40 {
            all = await web.configuration.websiteDataStore.httpCookieStore.allCookies()
            if all.count >= n { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return all
    }

    func testTheWebViewHasOneCookieForTheMacOnly() async {
        let s = ThreadWebScreen.makeWebView(address: A, credential: "v2.dev-1.sig", proxy: nil)
        let cookies = await cookies(s)
        XCTAssertEqual(cookies.map(\.name), ["dispatch_access"]);  XCTAssertEqual(cookies[0].domain, "mini.tail1a2b.ts.net");  XCTAssertFalse(s.configuration.websiteDataStore.isPersistent)
        XCTAssertEqual(cookies[0].value, "v2.dev-1.sig");  XCTAssertEqual(cookies[0].path, "/");  XCTAssertFalse(cookies[0].isSecure)
    }

    /// Review F10f: the tailnet proxy of the web view is for the Mac's host only; other hosts do not go through it.
    func testTheProxyIsForTheMacsHostOnly() {
        let proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: 1080))
        let web = ThreadWebScreen.makeWebView(address: A, credential: nil, proxy: proxy)
        let set = web.configuration.websiteDataStore.proxyConfigurations
        XCTAssertEqual(set.count, 1)
        XCTAssertEqual(set.first?.matchDomains, ["mini.tail1a2b.ts.net"])
    }

    func testAnHTTPSAddressGivesASecureCookie() async {
        let c = ThreadWebScreen.accessCookie(address: DaemonAddress("https://mini.tail1a2b.ts.net")!, value: "v2.dev-1.sig")
        XCTAssertEqual(c?.isSecure, true);  XCTAssertEqual(c?.domain, "mini.tail1a2b.ts.net")
        // `prepare` (what the screen uses) returns after the store has the cookie: no wait here.
        let s = await ThreadWebScreen.prepare(address: DaemonAddress("https://mini.tail1a2b.ts.net")!, credential: "v2.dev-1.sig", proxy: nil)
        let cookies = await s.configuration.websiteDataStore.httpCookieStore.allCookies()
        XCTAssertEqual(cookies.count, 1);  XCTAssertTrue(cookies[0].isSecure)
    }

    func testNoCredentialGivesNoCookie() async {
        let s = await ThreadWebScreen.prepare(address: A, credential: nil, proxy: nil)
        let cookies = await s.configuration.websiteDataStore.httpCookieStore.allCookies()
        XCTAssertTrue(cookies.isEmpty)
    }

    func testEachWebViewHasItsOwnStore() {
        let a = ThreadWebScreen.makeWebView(address: A, credential: "x", proxy: nil), b = ThreadWebScreen.makeWebView(address: A, credential: "x", proxy: nil)
        XCTAssertFalse(a.configuration.websiteDataStore === WKWebsiteDataStore.default())
        XCTAssertFalse(a.configuration.websiteDataStore === b.configuration.websiteDataStore)
    }

    func testAnotherHostIsRefused() {
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "https://example.com/x")!, address: A, navigation: .linkActivated), .openInSafari)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "http://mini.tail1a2b.ts.net:3456/p/s1/t1")!, address: A, navigation: .linkActivated), .allow)
    }

    func testTheOriginMustMatch() {
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "http://mini.tail1a2b.ts.net:3457/x")!, address: A, navigation: .linkActivated), .openInSafari)        // another port
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "https://mini.tail1a2b.ts.net:3456/x")!, address: A, navigation: .linkActivated), .openInSafari)       // another scheme
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "http://mini.tail1a2b.ts.net.evil.com:3456/x")!, address: A, navigation: .linkActivated), .openInSafari)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "http://MINI.tail1a2b.ts.net:3456/p/s1/t/t1")!, address: A, navigation: .linkActivated), .allow)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "https://mini.tail1a2b.ts.net/x")!, address: DaemonAddress("https://mini.tail1a2b.ts.net:443")!, navigation: .linkActivated), .allow)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "file:///etc/hosts")!, address: A, navigation: .linkActivated), .refuse)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "javascript:alert(1)")!, address: A, navigation: .linkActivated), .refuse)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "about:blank")!, address: A, navigation: .linkActivated), .allow)
    }

    // MARK: - Review E3: only a tap of the owner leaves the app

    func testOnlyATapOpensAnotherOriginInSafari() {
        let other = URL(string: "https://example.com/x")!
        XCTAssertEqual(ThreadWebScreen.policy(for: other, address: A, navigation: .linkActivated), .openInSafari)
        for type: WKNavigationType in [.other, .formSubmitted, .formResubmitted, .backForward, .reload] {
            XCTAssertEqual(ThreadWebScreen.policy(for: other, address: A, navigation: type), .refuse, "a script or a redirect (\(type.rawValue)) opens Safari")
        }
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "mailto:a@example.com")!, address: A, navigation: .other), .refuse)
        XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "tel:123")!, address: A, navigation: .linkActivated), .openInSafari)
        // The Mac's own pages load whatever starts them (a redirect, a script, a reload).
        for type: WKNavigationType in [.linkActivated, .other, .formSubmitted, .backForward, .reload] {
            XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "http://mini.tail1a2b.ts.net:3456/p/s1/t1")!, address: A, navigation: type), .allow)
        }
    }

    func testTheWebViewHasNoLinkPreview() {
        XCTAssertFalse(ThreadWebScreen.makeWebView(address: A, credential: nil, proxy: nil).allowsLinkPreview)
    }
}
