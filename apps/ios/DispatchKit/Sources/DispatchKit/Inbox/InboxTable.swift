import Foundation

// The table of an Inbox item (web.js `TableBlock`, `parseCsv`, `tableFromJson`), with limits: a thread writes the
// document, so the text can be made to stop the phone. Each read is one pass over the text; only what the page
// shows is kept (50 rows, 50 columns, 500 characters a cell), and the rest is counted.
extension InboxItem {
    /// The columns a table shows; the rest is one last column "+N more".
    public static let tableColumns = 50
    /// The characters a cell shows; a longer cell ends in "…".
    public static let tableCellMax = 500
    /// A table text or file larger than this shows as text, not as a table.
    public static let tableMaxBytes = 2 * 1024 * 1024
    /// Copy of a table gives its raw text up to this size.
    public static let tableCopyMaxBytes = 1024 * 1024
    /// A JSON document that nests deeper than this is no table.
    static let tableJSONDepth = 64

    /// The drop's .csv or .json file (web.js: the name, or the type).
    public static func tableSource(_ d: InboxDrop) -> InboxFile? {
        d.files.first { f in
            let n = f.name.lowercased()
            return n.hasSuffix(".csv") || n.hasSuffix(".json") || f.type == "text/csv" || f.type == "application/json"
        }
    }

    /// True when a table text or file of this size shows as text.
    public static func tableTooLarge(bytes: Int) -> Bool { bytes > tableMaxBytes }

    /// What Copy of a table gives: the raw CSV or JSON text, or nil when it is larger than 1 MB.
    public static func tableCopyText(_ text: String) -> String? { text.utf8.count <= tableCopyMaxBytes ? text : nil }

    // MARK: CSV

    /// A CSV text as a table: the first row is the header (RFC 4180: quotes, doubled quotes, commas and line breaks
    /// inside quotes, as `parseCsv` of web.js). Nil for an empty header or a text larger than 2 MB.
    public static func table(csv text: String) -> TableData? {
        guard !tableTooLarge(bytes: text.utf8.count) else { return nil }
        var b = TableBuilder()
        var cell = String.UnicodeScalarView(), cellScalars = 0, quoted = false
        var row: [String] = [], cols = 0
        let keepScalars = tableCellMax * 4

        func flushCell() {
            if b.keeps(row: b.rowCount, column: cols) { row.append(cellText(cell, cut: cellScalars > keepScalars)) }
            cols += 1
            cell = String.UnicodeScalarView(); cellScalars = 0
        }
        func endRow() {
            b.add(row: row, columns: cols)
            row = []; cols = 0
        }
        func append(_ c: Unicode.Scalar) {
            cellScalars += 1
            if cellScalars <= keepScalars && b.keeps(row: b.rowCount, column: cols) { cell.append(c) }
        }

        var it = text.unicodeScalars.makeIterator()
        var next = it.next()
        while let c = next {
            next = it.next()
            if quoted {
                if c == "\"" && next == "\"" { append("\""); next = it.next() }
                else if c == "\"" { quoted = false }
                else { append(c) }
            } else if c == "\"" && cellScalars == 0 { quoted = true }
            else if c == "," { flushCell() }
            else if c == "\n" || c == "\r" {
                if c == "\r" && next == "\n" { next = it.next() }
                flushCell(); endRow()
            } else { append(c) }
        }
        if cellScalars > 0 || cols > 0 { flushCell(); endRow() }
        return b.table()
    }

    // MARK: JSON

    /// A JSON file as a table (`tableFromJson` of web.js): a list of lists (the first is the header) or a list of
    /// objects (the keys are the columns, in the order in which they first come). Nil for anything else, a broken
    /// document, a nesting deeper than 64 or a file larger than 2 MB.
    public static func table(json: Data) -> TableData? {
        guard !tableTooLarge(bytes: json.count) else { return nil }
        var p = TableJSONReader(bytes: [UInt8](json))
        guard let v = try? p.document(), case .array(let items) = v, !items.isEmpty else { return nil }
        var b = TableBuilder()
        if items.allSatisfy({ if case .array = $0 { true } else { false } }) {
            for case .array(let r) in items {
                let keep = b.rowCount <= tableRows ? r.prefix(tableColumns).map(cellOf) : []
                b.add(row: keep, columns: r.count)
            }
            return b.table()
        }
        // Objects (a list in this branch counts as an object whose keys are its indexes, as Object.keys does).
        func pairs(_ x: TableJSON) -> [(String, TableJSON)]? {
            switch x {
            case .object(let o): o
            case .array(let a): a.enumerated().map { (String($0.offset), $0.element) }
            default: nil
            }
        }
        var objects: [[(String, TableJSON)]] = []
        objects.reserveCapacity(items.count)
        for x in items { guard let o = pairs(x) else { return nil }; objects.append(o) }
        var index: [String: Int] = [:], head: [String] = []
        for o in objects { for (k, _) in o where index[k] == nil { index[k] = head.count; head.append(k) } }
        let shownHead = Array(head.prefix(tableColumns))
        b.add(row: shownHead, columns: head.count)
        for o in objects {
            guard b.rowCount <= tableRows else { b.add(row: [], columns: 0); continue }
            var byKey: [String: TableJSON] = [:]
            for (k, v) in o where byKey[k] == nil { byKey[k] = v }
            b.add(row: shownHead.map { byKey[$0].map(cellOf) ?? "" }, columns: shownHead.count)
        }
        return b.table()
    }

    /// A cell as the web writes it: null is empty, a nested value is its JSON text, a number as JavaScript prints it.
    private static func cellOf(_ x: TableJSON) -> String {
        switch x {
        case .null: return ""
        case .string(let s): return cellText(s.unicodeScalars, cut: false)
        case .number(let n): return jsNumber(n)
        case .bool(let b): return b ? "true" : "false"
        case .array, .object:
            var out = ""
            x.write(to: &out, limit: tableCellMax * 4)
            return cellText(out.unicodeScalars, cut: out.unicodeScalars.count >= tableCellMax * 4)
        }
    }

    /// A cell's text, cut at `tableCellMax` characters with "…".
    private static func cellText(_ scalars: String.UnicodeScalarView, cut: Bool) -> String {
        let s = String(scalars)
        guard cut || s.count > tableCellMax else { return s }
        return String(s.prefix(tableCellMax)) + "…"
    }

    /// `String(n)` of JavaScript for the numbers a table holds.
    static func jsNumber(_ raw: String) -> String {
        guard let d = Double(raw), d.isFinite else { return raw }
        if d == d.rounded(), abs(d) < 1e21 { return d == 0 ? "0" : String(format: "%.0f", d) }
        let s = "\(d)"
        guard let e = s.firstIndex(of: "e") else { return s }
        let mantissa = s[..<e], exp = s[s.index(after: e)...]
        return mantissa + "e" + (exp.hasPrefix("-") || exp.hasPrefix("+") ? exp : "+" + exp)
    }

    /// "12,345" in every locale.
    static func grouped(_ n: Int) -> String {
        let digits = Array(String(n))
        var out = ""
        for (k, c) in digits.enumerated() {
            if k > 0 && (digits.count - k) % 3 == 0 { out.append(",") }
            out.append(c)
        }
        return out
    }
}

/// Keeps the header and the first 50 rows, each at most 50 columns, and counts the rest.
private struct TableBuilder {
    private(set) var rowCount = 0
    private var head: [String] = []
    private var headColumns = 0
    private var rows: [[String]] = []
    private var bodyCount = 0

    /// Whether a cell at this place is kept (the header and the first 50 rows; the first 50 columns).
    func keeps(row: Int, column: Int) -> Bool { row <= InboxItem.tableRows && column < InboxItem.tableColumns }

    mutating func add(row: [String], columns: Int) {
        if rowCount == 0 { head = row; headColumns = columns }
        else {
            bodyCount += 1
            if rowCount <= InboxItem.tableRows { rows.append(row) }
        }
        rowCount += 1
    }

    func table() -> TableData? {
        guard !head.isEmpty else { return nil }
        let more = headColumns - head.count
        let width = head.count
        let headers = more > 0 ? head + ["+\(InboxItem.grouped(more)) more"] : head
        let shown = rows.map { r -> [String] in
            let cells = (0..<width).map { $0 < r.count ? r[$0] : "" }
            return more > 0 ? cells + [""] : cells
        }
        return TableData(headers: headers, rows: shown, more: max(0, bodyCount - InboxItem.tableRows))
    }
}

// MARK: A JSON reader that keeps the order of the keys

private enum TableJSON {
    case null, bool(Bool), number(String), string(String), array([TableJSON]), object([(String, TableJSON)])

    /// Compact JSON text, keys in their order (JSON.stringify), stopped near `limit` characters.
    func write(to out: inout String, limit: Int) {
        guard out.unicodeScalars.count < limit else { return }
        switch self {
        case .null: out += "null"
        case .bool(let b): out += b ? "true" : "false"
        case .number(let n): out += InboxItem.jsNumber(n)
        case .string(let s): TableJSON.quote(s, to: &out)
        case .array(let a):
            out += "["
            for (k, v) in a.enumerated() { if k > 0 { out += "," }; v.write(to: &out, limit: limit); if out.unicodeScalars.count >= limit { return } }
            out += "]"
        case .object(let o):
            out += "{"
            for (k, p) in o.enumerated() {
                if k > 0 { out += "," }
                TableJSON.quote(p.0, to: &out); out += ":"; p.1.write(to: &out, limit: limit)
                if out.unicodeScalars.count >= limit { return }
            }
            out += "}"
        }
    }

    private static func quote(_ s: String, to out: inout String) {
        out += "\""
        for c in s.unicodeScalars {
            switch c {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case _ where c.value < 0x20: out += String(format: "\\u%04x", c.value)
            default: out.unicodeScalars.append(c)
            }
        }
        out += "\""
    }
}

/// One pass over the bytes; a nesting deeper than `InboxItem.tableJSONDepth` or any error throws.
private struct TableJSONReader {
    struct Bad: Error {}
    let bytes: [UInt8]
    var i = 0

    init(bytes: [UInt8]) { self.bytes = bytes }

    mutating func document() throws -> TableJSON {
        if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { i = 3 }
        let v = try value(depth: 0)
        space()
        guard i == bytes.count else { throw Bad() }
        return v
    }

    private mutating func space() {
        while i < bytes.count, bytes[i] == 0x20 || bytes[i] == 0x0A || bytes[i] == 0x0D || bytes[i] == 0x09 { i += 1 }
    }

    private mutating func value(depth: Int) throws -> TableJSON {
        guard depth <= InboxItem.tableJSONDepth else { throw Bad() }
        space()
        guard i < bytes.count else { throw Bad() }
        switch bytes[i] {
        case UInt8(ascii: "{"):
            i += 1; space()
            var o: [(String, TableJSON)] = []
            if i < bytes.count, bytes[i] == UInt8(ascii: "}") { i += 1; return .object(o) }
            while true {
                space()
                guard i < bytes.count, bytes[i] == UInt8(ascii: "\"") else { throw Bad() }
                let k = try string()
                space()
                guard i < bytes.count, bytes[i] == UInt8(ascii: ":") else { throw Bad() }
                i += 1
                o.append((k, try value(depth: depth + 1)))
                space()
                guard i < bytes.count else { throw Bad() }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "}") { i += 1; return .object(o) }
                throw Bad()
            }
        case UInt8(ascii: "["):
            i += 1; space()
            var a: [TableJSON] = []
            if i < bytes.count, bytes[i] == UInt8(ascii: "]") { i += 1; return .array(a) }
            while true {
                a.append(try value(depth: depth + 1))
                space()
                guard i < bytes.count else { throw Bad() }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "]") { i += 1; return .array(a) }
                throw Bad()
            }
        case UInt8(ascii: "\""): return .string(try string())
        case UInt8(ascii: "t"): try word("true"); return .bool(true)
        case UInt8(ascii: "f"): try word("false"); return .bool(false)
        case UInt8(ascii: "n"): try word("null"); return .null
        default: return .number(try number())
        }
    }

    private mutating func word(_ w: String) throws {
        let u = Array(w.utf8)
        guard i + u.count <= bytes.count, Array(bytes[i..<(i + u.count)]) == u else { throw Bad() }
        i += u.count
    }

    private mutating func number() throws -> String {
        let start = i
        if i < bytes.count, bytes[i] == UInt8(ascii: "-") { i += 1 }
        while i < bytes.count, (0x30...0x39).contains(bytes[i]) || bytes[i] == UInt8(ascii: ".") || bytes[i] == UInt8(ascii: "e")
                || bytes[i] == UInt8(ascii: "E") || bytes[i] == UInt8(ascii: "+") || bytes[i] == UInt8(ascii: "-") { i += 1 }
        let raw = String(decoding: bytes[start..<i], as: UTF8.self)
        guard !raw.isEmpty, Double(raw) != nil else { throw Bad() }
        return raw
    }

    private mutating func hex4() throws -> UInt32 {
        guard i + 4 <= bytes.count, let v = UInt32(String(decoding: bytes[i..<(i + 4)], as: UTF8.self), radix: 16) else { throw Bad() }
        i += 4
        return v
    }

    private mutating func string() throws -> String {
        i += 1                                                    // the opening quote
        var out = String.UnicodeScalarView()
        var run = i
        func flush(_ to: Int) { if to > run { out.append(contentsOf: String(decoding: bytes[run..<to], as: UTF8.self).unicodeScalars) } }
        while i < bytes.count {
            let c = bytes[i]
            if c == UInt8(ascii: "\"") { flush(i); i += 1; return String(out) }
            if c == UInt8(ascii: "\\") {
                flush(i)
                i += 1
                guard i < bytes.count else { throw Bad() }
                let e = bytes[i]; i += 1
                switch e {
                case UInt8(ascii: "\""): out.append("\"")
                case UInt8(ascii: "\\"): out.append("\\")
                case UInt8(ascii: "/"): out.append("/")
                case UInt8(ascii: "b"): out.append("\u{8}")
                case UInt8(ascii: "f"): out.append("\u{C}")
                case UInt8(ascii: "n"): out.append("\n")
                case UInt8(ascii: "r"): out.append("\r")
                case UInt8(ascii: "t"): out.append("\t")
                case UInt8(ascii: "u"):
                    var v = try hex4()
                    if (0xD800...0xDBFF).contains(v), i + 6 <= bytes.count, bytes[i] == UInt8(ascii: "\\"), bytes[i + 1] == UInt8(ascii: "u") {
                        let save = i
                        i += 2
                        let low = try hex4()
                        if (0xDC00...0xDFFF).contains(low) { v = 0x10000 + ((v - 0xD800) << 10) + (low - 0xDC00) } else { i = save }
                    }
                    out.append(Unicode.Scalar(v) ?? "\u{FFFD}")
                default: throw Bad()
                }
                run = i
                continue
            }
            if c < 0x20 { throw Bad() }
            i += 1
        }
        throw Bad()
    }
}
