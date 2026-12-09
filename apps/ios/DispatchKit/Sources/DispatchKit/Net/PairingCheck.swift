import Foundation

/// The exact text of the spec for a daemon that lacks a capability (G1: the app turns the feature off and says this).
public let updateText = "Update Dispatch on the Mac to 4.22.0 or later"

/// The capabilities of 4.22.0 that the app uses (`GET /api/host-context`).
public enum Capability: String, Sendable, CaseIterable {
    case inbox = "inbox-v1", apns = "apns-v1", notify = "notify-v1", chatClientId = "chat-client-id"
}

/// What the app knows about the paired daemon after a check.
public struct DaemonFacts: Sendable, Equatable {
    public var version: String
    public var capabilities: Set<String>
    public var deviceId: String
    /// The Tailscale HostName of the Mac, else the first label of the address (G3).
    public var macName: String
    /// How long `GET /api/whoami` took (the "Response" row of the Connection sheet).
    public var responseTime: Duration?

    public init(version: String, capabilities: Set<String>, deviceId: String, macName: String, responseTime: Duration? = nil) {
        self.version = version; self.capabilities = capabilities; self.deviceId = deviceId; self.macName = macName; self.responseTime = responseTime
    }

    /// The capabilities that this daemon lacks, in the order of `Capability.allCases`.
    public var missing: [Capability] { Capability.allCases.filter { !has($0) } }
    public func has(_ c: Capability) -> Bool { capabilities.contains(c.rawValue) }
}

public enum PairingCheck: Sendable, Equatable {
    case paired(DaemonFacts), mustPair, unreachable(URLError.Code)
}

extension DaemonClient {
    /// Asks `whoami`, `host-context`, `state/update` and `state/tailscale` together.
    /// `.mustPair` (and the credential is cleared): no credential, a 401, or an owner answer with no `deviceId`
    /// (the Mac revoked this iPhone; over a tailnet the gate still admits reads, so only this tells).
    /// `.unreachable`: no answer from `whoami`; the credential stays.
    public func check() async -> PairingCheck {
        guard credentials.read() != nil else { credentials.clear(); return .mustPair }
        async let timedWho: (Result<WhoAmI, DaemonError>, Duration) = {
            let clock = ContinuousClock(), start = clock.now
            let r: Result<WhoAmI, DaemonError> = await attempt { try await self.get("/api/whoami") }
            return (r, clock.now - start)
        }()
        async let host: Result<HostContext, DaemonError> = attempt { try await self.get("/api/host-context") }
        async let update: Result<UpdateState, DaemonError> = attempt { try await self.get("/api/state/update") }
        async let tailscale: Result<TailscaleState, DaemonError> = attempt { try await self.get("/api/state/tailscale") }
        let ((w, took), h, u, t) = await (timedWho, host, update, tailscale)

        let deviceId: String
        switch w {
        case .failure(.unreachable(let code)): return .unreachable(code)
        case .failure(.http(status: 401, _)): credentials.clear(); return .mustPair
        case .failure: return .unreachable(.badServerResponse)
        case .success(let answer):
            guard answer.kind == "owner", let id = answer.deviceId, !id.isEmpty else { credentials.clear(); return .mustPair }
            deviceId = id
        }
        // A 401 on the other routes also means the credential is not good any more.
        for r in [h.map { _ in () }, u.map { _ in () }] { if case .failure(.http(status: 401, _)) = r { credentials.clear(); return .mustPair } }

        let capabilities = (try? h.get().capabilities).map(Set.init) ?? []
        let version = (try? u.get().currentVersion) ?? ""
        let name = (try? t.get().hostname)?.flatMap { $0.isEmpty ? nil : $0 } ?? address.firstLabel
        return .paired(DaemonFacts(version: version, capabilities: capabilities, deviceId: deviceId, macName: name, responseTime: took))
    }
}

private func attempt<T: Sendable>(_ body: @Sendable () async throws -> T) async -> Result<T, DaemonError> {
    do { return .success(try await body()) }
    catch let e as DaemonError { return .failure(e) }
    catch { return .failure(.badAnswer(String(describing: error))) }
}
