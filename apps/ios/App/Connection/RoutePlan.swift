import Foundation
import Network
import DispatchKit

/// The network of one client (security check 3, T1), made one time per connect from one read of the route: the
/// transport of the client and its gate, the connector of its events socket, the configuration of the Inbox
/// downloads, and the proxy of the thread page's web view. Each of them takes its network from the plan that is kept
/// with the client, never from the route of the moment. A route change makes a new client with a new plan, and the
/// old client is retired as a whole (`AppModel.retireClient`).
struct RoutePlan: Sendable {
    /// The route that the plan was made from. The client's gate asks a proof on plain http only on `.direct`.
    let kind: RouteKind
    let transport: HTTPTransport
    let connector: SocketConnector
    /// The web view's proxy: on the built-in route, the node's SOCKS5 proxy of the read; nil on the direct route. A
    /// built-in plan with no proxy loads no page (never a direct connection).
    let webProxy: ProxyConfiguration?
    /// The route's configuration of the read (the downloads copy it).
    private let configuration: URLSessionConfiguration

    init(kind: RouteKind, configuration: URLSessionConfiguration, transport: HTTPTransport, connector: SocketConnector,
         webProxy: ProxyConfiguration?) {
        self.kind = kind
        self.configuration = configuration.copy() as! URLSessionConfiguration
        self.transport = transport
        self.connector = connector
        self.webProxy = webProxy
    }

    /// A copy of the configuration of the read, for one download of an Inbox file.
    func downloadConfiguration() -> URLSessionConfiguration { configuration.copy() as! URLSessionConfiguration }

    /// One read of `route` (one route object, taken one time by the caller): its configuration and, on the built-in
    /// route, a proxy object of its own for the web view (the web view sets `matchDomains` on it; the configuration's
    /// proxy is not shared). A scene's (or a test's) `transport` and `connector` replace the real ones.
    static func make(_ route: DaemonRoute, transport: HTTPTransport?, connector: SocketConnector?) async throws -> RoutePlan {
        let kind = route.kind
        let configuration = try await route.configuration()
        let proxy = kind == .tailscale ? await route.proxy() : nil
        return RoutePlan(kind: kind, configuration: configuration,
                         transport: transport ?? URLSessionTransport(configuration: configuration),
                         connector: connector ?? URLSessionConnector(configuration: configuration),
                         webProxy: proxy)
    }
}

/// A client and the plan that made its network: they are made together and go together.
struct PlannedClient: Sendable {
    let client: DaemonClient
    let plan: RoutePlan
}
