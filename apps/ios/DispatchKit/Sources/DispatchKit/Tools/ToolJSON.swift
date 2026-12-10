import Foundation

/// A JSON value as `JSON.parse` gives it, with the key order of an object kept: the web rules walk
/// `Object.entries`, and `JSONSerialization` loses the order. Internal to the ported rules.
indirect enum ToolJSON: Sendable, Equatable {
    case null, bool(Bool), number(Double), string(String), array([ToolJSON]), object(ToolJSONObject)

    var string: String? { if case .string(let s) = self { s } else { nil } }
    var array: [ToolJSON]? { if case .array(let a) = self { a } else { nil } }
    var object: ToolJSONObject? { if case .object(let o) = self { o } else { nil } }
    var number: Double? { if case .number(let n) = self { n } else { nil } }
    /// `v === null || v === undefined` for a value that is there.
    var isNull: Bool { if case .null = self { true } else { false } }

    /// `JSON.parse(text)`, or nil where it throws. One pass over the text. A nesting deeper than
    /// `maxDepth` is taken as not JSON (V8 parses it; the app does not risk its stack on it).
    static func parse(_ text: String, maxDepth: Int = 256) -> ToolJSON? {
        var p = ToolJSONParser(bytes: Array(text.utf8), maxDepth: maxDepth)
        return p.document()
    }
    /// A JSON object, or nil (`parseObj` of toolLook.ts: an array or a scalar is not an object).
    static func object(_ text: String) -> ToolJSONObject? { parse(text)?.object }
}

/// The keys of an object in the order `Object.entries` gives them: the array-index keys ("0", "12")
/// first in number order, then the other keys in the order of the text. A repeated key keeps its
/// first place and takes the last value.
struct ToolJSONObject: Sendable, Equatable {
    private(set) var keys: [String] = []
    private(set) var values: [String: ToolJSON] = [:]

    subscript(key: String) -> ToolJSON? { values[key] }

    mutating func set(_ key: String, _ value: ToolJSON) {
        if values.updateValue(value, forKey: key) == nil { keys.append(key) }
    }
    var count: Int { keys.count }

    var entries: [(key: String, value: ToolJSON)] {
        let index = keys.filter(Self.isArrayIndex).sorted { UInt64($0)! < UInt64($1)! }
        let rest = keys.filter { !Self.isArrayIndex($0) }
        return (index + rest).map { ($0, values[$0]!) }
    }
    private static func isArrayIndex(_ k: String) -> Bool {
        guard !k.isEmpty, k.utf8.allSatisfy({ (0x30...0x39).contains($0) }), k == "0" || !k.hasPrefix("0"), k.utf8.count <= 10,
              let n = UInt64(k) else { return false }
        return n < 4_294_967_295
    }
}

private struct ToolJSONParser {
    let bytes: [UInt8]
    let maxDepth: Int
    var at = 0

    mutating func document() -> ToolJSON? {
        skipSpace()
        guard let v = value(depth: 0) else { return nil }
        skipSpace()
        return at == bytes.count ? v : nil
    }

    mutating func skipSpace() {
        while at < bytes.count, bytes[at] == 0x20 || bytes[at] == 0x09 || bytes[at] == 0x0A || bytes[at] == 0x0D { at += 1 }
    }

    mutating func value(depth: Int) -> ToolJSON? {
        guard at < bytes.count, depth <= maxDepth else { return nil }
        switch bytes[at] {
        case UInt8(ascii: "{"): return object(depth: depth)
        case UInt8(ascii: "["): return array(depth: depth)
        case UInt8(ascii: "\""): return string().map(ToolJSON.string)
        case UInt8(ascii: "t"): return literal("true", .bool(true))
        case UInt8(ascii: "f"): return literal("false", .bool(false))
        case UInt8(ascii: "n"): return literal("null", .null)
        default: return number()
        }
    }

    mutating func literal(_ word: String, _ v: ToolJSON) -> ToolJSON? {
        let w = Array(word.utf8)
        guard at + w.count <= bytes.count, Array(bytes[at..<at + w.count]) == w else { return nil }
        at += w.count
        return v
    }

    mutating func object(depth: Int) -> ToolJSON? {
        at += 1
        var o = ToolJSONObject()
        skipSpace()
        if at < bytes.count, bytes[at] == UInt8(ascii: "}") { at += 1; return .object(o) }
        while true {
            skipSpace()
            guard at < bytes.count, bytes[at] == UInt8(ascii: "\""), let k = string() else { return nil }
            skipSpace()
            guard at < bytes.count, bytes[at] == UInt8(ascii: ":") else { return nil }
            at += 1
            skipSpace()
            guard let v = value(depth: depth + 1) else { return nil }
            o.set(k, v)
            skipSpace()
            guard at < bytes.count else { return nil }
            if bytes[at] == UInt8(ascii: ",") { at += 1; continue }
            if bytes[at] == UInt8(ascii: "}") { at += 1; return .object(o) }
            return nil
        }
    }

    mutating func array(depth: Int) -> ToolJSON? {
        at += 1
        var a: [ToolJSON] = []
        skipSpace()
        if at < bytes.count, bytes[at] == UInt8(ascii: "]") { at += 1; return .array(a) }
        while true {
            skipSpace()
            guard let v = value(depth: depth + 1) else { return nil }
            a.append(v)
            skipSpace()
            guard at < bytes.count else { return nil }
            if bytes[at] == UInt8(ascii: ",") { at += 1; continue }
            if bytes[at] == UInt8(ascii: "]") { at += 1; return .array(a) }
            return nil
        }
    }

    mutating func hex4() -> UInt32? {
        guard at + 4 <= bytes.count else { return nil }
        var v: UInt32 = 0
        for b in bytes[at..<at + 4] {
            let d: UInt32
            switch b {
            case 0x30...0x39: d = UInt32(b - 0x30)
            case 0x41...0x46: d = UInt32(b - 0x41 + 10)
            case 0x61...0x66: d = UInt32(b - 0x61 + 10)
            default: return nil
            }
            v = v * 16 + d
        }
        at += 4
        return v
    }

    mutating func string() -> String? {
        at += 1
        var out: [UInt8] = []
        var runStart = at
        while at < bytes.count {
            let b = bytes[at]
            if b == UInt8(ascii: "\"") {
                out.append(contentsOf: bytes[runStart..<at])
                at += 1
                return String(decoding: out, as: UTF8.self)
            }
            if b < 0x20 { return nil }
            if b == UInt8(ascii: "\\") {
                out.append(contentsOf: bytes[runStart..<at])
                at += 1
                guard at < bytes.count else { return nil }
                let e = bytes[at]
                at += 1
                switch e {
                case UInt8(ascii: "\""): out.append(0x22)
                case UInt8(ascii: "\\"): out.append(0x5C)
                case UInt8(ascii: "/"): out.append(0x2F)
                case UInt8(ascii: "b"): out.append(0x08)
                case UInt8(ascii: "f"): out.append(0x0C)
                case UInt8(ascii: "n"): out.append(0x0A)
                case UInt8(ascii: "r"): out.append(0x0D)
                case UInt8(ascii: "t"): out.append(0x09)
                case UInt8(ascii: "u"):
                    guard let u = hex4() else { return nil }
                    var scalar = Unicode.Scalar(u)
                    if (0xD800...0xDBFF).contains(u), at + 6 <= bytes.count, bytes[at] == UInt8(ascii: "\\"), bytes[at + 1] == UInt8(ascii: "u") {
                        let save = at
                        at += 2
                        if let low = hex4(), (0xDC00...0xDFFF).contains(low) {
                            scalar = Unicode.Scalar(0x10000 + ((u - 0xD800) << 10) + (low - 0xDC00))
                        } else { at = save }
                    }
                    // A lone half of a pair has no Swift form: it reads as U+FFFD.
                    out.append(contentsOf: Array(String(Character(scalar ?? "\u{FFFD}")).utf8))
                default: return nil
                }
                runStart = at
                continue
            }
            at += 1
        }
        return nil
    }

    mutating func number() -> ToolJSON? {
        let start = at
        if at < bytes.count, bytes[at] == UInt8(ascii: "-") { at += 1 }
        guard at < bytes.count else { return nil }
        if bytes[at] == UInt8(ascii: "0") { at += 1 }
        else if (0x31...0x39).contains(bytes[at]) { while at < bytes.count, (0x30...0x39).contains(bytes[at]) { at += 1 } }
        else { return nil }
        if at < bytes.count, bytes[at] == UInt8(ascii: ".") {
            at += 1
            guard at < bytes.count, (0x30...0x39).contains(bytes[at]) else { return nil }
            while at < bytes.count, (0x30...0x39).contains(bytes[at]) { at += 1 }
        }
        if at < bytes.count, bytes[at] == UInt8(ascii: "e") || bytes[at] == UInt8(ascii: "E") {
            at += 1
            if at < bytes.count, bytes[at] == UInt8(ascii: "+") || bytes[at] == UInt8(ascii: "-") { at += 1 }
            guard at < bytes.count, (0x30...0x39).contains(bytes[at]) else { return nil }
            while at < bytes.count, (0x30...0x39).contains(bytes[at]) { at += 1 }
        }
        return Double(String(decoding: bytes[start..<at], as: UTF8.self)).map(ToolJSON.number)
    }
}
