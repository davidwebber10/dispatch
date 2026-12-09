#if canImport(TailscaleKit) && DISPATCH_TAILSCALE
import Foundation
import Network
import TailscaleKit
import DispatchKit

/// The built-in Tailscale route: the app is its own device on the tailnet ("dispatch-iphone"), with no system VPN.
/// HTTP and the events socket go through the node's loopback SOCKS5 proxy (user `tsnet`, the proxy credential).
///
/// Rules:
/// - Interactive sign-in only: no auth key is ever set or written.
/// - The node's keys and logs are only in `stateFolder` (Application Support, excluded from backups, file
///   protection `completeUntilFirstUserAuthentication`). The Go log goes nowhere (fd -1); a DEBUG build with
///   `-tailscale-log` writes it to `go-debug.log` in the same folder.
/// - No log upload: `scripts/build-tailscale.sh` builds the library with `ts_omit_logtail`, so the node sends no
///   logs to Tailscale's log server (the state folder then holds only `tailscaled.state`).
/// - The proxy credential and the LocalAPI key stay in memory (`LoopbackConfig`); they are never logged or stored.
/// - Shields up: the node accepts no incoming connection. It advertises no route and is no exit node.
/// - `up()` blocks until the node is authorized, so the IPN bus is watched first (the login URL comes from it),
///   and `up()` runs in its own task.
actor TailscaleRoute: DaemonRoute, TailscaleNodeDriver {
    nonisolated let kind: RouteKind = .tailscale
    nonisolated static let hostName = "dispatch-iphone"
    let stateFolder: URL

    private var node: TailscaleNode?
    private var api: LocalAPIClient?
    private var processor: MessageProcessor?
    private var upTask: Task<Void, Never>?
    private var out: AsyncStream<TailscaleNodeEvent>.Continuation?
    private var logFD: Int32 = -1
    /// The node is on the tailnet now (the bus said Running).
    private(set) var signedIn = false

    init(stateFolder: URL = TailscaleRoute.defaultStateFolder) {
        self.stateFolder = stateFolder
    }

    /// Application Support/Dispatch/tailscale.
    nonisolated static var defaultStateFolder: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Dispatch", isDirectory: true)
            .appendingPathComponent("tailscale", isDirectory: true)
    }

    // MARK: The node

    func start() async throws -> AsyncStream<TailscaleNodeEvent> {
        if node != nil { await stop() }
        try prepareFolder()
        Self.noSharedDiskCache()
        let sink = QuietLog(logFileHandle: openLog())
        let config = Configuration(hostName: Self.hostName, path: stateFolder.path, authKey: nil,
                                   controlURL: kDefaultControlURL, ephemeral: false)
        let node = try TailscaleNode(config: config, logger: sink)
        let api = LocalAPIClient(localNode: node, logger: sink)
        self.node = node
        self.api = api
        let (stream, out) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        self.out = out
        do {
            processor = try await api.watchIPNBus(mask: [.initialState, .prefs], consumer: Bus(route: self))
            // No incoming connection (Taildrop, PeerAPI, a port of another device): shields up at each start.
            _ = try await api.editPrefs(mask: Ipn.MaskedPrefs().shieldsUp(true))
        } catch {
            await stop()
            throw error
        }
        upTask = Task.detached { try? await node.up() }
        return stream
    }

    func stop() async {
        signedIn = false
        await processor?.cancel(); processor = nil
        if let node { try? await node.close() }
        upTask?.cancel(); upTask = nil
        node = nil
        api = nil
        out?.finish(); out = nil
        if logFD >= 0 { close(logFD); logFD = -1 }
    }

    /// Signs the node out at the control server (best effort, 5 s), stops it, and deletes its state folder.
    func signOut() async {
        if let node, let loop = try? await node.loopback() { await Self.logout(loop) }
        await stop()
        try? FileManager.default.removeItem(at: stateFolder)
    }

    /// `POST /localapi/v0/logout` on the loopback (LocalAPIClient's `logout` is not public).
    private static func logout(_ loop: TailscaleNode.LoopbackConfig) async {
        guard let ip = loop.ip, let port = loop.port, let url = URL(string: "http://\(ip):\(port)/localapi/v0/logout") else { return }
        var r = URLRequest(url: url, timeoutInterval: 5)
        r.httpMethod = "POST"
        r.setValue("localapi", forHTTPHeaderField: "Sec-Tailscale")
        r.setValue("Basic " + Data("tsnet:\(loop.localAPIKey)".utf8).base64EncodedString(), forHTTPHeaderField: "Authorization")
        let c = URLSessionConfiguration.ephemeral
        c.connectionProxyDictionary = [:]
        _ = try? await URLSession(configuration: c).data(for: r)
    }

    /// TailscaleKit's `LocalAPIClient` uses `URLSessionConfiguration.default`, whose cache is `URLCache.shared`: it
    /// wrote the answer of `/localapi/v0/prefs` to `Library/Caches/<bundle id>/Cache.db` (seen on the simulator).
    /// The app's own sessions use no cache, so the shared cache becomes a zero-size cache in memory. (The old
    /// shared cache is not read: a read opens its database file.)
    private static func noSharedDiskCache() {
        URLCache.shared = URLCache(memoryCapacity: 0, diskCapacity: 0, directory: nil)
    }

    private func prepareFolder() throws {
        let fm = FileManager.default
        let protection: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        try fm.createDirectory(at: stateFolder, withIntermediateDirectories: true, attributes: protection)
        try fm.setAttributes(protection, ofItemAtPath: stateFolder.path)
        var folder = stateFolder
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    }

    private func openLog() -> Int32 {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-tailscale-log") {
            logFD = open(stateFolder.appendingPathComponent("go-debug.log").path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
            return logFD
        }
        #endif
        return -1                                // libtailscale: -1 discards the whole Go log
    }

    #if DEBUG
    /// The node's prefs (the live test checks shields up, no route, no exit node).
    func prefs() async throws -> Ipn.Prefs {
        guard let api else { throw URLError(.notConnectedToInternet) }
        return try await api.getPrefs()
    }
    #endif

    // MARK: The bus

    fileprivate func take(_ n: Ipn.Notify) async {
        if let s = n.BrowseToURL, let url = URL(string: s), url.scheme == "https" { out?.yield(.loginURL(url)) }
        switch n.State {
        case .NeedsLogin?:
            signedIn = false
            out?.yield(.needsLogin)
        case .NeedsMachineAuth?:
            out?.yield(.needsApproval)
        case .Running?:
            signedIn = true
            out?.yield(await running())
        default:
            break
        }
        if let e = n.ErrMessage, !e.isEmpty { out?.yield(.failed(e)) }
    }

    fileprivate func busFailed(_ error: any Error) {
        guard node != nil else { return }
        out?.yield(.failed(error.localizedDescription))
    }

    /// The tailnet's name and this node's IPv4 address.
    private func running() async -> TailscaleNodeEvent {
        let status = try? await api?.backendStatus()
        let tailnet = status?.CurrentTailnet?.Name ?? "your tailnet"
        let address = status?.TailscaleIPs?.first(where: { !$0.contains(":") }) ?? status?.TailscaleIPs?.first ?? "no address yet"
        return .running(tailnet: tailnet, address: address)
    }

    // MARK: DaemonRoute

    /// The loopback of the running node (the address and the proxy credential, in memory only).
    private func loopbackAsync() async throws -> TailscaleNode.LoopbackConfig {
        guard let node, signedIn else { throw URLError(.notConnectedToInternet) }
        return try await node.loopback()
    }

    /// A configuration whose traffic goes through the node: no cookie storage and no cache (as the direct route).
    /// The transport and the connector add the no-redirect delegate.
    nonisolated func configuration() async throws -> URLSessionConfiguration {
        let proxy = try Self.socks(try await loopbackAsync())
        let c = URLSessionConfiguration.ephemeral
        c.proxyConfigurations = [proxy]
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.waitsForConnectivity = false
        return c
    }

    nonisolated func proxy() async -> ProxyConfiguration? {
        guard let loop = try? await loopbackAsync() else { return nil }
        return try? Self.socks(loop)
    }

    private nonisolated static func socks(_ loop: TailscaleNode.LoopbackConfig) throws -> ProxyConfiguration {
        guard let ip = loop.ip, let port = loop.port, let p = NWEndpoint.Port(rawValue: UInt16(clamping: port)) else {
            throw URLError(.cannotConnectToHost)
        }
        let proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: NWEndpoint.Host(ip), port: p))
        proxy.applyCredential(username: "tsnet", password: loop.proxyCredential)
        return proxy
    }
}

/// The IPN bus of the node, given to the route in order.
private actor Bus: MessageConsumer {
    let route: TailscaleRoute
    init(route: TailscaleRoute) { self.route = route }
    func notify(_ notify: Ipn.Notify) async { await route.take(notify) }
    func error(_ error: any Error) { Task { [route] in await route.busFailed(error) } }
}

/// The Swift side of the node's log says nothing (a line can name the loopback address); the Go log goes to
/// `logFileHandle` (-1: nowhere).
private struct QuietLog: LogSink {
    let logFileHandle: Int32?
    func log(_ message: String) {}
}
#endif
