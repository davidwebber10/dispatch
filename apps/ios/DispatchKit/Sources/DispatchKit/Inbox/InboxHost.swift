import Foundation

/// Punycode (RFC 3492): the ASCII form of one label of an international host name, without "xn--".
public enum Punycode {
    private static let base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700, initialBias = 72, initialN = 128

    /// Nil for a label too long to be a host label (DNS allows 63 bytes; 255 is a wide guard against overflow).
    public static func encode(_ label: String) -> String? {
        let cps = label.unicodeScalars.map { Int($0.value) }
        guard cps.count <= 255 else { return nil }
        var out = String(String.UnicodeScalarView(label.unicodeScalars.filter { $0.isASCII }))
        let b = out.unicodeScalars.count
        var h = b
        if b > 0 { out.append("-") }
        var n = initialN, delta = 0, bias = initialBias
        while h < cps.count {
            guard let m = cps.filter({ $0 >= n }).min() else { break }
            delta += (m - n) * (h + 1)
            n = m
            for c in cps {
                if c < n { delta += 1 }
                guard c == n else { continue }
                var q = delta, k = base
                while true {
                    let t = k <= bias ? tMin : (k >= bias + tMax ? tMax : k - bias)
                    if q < t { break }
                    out.append(digit(t + (q - t) % (base - t)))
                    q = (q - t) / (base - t)
                    k += base
                }
                out.append(digit(q))
                bias = adapt(delta, h + 1, h == b)
                delta = 0
                h += 1
            }
            delta += 1
            n += 1
        }
        return out
    }

    private static func digit(_ d: Int) -> Character {
        Character(Unicode.Scalar(UInt8(d < 26 ? 97 + d : 22 + d)))
    }

    private static func adapt(_ d: Int, _ points: Int, _ first: Bool) -> Int {
        var delta = first ? d / damp : d / 2
        delta += delta / points
        var k = 0
        while delta > ((base - tMin) * tMax) / 2 { delta /= base - tMin; k += base }
        return k + (base - tMin + 1) * delta / (delta + skew)
    }
}

extension InboxItem {
    /// The host as the line shows it and as the browser gets it (review G9a): lowercase; each label with a character
    /// that is not ASCII as "xn--" Punycode (so a Cyrillic "а" in "аpple.com" cannot pass for a Latin one); an IPv6
    /// address in brackets.
    public static func asciiHost(_ raw: String) -> String {
        let h = raw.precomposedStringWithCanonicalMapping.lowercased()
        if h.contains(":") { return h.hasPrefix("[") ? h : "[\(h)]" }
        let dots: Set<Character> = ["\u{3002}", "\u{FF0E}", "\u{FF61}"]
        let unified = String(h.map { dots.contains($0) ? "." : $0 })
        return unified.split(separator: ".", omittingEmptySubsequences: false).map { label -> String in
            let l = String(label)
            guard !l.unicodeScalars.allSatisfy(\.isASCII), let p = Punycode.encode(l) else { return l }
            return "xn--" + p
        }.joined(separator: ".")
    }

    /// The URL that the browser page gets (review G9d): the same scheme, path, query and fragment, with the host as
    /// the line shows it (`asciiHost`) and no user part, so the page that opens is on the host that the owner read.
    public static func browserURL(_ u: URL) -> URL? {
        guard var c = URLComponents(url: u, resolvingAgainstBaseURL: false), let raw = u.host(percentEncoded: false) else { return nil }
        c.user = nil
        c.password = nil
        if !raw.contains(":") { c.percentEncodedHost = asciiHost(raw) }
        guard let out = c.url, httpURL(out.absoluteString) != nil else { return nil }
        return out
    }

    /// The default port of a scheme: not shown.
    static func defaultPort(_ scheme: String?) -> Int? {
        switch scheme?.lowercased() { case "http": 80; case "https": 443; default: nil }
    }
}
