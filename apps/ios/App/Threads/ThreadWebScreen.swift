import SwiftUI
import WebKit
import Network
import DispatchKit

/// The thread page of the web client: the one web view of the app (a stopgap until threads are native).
/// It uses the app's own route and client (`ThreadPage`): over plain http on the direct route no document loads
/// before the address proved that it is the Mac, and each drop of the proof discards the document and its store
/// (security A1, security review 2 B1). The cookie is for the Mac's host only. A navigation to any other host opens
/// in Safari at a tap and never carries the cookie.
struct ThreadWebScreen: View {
    /// What the web view does with a navigation.
    enum Policy: Equatable { case allow, openInSafari, refuse }

    let model: AppModel
    let thread: PaneThread
    let onClose: () -> Void
    @State private var showConnection = false
    /// The web view and its rules (security review 2, B1).
    @State private var page: ThreadPage

    init(model: AppModel, thread: PaneThread, onClose: @escaping () -> Void) {
        self.model = model
        self.thread = thread
        self.onClose = onClose
        _page = State(initialValue: ThreadPage(source: .init(
            connection: { [weak model] in model?.connection },
            url: { address in ThreadGroups.pageURL(address: address, sessionId: thread.project, terminalId: thread.id) })))
    }

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            VStack(spacing: 0) {
                HStack(spacing: Theme.Metric.statusDotGap) {
                    StatusLine(status: model.status, showsServers: false) { showConnection = true }
                    Spacer(minLength: 0)
                    Button(action: onClose) { RoundIcon(icon: .x) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Close")
                        .accessibilityIdentifier("thread-close")
                }
                .padding(.leading, Theme.Metric.topBarLeading)
                .padding(.trailing, Theme.Metric.topBarTrailing)
                .frame(height: Theme.Metric.topBarHeight)
                if model.reachedAddress != nil {          // MARK: Settings (the fallback address when it is in use)
                    ThreadWebView(page: page)
                        .accessibilityLabel(thread.label)
                        .accessibilityIdentifier("thread-web")
                        .overlay {
                            if let problem = page.load.problem {
                                ThreadPageError(text: Self.text(problem, mac: model.macName), waiting: page.load.pacer.running) { page.load.tryAgain() }
                            }
                        }
                        // A route or an address change makes a new client: a fresh page with it.
                        .onChange(of: model.client.map(ObjectIdentifier.init)) { Task { await page.clientChanged() } }
                        .onAppear { model.register(page) }   // security check 3, T2: the background discards it
                        .onDisappear { Task { await page.close() } }
                } else {
                    Spacer()
                }
            }
            // The top bar starts at the real safe area (the status bar of this phone), not at the mockup's 58.
            // The status panel hangs under this page's top line (the same height as Chat's).
            TopDropdown(isPresented: $showConnection) { ConnectionSheet(model: model) }
        }
    }

    /// A web view with a store of its own that is not kept on the disk, with no cookie yet (`ThreadPage` writes the
    /// one cookie after the web view's own proof, security check 3 T4). The proxy is the route's (the built-in Tailscale route), for the Mac's
    /// host only (`matchDomains`): another host that a page loads does not go through the tailnet. Nil for a direct
    /// route. No back-forward gesture, no window that a script opens, no link preview.
    @MainActor static func makeWebView(address: DaemonAddress, proxy: ProxyConfiguration?) -> WKWebView {
        let store = WKWebsiteDataStore.nonPersistent()
        if var proxy, let host = address.url.host {
            proxy.matchDomains = [host]
            // The proxy is down: the load fails. Never a direct connection instead (security review 2, B1).
            proxy.allowFailover = false
            store.proxyConfigurations = [proxy]
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        config.allowsInlineMediaPlayback = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = Theme.Color.bg
        web.scrollView.backgroundColor = Theme.Color.bg
        web.customUserAgent = nil
        web.allowsBackForwardNavigationGestures = false
        web.allowsLinkPreview = false                   // a long press opens no preview of another site
        return web
    }

    /// The line of the error state: the Connection sheet's words for a machine that did not prove.
    static func text(_ problem: ThreadPageProblem, mac: String) -> String {
        switch problem {
        case .unreachable: "Cannot reach your Mac"
        case .proof(let f): UnreachableReason(proof: f).map { ConnectionStatus.unreachable(mac: mac, $0).line } ?? "Cannot reach your Mac"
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

/// The holder of the thread page's web view (`ThreadPage`).
private struct ThreadWebView: UIViewRepresentable {
    let page: ThreadPage

    func makeUIView(context: Context) -> UIView {
        let page = page
        Task { @MainActor in await page.start() }
        return page.holder
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    static func dismantleUIView(_ uiView: UIView, coordinator: ()) {}
}

/// Why the thread page shows the app's error state.
enum ThreadPageProblem: Equatable {
    /// The page did not load (no answer, a load error).
    case unreachable
    /// Plain http on the direct route, and the address did not prove that it is the Mac (security A1).
    case proof(ProofFailure)
}

/// Whether the thread page loaded, and its "Try again" (final review R8c).
@MainActor @Observable final class ThreadPageLoad {
    /// Nil: the page shows (or waits for its proof).
    var problem: ThreadPageProblem?
    var failed: Bool { problem != nil }
    @ObservationIgnored var retry: (@MainActor () async -> Void)?
    @ObservationIgnored let pacer: RetryPacer
    init(pacer: RetryPacer = RetryPacer()) { self.pacer = pacer }

    /// One attempt at a time, with the spacing of `RetryPacer` (security check 3, T7a). The error state stays until
    /// the attempt starts.
    func tryAgain() {
        Task {
            await pacer.press { [weak self] in
                guard let self else { return }
                problem = nil
                await retry?()
            }
        }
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
    let text: String
    /// An attempt runs or waits for its spacing: the button is off (its label keeps its look).
    let waiting: Bool
    let onTryAgain: () -> Void

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI
            VStack(spacing: Theme.Metric.rowGap) {
                IconView(.warningCircle, size: Theme.Metric.stateTileIcon).foregroundStyle(Theme.Color.sec.swiftUI)
                    .accessibilityHidden(true)
                Text(text)
                    .multilineTextAlignment(.center)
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
                .disabled(waiting)
                .accessibilityIdentifier("thread-try-again")
            }
        }
    }
}
