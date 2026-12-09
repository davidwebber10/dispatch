import Foundation

/// Why the Mac gives no answer. The status line and the Connection sheet say it in words.
public enum UnreachableReason: Sendable, Equatable {
    case noNetwork, vpnOff, noAnswer, notRunning, other(String)
    /// Security A1: a machine answered at a plain-http address, but it did not prove that it is the Mac.
    case notMyMac
    /// The prove route is not there (404): a Dispatch older than 4.22.0.
    case oldDaemon
    /// The credential has a form older than 4.22.0: it cannot be proven.
    case oldPairing

    /// The reason of a failed proof; nil for no answer (then the URL error code tells, as for any request).
    public init?(proof: ProofFailure) {
        switch proof {
        case .unreachable: return nil
        case .notMyMac: self = .notMyMac
        case .oldDaemon: self = .oldDaemon
        case .oldPairing: self = .oldPairing
        }
    }
}

/// Why a request got no answer, from its URL error, the address, the route and whether a VPN is up (G26).
/// - `.notConnectedToInternet`: no network.
/// - `.cannotConnectToHost` with a VPN up, or to an address that is not a tailnet address: the host said no,
///   so Dispatch is not running there.
/// - `.timedOut`, `.cannotFindHost`, `.cannotConnectToHost`, `.networkConnectionLost` on the direct route to a
///   tailnet address with no VPN: the Tailscale app is off.
/// - Each other case of those four: the Mac does not answer.
public func classify(_ code: URLError.Code, address: DaemonAddress, route: RouteKind, vpnUp: Bool) -> UnreachableReason {
    let silent: Set<URLError.Code> = [.timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost]
    if code == .notConnectedToInternet { return .noNetwork }
    if code == .cannotConnectToHost && (vpnUp || !address.isTailnet) { return .notRunning }
    if silent.contains(code) {
        return route == .direct && address.isTailnet && !vpnUp ? .vpnOff : .noAnswer
    }
    if code == .badServerResponse { return .other("The Mac gave an answer that the app cannot read") }
    if code == .secureConnectionFailed || code == .serverCertificateUntrusted || code == .serverCertificateHasBadDate {
        return .other("The Mac's certificate is not trusted")
    }
    return .other("")
}

/// The state of the link to the Mac, as the status line says it. The line always has text (never a spinner alone).
public enum ConnectionStatus: Sendable, Equatable {
    case connected(mac: String), connecting(mac: String), reconnecting(mac: String), unreachable(mac: String, UnreachableReason)

    public var line: String {
        switch self {
        case .connected(let mac): mac
        case .connecting(let mac): "Connecting to \(mac)"
        case .reconnecting(let mac): "Reconnecting to \(mac)"
        case .unreachable(_, .noNetwork): "No network"
        case .unreachable(_, .vpnOff): "Tailscale is off"
        case .unreachable(let mac, .noAnswer): "\(mac) does not answer"
        case .unreachable(let mac, .notRunning): "Dispatch is not running on \(mac)"
        case .unreachable(let mac, .other(let text)): text.isEmpty ? "\(mac) does not answer" : text
        case .unreachable(_, .notMyMac): "Another machine answers at this address"
        case .unreachable(let mac, .oldDaemon): "Update Dispatch on \(mac)"
        case .unreachable(_, .oldPairing): "Pair this iPhone again"
        }
    }

    /// With the Tailscale app off, the line and the sheet show "Open Tailscale".
    public var showsOpenTailscale: Bool { self == .unreachable(mac: mac, .vpnOff) }

    public var mac: String {
        switch self {
        case .connected(let m), .connecting(let m), .reconnecting(let m), .unreachable(let m, _): m
        }
    }

    /// An open socket is connected. Else the reason of the last check that got no answer; else connecting
    /// (before the first open) or reconnecting (after it).
    public static func from(link: LinkState, hasOpened: Bool, unreachable: UnreachableReason?, mac: String) -> ConnectionStatus {
        if link == .open { return .connected(mac: mac) }
        if let unreachable { return .unreachable(mac: mac, unreachable) }
        return hasOpened ? .reconnecting(mac: mac) : .connecting(mac: mac)
    }
}
