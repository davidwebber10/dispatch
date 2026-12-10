import Foundation

/// Why a typed address is refused. `text` is the line that the pairing screen shows.
public enum AddressProblem: Error, Sendable, Equatable {
    case noAddress, badPort, hasPath
    /// A fallback address that is not https and not a Tailscale address (`DaemonAddress.parseFallback`).
    case fallbackNotSafe

    public var text: String {
        switch self {
        case .noAddress: "Type the address of the Mac, for example mini.tail1a2b.ts.net:3456."
        case .badPort: "The port must be a number from 1 to 65535."
        case .hasPath: "Use the address only, with no path."
        case .fallbackNotSafe: "A fallback address must use https or be a Tailscale address. A Wi-Fi address can belong to another machine on another network, and the app would send your sign-in there."
        }
    }
}

/// The address of the Mac's daemon: a scheme (http or https), a host and a port. No path.
public struct DaemonAddress: Sendable, Equatable, Codable {
    public let url: URL

    /// `parse`, with no reason: nil for each text that `parse` refuses.
    public init?(_ text: String) {
        guard case .success(let a) = Self.parse(text) else { return nil }
        self = a
    }

    /// The ONE door of every address (review 4, F1): `parse` makes each one, and `init(_:)`, the Codable read (a
    /// stored address), `PairingLink(scanned:)` and `parseFallback` all go through `parse`. The final URL, as the
    /// client will use it, must have no user, no password, no path (but `/`), no query and no fragment, and its host
    /// must be the host that the app shows (case aside). Else nil.
    private init?(checked url: URL, host: String, port: Int?) {
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              c.user == nil, c.password == nil, c.path.isEmpty || c.path == "/", c.query == nil, c.fragment == nil,
              c.port == port,
              let finalHost = url.host(percentEncoded: false)?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")),
              finalHost.lowercased() == host.lowercased() || Self.sameIDNAHost(finalHost, host) else { return nil }
        self.url = url
    }

    /// A name with letters outside ASCII: the URL keeps the punycode form (`xn--`), `URLComponents` gives Unicode.
    private static func sameIDNAHost(_ final: String, _ shown: String) -> Bool {
        guard final.lowercased().contains("xn--") else { return false }
        return URLComponents(string: "http://\(final)")?.host?.lowercased() == shown.lowercased()
    }

    /// The longest DNS name (RFC 1035).
    static let maxHostLength = 253

    /// Adds "http://" when there is no scheme. A bare IPv6 address (no brackets, so no port) is the host. A trailing
    /// dot on a name is dropped (`mini.tail1a2b.ts.net.` is the same name). Refused: no host or a scheme that is not
    /// http or https; a port that is not 1 to 65535; a path (but `/`), a query or a fragment (a pairing link gives
    /// only the part before its `#code=`: `PairingLink.addressPart`); and (review 3, DA-1) a user or a password, and a
    /// text with `\`, `@`, or a control, format (a direction mark, a zero-width character) or default-ignorable
    /// character. The system can read such a text as another host than the one that the owner sees.
    public static func parse(_ text: String) -> Result<DaemonAddress, AddressProblem> {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return .failure(.noAddress) }
        guard !hasHiddenOrConfusingCharacter(t) else { return .failure(.noAddress) }
        if !t.contains("://"), !t.contains("["), IPv6(t) != nil { t = "[\(t)]" }
        if !t.contains("://") { t = "http://" + t }
        guard let c = URLComponents(string: t), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let bracketed = c.host, !bracketed.isEmpty else { return .failure(.noAddress) }
        guard c.user == nil, c.password == nil else { return .failure(.noAddress) }
        // Review 4, F1: a port that does not fit in an Int gives `port == nil` with a port range: refused, not 80/443.
        if c.port == nil, c.rangeOfPort != nil { return .failure(.badPort) }
        if let port = c.port, !(1...65535).contains(port) { return .failure(.badPort) }
        guard c.path.isEmpty || c.path == "/", c.query == nil, c.fragment == nil else { return .failure(.hasPath) }
        // URLComponents keeps the brackets of an IPv6 host. Its `host` is percent-DECODED.
        var host = bracketed.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let isIPv6 = host.contains(":")
        // Review 5, R5-3: a host with `:` is an IPv6 address that the system accepts, with at most a short zone id
        // (`good.example%3A443` decodes to `good.example:443`; `[v1.x]` and `[x:y.local]` are not IPv6 addresses).
        if isIPv6, !isIPv6Host(host) { return .failure(.noAddress) }
        // Review 4, F1: `%` is for an IPv6 zone id only (`[fe80::1%25en0]`). `good.example%40evil.example` decodes to
        // a host with an `@`, and the URL made from it goes to evil.example.
        if t.contains("%"), !isIPv6 { return .failure(.noAddress) }
        guard !hasHiddenOrConfusingCharacter(host),
              isIPv6 || !host.unicodeScalars.contains(where: { "/?#:%".unicodeScalars.contains($0) || CharacterSet.whitespacesAndNewlines.contains($0) })
        else { return .failure(.noAddress) }
        if host.hasSuffix("."), !isIPv6 { host.removeLast() }
        guard !host.isEmpty, !host.hasSuffix("."), host.count <= maxHostLength else { return .failure(.noAddress) }
        let shownHost = isIPv6 ? "[\(host)]" : host
        let port = c.port.map { ":\($0)" } ?? ""
        guard let url = URL(string: "\(scheme)://\(shownHost)\(port)"),
              let address = DaemonAddress(checked: url, host: host, port: c.port) else { return .failure(.noAddress) }
        return .success(address)
    }

    /// An IPv6 address that `inet_pton` accepts, then at most one zone id of 1 to 32 ASCII letters, digits, `_` or `-`.
    static func isIPv6Host(_ host: String) -> Bool {
        let parts = host.split(separator: "%", maxSplits: 1, omittingEmptySubsequences: false)
        guard IPv6(String(parts[0])) != nil else { return false }
        guard parts.count == 2 else { return true }
        let zone = parts[1]
        return (1...32).contains(zone.utf8.count) && zone.unicodeScalars.allSatisfy { s in
            ("a"..."z").contains(s) || ("A"..."Z").contains(s) || ("0"..."9").contains(s) || s == "_" || s == "-"
        }
    }

    /// `\`, `@`, or a scalar that is a control, a format character (U+200B, U+200E, U+202E, ...) or default-ignorable.
    static func hasHiddenOrConfusingCharacter(_ t: String) -> Bool {
        t.unicodeScalars.contains { s in
            s == "\\" || s == "@" || s.properties.isDefaultIgnorableCodePoint
                || [.control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .unassigned].contains(s.properties.generalCategory)
        }
    }

    /// The fallback address (Settings): `parse`, and then https or a Tailscale address only (a `*.ts.net` name,
    /// 100.64/10, fd7a:115c:a1e0::/48). The app tries it on whatever network the phone is on: a LAN address or a
    /// `.local` name there can be another machine, which would get the credential, in clear text.
    public static func parseFallback(_ text: String) -> Result<DaemonAddress, AddressProblem> {
        switch parse(text) {
        case .failure(let p): return .failure(p)
        case .success(let a): return a.url.scheme == "https" || a.isTailscaleAddress ? .success(a) : .failure(.fallbackNotSafe)
        }
    }

    /// `isTailnet`, or an address in Tailscale's IPv6 range fd7a:115c:a1e0::/48.
    var isTailscaleAddress: Bool {
        if isTailnet { return true }
        guard let v6 = IPv6(host) else { return false }
        return Array(v6.bytes.prefix(6)) == [0xFD, 0x7A, 0x11, 0x5C, 0xA1, 0xE0]
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        let text = try c.decode(String.self)
        guard let a = DaemonAddress(text) else { throw DecodingError.dataCorruptedError(in: c, debugDescription: "not a daemon address") }
        self = a
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(url.absoluteString)
    }

    /// The host with no brackets, in lower case.
    var host: String { (url.host(percentEncoded: false) ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased() }

    public var isPlainHTTP: Bool { url.scheme == "http" }

    /// 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 100.64/10, ::1, fc00::/7, fe80::/10, *.ts.net, *.local, localhost, and a
    /// name with no dot that has a letter and is not a number (`134744072` and `0x8080808` are IPv4 addresses to the system).
    public var isPrivateOrTailnet: Bool {
        if let v4 = IPv4(host) {
            return v4.in(10, 8) || v4.in(172 << 24 | 16 << 16, 12, raw: true) || v4.in(192 << 24 | 168 << 16, 16, raw: true)
                || v4.in(127, 8) || v4.in(169 << 24 | 254 << 16, 16, raw: true) || v4.isCGNAT
        }
        if let v6 = IPv6(host) { return v6.isLoopback || v6.isUniqueLocal || v6.isLinkLocal }
        // Review 5, R5-3: the name rules are for a name only (a host with `:` is an IPv6 address, zone id included).
        guard !host.contains(":") else { return false }
        return host == "localhost" || isTailnetName || host.hasSuffix(".local") || isSingleLabelName
    }

    /// A name with no dot (a LAN host name), not a number in a form that the system reads as an IPv4 address.
    private var isSingleLabelName: Bool {
        guard !host.contains("."), !host.contains(":"), host.contains(where: \.isLetter) else { return false }
        let hex = host.hasPrefix("0x") && host.dropFirst(2).allSatisfy(\.isHexDigit)
        return !hex
    }

    /// 100.64/10 or *.ts.net.
    public var isTailnet: Bool { IPv4(host)?.isCGNAT == true || isTailnetName }

    public var needsPlainHTTPWarning: Bool { isPlainHTTP && !isPrivateOrTailnet }

    /// ws:// or wss:// + "/api/events".
    public var eventsURL: URL {
        var c = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        c.scheme = url.scheme == "https" ? "wss" : "ws"
        c.path = "/api/events"
        return c.url!
    }

    /// "mini" for mini.tail1a2b.ts.net. An IP address is its whole text.
    public var firstLabel: String {
        if IPv4(host) != nil || IPv6(host) != nil { return host }
        return host.split(separator: ".").first.map(String.init) ?? host
    }

    private var isTailnetName: Bool { !host.contains(":") && host.hasSuffix(".ts.net") }
}

/// An IPv4 address as a number.
private struct IPv4 {
    let value: UInt32
    init?(_ text: String) {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var v: UInt32 = 0
        for p in parts {
            // A leading zero is octal to the system ("010" is 8): such a text is not read as this address.
            // Review 5, R5-4: ASCII digits only (`UInt32("+10")` is 10, but the system reads `+10.0.0.1` as a name).
            guard !p.isEmpty, p.count <= 3, p.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }), !(p.count > 1 && p.hasPrefix("0")),
                  let n = UInt32(p), n <= 255 else { return nil }
            v = v << 8 | n
        }
        value = v
    }
    /// In the network `first`/`bits` (`first` is the first byte, or a whole 32-bit prefix when `raw`).
    func `in`(_ first: UInt32, _ bits: UInt32, raw: Bool = false) -> Bool {
        let prefix = raw ? first : first << 24
        let mask: UInt32 = bits == 0 ? 0 : ~UInt32(0) << (32 - bits)
        return value & mask == prefix & mask
    }
    var isCGNAT: Bool { `in`(100 << 24 | 64 << 16, 10, raw: true) }
}

/// An IPv6 address as 16 bytes.
private struct IPv6 {
    let bytes: [UInt8]
    init?(_ text: String) {
        guard text.contains(":") else { return nil }
        var addr = in6_addr()
        guard inet_pton(AF_INET6, text, &addr) == 1 else { return nil }
        bytes = withUnsafeBytes(of: addr) { Array($0) }
    }
    var isLoopback: Bool { bytes == Array(repeating: 0, count: 15) + [1] }
    var isUniqueLocal: Bool { bytes[0] & 0xFE == 0xFC }                         // fc00::/7
    var isLinkLocal: Bool { bytes[0] == 0xFE && bytes[1] & 0xC0 == 0x80 }        // fe80::/10
}

/// The pairing link that Settings › Devices shows as a QR code: `<address>/#code=XXXX-XXXX`.
public struct PairingLink: Sendable, Equatable {
    public let address: DaemonAddress
    public let code: String

    public init?(scanned: String) {
        let t = scanned.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: t), let fragment = c.fragment else { return nil }
        let pairs = fragment.split(separator: "&").map { $0.split(separator: "=", maxSplits: 1).map(String.init) }
        guard let raw = pairs.first(where: { $0.count == 2 && $0[0] == "code" })?[1],
              let code = PairingLink.normalize(code: raw.removingPercentEncoding ?? raw),
              let address = DaemonAddress(Self.addressPart(of: t)) else { return nil }
        self.address = address
        self.code = code
    }

    /// The address of a pairing link: the text before its `#` when the fragment carries `code=`; else the whole text
    /// (so a fragment of another kind is refused by `DaemonAddress.parse`).
    public static func addressPart(of text: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let hash = t.firstIndex(of: "#") else { return t }
        let fragment = t[t.index(after: hash)...]
        let hasCode = fragment.split(separator: "&").contains { $0.split(separator: "=", maxSplits: 1).first == "code" }
        return hasCode ? String(t[..<hash]) : t
    }

    static let alphabet = Set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")

    /// 8 characters of ABCDEFGHJKLMNPQRSTUVWXYZ23456789 in upper case. As the daemon reads a code (pair-code.ts), case
    /// is ignored and each sign that is not an ASCII letter or digit is left out (a dash of any length, a dot, spaces). Else nil.
    public static func normalize(code: String) -> String? {
        let c = code.uppercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        guard c.count == 8, c.allSatisfy({ alphabet.contains($0) }) else { return nil }
        return c
    }
}
