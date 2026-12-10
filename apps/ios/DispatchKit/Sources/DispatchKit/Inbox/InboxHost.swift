import Foundation

// `Punycode` (RFC 3492) is in Tools/Punycode.swift: one type for the tool call words and for the Inbox's host line.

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
