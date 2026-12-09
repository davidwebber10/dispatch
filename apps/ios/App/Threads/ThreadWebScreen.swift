import SwiftUI
import WebKit
import Network
import DispatchKit

/// The thread page of the web client: the one web view of the app (a stopgap until threads are native).
/// It uses the app's own route and credential: the cookie goes into the web view's own non-persistent store,
/// for the Mac's host only. A navigation to any other host opens in Safari and never carries the cookie.
struct ThreadWebScreen: View {
    /// What the web view does with a navigation.
    enum Policy: Equatable { case allow, openInSafari, refuse }

    let model: AppModel
    let thread: PaneThread
    let onClose: () -> Void
    @State private var showConnection = false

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
                    ThreadWebView(address: address, credential: try? model.environment.credentials.read(), route: model.route,
                                  url: ThreadGroups.pageURL(address: address, sessionId: thread.project, terminalId: thread.id))
                        .accessibilityLabel(thread.label)
                        .accessibilityIdentifier("thread-web")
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

    /// `makeWebView` with the cookie in the store before it returns: the first request carries it.
    @MainActor static func prepare(address: DaemonAddress, credential: String?, proxy: ProxyConfiguration?) async -> WKWebView {
        let web = makeWebView(address: address, credential: nil, proxy: proxy)
        if let credential, let cookie = accessCookie(address: address, value: credential) {
            await web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        }
        return web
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
    let credential: String?
    let route: DaemonRoute
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(address: address) }

    func makeUIView(context: Context) -> UIView {
        let holder = UIView()
        holder.backgroundColor = Theme.Color.bg
        let address = address, credential = credential, route = route, url = url
        let coordinator = context.coordinator
        Task { @MainActor in
            let web = await ThreadWebScreen.prepare(address: address, credential: credential, proxy: await route.proxy())
            web.navigationDelegate = coordinator
            web.uiDelegate = coordinator
            web.frame = holder.bounds
            web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            holder.addSubview(web)
            web.load(URLRequest(url: url))
        }
        return holder
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let address: DaemonAddress
        init(address: DaemonAddress) { self.address = address }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            switch ThreadWebScreen.policy(for: url, address: address, navigation: action.navigationType) {
            case .allow:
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
