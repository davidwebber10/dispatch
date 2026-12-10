import Foundation
import DispatchKit

/// Makes the built-in Tailscale node and its route, when this build has TailscaleKit (`Tailscale.yml`).
/// One node for the whole app (`ServerShelf` makes it one time); its switch is in the app's defaults.
/// A build with no framework has no node: no row in the Connection sheet, and no symbol of the library.
enum TailscaleSetup {
    static var frameworkInBuild: Bool {
        #if canImport(TailscaleKit) && DISPATCH_TAILSCALE
        true
        #else
        false
        #endif
    }

    /// The controller (the switch and the sign-in) and the route of the node. Nil with no framework, and in a
    /// scene that has no `-tailscale-state <name>` (DEBUG: a stand-in node in that state).
    @MainActor static func make(environment: AppEnvironment, arguments: [String] = ProcessInfo.processInfo.arguments) -> (TailscaleController, DaemonRoute)? {
        #if DEBUG
        if environment.isScene {
            guard let i = arguments.firstIndex(of: "-tailscale-state"), i + 1 < arguments.count,
                  let s = ScriptedTailscaleNode.scene(arguments[i + 1]) else { return nil }
            environment.appDefaults.set(s.wanted, forKey: TailscaleController.wantedKey)
            environment.appDefaults.set(s.signedIn, forKey: TailscaleController.signedInKey)
            return (TailscaleController(node: s.node, defaults: environment.appDefaults), StandInTailscaleRoute())
        }
        #endif
        #if canImport(TailscaleKit) && DISPATCH_TAILSCALE
        let route = TailscaleRoute()
        return (TailscaleController(node: route, defaults: environment.appDefaults), route)
        #else
        return nil
        #endif
    }

    /// The node has a state on disk (its keys): there is a node to sign out (review 3, E1).
    static var nodeStateExists: Bool {
        #if canImport(TailscaleKit) && DISPATCH_TAILSCALE
        FileManager.default.fileExists(atPath: TailscaleRoute.defaultStateFolder.appendingPathComponent("tailscaled.state").path)
        #else
        false
        #endif
    }
}
