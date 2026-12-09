import Foundation

// A port of packages/web/src/components/tabs/chat/timeline/toolLook.ts (the names, the argument
// words, the result sizes and the failure rules) and of `editDiffStat` of components/tabs/ToolCall.tsx.

// MARK: Friendly names

public struct McpParts: Sendable, Equatable {
    public var server: String
    public var action: String
    public init(server: String, action: String) { self.server = server; self.action = action }
}

private func stripPrefixCI(_ s: String, _ prefix: String) -> String? {
    let u = s.unicodeScalars, p = prefix.unicodeScalars
    guard u.count >= p.count else { return nil }
    let head = String(String.UnicodeScalarView(u.prefix(p.count)))
    guard head.lowercased() == prefix.lowercased() else { return nil }
    return String(String.UnicodeScalarView(u.dropFirst(p.count)))
}

/// "GoogleAnalytics" -> "Google Analytics", "claude_ai_Gmail" -> "Gmail", "plugin_playwright_playwright" -> "Playwright".
public func friendlyServer(_ raw: String) -> String {
    var s = stripPrefixCI(raw, "claude_ai_") ?? raw
    // `^plugin_([^_]+)_\1$` with `i`: the name, then the same name again.
    if let rest = stripPrefixCI(s, "plugin_"), let us = rest.unicodeScalars.firstIndex(of: "_") {
        let a = String(String.UnicodeScalarView(rest.unicodeScalars[..<us]))
        let b = String(String.UnicodeScalarView(rest.unicodeScalars[rest.unicodeScalars.index(after: us)...]))
        if !a.isEmpty, a.lowercased() == b.lowercased() { s = a }
    }
    s = stripPrefixCI(s, "plugin_") ?? s
    s = JS.trim(JS.splitCamel(JS.replaceRuns(s, of: ["_", "-"], with: " "), " "))
    return JS.splitSpaces(s).map { w in
        w.utf16.count <= 3 && w == w.uppercased() ? w : JS.capitalized(w)
    }.joined(separator: " ")
}

/// "ga_run_report" on Google Analytics -> "Run report". A first word that only repeats the server
/// (its initials "ga", or its name "acumatica") is dropped.
public func friendlyAction(_ fn: String, _ server: String) -> String {
    let spaced = JS.splitCamel(fn, "_")
    var words: [String] = []
    var cur = String.UnicodeScalarView()
    for c in spaced.unicodeScalars {
        if c == "_" || c == "-" || JS.isSpace(c) { if !cur.isEmpty { words.append(String(cur).lowercased()); cur = String.UnicodeScalarView() } }
        else { cur.append(c) }
    }
    if !cur.isEmpty { words.append(String(cur).lowercased()) }
    let sw = JS.splitSpaces(server.lowercased())
    let initials = sw.map { $0.first.map(String.init) ?? "" }.joined()
    if words.count > 1 && (words[0] == initials || words[0] == sw.joined() || sw.contains(words[0])) { words.removeFirst() }
    let out = words.joined(separator: " ")
    return out.isEmpty ? fn : JS.capitalized(out)
}

/// An MCP tool name split: Claude `mcp__server__tool`, Codex `mcp:server/tool`. nil: not MCP.
public func mcpParts(_ toolName: String) -> McpParts? {
    var server: String?
    var fn: String?
    if toolName.hasPrefix("mcp__") {
        let p = toolName.components(separatedBy: "__")
        server = p.count > 1 ? p[1] : nil
        fn = p.dropFirst(2).joined(separator: "__")
    } else if toolName.hasPrefix("mcp:") {
        let p = String(String.UnicodeScalarView(toolName.unicodeScalars.dropFirst(4))).components(separatedBy: "/")
        server = p.first
        fn = p.dropFirst().joined(separator: "/")
    }
    guard let server, !server.isEmpty else { return nil }
    // Dispatch's own Inbox plugin reads as what it is.
    if server == "plugin-previews" || server == "plugin_previews" { return McpParts(server: "Inbox", action: fn == "inbox_secret" ? "Use a secret" : "Send a card") }
    let friendly = friendlyServer(server)
    let f = fn ?? ""
    return McpParts(server: friendly, action: friendlyAction(f.isEmpty ? server : f, friendly))
}

// MARK: Arguments and results in words

public struct ArgPair: Sendable, Equatable {
    public var key: String
    public var value: String
    public init(key: String, value: String) { self.key = key; self.value = value }
}

private func humanKey(_ k: String) -> String {
    let w = JS.trim(JS.replaceRuns(JS.splitCamel(k, " "), of: ["_", "-"], with: " ").lowercased())
    return w.isEmpty ? k : JS.capitalized(w)
}

/// `humanValue` of toolLook.ts. `v` nil is `undefined`.
private func humanValue(_ v: ToolJSON?, depth: Int = 0) -> String? {
    guard let v else { return nil }
    switch v {
    case .string(let s):
        let t = JS.trim(JS.collapseSpaces(s))
        return t.isEmpty ? nil : t
    case .number(let n): return JS.number(n)
    case .bool(let b): return b ? "true" : "false"
    case .array(let a):
        let parts = a.compactMap { humanValue($0, depth: depth + 1) }.filter { !$0.isEmpty }
        if parts.isEmpty { return nil }
        return parts.count > 3 ? "\(parts.prefix(3).joined(separator: ", ")) +\(parts.count - 3)" : parts.joined(separator: ", ")
    case .object(let o) where depth < 2:
        // A range reads as one: {startDate, endDate} -> "7daysAgo to today". `a ?? b ?? c` skips null and undefined.
        let start = nonNull(o["startDate"]) ?? nonNull(o["start"]) ?? o["from"]
        let end = nonNull(o["endDate"]) ?? nonNull(o["end"]) ?? o["to"]
        if let start, let end { return "\(humanValue(start, depth: depth + 1) ?? "null") to \(humanValue(end, depth: depth + 1) ?? "null")" }
        if let name = (nonNull(o["name"]) ?? nonNull(o["fieldName"]) ?? o["id"])?.string { return name }
        return nil
    default: return nil
    }
}
private func nonNull(_ v: ToolJSON?) -> ToolJSON? { v.flatMap { $0.isNull ? nil : $0 } }

private let priority = ["query", "q", "property", "pattern", "url", "path", "file_path", "name", "id"]

/// Up to 3 arguments as words ({key: "Property", value: "properties/3141"}), the salient ones first
/// (query, q, property, pattern, url, path, file_path, name, id), then in the order of the input.
public func argPairs(_ input: String) -> [ArgPair] {
    guard let o = ToolJSON.object(input) else { return [] }
    let rank = { (k: String) in priority.firstIndex(of: k) ?? priority.count }
    let sorted = o.entries.enumerated().sorted { a, b in
        let ra = rank(a.element.key), rb = rank(b.element.key)
        return ra != rb ? ra < rb : a.offset < b.offset
    }
    var out: [ArgPair] = []
    for (_, e) in sorted {
        guard let hv = humanValue(e.value), !hv.isEmpty else { continue }
        out.append(ArgPair(key: humanKey(e.key), value: hv))
        if out.count >= 3 { break }
    }
    return out
}

/// `^(?:Error: )?exit (?:code|status)[:\s]+\d+\s*$`, any case: the line of the exit code. The chip says it.
func isExitLine(_ line: String) -> Bool {
    var u = Substring(line).unicodeScalars[...]
    func eat(_ word: String) -> Bool {
        let w = word.unicodeScalars
        guard u.count >= w.count, String(String.UnicodeScalarView(u.prefix(w.count))).lowercased() == word.lowercased() else { return false }
        u = u.dropFirst(w.count)
        return true
    }
    _ = eat("Error: ")
    guard eat("exit "), eat("code") || eat("status") else { return false }
    let sep = u.prefix { $0 == ":" || JS.isSpace($0) }
    guard !sep.isEmpty else { return false }
    u = u.dropFirst(sep.count)
    let digits = u.prefix(while: JS.isDigit)
    guard !digits.isEmpty else { return false }
    u = u.dropFirst(digits.count)
    return u.allSatisfy(JS.isSpace)
}

private func isToolUseErrorTag(_ l: String) -> Bool { l == "<tool_use_error>" || l == "</tool_use_error>" }

/// The first line of a failed result that says what went wrong: no `<tool_use_error>` tag and no
/// "Exit code 1" line; at most 160 UTF-16 units, never cut inside a character's scalar pair.
public func errorLine(_ text: String) -> String? {
    for raw in text.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false) {
        let l = JS.trim(String(String.UnicodeScalarView(raw)))
        if l.isEmpty || isToolUseErrorTag(l) || isExitLine(l) { continue }
        let clean = l.replacingOccurrences(of: "<tool_use_error>", with: "").replacingOccurrences(of: "</tool_use_error>", with: "")
        return JS.prefixUTF16(clean, 160)
    }
    return nil
}

/// How big a result is, in its own unit: rows of a report, items of a list, lines of a file.
public func resultSize(_ kind: StepKind, _ text: String) -> String? {
    let t = JS.trim(text)
    if t.isEmpty { return kind == .run ? "No output" : nil }
    let plural = { (n: Int, one: String, many: String) in "\(n) \(n != 1 ? many : one)" }
    if let v = ToolJSON.parse(t) {
        if let a = v.array { return plural(a.count, "item", "items") }
        if let o = v.object {
            if let rc = o["rowCount"]?.number { return "\(JS.number(rc)) row\(rc != 1 ? "s" : "")" }
            for k in ["rows", "items", "results", "data", "files", "messages", "events"] {
                if let a = o[k]?.array {
                    let word = k == "data" || k == "items" || k == "results" ? "item" : String(k.dropLast(k.hasSuffix("s") ? 1 : 0))
                    return "\(a.count) \(word)\(a.count != 1 ? "s" : "")"
                }
            }
            // One list field of another name ("threads"): count it in its own word.
            let lists = o.entries.filter { $0.value.array != nil }
            if lists.count == 1, let a = lists[0].value.array {
                let w = JS.splitCamel(lists[0].key, " ").lowercased()
                return "\(a.count) \(a.count == 1 && w.hasSuffix("s") ? String(w.dropLast()) : w)"
            }
            return plural(o.count, "field", "fields")
        }
    }
    let n = JS.lineCount(t)
    switch kind {
    case .search: return "\(n) match\(n != 1 ? "es" : "")"
    case .run: return "\(n) line\(n != 1 ? "s" : "") out"
    default: return "\(n) line\(n != 1 ? "s" : "")"
    }
}

/// The exit code a shell result states ("Exit code 2"), when it states one: the first match of
/// `exit (?:code|status)[:\s]+(\d+)`, any case, anywhere in the text. One pass.
public func exitCode(_ text: String) -> Int? {
    let u = Array(text.utf8)
    let n = u.count
    func lower(_ b: UInt8) -> UInt8 { (0x41...0x5A).contains(b) ? b + 0x20 : b }
    func word(_ at: Int, _ w: [UInt8]) -> Bool {
        guard at + w.count <= n else { return false }
        for k in 0..<w.count where lower(u[at + k]) != w[k] { return false }
        return true
    }
    let exit = Array("exit ".utf8), code = Array("code".utf8), status = Array("status".utf8)
    var at = 0
    while at + 5 <= n {
        if lower(u[at]) == 0x65, word(at, exit) {
            var k = at + 5
            if word(k, code) { k += 4 } else if word(k, status) { k += 6 } else { at += 1; continue }
            // `[:\s]+`: a colon or a space (the ASCII ones, and the others of JavaScript's `\s` in UTF-8).
            let sepStart = k
            while k < n {
                if u[k] == 0x3A || u[k] == 0x20 || (0x09...0x0D).contains(u[k]) { k += 1; continue }
                if u[k] >= 0x80, let (scalar, len) = decodeScalar(u, k), JS.isSpace(scalar) { k += len; continue }
                break
            }
            if k > sepStart {
                let d0 = k
                while k < n, (0x30...0x39).contains(u[k]) { k += 1 }
                if k > d0 {
                    let digits = String(decoding: u[d0..<k], as: UTF8.self)
                    return Int(digits) ?? Int.max
                }
            }
        }
        at += 1
    }
    return nil
}

private func decodeScalar(_ u: [UInt8], _ at: Int) -> (Unicode.Scalar, Int)? {
    var it = u[at...].makeIterator()
    var dec = UTF8()
    if case .scalarValue(let s) = dec.decode(&it) { return (s, String(s).utf8.count) }
    return nil
}

/// A result that failed: its error flag, or, where the flag is lost (Chat keeps a result as text), a text
/// that opens as a failure does: `<tool_use_error>`, or a non-zero "Exit code" on the first line.
public func resultFailed(_ result: ToolResult) -> Bool {
    if result.isError { return true }
    // `trimStart()` with no copy of the text: a slice from the first scalar that is not a space.
    let all = result.text.unicodeScalars
    guard let from = all.firstIndex(where: { !JS.isSpace($0) }) else { return false }
    var u = all[from...]
    if u.starts(with: "<tool_use_error>".unicodeScalars) { return true }
    // `^(?:Error: )?Exit code [1-9]\d*\b` (case-sensitive).
    if u.starts(with: "Error: ".unicodeScalars) { u = u.dropFirst(7) }
    guard u.starts(with: "Exit code ".unicodeScalars) else { return false }
    u = u.dropFirst(10)
    guard let first = u.first, ("1"..."9").contains(first) else { return false }
    u = u.drop(while: JS.isDigit)
    return u.first.map { !JS.isWord($0) } ?? true
}

/// A shell call whose exit 1 is an answer, not a failure.
public enum QuietExit: String, Sendable { case noMatch = "no match", differs = "differs" }

/// grep, rg, find and test/[ with exit 1 and nothing on stderr found nothing ("no match"); diff and cmp
/// with exit 1 found a difference ("differs"). The program that decides the exit is the last stage of
/// the last command. nil: a real failure, or not such a call.
public func quietExit(_ call: ToolCall) -> QuietExit? {
    guard let result = call.result, exitCode(result.text) == 1 else { return nil }
    let raw = commandOf(inputObject(call.input))
    var cmd = raw
    for sh in ["bash -lc ", "zsh -lc ", "sh -lc "] where cmd.hasPrefix(sh) { cmd = String(cmd.dropFirst(sh.count)); break }
    // `.replace(/^['"]|['"]$/g, '')`: one quote at the start and one at the end.
    if let f = cmd.unicodeScalars.first, f == "'" || f == "\"" { cmd = String(String.UnicodeScalarView(cmd.unicodeScalars.dropFirst())) }
    if let l = cmd.unicodeScalars.last, l == "'" || l == "\"" { cmd = String(String.UnicodeScalarView(cmd.unicodeScalars.dropLast())) }
    cmd = JS.trim(cmd)
    if cmd.isEmpty || cmd.unicodeScalars.contains("\n") { return nil }
    // The last part of `split(/&&|\|\||;/)`, then of `split('|')`.
    let u = Array(cmd.unicodeScalars)
    var start = 0, k = 0
    while k < u.count {
        if k + 1 < u.count, (u[k] == "&" && u[k + 1] == "&") || (u[k] == "|" && u[k + 1] == "|") { k += 2; start = k; continue }
        if u[k] == ";" { k += 1; start = k; continue }
        k += 1
    }
    var lastCmd = Array(u[start...])
    if let bar = lastCmd.lastIndex(of: "|") { lastCmd = Array(lastCmd[(bar + 1)...]) }
    let last = JS.trim(String(String.UnicodeScalarView(lastCmd)))
    let words = JS.splitSpaces(last).filter { w in
        let ws = Array(w.unicodeScalars)
        let assigns = ws.firstIndex(of: "=").map { $0 > 0 && ws[..<$0].allSatisfy(JS.isWord) } ?? false
        return !assigns && w != "command" && w != "sudo"
    }
    let prog = (words.first ?? "").components(separatedBy: "/").last ?? ""
    let git: String? = prog == "git" ? (words.count > 1 ? words[1] : nil) : ""
    if prog == "diff" || prog == "cmp" || git == "diff" { return .differs }
    if !["grep", "egrep", "fgrep", "rg", "ag", "find", "test", "["].contains(prog) && git != "grep" { return nil }
    // Nothing past the exit line: a message there is on stderr, a real error.
    for raw in result.text.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false) {
        let l = JS.trim(String(String.UnicodeScalarView(raw)))
        if !l.isEmpty && !isExitLine(l) { return nil }
    }
    return .noMatch
}

/// A call that failed in the reader's sense: its result failed and it is not a quiet exit.
public func stepFailed(_ call: ToolCall) -> Bool {
    guard let r = call.result else { return false }
    return resultFailed(r) && quietExit(call) == nil
}

/// The Inbox plugin's post tool under each harness's naming: Claude `mcp__plugin-previews__preview`, Codex
/// `mcp:plugin-previews/preview`, OpenCode `plugin-previews_preview`, an ACP title `plugin-previews/preview`,
/// and the hosted title "Put in Inbox".
public func isInboxSend(_ name: String, title: String? = nil) -> Bool {
    let n = name.lowercased()
    let sendName = ["__", "/", "_", ".", ":"].contains { n.hasSuffix("plugin-previews\($0)preview") }
    return sendName || JS.trim(title ?? "").lowercased() == "put in inbox"
}

// MARK: The edit figure (ToolCall.tsx)

public struct DiffStat: Sendable, Equatable {
    public var add: Int
    public var del: Int
    public init(add: Int, del: Int) { self.add = add; self.del = del }
}

/// +added −removed for an Edit, Write, MultiEdit or NotebookEdit input: the line counts of `new_string`
/// against `old_string`; a Write is all additions. nil for anything else or anything it cannot read.
public func editDiffStat(toolName: String, input: String) -> DiffStat? {
    let n = toolName.lowercased()
    guard ["edit", "write", "notebookedit", "multiedit"].contains(n), !input.isEmpty, let v = ToolJSON.parse(input) else { return nil }
    // `count(s) = s ? s.split('\n').length : 0`, where a value that is true but not a string throws.
    struct Throw: Error {}
    func count(_ s: ToolJSON?) throws -> Int {
        switch s {
        case nil, .null?, .bool(false)?: return 0
        case .number(let x)? where x == 0 || x.isNaN: return 0
        case .string(let t)?: return t.isEmpty ? 0 : JS.lineCount(t)
        default: throw Throw()
        }
    }
    do {
        if case .null = v { return nil }                                      // `null.content` throws
        let p = v.object
        if n == "write" {
            guard let p, let content = p["content"] else { return nil }
            return DiffStat(add: try count(content), del: 0)
        }
        let edits: [ToolJSON?]
        if let list = p?["edits"]?.array { edits = list } else { edits = [nil] }
        var add = 0, del = 0
        for e in edits {
            let o: ToolJSONObject?
            if let e {
                // `e.old_string` of a list or a scalar is undefined; of null it throws.
                if case .null = e { return nil }
                o = e.object
            } else { o = p }
            let old = o?["old_string"], new = o?["new_string"]
            if old == nil && new == nil { return nil }
            add += try count(new)
            del += try count(old)
        }
        return DiffStat(add: add, del: del)
    } catch {
        return nil
    }
}
