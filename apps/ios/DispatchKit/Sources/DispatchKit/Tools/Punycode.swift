import Foundation

/// RFC 3492 Punycode, and the host as the web client's `new URL(url).host` shows it (review D11h): each label that
/// is not ASCII becomes `xn--<punycode>`, so a look-alike host (a Cyrillic "а" in "аpple.com") shows as what it is.
public enum Punycode {
    private static let base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700

    /// The Punycode of one label (with no `xn--`), or nil when the label is too long to encode.
    public static func encode(_ label: String) -> String? {
        let input = label.unicodeScalars.map { Int($0.value) }
        var out = input.filter { $0 < 0x80 }.map { Character(Unicode.Scalar(UInt8($0))) }
        let b = out.count
        var h = b
        if b > 0 { out.append("-") }
        var n = 0x80, delta = 0, bias = 72
        while h < input.count {
            guard let m = input.filter({ $0 >= n }).min() else { return nil }
            let (step, o1) = (m - n).multipliedReportingOverflow(by: h + 1)
            guard !o1, delta <= Int(Int32.max) - step else { return nil }
            delta += step
            n = m
            for c in input {
                if c < n { delta += 1 }
                guard c == n else { continue }
                var q = delta
                var k = base
                while true {
                    let t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias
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
        return String(out)
    }

    /// A host with each label that is not ASCII as `xn--<punycode>` (lowercase, NFC first).
    public static func host(_ host: String) -> String {
        guard !host.allSatisfy(\.isASCII) else { return host.lowercased() }
        return host.precomposedStringWithCanonicalMapping.lowercased().split(separator: ".", omittingEmptySubsequences: false).map { label in
            label.allSatisfy(\.isASCII) ? String(label) : encode(String(label)).map { "xn--" + $0 } ?? String(label)
        }.joined(separator: ".")
    }

    private static func digit(_ d: Int) -> Character {
        Character(Unicode.Scalar(UInt8(d < 26 ? 0x61 + d : 0x30 + d - 26)))
    }

    private static func adapt(_ delta: Int, _ count: Int, _ first: Bool) -> Int {
        var d = first ? delta / damp : delta / 2
        d += d / count
        var k = 0
        while d > ((base - tMin) * tMax) / 2 { d /= base - tMin; k += base }
        return k + (base - tMin + 1) * d / (d + skew)
    }
}
