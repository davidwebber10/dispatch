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
