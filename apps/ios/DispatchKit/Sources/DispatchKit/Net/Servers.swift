import Foundation
import CryptoKit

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

    /// The most characters of a server's own name (multi-server review A11).
    public static let daemonMaxLength = 30

    /// The owner's name for it, else the server's own name, else the first label of its address, else "Server".
    public static func display(owner: String?, daemon: String?, address: String?) -> String {
        if let n = clean(owner) { return n }
        if let n = cleanDaemon(daemon) { return n }
        if let a = address.flatMap(DaemonAddress.init) { return a.firstLabel }
        return "Server"
    }

    /// A name with no control or direction characters, no white space at its ends, at most `maxLength` characters;
    /// nil when nothing is left.
    public static func clean(_ text: String?) -> String? { clean(text, limit: maxLength) }

    /// A server's own name (its daemon sends it): the same rule, at most `daemonMaxLength` characters (A11: a server
    /// cannot show a long name, or one that reads the other way, to pass as another server).
    public static func cleanDaemon(_ text: String?) -> String? { clean(text, limit: daemonMaxLength) }

    /// One line of text that a server wrote and the app shows as such (a notification's title on the unsent-reply
    /// sheet, review 3, A1): the same rule as a name, at most `limit` characters.
    public static func cleanLine(_ text: String?, limit: Int) -> String? { clean(text, limit: limit) }

    private static func clean(_ text: String?, limit: Int) -> String? {
        guard let text else { return nil }
        // Cc (control: also the newlines) and Cf (format: the bidi marks and overrides, zero-width characters) go, and
        // every default-ignorable code point (review 2, N11: U+3164 HANGUL FILLER is a letter that draws nothing). The
        // line and paragraph separators and every run of white space become one space (review 1, finding 3).
        // Review 3, G1: inside an emoji sequence the joiners of the emoji stay (U+FE0F, U+200D, U+20E3 and the tag
        // characters), so a heart, a keycap, a subdivision flag and a family stay whole. Next to letters they still go.
        var out = String.UnicodeScalarView()
        var space = false
        for cluster in text {
            let emoji = isEmojiSequence(cluster)
            for u in cluster.unicodeScalars {
                if emoji, emojiJoiners(u) { out.append(u); continue }
                let c = u.properties.generalCategory
                // White space first: a newline (Cc) is a break between words, not nothing.
                if c == .lineSeparator || c == .paragraphSeparator || u.properties.isWhitespace {
                    space = true
                    continue
                }
                if c == .control || c == .format || u.properties.isDefaultIgnorableCodePoint { continue }
                if space, !out.isEmpty { out.append(" ") }
                space = false
                out.append(u)
            }
        }
        let t = String(out)
        guard !t.isEmpty else { return nil }
        return String(t.prefix(limit)).trimmingCharacters(in: .whitespaces)
    }

    /// A grapheme cluster that is an emoji: its first scalar is an emoji (a digit, "#" or "*" only with the keycap mark).
    private static func isEmojiSequence(_ cluster: Character) -> Bool {
        let scalars = cluster.unicodeScalars
        guard let first = scalars.first, first.properties.isEmoji else { return false }
        if first.isASCII { return scalars.contains { $0.value == 0x20E3 } }
        return true
    }

    /// The marks that join or style an emoji: VS16, ZWJ, the keycap mark and the tag characters.
    private static func emojiJoiners(_ u: Unicode.Scalar) -> Bool {
        u.value == 0xFE0F || u.value == 0x200D || u.value == 0x20E3 || (0xE0020...0xE007F).contains(u.value)
    }

    /// The form of a name that two names are compared in: clean, NFKC, case and width folded (review 1, finding 3:
    /// "Mac mini", "MAC  MINI" and "Ｍａｃ ｍｉｎｉ" are one name).
    /// Review 4, F7: the key drops U+FE0F, U+200D, U+20E3 and the tag characters ALWAYS (only the display keeps them
    /// inside an emoji): "Mac 😀" and "Mac 😀" + U+FE0F look the same and are one name.
    public static func key(_ name: String) -> String {
        let c = String(String.UnicodeScalarView((clean(name, limit: Int.max) ?? "").unicodeScalars.filter { !emojiJoiners($0) }))
        return c.precomposedStringWithCompatibilityMapping.folding(options: [.caseInsensitive, .widthInsensitive], locale: nil)
    }

    /// Names are unique in the list, in their compared form (A11). The name `name` for `id` is refused when another
    /// server has it.
    public static func isTaken(_ name: String, by servers: [KnownServer], except id: String) -> Bool {
        let n = key(name)
        return servers.contains { $0.id != id && key($0.name) == n }
    }

    /// `name`, or `name 2`, `name 3`… : the first one that no other server has (a new server's first name).
    public static func unique(_ name: String, among servers: [KnownServer], except id: String) -> String {
        let base = clean(name) ?? "Server"
        if !isTaken(base, by: servers, except: id) { return base }
        var n = 2
        while true {
            let suffix = " \(n)"
            let candidate = String(base.prefix(maxLength - suffix.count)).trimmingCharacters(in: .whitespaces) + suffix
            if !isTaken(candidate, by: servers, except: id) { return candidate }
            n += 1
        }
    }

    public static func takenText(_ name: String) -> String { "Another server has the name \(name). Choose another name." }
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

/// Which server a notification is for (capability `apns-from-v1`: its `dispatch.from` tag names the pairing of the
/// receiving iPhone at that server). The tag is untrusted: it only picks a server of the app by a compare.
public enum PushServerRoute: Sendable, Equatable {
    case server(String)
    /// No server: the app opens and does not navigate; a Reply is not sent.
    case none
}

/// One server for the routing of a notification: its id and the tag of its pairing (`PushFromTag.make`, from the
/// Keychain value; nil when the server has no credential now).
public struct PushServerCandidate: Sendable, Equatable {
    public var id: String
    public var tag: String?
    public init(id: String, tag: String?) { self.id = id; self.tag = tag }
}

/// Multi-server review A1: a `from` tag that exactly one server's pairing makes: that server (the compare is in
/// constant time). No `from` (a daemon older than `apns-from-v1`): the one server when the app has one, else none.
/// A tag that no server makes, or that two make: none.
public func pushServer(from: String?, servers: [PushServerCandidate]) -> PushServerRoute {
    guard let from else { return servers.count == 1 ? .server(servers[0].id) : .none }
    let matches = servers.filter { s in s.tag.map { PushFromTag.equal($0, from) } ?? false }
    return matches.count == 1 ? .server(matches[0].id) : .none
}

/// Which delivered notifications are one server's (multi-server review A2): a notification with a `from` is this
/// server's when its tag is this server's tag (its `thread-id` is the group, with or without the tag's prefix); one
/// with no `from` (an older daemon) only when the app has one server.
public struct PushOrigin: Sendable, Equatable {
    /// The tag of this server's pairing (nil: no credential now).
    public var tag: String?
    /// The app has this one server only.
    public var sole: Bool
    public static let single = PushOrigin(tag: nil, sole: true)
    public init(tag: String?, sole: Bool) { self.tag = tag; self.sole = sole }

    public func owns(threadId: String, group: String, from: String?) -> Bool {
        guard let from else { return sole && threadId == group }
        guard let tag, PushFromTag.equal(tag, from) else { return false }
        return threadId == group || threadId == "\(tag.prefix(8)):\(group)"
    }

    /// A delivered notification whose tag no server of the app makes (review A2: it goes at each foreground). One
    /// with no tag is never stray (an older daemon; `owns` decides for it).
    public static func isStray(from: String?, knownTags: [String]) -> Bool {
        guard let from else { return false }
        return !knownTags.contains { PushFromTag.equal($0, from) }
    }
}

/// The tag of a pairing in its APNs payloads (`dispatch.from`, daemon capability `apns-from-v1`): the first 16 bytes,
/// in lower-case hex, of HMAC-SHA256(SHA-256(cookie value), "dispatch-push-v1|<deviceId>"). The device id comes from
/// the cookie value itself (`AddressProof.deviceId`), never from an answer of the server.
public enum PushFromTag {
    public static func make(cookieValue: String) -> String? {
        guard let id = AddressProof.deviceId(cookieValue: cookieValue) else { return nil }
        let key = SymmetricKey(data: SHA256.hash(data: Data(cookieValue.utf8)))
        let mac = HMAC<SHA256>.authenticationCode(for: Data("dispatch-push-v1|\(id)".utf8), using: key)
        return AddressProof.hex(Data(mac).prefix(16))
    }

    /// True for 32 lower-case hex characters.
    public static func isWellFormed(_ s: String) -> Bool {
        s.utf8.count == 32 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    /// Constant time for two tags of the same length.
    public static func equal(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var d: UInt8 = 0
        for i in 0..<x.count { d |= x[i] ^ y[i] }
        return d == 0
    }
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
