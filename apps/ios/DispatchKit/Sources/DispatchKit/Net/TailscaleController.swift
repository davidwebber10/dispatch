import Foundation
import Observation

/// What the built-in Tailscale node reports (the app maps the IPN bus of TailscaleKit to these).
public enum TailscaleNodeEvent: Sendable, Equatable {
    /// The node needs a sign-in (the login URL can come later).
    case needsLogin
    /// The page where the owner signs in. A later URL replaces an earlier one.
    case loginURL(URL)
    /// Signed in, but the admin of the tailnet must approve the device.
    case needsApproval
    /// On the tailnet: its name and this node's address.
    case running(tailnet: String, address: String)
    case failed(String)
}

/// The node behind the sign-in (the real one is `TailscaleRoute` in the app; tests and scenes use a stand-in).
public protocol TailscaleNodeDriver: Sendable {
    /// Starts the node. It returns when the node reports its events (not when it is on the tailnet: the node's
    /// `up()` waits for the sign-in). The stream ends when the node stops.
    func start() async throws -> AsyncStream<TailscaleNodeEvent>
    /// Stops the node. The sign-in stays (in the node's state folder).
    func stop() async
    /// Signs the node out at the control server (a stopped node is started for it, 10 s at most), stops it, and
    /// deletes its state folder. False when the control server did not take the logout.
    func signOut() async -> Bool
}

/// The state of the built-in Tailscale node, as the Connection sheet says it.
public enum TailscaleNodeState: Sendable, Equatable {
    case notSignedIn
    case starting
    /// The URL is nil until the node gives it.
    case waitingForSignIn(URL?)
    case needsApproval
    case connected(tailnet: String, address: String)
    /// Signed in, and the switch is off.
    case stopped
    case failed(String)
    /// The node gave a sign-in address that is not Tailscale's: the app does not open it.
    case badSignInAddress

    public static let nodeEndedText = "The Tailscale node stopped. Turn the switch off and on to start it again."

    public var text: String {
        switch self {
        case .notSignedIn: "Off. Not signed in to Tailscale."
        case .starting: "Starting Tailscale"
        case .waitingForSignIn(nil): "Waiting for the sign-in page"
        case .waitingForSignIn: "Waiting for you to sign in to Tailscale"
        case .needsApproval: "Signed in. The admin of your tailnet must approve this iPhone."
        case .connected(let tailnet, let address): "Connected to \(tailnet) as \(address)"
        case .stopped: "Off. You stay signed in to Tailscale."
        case .failed(let reason): reason.isEmpty ? "Tailscale failed" : "Tailscale failed: \(reason)"
        case .badSignInAddress: "The sign-in address was not Tailscale's."
        }
    }
}

/// The switch, the sign-in and the state of the built-in Tailscale node. The switch is off until the owner turns
/// it on; the app then uses the node only after the sign-in (see `chooseRoute`). Each start, stop and sign-out
/// starts a new generation: an event of an older run changes nothing.
@MainActor @Observable public final class TailscaleController {
    public nonisolated static let wantedKey = "tailscale.wanted"
    public nonisolated static let signedInKey = "tailscale.signedIn"

    public private(set) var state: TailscaleNodeState
    /// The switch.
    public private(set) var wanted: Bool
    /// The node reached the tailnet once and was not signed out since.
    public private(set) var signedIn: Bool
    public var isConnected: Bool { if case .connected = state { true } else { false } }

    /// Called after each change of the state or the switch (the app picks the route again).
    @ObservationIgnored public var onChange: (@MainActor () -> Void)?

    @ObservationIgnored private let node: TailscaleNodeDriver
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var running = false
    @ObservationIgnored private var events: Task<Void, Never>?

    public init(node: TailscaleNodeDriver, defaults: UserDefaults) {
        self.node = node
        self.defaults = defaults
        wanted = defaults.bool(forKey: Self.wantedKey)
        signedIn = defaults.bool(forKey: Self.signedInKey)
        state = defaults.bool(forKey: Self.signedInKey) ? .stopped : .notSignedIn
    }

    /// At launch, beside the first draw of the cache: starts the node when the switch is on.
    public func startIfWanted() async {
        if wanted { await start() }
    }

    public func setWanted(_ on: Bool) async {
        if on { signOutNotice = nil }
        wanted = on
        defaults.set(on, forKey: Self.wantedKey)
        changed()
        if on { await start() } else { await stop() }
    }

    /// Starts the node. A start while one runs (or while the node runs) does nothing.
    public func start() async {
        guard !running else { return }
        running = true
        generation += 1
        let gen = generation
        set(.starting)
        let stream: AsyncStream<TailscaleNodeEvent>
        do {
            stream = try await node.start()
        } catch {
            guard gen == generation else { return }
            running = false
            set(.failed(error.localizedDescription))
            return
        }
        guard gen == generation else { return }
        events = Task { [weak self] in
            for await e in stream { self?.take(e, gen) }
            self?.ended(gen)
        }
    }

    /// Stops the node and starts it again (its loopback listener was taken back while the app was suspended).
    /// Nothing happens when the switch is off.
    public func restart() async {
        guard wanted else { return }
        await stop()
        await start()
    }

    /// Stops the node. The sign-in stays.
    public func stop() async {
        generation += 1
        events?.cancel(); events = nil
        running = false
        set(signedIn ? .stopped : .notSignedIn)
        await node.stop()
    }

    /// "Sign out of Tailscale": the switch goes off, and the node's state folder goes.
    public func signOut() async {
        generation += 1
        events?.cancel(); events = nil
        running = false
        wanted = false
        signedIn = false
        defaults.set(false, forKey: Self.wantedKey)
        defaults.set(false, forKey: Self.signedInKey)
        set(.notSignedIn)
        signOutNotice = await node.signOut() ? nil : Self.removeInAdminText
    }

    /// The control server did not take the logout: the device stays in the tailnet until the owner removes it.
    public private(set) var signOutNotice: String?
    nonisolated public static let removeInAdminText = "Remove dispatch-iphone in the Tailscale admin console."

    /// The hosts of a Tailscale sign-in page: login.tailscale.com, and controlplane.tailscale.com (the control
    /// server that the library uses, `kDefaultControlURL`).
    nonisolated public static let signInHosts: Set<String> = ["login.tailscale.com", "controlplane.tailscale.com"]

    /// An https address on one of `signInHosts`, with no user and no other port.
    nonisolated public static func isTailscaleSignIn(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased(), signInHosts.contains(host),
              url.user == nil, url.password == nil, url.port == nil || url.port == 443 else { return false }
        return true
    }

    private func take(_ e: TailscaleNodeEvent, _ gen: Int) {
        guard gen == generation else { return }
        switch e {
        case .needsLogin:
            if signedIn { markSignedIn(false) }      // the key expired or the node was removed
            if case .waitingForSignIn(.some) = state { return }   // the bus repeats the state with no URL
            set(.waitingForSignIn(nil))
        case .loginURL(let url):
            set(Self.isTailscaleSignIn(url) ? .waitingForSignIn(url) : .badSignInAddress)
        case .needsApproval:
            set(.needsApproval)
        case .running(let tailnet, let address):
            markSignedIn(true)
            set(.connected(tailnet: tailnet, address: address))
        case .failed(let reason):
            set(.failed(reason))
        }
    }

    private func ended(_ gen: Int) {
        guard gen == generation else { return }
        running = false
        events = nil
        set(.failed(TailscaleNodeState.nodeEndedText))
    }

    private func markSignedIn(_ on: Bool) {
        signedIn = on
        defaults.set(on, forKey: Self.signedInKey)
    }

    private func set(_ s: TailscaleNodeState) {
        state = s
        changed()
    }

    private func changed() { onChange?() }
}
