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
/// - A watch of the bus that ends (TailscaleKit's 60 s idle limit) or fails opens again (`keepWatching`); it is not a
///   failure of the node.
actor TailscaleRoute: DaemonRoute, TailscaleNodeDriver {
    nonisolated let kind: RouteKind = .tailscale
    nonisolated static let hostName = "dispatch-iphone"
    let stateFolder: URL

    private var node: TailscaleNode?
    private var api: LocalAPIClient?
    private var processor: MessageProcessor?
    private var upTask: Task<Void, Never>?
    private var watchTask: Task<Void, Never>?
    /// The start waits for the first watch (open or failed).
    private var firstOpen: CheckedContinuation<Void, Never>?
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
        // The watch of the bus opens again each time that it ends: TailscaleKit reads it with a session whose idle
        // limit is 60 s, and the node sends nothing while nothing changes. The end of a watch is not a failure.
        // The first watch is open before `up()` (the login URL comes from it).
        let events = keepWatching(BusWatcher(route: self))
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            firstOpen = c
            watchTask = Task { [weak self] in for await e in events { await self?.forward(e) } }
        }
        do {
            // No incoming connection (Taildrop, PeerAPI, a port of another device): shields up at each start.
            _ = try await api.editPrefs(mask: Ipn.MaskedPrefs().shieldsUp(true))
        } catch {
            await stop()
            throw error
        }
        // Only a failed `up()` (or a state that the node itself reports as failed) is a failure of the node.
        upTask = Task.detached { [weak self] in
            do { try await node.up() } catch { await self?.upFailed(error, of: node) }
        }
        return stream
    }

    func stop() async {
        signedIn = false
        let node = node
        self.node = nil
        api = nil
        watchTask?.cancel(); watchTask = nil
        await processor?.cancel(); processor = nil
        upTask?.cancel(); upTask = nil
        if let node { try? await node.close() }
        out?.finish(); out = nil
        if logFD >= 0 { close(logFD); logFD = -1 }
    }

    /// Signs the node out at the control server, stops it, and deletes its state folder. The logout needs a running
    /// node: a stopped node (the switch off) is started for it, only when it has a state file to sign out. The start
    /// and the logout have 10 s together (`tailscaleLogout`). False when the control server did not take it.
    func signOut() async -> Bool {
        let hasState = FileManager.default.fileExists(atPath: stateFolder.appendingPathComponent("tailscaled.state").path)
        var ok = !hasState && node == nil                   // never signed in: nothing to sign out
        if !ok {
            logoutOpen = true
            defer { logoutOpen = false }
            ok = await tailscaleLogout(nodeRunning: node != nil,
                                       startForLogout: { [self] in try await self.startForLogout() },
                                       logout: { [self] in await self.logoutNow() })
        }
        await stop()
        try? FileManager.default.removeItem(at: stateFolder)
        return ok
    }

    /// The sign-out waits for its logout (a node started for it after the limit is closed at once).
    private var logoutOpen = false

    /// A node with no watch and no `up()`: only its LocalAPI, for the logout.
    private func startForLogout() async throws {
        guard logoutOpen else { throw CancellationError() }
        try prepareFolder()
        Self.noSharedDiskCache()
        let config = Configuration(hostName: Self.hostName, path: stateFolder.path, authKey: nil,
                                   controlURL: kDefaultControlURL, ephemeral: false)
        let node = try TailscaleNode(config: config, logger: QuietLog(logFileHandle: openLog()))
        self.node = node
        _ = try await node.loopback()
        if !logoutOpen {                                    // the limit came first: the sign-out went on without it
            if self.node === node { self.node = nil }
            try? await node.close()
            throw CancellationError()
        }
    }

    private func logoutNow() async -> Bool {
        guard let node, let loop = try? await node.loopback() else { return false }
        return await Self.logout(loop)
    }

    /// `POST /localapi/v0/logout` on the loopback (LocalAPIClient's `logout` is not public). True on a 2xx answer.
    private static func logout(_ loop: TailscaleNode.LoopbackConfig) async -> Bool {
        guard let ip = loop.ip, let port = loop.port, let url = URL(string: "http://\(ip):\(port)/localapi/v0/logout") else { return false }
        var r = URLRequest(url: url, timeoutInterval: 10)
        r.httpMethod = "POST"
        r.setValue("localapi", forHTTPHeaderField: "Sec-Tailscale")
        r.setValue("Basic " + Data("tsnet:\(loop.localAPIKey)".utf8).base64EncodedString(), forHTTPHeaderField: "Authorization")
        let c = URLSessionConfiguration.ephemeral
        c.connectionProxyDictionary = [:]
        guard let (_, response) = try? await URLSession(configuration: c).data(for: r),
              let status = (response as? HTTPURLResponse)?.statusCode else { return false }
        return (200..<300).contains(status)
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

    /// Opens one watch of the bus (`keepWatching` calls it again when a watch ends). The stream ends when the watch
    /// fails or ends.
    fileprivate func openWatch() async throws -> AsyncStream<TailscaleNodeEvent> {
        defer { firstOpen?.resume(); firstOpen = nil }
        guard let api else { throw URLError(.cancelled) }
        await processor?.cancel(); processor = nil
        let (stream, out) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        let processor = try await api.watchIPNBus(mask: [.initialState, .prefs], consumer: Bus(route: self, out: out))
        self.processor = processor
        out.onTermination = { _ in Task { await processor.cancel() } }
        return stream
    }

    /// The node's state of now (before a watch opens again: a change in the gap is not missed).
    fileprivate func readState() async -> TailscaleNodeEvent? {
        guard let api, let status = try? await api.backendStatus() else { return nil }
        switch status.BackendState {
        case "NeedsLogin":
            signedIn = false
            return .needsLogin
        case "NeedsMachineAuth":
            return .needsApproval
        case "Running":
            signedIn = true
            return Self.running(status)
        default:
            return nil
        }
    }

    private func forward(_ e: TailscaleNodeEvent) { out?.yield(e) }

    private func upFailed(_ error: any Error, of node: TailscaleNode) {
        guard self.node === node else { return }             // a stop, not a failure
        out?.yield(.failed(error.localizedDescription))
    }

    /// The events of one notification of the bus.
    fileprivate func events(_ n: Ipn.Notify) async -> [TailscaleNodeEvent] {
        var events: [TailscaleNodeEvent] = []
        if let s = n.BrowseToURL, let url = URL(string: s), url.scheme == "https" { events.append(.loginURL(url)) }
        switch n.State {
        case .NeedsLogin?:
            signedIn = false
            events.append(.needsLogin)
        case .NeedsMachineAuth?:
            events.append(.needsApproval)
        case .Running?:
            signedIn = true
            let status = try? await api?.backendStatus()
            events.append(Self.running(status))
        default:
            break
        }
        if let e = n.ErrMessage, !e.isEmpty { events.append(.failed(e)) }
        return events
    }

    /// The tailnet's name and this node's IPv4 address.
    private static func running(_ status: IpnState.Status?) -> TailscaleNodeEvent {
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

/// One watch of the IPN bus, given to the route in order. An error ends the watch (`keepWatching` opens another).
private actor Bus: MessageConsumer {
    let route: TailscaleRoute
    let out: AsyncStream<TailscaleNodeEvent>.Continuation
    init(route: TailscaleRoute, out: AsyncStream<TailscaleNodeEvent>.Continuation) { self.route = route; self.out = out }
    func notify(_ notify: Ipn.Notify) async { for e in await route.events(notify) { out.yield(e) } }
    func error(_ error: any Error) { out.finish() }
}

/// The watch of the route's bus, for `keepWatching`.
private struct BusWatcher: TailscaleBusWatcher {
    let route: TailscaleRoute
    func open() async throws -> AsyncStream<TailscaleNodeEvent> { try await route.openWatch() }
    func readState() async -> TailscaleNodeEvent? { await route.readState() }
}

/// The Swift side of the node's log says nothing (a line can name the loopback address); the Go log goes to
/// `logFileHandle` (-1: nowhere).
private struct QuietLog: LogSink {
    let logFileHandle: Int32?
    func log(_ message: String) {}
}
#endif
