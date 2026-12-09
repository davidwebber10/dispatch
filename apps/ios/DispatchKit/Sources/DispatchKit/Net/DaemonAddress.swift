import Foundation

/// The address of the Mac's daemon: a scheme (http or https), a host and a port. No path.
public struct DaemonAddress: Sendable, Equatable, Codable {
    public let url: URL

    /// Adds "http://" when there is no scheme. Nil for no host, or a scheme that is not http or https.
    public init?(_ text: String) {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return nil }
        if !t.contains("://") { t = "http://" + t }
        guard let c = URLComponents(string: t), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let bracketed = c.host, !bracketed.isEmpty else { return nil }
        // URLComponents keeps the brackets of an IPv6 host.
        let host = bracketed.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !host.isEmpty else { return nil }
        let shownHost = host.contains(":") ? "[\(host)]" : host
        let port = c.port.map { ":\($0)" } ?? ""
        guard let url = URL(string: "\(scheme)://\(shownHost)\(port)") else { return nil }
        self.url = url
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

    private var isTailnetName: Bool { host.hasSuffix(".ts.net") }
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
            guard !p.isEmpty, p.count <= 3, p.allSatisfy(\.isASCII), !(p.count > 1 && p.hasPrefix("0")), let n = UInt32(p), n <= 255 else { return nil }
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
              let address = DaemonAddress(t) else { return nil }
        self.address = address
        self.code = code
    }

    static let alphabet = Set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")

    /// 8 characters of ABCDEFGHJKLMNPQRSTUVWXYZ23456789 in upper case; case, dashes and spaces are ignored. Else nil.
    public static func normalize(code: String) -> String? {
        let c = code.uppercased().filter { $0 != "-" && !$0.isWhitespace }
        guard c.count == 8, c.allSatisfy({ alphabet.contains($0) }) else { return nil }
        return c
    }
}
