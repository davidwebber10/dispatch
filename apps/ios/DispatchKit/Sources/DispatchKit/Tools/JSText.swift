import Foundation

// The few JavaScript string rules that the ported web code leans on, done the JavaScript way:
// whitespace is the `\s` set of ECMAScript (it holds U+FEFF, which Swift's sets do not), lines are
// split at U+000A only (a Swift Character holds "\r\n" as one, so a split by Character would not
// split it), and each function is one pass over the text (no quadratic work on a 1 MB output).

enum JS {
    /// ECMAScript WhiteSpace and LineTerminator: the set of `\s` and of `trim()`.
    static func isSpace(_ s: Unicode.Scalar) -> Bool {
        switch s.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        default: return false
        }
    }
    /// `[A-Za-z0-9_]`, the `\w` of a regular expression with no `u` flag.
    static func isWord(_ s: Unicode.Scalar) -> Bool {
        switch s.value {
        case 0x30...0x39, 0x41...0x5A, 0x61...0x7A, 0x5F: return true
        default: return false
        }
    }
    static func isDigit(_ s: Unicode.Scalar) -> Bool { (0x30...0x39).contains(s.value) }
    static func isLower(_ s: Unicode.Scalar) -> Bool { (0x61...0x7A).contains(s.value) }
    static func isUpper(_ s: Unicode.Scalar) -> Bool { (0x41...0x5A).contains(s.value) }

    /// `s.trim()`.
    static func trim(_ s: some StringProtocol) -> String {
        let u = s.unicodeScalars
        guard let a = u.firstIndex(where: { !isSpace($0) }) else { return "" }
        let b = u.lastIndex(where: { !isSpace($0) })!
        return String(String.UnicodeScalarView(u[a...b]))
    }
    /// `s.trimStart()`.
    static func trimStart(_ s: some StringProtocol) -> String {
        let u = s.unicodeScalars
        guard let a = u.firstIndex(where: { !isSpace($0) }) else { return "" }
        return String(String.UnicodeScalarView(u[a...]))
    }
    /// `s.trimEnd()`.
    static func trimEnd(_ s: some StringProtocol) -> String {
        let u = s.unicodeScalars
        guard let b = u.lastIndex(where: { !isSpace($0) }) else { return "" }
        return String(String.UnicodeScalarView(u[...b]))
    }
    static func isBlank(_ s: some StringProtocol) -> Bool { !s.unicodeScalars.contains { !isSpace($0) } }

    /// `s.split(sep)` for a one-scalar separator. Empty parts are kept, as in JavaScript.
    static func split(_ s: some StringProtocol, _ sep: Unicode.Scalar) -> [String] {
        s.unicodeScalars.split(separator: sep, omittingEmptySubsequences: false).map { String(String.UnicodeScalarView($0)) }
    }
    /// `s.split('\n').length`, with no copy of the text.
    static func lineCount(_ s: String) -> Int { s.utf8.reduce(1) { $1 == 0x0A ? $0 + 1 : $0 } }

    /// `s.split('\n').map((l) => l.trim()).find(Boolean) ?? ''`: the first line that is not blank, trimmed.
    static func firstLine(_ s: String) -> String {
        for line in s.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false) {
            let t = trim(String(String.UnicodeScalarView(line)))
            if !t.isEmpty { return t }
        }
        return ""
    }

    /// `s.replace(/\s+/g, ' ')`.
    static func collapseSpaces(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        var inSpace = false
        for c in s.unicodeScalars {
            if isSpace(c) { if !inSpace { out.append(" "); inSpace = true } } else { out.append(c); inSpace = false }
        }
        return String(out)
    }
    /// `s.split(/\s+/)`: a leading or a trailing run of spaces gives an empty part, and "" gives [""].
    static func splitSpaces(_ s: String) -> [String] {
        var parts: [String] = []
        var cur = String.UnicodeScalarView()
        var inSpace = false
        for c in s.unicodeScalars {
            if isSpace(c) {
                if !inSpace { parts.append(String(cur)); cur = String.UnicodeScalarView(); inSpace = true }
            } else { cur.append(c); inSpace = false }
        }
        parts.append(String(cur))
        return parts
    }
    /// `s.replace(/([a-z])([A-Z])/g, '$1<sep>$2')`.
    static func splitCamel(_ s: String, _ sep: Unicode.Scalar) -> String {
        let u = Array(s.unicodeScalars)
        var out = String.UnicodeScalarView()
        var k = 0
        while k < u.count {
            if k + 1 < u.count, isLower(u[k]), isUpper(u[k + 1]) { out.append(u[k]); out.append(sep); out.append(u[k + 1]); k += 2 }
            else { out.append(u[k]); k += 1 }
        }
        return String(out)
    }
    /// `s.replace(/[<set>]+/g, ' ')` for a set of single scalars.
    static func replaceRuns(_ s: String, of set: Set<Unicode.Scalar>, with r: Unicode.Scalar) -> String {
        var out = String.UnicodeScalarView()
        var inRun = false
        for c in s.unicodeScalars {
            if set.contains(c) { if !inRun { out.append(r); inRun = true } } else { out.append(c); inRun = false }
        }
        return String(out)
    }
    /// `w[0].toUpperCase() + w.slice(1)`.
    static func capitalized(_ w: String) -> String {
        guard let first = w.first else { return w }
        return first.uppercased() + w.dropFirst()
    }
    /// `p.split('/').filter(Boolean).pop() ?? p`.
    static func baseName(_ p: String) -> String { split(p, "/").last { !$0.isEmpty } ?? p }

    /// `s.slice(0, n)` in UTF-16 units, but never in the middle of a character's scalar pair: the cut moves back
    /// to the last whole Unicode scalar that ends at or before unit `n`.
    static func prefixUTF16(_ s: String, _ n: Int) -> String {
        guard s.utf16.count > n else { return s }
        var units = 0
        var out = String.UnicodeScalarView()
        for c in s.unicodeScalars {
            units += c.utf16.count
            if units > n { break }
            out.append(c)
        }
        return String(out)
    }

    /// `String(n)` for a number: the ECMAScript Number::toString (shortest digits; "1e+21", "1e-7", "0.000001").
    static func number(_ d: Double) -> String {
        if d.isNaN { return "NaN" }
        if d.isInfinite { return d < 0 ? "-Infinity" : "Infinity" }
        if d == 0 { return "0" }
        let neg = d < 0
        // Swift gives the shortest round-trip digits: "1.2345e-07", "123.45", "1e+16".
        let text = "\(abs(d))"
        var mantissa = Substring(text)
        var exp10 = 0
        if let e = text.firstIndex(where: { $0 == "e" || $0 == "E" }) {
            mantissa = text[..<e]
            exp10 = Int(text[text.index(after: e)...]) ?? 0
        }
        var intPart = Substring(mantissa)
        var fracPart: Substring = ""
        if let dot = mantissa.firstIndex(of: ".") { intPart = mantissa[..<dot]; fracPart = mantissa[mantissa.index(after: dot)...] }
        if fracPart == "0" { fracPart = "" }
        var digits = String(intPart) + fracPart
        // value = 0.digits × 10^n
        var n = intPart.count + exp10
        let lead = digits.prefix { $0 == "0" }.count
        digits.removeFirst(lead); n -= lead
        while digits.hasSuffix("0") { digits.removeLast() }
        if digits.isEmpty { return "0" }
        let k = digits.count
        var out: String
        if k <= n && n <= 21 { out = digits + String(repeating: "0", count: n - k) }
        else if 0 < n && n <= 21 { out = String(digits.prefix(n)) + "." + digits.dropFirst(n) }
        else if -6 < n && n <= 0 { out = "0." + String(repeating: "0", count: -n) + digits }
        else {
            let e = n - 1
            out = String(digits.prefix(1)) + (k > 1 ? "." + digits.dropFirst() : "") + "e" + (e >= 0 ? "+" : "-") + String(abs(e))
        }
        return neg ? "-" + out : out
    }
}
