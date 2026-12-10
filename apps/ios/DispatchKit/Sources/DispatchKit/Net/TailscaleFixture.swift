import Foundation
import Network

/// The node of a scene (DEBUG `-tailscale-state <name>`): `start` plays the events of the named state and then
/// waits. No network, no file.
public actor ScriptedTailscaleNode: TailscaleNodeDriver {
    private let script: [TailscaleNodeEvent]
    private var out: AsyncStream<TailscaleNodeEvent>.Continuation?
    private let failure: String?

    public init(events: [TailscaleNodeEvent], failStart: String? = nil) {
        script = events
        failure = failStart
    }

    public func start() async throws -> AsyncStream<TailscaleNodeEvent> {
        if let failure { throw ScriptedStartError(text: failure) }
        let (stream, c) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        for e in script { c.yield(e) }
        out = c
        return stream
    }

    public func stop() async { out?.finish(); out = nil }
    public func signOut() async -> Bool { out?.finish(); out = nil; return true }

    struct ScriptedStartError: Error, LocalizedError {
        let text: String
        var errorDescription: String? { text }
    }

    /// The states that a scene can show: (the switch, signed in before, the events of the start).
    public static func scene(_ name: String) -> (wanted: Bool, signedIn: Bool, node: ScriptedTailscaleNode)? {
        let url = URL(string: "https://login.tailscale.com/a/scene")!
        switch name {
        case "off": return (false, false, .init(events: []))
        case "starting": return (true, false, .init(events: []))
        case "waiting": return (true, false, .init(events: [.needsLogin, .loginURL(url)]))
        case "approval": return (true, false, .init(events: [.needsApproval]))
        case "connected": return (true, true, .init(events: [.running(tailnet: "example.ts.net", address: "100.64.0.9")]))
        case "stopped": return (false, true, .init(events: []))
        case "failed": return (true, false, .init(events: [], failStart: "The node cannot reach the Tailscale server"))
        default: return nil
        }
    }
}

#if DEBUG
/// The route of a scene in the built-in Tailscale state: its kind only (a scene's transport answers from files).
/// DEBUG only (security check 4, F7c): a Release build has no route of the kind `.tailscale` that goes direct.
public struct StandInTailscaleRoute: DaemonRoute {
    public init() {}
    public var kind: RouteKind { .tailscale }
    public func configuration() async throws -> URLSessionConfiguration { try await DirectRoute().configuration() }
    public func proxy() async -> ProxyConfiguration? { nil }
}
#endif
