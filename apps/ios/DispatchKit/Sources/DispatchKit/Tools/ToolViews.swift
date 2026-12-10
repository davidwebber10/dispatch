import Foundation

// The views of an open step (the shelf): a port of packages/web/src/components/tabs/toolViews/registry.tsx,
// diff.ts and tableParse.ts, and of the Input and Output panel of tabs/ToolCall.tsx.

public enum DiffLineKind: Sendable { case add, del, ctx }

public struct DiffLine: Sendable, Equatable {
    public var kind: DiffLineKind
    public var text: String
    public init(kind: DiffLineKind, text: String) { self.kind = kind; self.text = text }
}

/// `lineDiff` of diff.ts: the longest common run of lines, then each line as context, deleted or added.
/// Over 4 million cells (the table is lines × lines) it does not run the table: the old lines, then the new.
public func lineDiff(old: String, new: String) -> [DiffLine] {
    let a = old.components(separatedBy: "\n"), b = new.components(separatedBy: "\n")
    let n = a.count, m = b.count
    guard n * m <= 4_000_000 else { return a.map { DiffLine(kind: .del, text: $0) } + b.map { DiffLine(kind: .add, text: $0) } }
    // dp[i][j] = LCS length of a[i...], b[j...], in one flat buffer of (n+1) × (m+1).
    let w = m + 1
    var dp = [Int32](repeating: 0, count: (n + 1) * w)
    if n > 0 && m > 0 {
        for i in stride(from: n - 1, through: 0, by: -1) {
            for j in stride(from: m - 1, through: 0, by: -1) {
                dp[i * w + j] = a[i] == b[j] ? dp[(i + 1) * w + j + 1] + 1 : max(dp[(i + 1) * w + j], dp[i * w + j + 1])
            }
        }
    }
    var out: [DiffLine] = []
    out.reserveCapacity(n + m)
    var i = 0, j = 0
    while i < n && j < m {
        if a[i] == b[j] { out.append(DiffLine(kind: .ctx, text: a[i])); i += 1; j += 1 }
        else if dp[(i + 1) * w + j] >= dp[i * w + j + 1] { out.append(DiffLine(kind: .del, text: a[i])); i += 1 }
        else { out.append(DiffLine(kind: .add, text: b[j])); j += 1 }
    }
    while i < n { out.append(DiffLine(kind: .del, text: a[i])); i += 1 }
    while j < m { out.append(DiffLine(kind: .add, text: b[j])); j += 1 }
    return out
}

public struct TodoEntry: Sendable, Equatable {
    public enum Status: String, Sendable { case completed, in_progress, pending }
    public var text: String
    public var status: Status
    public init(text: String, status: Status) { self.text = text; self.status = status }
}

/// A table that a result holds: 200 rows at most, and the count of the rows left out.
public struct TableData: Sendable, Equatable {
    public var headers: [String]
    public var rows: [[String]]
    public var more: Int
    public init(headers: [String], rows: [[String]], more: Int) { self.headers = headers; self.rows = rows; self.more = more }
}

public enum ShelfContent: Sendable, Equatable {
    /// Edit, MultiEdit, Write. One tab: "Changes".
    case diff(file: String?, lines: [DiffLine])
    /// TodoWrite. "No items." for an empty list.
    case todo([TodoEntry])
    /// WebFetch, WebSearch.
    case web(url: String?, query: String?, prompt: String?, output: String)
    /// An input with a text field `query`, `sql` or `statement`.
    case query(sql: String, table: TableData?, raw: String)
    /// Tabs "Input" and "Output"; "Output" first. The input is its JSON with 2 spaces of indent, or its text.
    case plain(input: String, output: String?)
}

/// The view of a call, in the order of registry.tsx: diff, todo, web, query, plain. An input that does not
/// parse as a JSON object gets the plain view, so its text shows as it is.
public func shelfContent(for call: ToolCall) -> ShelfContent {
    let output = call.result?.text
    guard let p = ToolJSON.object(call.input) else { return .plain(input: call.input, output: output) }
    func text(_ key: String) -> String? { p[key]?.string }
    switch call.name {
    case "Edit", "MultiEdit", "Write":
        let file = text("file_path")
        if call.name == "Write" {
            return .diff(file: file, lines: (text("content") ?? "").components(separatedBy: "\n").map { DiffLine(kind: .add, text: $0) })
        }
        var edits: [(String, String)] = []
        if call.name == "MultiEdit", let list = p["edits"]?.array {
            edits = list.map { e in (e.object?["old_string"]?.string ?? "", e.object?["new_string"]?.string ?? "") }
        } else {
            edits = [(text("old_string") ?? "", text("new_string") ?? "")]
        }
        var lines: [DiffLine] = []
        for (k, e) in edits.enumerated() {
            // Hunks of a MultiEdit: a quiet line between two (the web client draws a rule).
            if k > 0 { lines.append(DiffLine(kind: .ctx, text: "\u{2026}")) }
            lines += lineDiff(old: e.0, new: e.1)
        }
        return .diff(file: file, lines: lines)
    case "TodoWrite":
        let todos = (p["todos"]?.array ?? []).compactMap { v -> TodoEntry? in
            guard let o = v.object else { return nil }
            let status = TodoEntry.Status(rawValue: o["status"]?.string ?? "") ?? .pending
            let active = status == .in_progress ? o["activeForm"]?.string.flatMap { $0.isEmpty ? nil : $0 } : nil
            return TodoEntry(text: active ?? o["content"]?.string ?? "", status: status)
        }
        return .todo(todos)
    case "WebFetch", "WebSearch":
        func nonEmpty(_ k: String) -> String? { text(k).flatMap { $0.isEmpty ? nil : $0 } }
        return .web(url: nonEmpty("url"), query: nonEmpty("query"), prompt: nonEmpty("prompt"), output: output ?? "")
    default:
        if let sql = text("query") ?? text("sql") ?? text("statement") {
            let raw = output ?? ""
            return .query(sql: sql, table: JS.trim(raw).isEmpty ? nil : parseTable(raw), raw: raw)
        }
        return .plain(input: prettyJSON(.object(p)), output: output)
    }
}

/// The first `limit` characters of a text, and the count of the characters left out. Copy takes the whole text.
public func clipForShelf(_ text: String, limit: Int = 200_000) -> (text: String, more: Int) {
    guard let end = text.index(text.startIndex, offsetBy: limit, limitedBy: text.endIndex), end < text.endIndex else { return (text, 0) }
    return (String(text[..<end]), text[end...].count)
}

// MARK: - Tables (tableParse.ts)

/// The most rows a table shows (QueryView.tsx `MAX_ROWS`).
public let tableRowLimit = 200

/// A table in a result: a JSON array of objects, a Markdown table or tab-separated lines; nil for other text.
public func parseTable(_ text: String) -> TableData? {
    let t = JS.trim(text)
    guard !t.isEmpty else { return nil }
    func cap(_ headers: [String], _ rows: [[String]]) -> TableData {
        TableData(headers: headers, rows: Array(rows.prefix(tableRowLimit)), more: max(0, rows.count - tableRowLimit))
    }
    // 1) A JSON array of objects.
    if t.hasPrefix("["), let a = ToolJSON.parse(t)?.array, !a.isEmpty, a.allSatisfy({ $0.object != nil }) {
        var cols: [String] = [], seen: Set<String> = []
        for row in a { for (k, _) in row.object!.entries where seen.insert(k).inserted { cols.append(k) } }
        return cap(cols, a.map { row in cols.map { c in cellText(row.object![c]) } })
    }
    // 2) A Markdown table.
    let lines = t.components(separatedBy: "\n").map { JS.trim($0) }.filter { !$0.isEmpty }
    if lines.count >= 2, lines[0].contains("|"), lines[1].contains("-"),
       lines[1].allSatisfy({ $0 == " " || $0 == ":" || $0 == "|" || $0 == "-" || $0 == "\t" }) {
        func cells(_ l: String) -> [String] {
            var s = Substring(l)
            if s.hasPrefix("|") { s = s.dropFirst() }
            if s.hasSuffix("|") { s = s.dropLast() }
            return s.split(separator: "|", omittingEmptySubsequences: false).map { JS.trim(String($0)) }
        }
        return cap(cells(lines[0]), lines.dropFirst(2).map(cells))
    }
    // 3) Tab-separated lines.
    if t.contains("\t") {
        let rows = t.components(separatedBy: "\n").filter { !$0.isEmpty }
        if rows.count >= 2 {
            return cap(rows[0].components(separatedBy: "\t"), rows.dropFirst().map { $0.components(separatedBy: "\t") })
        }
    }
    return nil
}

/// `fmt` of tableParse.ts: null is empty, an object or a list is its JSON, else its text.
private func cellText(_ v: ToolJSON?) -> String {
    switch v {
    case .none, .null?: ""
    case .string(let s)?: s
    case .number(let n)?: JS.number(n)
    case .bool(let b)?: b ? "true" : "false"
    case .array?, .object?: compactJSON(v!)
    }
}

// MARK: - JSON text

/// The JSON of a value in the key order of its text, with 2 spaces of indent and " : " (as the
/// `JSONSerialization` pretty form).
func prettyJSON(_ v: ToolJSON, indent: Int = 0) -> String {
    let pad = String(repeating: " ", count: indent + 2), end = String(repeating: " ", count: indent)
    switch v {
    case .array(let a):
        if a.isEmpty { return "[\n\n\(end)]" }
        return "[\n" + a.map { pad + prettyJSON($0, indent: indent + 2) }.joined(separator: ",\n") + "\n\(end)]"
    case .object(let o):
        if o.count == 0 { return "{\n\n\(end)}" }
        return "{\n" + o.entries.map { "\(pad)\(quote($0.key)) : \(prettyJSON($0.value, indent: indent + 2))" }.joined(separator: ",\n") + "\n\(end)}"
    default:
        return compactJSON(v)
    }
}

/// `JSON.stringify` of a value: no spaces.
func compactJSON(_ v: ToolJSON) -> String {
    switch v {
    case .null: "null"
    case .bool(let b): b ? "true" : "false"
    case .number(let n): JS.number(n)
    case .string(let s): quote(s)
    case .array(let a): "[" + a.map(compactJSON).joined(separator: ",") + "]"
    case .object(let o): "{" + o.entries.map { quote($0.key) + ":" + compactJSON($0.value) }.joined(separator: ",") + "}"
    }
}

private func quote(_ s: String) -> String {
    var out = "\""
    out.reserveCapacity(s.utf8.count + 2)
    for u in s.unicodeScalars {
        switch u {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        case _ where u.value < 0x20: out += String(format: "\\u%04x", u.value)
        default: out.unicodeScalars.append(u)
        }
    }
    return out + "\""
}
