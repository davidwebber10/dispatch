import Foundation

// A port of `stepKind` and `stepPhrase` of packages/web/src/components/tabs/chat/timeline/activityFold.tsx.

/// The kind of a call.
public enum StepKind: String, Sendable, CaseIterable { case read, edit, run, search, web, agent, mcp, other }

private let readNames: Set<String> = ["read", "read_file", "view", "view_file", "notebookread", "readfile"]
private let editNames: Set<String> = ["edit", "write", "multiedit", "notebookedit", "apply_patch", "applypatch", "patch", "str_replace",
                                      "search_replace", "create_file", "write_file", "edit_file", "filechange"]
private let runNames: Set<String> = ["bash", "exec", "exec_command", "command", "commandexecution", "terminal", "run", "execute",
                                     "run_command", "run_terminal_command"]
private let searchNames: Set<String> = ["grep", "glob", "ls", "toolsearch", "find", "list", "list_dir", "codebase_search", "grep_search", "file_search"]
private let webNames: Set<String> = ["webfetch", "fetch", "web_fetch", "browse"]
private let agentNames: Set<String> = ["task", "agent"]

/// The kind of a call. Names differ for each harness: Claude `Bash`/`Read`/`mcp__s__t`, Codex
/// `Shell`/`ApplyPatch`/`mcp:s/t`, Grok `run_terminal_command`, OpenCode lower-case titles (`bash`),
/// Antigravity `run_command`. The name lists are whole names (the web code's `^(...)$`), in any case.
public func stepKind(_ toolName: String) -> StepKind {
    let n = toolName.lowercased()
    if n.hasPrefix("mcp__") || n.hasPrefix("mcp:") { return .mcp }
    if readNames.contains(n) { return .read }
    if editNames.contains(n) { return .edit }
    if runNames.contains(n) || n.hasSuffix("shell") { return .run }
    if searchNames.contains(n) || n.contains("search") { return .search }
    if webNames.contains(n) { return .web }
    if agentNames.contains(n) { return .agent }
    return .other
}

/// The input as an object: an input that does not parse, or that is not an object, is an empty object.
func inputObject(_ input: String) -> ToolJSONObject { ToolJSON.object(input) ?? ToolJSONObject() }

/// The file of a call: `file_path` when it is a string, else `path` when it is a string. The web code
/// tests the file for truth, so an empty name is no file.
func fileOf(_ p: ToolJSONObject) -> String? {
    let f = p["file_path"]?.string ?? p["path"]?.string
    return f?.isEmpty == true ? nil : f
}

/// `typeof p.command === 'string' ? p.command : Array.isArray(p.command) ? p.command.join(' ') : ''`
/// (Chat's calls have no `toolDetail`).
func commandOf(_ p: ToolJSONObject) -> String {
    switch p["command"] {
    case .string(let s)?: s
    case .array(let a)?: a.map(jsJoinPart).joined(separator: " ")
    default: ""
    }
}

/// An element of `Array.prototype.join`: null is empty, a list joins with commas.
func jsJoinPart(_ v: ToolJSON) -> String {
    switch v {
    case .null: ""
    case .bool(let b): b ? "true" : "false"
    case .number(let n): JS.number(n)
    case .string(let s): s
    case .array(let a): a.map(jsJoinPart).joined(separator: ",")
    case .object: "[object Object]"
    }
}

/// `s.replace(/^cd \S+ && /, '')`.
func dropLeadingCd(_ s: String) -> String {
    let u = Array(s.unicodeScalars)
    guard u.count > 3, u[0] == "c", u[1] == "d", u[2] == " " else { return s }
    var k = 3
    while k < u.count, !JS.isSpace(u[k]) { k += 1 }
    guard k > 3, k + 4 <= u.count, u[k] == " ", u[k + 1] == "&", u[k + 2] == "&", u[k + 3] == " " else { return s }
    return String(String.UnicodeScalarView(u[(k + 4)...]))
}

/// One call in plain words. `live`: the call still runs ("Reading x"), else it is done ("Read x").
/// No phrase is cut: the row shows it in a Marquee.
public func stepPhrase(_ call: ToolCall, live: Bool) -> String {
    let k = stepKind(call.name)
    let p = inputObject(call.input)
    let file = fileOf(p)
    let name = call.name
    switch k {
    case .read:
        return file.map { "\(live ? "Reading" : "Read") \(JS.baseName($0))" } ?? (live ? "Reading a file" : "Read a file")
    case .edit:
        return file.map { "\(live ? "Editing" : "Edited") \(JS.baseName($0))" } ?? (live ? "Editing a file" : "Edited a file")
    case .run:
        if let d = p["description"]?.string, !JS.isBlank(d) { return JS.trim(d) }
        let head = JS.firstLine(dropLeadingCd(JS.trim(commandOf(p))))
        return !head.isEmpty ? "\(live ? "Running" : "Ran") \(head)" : (live ? "Running a command" : "Ran a command")
    case .search:
        let q = JS.firstLine(p["pattern"]?.string ?? p["query"]?.string ?? "")
        return !q.isEmpty ? "\(live ? "Searching" : "Searched") for \(q)" : (live ? "Searching" : "Searched")
    case .web:
        return live ? "Fetching a page" : "Fetched a page"
    case .agent:
        return live ? "Running a helper agent" : "Ran a helper agent"
    case .mcp:
        // Case-sensitive here, as in the web code: `MCP__a__b` is an MCP call but splits as `mcp:`.
        let parts: [String] = name.hasPrefix("mcp__")
            ? Array(name.components(separatedBy: "__").dropFirst())
            : String(String.UnicodeScalarView(name.unicodeScalars.dropFirst(4))).components(separatedBy: "/")
        let server = parts.first ?? ""
        let fn = parts.count > 1 ? parts[1] : ""
        return JS.trim("\(server): \(fn.replacingOccurrences(of: "_", with: " "))")
    case .other:
        return name
    }
}
