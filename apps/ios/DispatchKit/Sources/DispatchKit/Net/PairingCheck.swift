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
    /// The daemon tags each APNs payload with the pairing it is for (`apns-from-v1`): with two or more servers, only
    /// then can a tap or a Reply find its server. Not in `Capability` (no feature of one server needs it).
    public var tagsPushes: Bool { capabilities.contains(Self.pushTagCapability) }
    public static let pushTagCapability = "apns-from-v1"
}

public enum PairingCheck: Sendable, Equatable {
    case paired(DaemonFacts), mustPair, unreachable(URLError.Code)
    /// Plain http: the address did not prove that it is the Mac. No cookie went; the credential stays.
    case notProven(ProofFailure)
    /// The credential cannot be read now (a locked Keychain): nothing was asked and nothing changes.
    case credentialLocked
}

/// The answer of `GET /api/whoami` alone: the pairing decision.
public enum WhoamiCheck: Sendable, Equatable {
    case paired(deviceId: String, responseTime: Duration), mustPair, unreachable(URLError.Code)
    /// Plain http: the address did not prove that it is the Mac. No cookie went; the credential stays.
    case notProven(ProofFailure)
    /// The credential cannot be read now (a locked Keychain): nothing was asked, the credential stays.
    case credentialLocked
}

/// The answer of `GET /api/whoami` on the fallback address.
public enum FallbackCheck: Sendable, Equatable {
    case sameMac(responseTime: Duration)
    /// A 401, or a whoami that does not name this iPhone's device: another machine has the address.
    case notMyMac
    case unreachable(URLError.Code)
    case credentialLocked
}

extension DaemonClient {
    /// The check on the fallback address. It never clears the credential: only the address that the owner paired
    /// with can say "pair again". `knownDeviceId`: this iPhone's device id (of the last whoami of the first address).
    /// A plain-http fallback gets no cookie before it proved that it is the Mac: a failed proof is `.notMyMac`, but
    /// no answer to it is `.unreachable`.
    public func checkFallback(knownDeviceId: String) async -> FallbackCheck {
        do { guard try credentials.read() != nil else { return .notMyMac } } catch { return .credentialLocked }
        let clock = ContinuousClock(), start = clock.now
        let w: Result<WhoAmI, DaemonError> = await attempt { try await self.get("/api/whoami") }
        switch w {
        case .failure(.unreachable(let code)), .failure(.notProven(.unreachable(let code))): return .unreachable(code)
        case .failure(.http(status: 401, _, _)), .failure(.notProven): return .notMyMac
        case .failure: return .unreachable(.badServerResponse)
        case .success(let answer):
            guard answer.kind == "owner", answer.deviceId == knownDeviceId else { return .notMyMac }
            return .sameMac(responseTime: clock.now - start)
        }
    }

    /// Asks `whoami` alone: the pairing decision waits for no other answer.
    /// `.mustPair` (and the credential is cleared): no credential, a 401, or an owner answer with no `deviceId`
    /// (the Mac revoked this iPhone; over a tailnet the gate still admits reads, so only this tells).
    /// `.unreachable`: no answer; the credential stays. `.notProven`: plain http, and the address did not prove that it
    /// is the Mac; nothing with the cookie went, and the credential stays (so a machine that answers 401 to
    /// everything cannot clear it: on http only a proven Mac reaches the 401 below).
    public func checkWhoami() async -> WhoamiCheck {
        let credential: String?
        do { credential = try credentials.read() } catch { return .credentialLocked }
        guard credential != nil else { credentials.clear(); return .mustPair }
        let clock = ContinuousClock(), start = clock.now
        let w: Result<WhoAmI, DaemonError> = await attempt { try await self.get("/api/whoami") }
        switch w {
        case .failure(.unreachable(let code)): return .unreachable(code)
        case .failure(.notProven(let f)): return .notProven(f)
        case .failure(.http(status: 401, _, _)): credentials.clear(); return .mustPair
        case .failure: return .unreachable(.badServerResponse)
        case .success(let answer):
            guard answer.kind == "owner", let id = answer.deviceId, !id.isEmpty else { credentials.clear(); return .mustPair }
            return .paired(deviceId: id, responseTime: clock.now - start)
        }
    }

    /// The most bytes of `/api/state/tailscale`.
    public static let tailscaleStateLimit = 64 * 1024

    /// Asks `host-context`, `state/update` and `state/tailscale` together, after `whoami` said paired. A failure of
    /// one leaves its field empty; it never changes the pairing.
    public func facts(deviceId: String, responseTime: Duration?) async -> DaemonFacts {
        async let host: Result<HostContext, DaemonError> = attempt { try await self.get("/api/host-context") }
        async let update: Result<UpdateState, DaemonError> = attempt { try await self.get("/api/state/update") }
        // Multi-server review A11: the answer that names the server has a limit (the name is cut to 30 characters later).
        async let tailscale: Result<TailscaleState, DaemonError> = attempt { try await self.get("/api/state/tailscale", limit: Self.tailscaleStateLimit) }
        let (h, u, t) = await (host, update, tailscale)
        let capabilities = (try? h.get().capabilities).map(Set.init) ?? []
        let version = (try? u.get().currentVersion) ?? ""
        let name = (try? t.get().hostname)?.flatMap { $0.isEmpty ? nil : $0 } ?? address.firstLabel
        return DaemonFacts(version: version, capabilities: capabilities, deviceId: deviceId, macName: name, responseTime: responseTime)
    }

    /// `checkWhoami()`, then (when paired) `facts`.
    public func check() async -> PairingCheck {
        switch await checkWhoami() {
        case .mustPair: return .mustPair
        case .unreachable(let code): return .unreachable(code)
        case .credentialLocked: return .credentialLocked
        case .notProven(let f): return .notProven(f)
        case .paired(let id, let took): return .paired(await facts(deviceId: id, responseTime: took))
        }
    }
}

private func attempt<T: Sendable>(_ body: @Sendable () async throws -> T) async -> Result<T, DaemonError> {
    do { return .success(try await body()) }
    catch let e as DaemonError { return .failure(e) }
    catch { return .failure(.badAnswer(String(describing: error))) }
}
