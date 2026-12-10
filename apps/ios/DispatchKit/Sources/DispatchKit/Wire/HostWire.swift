import Foundation

// GET /api/whoami, /api/host-context, /api/state/update, /api/state/tailscale.

/// `{kind:"owner", deviceId}` for a device cookie (4.22.0). An owner answer with no `deviceId` means: pair again.
public struct WhoAmI: Decodable, Sendable, Equatable {
    public var kind: String
    public var deviceId: String?
    public init(kind: String, deviceId: String?) { self.kind = kind; self.deviceId = deviceId }
}

public struct HostContext: Decodable, Sendable, Equatable {
    public var capabilities: [String]
    public init(capabilities: [String]) { self.capabilities = capabilities }
}

public struct UpdateState: Decodable, Sendable, Equatable {
    public var currentVersion: String
    public init(currentVersion: String) { self.currentVersion = currentVersion }
}

public struct TailscaleState: Decodable, Sendable, Equatable {
    public var ip: String?
    public var hostname: String?
    public var online: Bool?
    public init(ip: String? = nil, hostname: String?, online: Bool?) { self.ip = ip; self.hostname = hostname; self.online = online }
}
