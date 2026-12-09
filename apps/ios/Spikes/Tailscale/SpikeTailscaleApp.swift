// Spike A: TailscaleKit in an iOS app. Throwaway code (see Spikes/RESULTS.md).
// One screen: the login URL from the IPN bus, and four probes through the node's SOCKS5 proxy.
import Network
import SwiftUI
import TailscaleKit
import UIKit
import WebKit

@main
struct SpikeTailscaleApp: App {
    @UIApplicationDelegateAdaptor(SpikeAppDelegate.self) var delegate
    @State private var model = SpikeModel()

    var body: some Scene {
        WindowGroup {
            SpikeView(model: model)
                .task { await model.start() }
        }
    }
}

@MainActor
final class SpikeAppDelegate: NSObject, UIApplicationDelegate {
    static var onToken: ((Result<Data, Error>) -> Void)?

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Self.onToken?(.success(deviceToken))
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Self.onToken?(.failure(error))
    }
}

/// Go writes its own log to `logFileHandle`; Swift log lines go to NSLog.
struct SpikeLogger: LogSink {
    let logFileHandle: Int32?
    func log(_ message: String) { NSLog("[spike-ts] %@", message) }
}

/// Receives the IPN bus. `up()` blocks until the node is signed in, so the bus is the only
/// way to learn the login URL.
actor BusConsumer: MessageConsumer {
    let onEvent: @Sendable (_ url: String?, _ state: String?, _ error: String?) -> Void

    init(onEvent: @escaping @Sendable (String?, String?, String?) -> Void) {
        self.onEvent = onEvent
    }

    func notify(_ notify: Ipn.Notify) async {
        let state = notify.State.map { "\($0)" }
        if notify.BrowseToURL != nil || state != nil || notify.ErrMessage != nil {
            onEvent(notify.BrowseToURL, state, notify.ErrMessage)
        }
    }

    func error(_ error: any Error) {
        onEvent(nil, nil, "bus: \(error)")
    }
}

@MainActor @Observable
final class SpikeModel {
    var loginURL = ""
    var state = "starting"
    var upInfo = "up() not returned"
    var address = "http://"
    var results: [String: String] = [:]
    var token = ""
    var webView: WKWebView?

    private var node: TailscaleNode?
    private var api: LocalAPIClient?
    private var processor: MessageProcessor?
    private var started = false
    private let launch = ContinuousClock.now

    private func ms(since t: ContinuousClock.Instant) -> Int {
        let d = ContinuousClock.now - t
        return Int(d.components.seconds * 1000 + d.components.attoseconds / 1_000_000_000_000_000)
    }

    func start() async {
        guard !started else { return }
        started = true
        do {
            let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                      appropriateFor: nil, create: true)
            let dir = support.appendingPathComponent("tailscale", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let logPath = support.appendingPathComponent("tailscale-go.log").path
            let fd = open(logPath, O_WRONLY | O_CREAT | O_APPEND, 0o644)
            let logger = SpikeLogger(logFileHandle: fd >= 0 ? fd : nil)

            let config = Configuration(hostName: "dispatch-iphone-spike", path: dir.path, authKey: nil,
                                       controlURL: kDefaultControlURL, ephemeral: false)
            let node = try TailscaleNode(config: config, logger: logger)
            self.node = node
            let api = LocalAPIClient(localNode: node, logger: logger)
            self.api = api
            let consumer = BusConsumer { [weak self] url, state, err in
                Task { @MainActor in self?.onBus(url: url, state: state, error: err) }
            }
            processor = try await api.watchIPNBus(mask: [.initialState, .prefs], consumer: consumer)
            state = "bus watching (\(ms(since: launch)) ms)"

            let upStart = ContinuousClock.now
            Task { [weak self] in
                do {
                    try await node.up()
                    await MainActor.run { self?.upInfo = "up() returned after \(self?.ms(since: upStart) ?? -1) ms" }
                } catch {
                    await MainActor.run { self?.upInfo = "up() threw: \(error)" }
                }
            }
        } catch {
            state = "start failed: \(error)"
        }
    }

    private func onBus(url: String?, state: String?, error: String?) {
        if let url, !url.isEmpty {
            loginURL = url
            NSLog("[spike-ts] login URL after %d ms", ms(since: launch))
        }
        if let state { self.state = state }
        if let error { self.state = "error: \(error)" }
    }

    // MARK: probes

    private func baseURL() throws -> URL {
        guard let url = URL(string: address.trimmingCharacters(in: .whitespaces)), url.host != nil else {
            throw URLError(.badURL)
        }
        return url
    }

    private func session() async throws -> (URLSessionConfiguration, TailscaleNode.LoopbackConfig) {
        guard let node else { throw URLError(.notConnectedToInternet) }
        return try await URLSessionConfiguration.tailscaleSession(node)
    }

    func probeHTTP() async {
        let t = ContinuousClock.now
        do {
            let (config, _) = try await session()
            let s = URLSession(configuration: config)
            let (bytes, response) = try await s.bytes(from: try baseURL().appending(path: "api/whoami"))
            var first = ms(since: t)
            for try await _ in bytes { first = ms(since: t); break }
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            results["http"] = "\(first) ms ok (HTTP \(code))"
        } catch {
            results["http"] = "\(ms(since: t)) ms error: \(error.localizedDescription)"
        }
    }

    func probeSocket() async {
        let t = ContinuousClock.now
        do {
            let (config, _) = try await session()
            var comps = URLComponents(url: try baseURL().appending(path: "api/events"), resolvingAgainstBaseURL: false)!
            comps.scheme = comps.scheme == "https" ? "wss" : "ws"
            let task = URLSession(configuration: config).webSocketTask(with: comps.url!)
            task.resume()
            try await task.send(.string("ping"))
            while true {
                let message = try await task.receive()
                if case .string(let text) = message, text.contains("\"pong\"") { break }
            }
            results["socket"] = "\(ms(since: t)) ms ok"
            task.cancel(with: .normalClosure, reason: nil)
        } catch {
            results["socket"] = "\(ms(since: t)) ms error: \(error.localizedDescription)"
        }
    }

    func probeWeb() async {
        let t = ContinuousClock.now
        do {
            let (_, loop) = try await session()
            guard let ip = loop.ip, let port = loop.port, let p = NWEndpoint.Port(rawValue: UInt16(port)) else {
                throw URLError(.cannotConnectToHost)
            }
            let proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: NWEndpoint.Host(ip), port: p))
            proxy.applyCredential(username: "tsnet", password: loop.proxyCredential)
            let store = WKWebsiteDataStore.nonPersistent()
            store.proxyConfigurations = [proxy]
            let config = WKWebViewConfiguration()
            config.websiteDataStore = store
            let web = WKWebView(frame: .zero, configuration: config)
            let watcher = LoadWatcher()
            web.navigationDelegate = watcher
            webView = web
            web.load(URLRequest(url: try baseURL()))
            try await watcher.wait()
            results["web"] = "\(ms(since: t)) ms ok"
            _ = watcher
        } catch {
            results["web"] = "\(ms(since: t)) ms error: \(error.localizedDescription)"
        }
    }

    func probeToken() {
        SpikeAppDelegate.onToken = { [weak self] result in
            switch result {
            case .success(let data): self?.token = data.map { String(format: "%02x", $0) }.joined()
            case .failure(let error): self?.token = "error: \(error.localizedDescription)"
            }
        }
        UIApplication.shared.registerForRemoteNotifications()
    }
}

@MainActor
final class LoadWatcher: NSObject, WKNavigationDelegate {
    private var continuation: CheckedContinuation<Void, Error>?

    func wait() async throws {
        try await withCheckedThrowingContinuation { continuation = $0 }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        continuation?.resume(); continuation = nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        continuation?.resume(throwing: error); continuation = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        continuation?.resume(throwing: error); continuation = nil
    }
}

struct WebBox: UIViewRepresentable {
    let web: WKWebView
    func makeUIView(context: Context) -> WKWebView { web }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

struct SpikeView: View {
    @Bindable var model: SpikeModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if model.loginURL.isEmpty {
                    Text("waiting for login URL")
                } else {
                    Text(model.loginURL).textSelection(.enabled).accessibilityIdentifier("login-url")
                }
                Text(model.state).accessibilityIdentifier("node-state")
                Text(model.upInfo).accessibilityIdentifier("up-info")
                TextField("address", text: $model.address)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("address")
                probe("probe-http", key: "http") { await model.probeHTTP() }
                probe("probe-socket", key: "socket") { await model.probeSocket() }
                probe("probe-web", key: "web") { await model.probeWeb() }
                Button("probe-token") { model.probeToken() }.accessibilityIdentifier("probe-token")
                Text(model.token).textSelection(.enabled).accessibilityIdentifier("token")
                if let web = model.webView { WebBox(web: web).frame(height: 160) }
            }
            .padding()
        }
    }

    private func probe(_ id: String, key: String, action: @escaping @MainActor () async -> Void) -> some View {
        HStack {
            Button(id) { Task { await action() } }.accessibilityIdentifier(id)
            Text(model.results[key] ?? "-").accessibilityIdentifier("\(id)-result")
        }
    }
}
