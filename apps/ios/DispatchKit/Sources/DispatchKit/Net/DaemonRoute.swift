import Foundation
import Network

public enum RouteKind: String, Sendable { case direct, tailscale }

/// The way to the Mac. One route gives the `URLSessionConfiguration` of all traffic (HTTP and the socket),
/// and the proxy of the one web view (Task 30).
public protocol DaemonRoute: Sendable {
    var kind: RouteKind { get }
    /// For HTTP and for the socket. The built-in Tailscale route (Task 32) adds its loopback SOCKS5 proxy.
    func configuration() async throws -> URLSessionConfiguration
    /// For the web view of Task 30; nil for a direct route.
    func proxy() async -> ProxyConfiguration?
}

/// The loopback SOCKS5 proxy of the built-in Tailscale node.
public enum DaemonProxy {
    /// The proxy at `ip`:`port` with the node's credential (user `tsnet`). No failover (security check 4, F7b): a
    /// proxy that does not answer never turns into a direct connection. Nil for a loopback with no address or port.
    public static func socks(ip: String?, port: Int?, credential: String) -> ProxyConfiguration? {
        guard let ip, let port, let p = NWEndpoint.Port(rawValue: UInt16(clamping: port)) else { return nil }
        var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: NWEndpoint.Host(ip), port: p))
        proxy.applyCredential(username: "tsnet", password: credential)
        proxy.allowFailover = false
        return proxy
    }
}

/// Straight to the address (the LAN, the Tailscale app's VPN, or a public HTTPS name).
public struct DirectRoute: DaemonRoute {
    public init() {}
    public var kind: RouteKind { .direct }

    public func configuration() async throws -> URLSessionConfiguration {
        let c = URLSessionConfiguration.default
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.waitsForConnectivity = false
        return c
    }

    public func proxy() async -> ProxyConfiguration? { nil }
}
