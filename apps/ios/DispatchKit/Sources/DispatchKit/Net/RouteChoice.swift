import Foundation

/// The route of the traffic to the Mac. The built-in Tailscale node carries it only when all four hold: the owner
/// wants it (the switch in the Connection sheet), the framework is in the build, the node is signed in and running,
/// and the address of the Mac is a tailnet address (100.64/10 or *.ts.net). Else the direct route.
public func chooseRoute(wanted: Bool, frameworkInBuild: Bool, signedIn: Bool, address: DaemonAddress) -> RouteKind {
    wanted && frameworkInBuild && signedIn && address.isTailnet ? .tailscale : .direct
}
