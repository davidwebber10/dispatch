import SwiftUI
import WebKit
import Network
import DispatchKit

/// The thread page of the web client: the one web view of the app (a stopgap until threads are native).
/// It uses the app's own route and client: the cookie goes into the web view's own non-persistent store, for the
/// Mac's host only, and only when the client's gate allows it at that moment (security A1: over plain http, after the
/// address proved that it is the Mac). A drop of the proof takes the cookie out of the store; the next load of a page
/// proves again. A navigation to any other host opens in Safari and never carries the cookie.
struct ThreadWebScreen: View {
    /// What the web view does with a navigation.
    enum Policy: Equatable { case allow, openInSafari, refuse }

    let model: AppModel
    let thread: PaneThread
    let onClose: () -> Void
    @State private var showConnection = false
    /// The page did not load (final review R8c): the app's own error state shows, with "Try again".
    @State private var load = ThreadPageLoad()

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            VStack(spacing: 0) {
                HStack(spacing: Theme.Metric.statusDotGap) {
                    StatusLine(status: model.status) { showConnection = true }
                    Spacer(minLength: 0)
                    Button(action: onClose) { RoundIcon(icon: .x) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Close")
                        .accessibilityIdentifier("thread-close")
                }
                .padding(.leading, Theme.Metric.topBarLeading)
                .padding(.trailing, Theme.Metric.topBarTrailing)
                .frame(height: Theme.Metric.topBarHeight)
                if let address = model.reachedAddress {          // MARK: Settings (the fallback address when it is in use)
                    ThreadWebView(address: address, client: model.client, route: model.route,
                                  url: ThreadGroups.pageURL(address: address, sessionId: thread.project, terminalId: thread.id), load: load)
                        .accessibilityLabel(thread.label)
                        .accessibilityIdentifier("thread-web")
                        .overlay { if load.failed { ThreadPageError { load.tryAgain() } } }
                } else {
                    Spacer()
                }
            }
            // The top bar starts at the real safe area (the status bar of this phone), not at the mockup's 58.
            BottomSheet(isPresented: $showConnection) { ConnectionSheet(model: model) }
        }
    }

    /// A web view with one cookie (set at once; `prepare` waits until the store has it), `dispatch_access`, for the Mac's host only, in a store that is not kept on the disk.
    /// The proxy is the route's (the built-in Tailscale route), for the Mac's host only (`matchDomains`): another
    /// host that a page loads does not go through the tailnet. Nil for a direct route.
    @MainActor static func makeWebView(address: DaemonAddress, credential: String?, proxy: ProxyConfiguration?) -> WKWebView {
        let store = WKWebsiteDataStore.nonPersistent()
        if var proxy, let host = address.url.host {
            proxy.matchDomains = [host]
            store.proxyConfigurations = [proxy]
        }
        if let credential, let cookie = accessCookie(address: address, value: credential) {
            store.httpCookieStore.setCookie(cookie)
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        config.allowsInlineMediaPlayback = true
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = Theme.Color.bg
        web.scrollView.backgroundColor = Theme.Color.bg
        web.customUserAgent = nil
        web.allowsLinkPreview = false                   // a long press opens no preview of another site
        return web
    }

    /// `makeWebView` with the cookie in the store before it returns, when the client's gate allows it (`refreshCookie`):
    /// the first request carries it.
    @MainActor static func prepare(address: DaemonAddress, client: DaemonClient?, proxy: ProxyConfiguration?) async -> WKWebView {
        let web = makeWebView(address: address, credential: nil, proxy: proxy)
        await refreshCookie(web, address: address, client: client)
        return web
    }

    /// The cookie in the store when the client's gate allows it now (a proof first, when one is needed); else no cookie.
    @MainActor static func refreshCookie(_ web: WKWebView, address: DaemonAddress, client: DaemonClient?) async {
        var value: String?
        if let client { value = (try? await client.cookieValue()) ?? nil }
        if let value, let cookie = accessCookie(address: address, value: value) {
            await web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        } else {
            await removeCookie(web)
        }
    }

    @MainActor static func removeCookie(_ web: WKWebView) async {
        let store = web.configuration.websiteDataStore.httpCookieStore
        for c in await store.allCookies() where c.name == "dispatch_access" { await store.deleteCookie(c) }
    }

    /// At each drop of the client's proof the cookie leaves the store at once (a page's own requests then go with no
    /// cookie until the next load proves again).
    @MainActor static func watchDrops(_ web: WKWebView, client: DaemonClient) -> Task<Void, Never> {
        Task { @MainActor [weak web] in
            for await _ in await client.proofDrops() {
                guard let web else { return }
                await removeCookie(web)
            }
        }
    }

    /// The cookie of the credential: the host of the address, path "/", secure for https.
    static func accessCookie(address: DaemonAddress, value: String) -> HTTPCookie? {
        // From a Set-Cookie line with no Domain: a host-only cookie, which no other host gets.
        let secure = address.url.scheme?.lowercased() == "https" ? "; Secure" : ""
        let line = "dispatch_access=\(value); Path=/; HttpOnly; SameSite=Lax\(secure)"
        return HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": line], for: address.url).first
    }

    /// The Mac's own pages load here; any other web address opens in Safari, but only at a tap of the owner
    /// (`.linkActivated`): a script, a redirect or a form that goes to another origin is refused. Other schemes are
    /// refused (but the empty and blob pages that a page makes for itself).
    static func policy(for url: URL, address: DaemonAddress, navigation: WKNavigationType) -> Policy {
        let outside: Policy = navigation == .linkActivated ? .openInSafari : .refuse
        switch url.scheme?.lowercased() {
        case "http", "https":
            return sameOrigin(url, address.url) ? .allow : outside
        case "about", "blob":
            return .allow
        case "mailto", "tel", "sms":
            return outside
        default:
            return .refuse
        }
    }

    private static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
        func port(_ u: URL) -> Int? { u.port ?? (u.scheme?.lowercased() == "https" ? 443 : u.scheme?.lowercased() == "http" ? 80 : nil) }
        return a.scheme?.lowercased() == b.scheme?.lowercased()
            && a.host(percentEncoded: false)?.lowercased() == b.host(percentEncoded: false)?.lowercased()
            && port(a) == port(b)
    }
}

/// The `WKWebView` of the thread page.
private struct ThreadWebView: UIViewRepresentable {
    let address: DaemonAddress
    let client: DaemonClient?
    let route: DaemonRoute
    let url: URL
    let load: ThreadPageLoad

    func makeCoordinator() -> Coordinator { Coordinator(address: address, client: client, load: load) }

    func makeUIView(context: Context) -> UIView {
        let holder = UIView()
        holder.backgroundColor = Theme.Color.bg
        let address = address, client = client, route = route, url = url
        let coordinator = context.coordinator
        Task { @MainActor in
            let web = await ThreadWebScreen.prepare(address: address, client: client, proxy: await route.proxy())
            if let client { coordinator.drops = ThreadWebScreen.watchDrops(web, client: client) }
            web.navigationDelegate = coordinator
            web.uiDelegate = coordinator
            web.frame = holder.bounds
            web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            holder.addSubview(web)
            load.retry = { [weak web] in web?.load(URLRequest(url: url)) }
            web.load(URLRequest(url: url))
        }
        return holder
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) { coordinator.drops?.cancel() }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let address: DaemonAddress
        let client: DaemonClient?
        var drops: Task<Void, Never>?
        let load: ThreadPageLoad
        init(address: DaemonAddress, client: DaemonClient?, load: ThreadPageLoad) { self.address = address; self.client = client; self.load = load }

        // The page did not load: the app's error state (a navigation that the policy cancelled is not a failure).
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if ThreadPageLoad.isFailure(error) { load.failed = true }
        }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if ThreadPageLoad.isFailure(error) { load.failed = true }
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { load.failed = false }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            switch ThreadWebScreen.policy(for: url, address: address, navigation: action.navigationType) {
            case .allow:
                // A load of a page after a drop of the proof proves again first (security A1).
                if action.targetFrame?.isMainFrame ?? true, let client, await !client.proofIsGood {
                    await ThreadWebScreen.refreshCookie(webView, address: address, client: client)
                }
                return .allow
            case .openInSafari:
                // A tap of the owner (the policy) in the main frame leaves the app; a frame inside the page is refused.
                if action.targetFrame?.isMainFrame ?? true { await UIApplication.shared.open(url) }
                return .cancel
            case .refuse:
                return .cancel
            }
        }

        /// A link with target "_blank" or `window.open`: the Mac's own page loads here; another origin opens in Safari
        /// only at a tap (the same policy). No new web view is made.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                     windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url {
                switch ThreadWebScreen.policy(for: url, address: address, navigation: action.navigationType) {
                case .allow: webView.load(action.request)
                case .openInSafari: UIApplication.shared.open(url)
                case .refuse: break
                }
            }
            return nil
        }
    }
}

/// Whether the thread page loaded, and its "Try again" (final review R8c).
@MainActor @Observable final class ThreadPageLoad {
    var failed = false
    @ObservationIgnored var retry: (() -> Void)?

    func tryAgain() {
        failed = false
        retry?()
    }

    /// A cancel (a navigation that the policy refused, or a new load over an old one) is not a failure of the page.
    nonisolated static func isFailure(_ error: Error) -> Bool {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return false }
        if e.domain == WKError.errorDomain && e.code == 102 { return false }      // frame load interrupted by a policy change
        return true
    }
}

/// The app's empty-state style over the thread page: an icon, the line, and "Try again".
private struct ThreadPageError: View {
    let onTryAgain: () -> Void

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI
            VStack(spacing: Theme.Metric.rowGap) {
                IconView(.warningCircle, size: Theme.Metric.stateTileIcon).foregroundStyle(Theme.Color.sec.swiftUI)
                    .accessibilityHidden(true)
                Text("Cannot reach your Mac")
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                Button(action: onTryAgain) {
                    Text("Try again")
                        .themeText(Theme.Text.status)
                        .foregroundStyle(Theme.Color.text.swiftUI)
                        .padding(.horizontal, Theme.Metric.latestPillPaddingH)
                        .frame(minHeight: Theme.Metric.tryAgainHeight)
                        .background(Capsule().fill(Theme.Color.raised2.swiftUI))
                        .overlay(Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: Theme.Metric.hairline))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("thread-try-again")
            }
        }
    }
}
