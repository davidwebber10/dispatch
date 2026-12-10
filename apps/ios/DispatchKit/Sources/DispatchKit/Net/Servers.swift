import Foundation

/// The id of a server of the app (one Dispatch daemon that this iPhone is paired with). The first server of an
/// install is `main` (its storage is the storage of the app before it had more than one server); an added server
/// has a lower-case UUID. An id is checked before it is part of a path, a defaults suite or a Keychain service.
public enum ServerID {
    public static let first = "main"

    /// 1 to 64 characters of `[a-z0-9-]`: no "/", no ".", no white space, no capital letter.
    public static func isValid(_ id: String) -> Bool {
        guard (1...64).contains(id.utf8.count) else { return false }
        return id.utf8.allSatisfy { ($0 >= 0x61 && $0 <= 0x7a) || ($0 >= 0x30 && $0 <= 0x39) || $0 == 0x2d }
    }

    /// A new id: a lower-case UUID.
    public static func make() -> String { UUID().uuidString.lowercased() }
}

/// The servers of the app, in the order of the list, and the one that is active. A list that was never kept is
/// `["main"]` (an install from before this list). Ids that fail `ServerID.isValid` and repeats are dropped.
public struct ServerList: Sendable, Equatable {
    public private(set) var ids: [String]
    public private(set) var active: String

    public init(ids: [String]?, active: String?) {
        var seen = Set<String>()
        let clean = (ids ?? []).filter { ServerID.isValid($0) && seen.insert($0).inserted }
        let list = clean.isEmpty ? [ServerID.first] : clean
        self.ids = list
        self.active = active.flatMap { list.contains($0) ? $0 : nil } ?? list[0]
    }

    /// Adds a server at the end of the list. False for an id that is not valid or that the list has.
    @discardableResult public mutating func add(_ id: String) -> Bool {
        guard ServerID.isValid(id), !ids.contains(id) else { return false }
        ids.append(id)
        return true
    }

    /// Makes a server of the list the active one. False for an id that the list does not have.
    @discardableResult public mutating func activate(_ id: String) -> Bool {
        guard ids.contains(id) else { return false }
        active = id
        return true
    }

    /// Removes a server. The last server is never removed (the app then shows its pairing screen): false. When the
    /// active server goes, the first server left becomes active.
    @discardableResult public mutating func remove(_ id: String) -> Bool {
        guard ids.count > 1, let k = ids.firstIndex(of: id) else { return false }
        ids.remove(at: k)
        if active == id { active = ids[0] }
        return true
    }
}

/// The name of a server, at the top of Chat and in the list.
public enum ServerName {
    /// The most characters of a name that the owner types.
    public static let maxLength = 60

    /// The owner's name for it, else the server's own name, else the first label of its address, else "Server".
    public static func display(owner: String?, daemon: String?, address: String?) -> String {
        if let n = clean(owner) { return n }
        if let n = clean(daemon) { return n }
        if let a = address.flatMap(DaemonAddress.init) { return a.firstLabel }
        return "Server"
    }

    /// A name with no white space at its ends, at most `maxLength` characters; nil when nothing is left.
    public static func clean(_ text: String?) -> String? {
        guard let t = text?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return String(t.prefix(maxLength))
    }
}

extension DaemonAddress {
    /// The same server: the same scheme, host (letter case aside) and port (a missing port is the scheme's own).
    public func sameServer(as other: DaemonAddress) -> Bool {
        func key(_ a: DaemonAddress) -> String {
            let scheme = a.url.scheme?.lowercased() ?? "http"
            let port = a.url.port ?? (scheme == "https" ? 443 : 80)
            return "\(scheme)://\(a.host.lowercased()):\(port)"
        }
        return key(self) == key(other)
    }
}

/// One server as the add flow sees it: its name and its address.
public struct KnownServer: Sendable, Equatable {
    public var id: String
    public var name: String
    public var address: String?
    public init(id: String, name: String, address: String?) { self.id = id; self.name = name; self.address = address }
}

public enum ServerAdding {
    /// The name of the server of the list (but `except`) that has the same address; nil when none has.
    public static func existing(_ address: DaemonAddress, in servers: [KnownServer], except: String? = nil) -> String? {
        servers.first { s in
            s.id != except && (s.address.flatMap(DaemonAddress.init)?.sameServer(as: address) ?? false)
        }?.name
    }

    /// The pairing screen's line for an address that is in the list already.
    public static func alreadyAddedText(_ name: String) -> String { "This server is in the app already, as \(name)." }
}

/// Which server a notification is for (capability `apns-device-v1`: its `dispatch.device` names the device of the
/// receiving iPhone at that server). `device` is untrusted: it only picks a server of the app by equality.
public enum PushServerRoute: Sendable, Equatable {
    case server(String)
    /// No server: the app opens and does not navigate; a Reply is not sent.
    case none
}

/// One server for the routing of a notification: its id and the device ids that it gave this iPhone.
public struct PushServerCandidate: Sendable, Equatable {
    public var id: String
    public var devices: Set<String>
    public init(id: String, devices: Set<String>) { self.id = id; self.devices = devices }
}

/// A `device` that exactly one server has: that server. No `device` (a daemon older than `apns-device-v1`): the one
/// server when the app has one, else none. A device that no server has, or that two have: none.
public func pushServer(device: String?, servers: [PushServerCandidate]) -> PushServerRoute {
    guard let device, !device.isEmpty else { return servers.count == 1 ? .server(servers[0].id) : .none }
    let matches = servers.filter { $0.devices.contains(device) }
    return matches.count == 1 ? .server(matches[0].id) : .none
}

/// Security A4 with several servers: the built-in Tailscale node and the APNs registration of the app are for
/// every server. A Disconnect, a revoke or "Pair again" removes them only when no other server keeps a pairing.
/// A credential that cannot be read now (a locked Keychain) counts as a pairing.
public enum LastServerRule {
    public static func isLast(otherCredentials: [() throws -> String?]) -> Bool {
        for read in otherCredentials {
            do { if try read() != nil { return false } } catch { return false }
        }
        return true
    }
}
