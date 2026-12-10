import UIKit
import WebKit
import DispatchKit

/// The web view of the thread page and its rules, apart from SwiftUI (a unit test drives it with a real `WKWebView`).
///
/// Security review 2, B1. On plain http over the direct route (the client's gate needs a proof):
/// - No document of an address that did not prove loads: the web view is made, gets the cookie and starts its load
///   only after the gate allowed the cookie; else the screen shows the app's error state.
/// - Each navigation of the web view (main frame and frames, a fragment change too) is cancelled while the proof is
///   not good; then the page proves again.
/// - While the web view is open the page holds the proof: the gate renews it at minute 9 with no drop. Only a renewal
///   that fails lets the proof end at its 10 minutes.
/// - Each drop of the proof (a failed renewal, a transport error, a foreground, a path change) and each new client (a route
///   or an address change) discards the document: the store's data goes, the web view loads `about:blank`, and it is
///   released. A fresh web view, with a fresh store, loads the page after a good proof (else the error state).
/// - The cookie goes into a store only for that first load of a new web view, never at a navigation.
/// - Plain http, both routes (security check 3, T4): before the cookie goes into its store, the new web view proves
///   the address itself on its own network path (`WebViewProof`); on the direct route after the client's proof, on the
///   built-in route as the only proof. On the built-in route each new document of the main frame proves again first.
/// - A close at any time (security check 3, T3): `open` and `restart` check `closed` after each wait, so a closed page
///   ends with no web view, no cookie in a store and no hold of the proof.
/// - The app in the background (security check 3, T2): `suspend` discards the document the same way; `resume` at the
///   foreground opens it again by the normal path (a proof first).
@MainActor final class ThreadPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    /// Where the page comes from: the client of the moment with the plan of its network (security check 3, T1: the
    /// web view's proxy comes from that plan, never from the route of now), and the page's URL at an address.
    struct Source {
        var connection: @MainActor () -> PlannedClient?
        var url: @MainActor (DaemonAddress) -> URL
    }

    let source: Source
    let load: ThreadPageLoad
    /// The view that holds the web view (the screen shows it).
    let holder = UIView()
    /// The web view of the document of now; nil while there is none (before a proof, after a drop, in the error state).
    private(set) var web: WKWebView?
    /// The client and the address of `web`.
    private var client: DaemonClient?
    private var address: DaemonAddress?
    private var drops: Task<Void, Never>?
    /// The page's hold of the proof (security review 2, B6): while the web view is open, the gate renews the proof
    /// at minute 9, so the 10 minutes end with no drop. Only a renewal that fails ends the proof.
    private var hold: (client: DaemonClient, id: UUID)?
    /// The web view of each write of the cookie into a store (a test counts them).
    private(set) var cookieWrites: [ObjectIdentifier] = []
    private var busy = false
    private var again = false
    private var closed = false
    /// The app is in the background (security check 3, T2): no document, and no page opens until `resume()`.
    private var suspended = false
    /// Closed or suspended: `open` and `restart` stop at their next step.
    private var stopped: Bool { closed || suspended }
    /// The web view proves the address (security check 3, T4): only its empty document of the Mac's origin loads.
    private var proving = false
    /// The next main-frame load is the page's own (`open`); any other new document of the main frame on the built-in
    /// route proves again first.
    private var ownLoad = false
    /// The Mac's page that the next `open` loads (a new document that proved again), instead of the thread's page.
    private var target: URL?
    #if DEBUG
    /// Each web view that the page makes (a test looks into each store).
    var onWebView: ((WKWebView) -> Void)?
    /// Each web view that the page releases, before its store's data goes (a test reads the store).
    var onRelease: ((WKWebView) async -> Void)?
    #endif

    init(source: Source, load: ThreadPageLoad = ThreadPageLoad()) {
        self.source = source
        self.load = load
        super.init()
        holder.backgroundColor = Theme.Color.bg
        load.retry = { [weak self] in await self?.tryAgain() }
    }

    /// The first load (after a proof, when one is needed).
    func start() async { await restart() }

    /// "Try again": a fresh page, which proves again in its new web view. The client's proof is dropped only when it
    /// is not good (its wait after a failure ends): a good one is not asked again (the daemon allows 30 proofs a
    /// minute from one caller).
    func tryAgain() async {
        if let client = source.connection()?.client, await !client.proofIsGood { await client.forgetProof() }
        guard !stopped else { return }
        await restart()
    }

    /// The model's client changed (a route or an address change): a fresh page with the new client.
    func clientChanged() async {
        guard source.connection()?.client !== client || web == nil else { return }
        await restart()
    }

    /// A change of the network path (security check 4, F3). Plain http on the built-in route has no proof of the client
    /// (so no drop event): the page starts again (its web view proves first). The direct route has the drop event.
    func networkChanged() async {
        guard let client, Self.builtInPlain(client), !stopped else { return }
        await restart()
    }

    /// Plain http on the built-in route: the page's web view proves the address itself for each new document (security
    /// check 3, T4). The client proves too (multi-server review A9), but on another path (the node's transport, not
    /// the web view's proxy): the page counts only the web view's own proof.
    nonisolated static func builtInPlain(_ client: DaemonClient) -> Bool { client.route == .tailscale && client.address.isPlainHTTP }
    /// The page follows its client's proof (its drops and its renewal): plain http on the direct route, and a fallback.
    nonisolated static func gated(_ client: DaemonClient) -> Bool { client.proofNeeded && !builtInPlain(client) }

    /// The screen closed: the document and its store go.
    func close() async {
        closed = true
        await discard()
    }

    /// The app goes to the background (security check 3, T2): from now no page opens (a drop of the proof does not
    /// open one again).
    func willSuspend() { suspended = true }

    /// The app goes to the background: the document, its store and the hold go, so nothing with the cookie is alive
    /// while the app is suspended.
    func suspend() async {
        suspended = true
        await discard()
    }

    /// The background task's time ended before `suspend` did: the web view leaves at once (its store, which is not
    /// kept on disk, goes with it).
    func dropNow() {
        suspended = true
        drops?.cancel(); drops = nil
        guard let web else { return }
        self.web = nil
        client = nil
        web.stopLoading()
        web.load(URLRequest(url: URL(string: "about:blank")!))
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.removeFromSuperview()
    }

    /// The app is in the foreground again: the page opens by the normal path (a proof first).
    func resume() async {
        guard suspended else { return }
        suspended = false
        guard !closed else { return }
        await restart()
    }

    /// Discards the document, then opens a fresh one (`target`: the Mac's page to load instead of the thread's). One
    /// round at a time; a drop in the middle makes one more round.
    private func restart(target: URL? = nil) async {
        if let target { self.target = target }
        if busy { again = true; return }
        busy = true
        defer { busy = false }
        repeat {
            again = false
            await discard()
            if !stopped { await open() }
            if stopped { await discard() }
        } while again && !closed
    }

    private func open() async {
        guard !stopped else { return }
        guard let planned = source.connection() else { load.problem = .unreachable; return }
        let client = planned.client
        let value: String?
        do { value = try await client.cookieValue() }
        catch DaemonError.notProven(let f) { if !stopped { load.problem = Self.problem(f) }; return }
        catch { if !stopped { load.problem = .unreachable }; return }
        guard !stopped else { return }
        guard let value, let cookie = ThreadWebScreen.accessCookie(address: client.address, value: value) else {
            load.problem = .unreachable; return
        }
        // The built-in Tailscale route: through the proxy of the client's plan only. No proxy (the node was down at the
        // plan's read): no load, never a direct connection.
        var proxy: ProxyConfiguration?
        if planned.plan.kind == .tailscale {
            guard let p = planned.plan.webProxy else { load.problem = .unreachable; return }
            proxy = p
        }
        guard !stopped, !again else { return }
        // A new web view with an empty store, the proxy of the plan, and no cookie (security check 3, T4).
        let web = ThreadWebScreen.makeWebView(address: client.address, proxy: proxy)
        #if DEBUG
        onWebView?(web)
        #endif
        // The page owns the web view from now (security check 3, T3): a close at any later wait discards it, its store
        // and its hold, whatever the timing.
        self.web = web
        self.client = client
        address = client.address
        web.navigationDelegate = self
        web.uiDelegate = self
        web.frame = holder.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        holder.addSubview(web)
        // Plain http: this web view proves the address itself, on its own network path, before its store gets the
        // cookie (security check 3, T4). On the direct route the client's proof above came first; on the built-in
        // route this is the only proof. A failure: the error state, and the web view goes with no cookie in its store.
        if client.address.isPlainHTTP {
            proving = true
            let failure = await WebViewProof.prove(in: web, address: client.address, cookieValue: value)
            proving = false
            guard await stillOpen(web) else { return }
            if let failure {
                await discard()
                if !stopped { load.problem = Self.problem(failure) }
                return
            }
        }
        await web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        cookieWrites.append(ObjectIdentifier(web))
        guard await stillOpen(web) else { return }
        let stream = await client.proofDrops()
        guard await stillOpen(web) else { return }
        hold = (client, await client.holdProof())
        guard await stillOpen(web) else { return }
        drops = Task { [weak self] in
            for await _ in stream { await self?.dropped() }
        }
        // A drop since the gate allowed the cookie: no load; the next round proves again.
        let good = await client.proofIsGood
        guard await stillOpen(web) else { return }
        if Self.gated(client), !good { again = true; return }
        load.problem = nil
        let page = target.flatMap { ThreadWebScreen.policy(for: $0, address: client.address, navigation: .other) == .allow ? $0 : nil }
            ?? source.url(client.address)
        target = nil
        ownLoad = true
        web.load(URLRequest(url: page))
    }

    /// False after a close or a suspension, and when `web` is not the page's web view any more (a suspend and a resume
    /// during a wait discarded it; security check 4, F5): `open` stops at once and goes on only with its own web view.
    private func stillOpen(_ web: WKWebView) async -> Bool {
        if !stopped, self.web === web { return true }
        if self.web === web { await discard() }
        await scrub(web)                // a cookie write that ended after the close's own discard goes too
        return false
    }

    /// A drop of the proof of the page's client. Over https or the built-in route a drop changes nothing here.
    private func dropped() async {
        guard let client, Self.gated(client), !stopped else { return }
        await restart()
    }

    /// The document goes: no script of it stays alive and its store keeps nothing.
    private func discard() async {
        drops?.cancel(); drops = nil
        proving = false
        ownLoad = false
        if let h = hold { hold = nil; await h.client.releaseProof(h.id) }
        guard let web else { return }
        self.web = nil
        client = nil
        await scrub(web)
    }

    /// The store of `web` keeps nothing, it shows `about:blank`, and it leaves the screen.
    private func scrub(_ web: WKWebView) async {
        #if DEBUG
        await onRelease?(web)
        #endif
        // The load stops first: a request of a load that just started does not leave after its cookie went.
        web.stopLoading()
        let store = web.configuration.websiteDataStore
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        web.stopLoading()
        web.load(URLRequest(url: URL(string: "about:blank")!))
        let end = ContinuousClock.now + .seconds(2)
        while ContinuousClock.now < end, web.url?.absoluteString != "about:blank" || web.isLoading {
            try? await Task.sleep(for: .milliseconds(10))
        }
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.removeFromSuperview()
    }

    private static func problem(_ f: ProofFailure) -> ThreadPageProblem {
        if case .unreachable = f { return .unreachable }
        return .proof(f)
    }

    private static func isBlank(_ url: URL?) -> Bool { url?.absoluteString == "about:blank" }

    /// A change of the fragment only (the same document): the same URL without its fragment, and a fragment.
    static func sameDocument(_ url: URL, _ current: URL?) -> Bool {
        guard let current, url.fragment != nil else { return false }
        func bare(_ u: URL) -> String {
            var c = URLComponents(url: u, resolvingAgainstBaseURL: false)
            c?.fragment = nil
            return c?.string ?? u.absoluteString
        }
        return bare(url) == bare(current)
    }

    // MARK: WKNavigationDelegate

    // The page did not load: the app's error state (a navigation that the policy cancelled is not a failure).
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === web, ThreadPageLoad.isFailure(error) { load.problem = .unreachable }
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === web, ThreadPageLoad.isFailure(error) { load.problem = .unreachable }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === web { load.problem = nil }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        // A web view that is being discarded loads `about:blank` only.
        guard webView === web, let client, let address else { return Self.isBlank(url) ? .allow : .cancel }
        // The web view's own proof (security check 3, T4): only its empty document of the Mac's origin loads.
        if proving {
            return action.targetFrame?.isMainFrame == true && WebViewProof.isEmptyDocument(url, address: address) ? .allow : .cancel
        }
        if Self.gated(client), !Self.isBlank(url), await !client.proofIsGood {
            Task { [weak self] in await self?.restart() }
            return .cancel
        }
        // The built-in route has no proof of the client: each new document of the main frame (a reload, a navigation,
        // a redirect) proves again in a new web view first (security check 3, T4). The page's own load and a change
        // of the fragment keep the document.
        if Self.builtInPlain(client), action.targetFrame?.isMainFrame == true, !Self.isBlank(url),
           ThreadWebScreen.policy(for: url, address: address, navigation: action.navigationType) == .allow {
            if ownLoad {
                ownLoad = false
            } else if action.navigationType == .reload || !Self.sameDocument(url, webView.url) {
                Task { [weak self] in await self?.restart(target: url) }
                return .cancel
            }
        }
        switch ThreadWebScreen.policy(for: url, address: address, navigation: action.navigationType) {
        case .allow:
            return .allow                                   // never a cookie write here (only `open` writes it)
        case .openInSafari:
            // A tap of the owner (the policy) in the main frame leaves the app; a frame inside the page is refused.
            if action.targetFrame?.isMainFrame ?? true { await UIApplication.shared.open(url) }
            return .cancel
        case .refuse:
            return .cancel
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard webView === web, let client, let address else { return Self.isBlank(response.response.url) ? .allow : .cancel }
        if proving { return WebViewProof.isEmptyDocument(response.response.url, address: address) ? .allow : .cancel }
        if Self.gated(client), !Self.isBlank(response.response.url), await !client.proofIsGood {
            Task { [weak self] in await self?.restart() }
            return .cancel
        }
        // No download: an answer that the web view cannot show is cancelled.
        return response.canShowMIMEType ? .allow : .cancel
    }

    // MARK: WKUIDelegate

    /// No new web view: `window.open` of a script is refused. A tap on a link with target "_blank" loads the Mac's own
    /// page here (through the policy above) and opens another origin in Safari.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard webView === web, action.navigationType == .linkActivated, let url = action.request.url, let address else { return nil }
        switch ThreadWebScreen.policy(for: url, address: address, navigation: action.navigationType) {
        case .allow: webView.load(action.request)
        case .openInSafari: UIApplication.shared.open(url)
        case .refuse: break
        }
        return nil
    }
}
