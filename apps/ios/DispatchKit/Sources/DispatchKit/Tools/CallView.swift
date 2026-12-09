import Foundation

// A port of `describeCall`, `KIND_ICON`, `SERVER_ICONS` and `serverIcon` of
// packages/web/src/components/tabs/chat/timeline/toolLookViews.tsx, and `callState` of toolLook.ts.

public enum CallState: Sendable { case running, ok, error }
public enum ChipTone: Sendable { case muted, ok, err, add, del, warn }

public struct Chip: Sendable, Equatable {
    public var text: String
    public var tone: ChipTone
    public init(text: String, tone: ChipTone) { self.text = text; self.tone = tone }
}

/// One call, described: what a step row draws.
public struct CallView: Sendable, Equatable {
    public var kind: StepKind
    /// The icon of the kind, or of the tool server of an MCP call. A row that runs shows a spinner in its place.
    public var icon: IconName
    /// The tool server of an MCP call, in words ("Google Analytics"). The row shows "<server> · <title>".
    public var server: String?
    public var title: String
    /// The arguments in words, or the command itself (`summaryIsMono`).
    public var summary: String?
    public var summaryIsMono: Bool
    /// The parts of `summary` when it is argument words: the web row draws each key quieter than its value.
    public var summaryPairs: [ArgPair]
    public var chips: [Chip]
    public var state: CallState
    /// The line that says what went wrong; it replaces the summary on the row.
    public var error: String?
    /// The file that the call names (for "View file").
    public var file: String?
    public init(kind: StepKind, icon: IconName, server: String?, title: String, summary: String?, summaryIsMono: Bool, summaryPairs: [ArgPair] = [],
                chips: [Chip], state: CallState, error: String?, file: String?) {
        self.kind = kind; self.icon = icon; self.server = server; self.title = title; self.summary = summary; self.summaryIsMono = summaryIsMono
        self.summaryPairs = summaryPairs; self.chips = chips; self.state = state; self.error = error; self.file = file
    }
}

/// `KIND_ICON`.
public func kindIcon(_ kind: StepKind) -> IconName {
    switch kind {
    case .read: .fileText
    case .edit: .pencilSimple
    case .run: .terminalWindow
    case .search: .magnifyingGlass
    case .web: .globe
    case .agent: .robot
    case .mcp: .plugsConnected
    case .other: .wrench
    }
}

/// `SERVER_ICONS`: the first pattern that the server name holds, in any case.
private let serverIcons: [([String], IconName)] = [
    (["analytics", "metrics", "supermetrics", "debugbear"], .chartLine),
    (["gmail", "mail"], .envelopeSimple),
    (["calendar"], .calendarBlank),
    (["drive", "docs"], .googleDriveLogo),
    (["github"], .githubLogo),
    (["databricks", "fivetran", "airbyte", "sql", "warehouse", "acumatica"], .database),
    (["shopify", "replo", "store"], .shoppingBag),
    (["playwright", "browser", "chrome"], .browser),
    (["tag manager", "tagmanager", "gtm"], .tagSimple),
    (["chat", "slack"], .chatsCircle),
    (["jira", "atlassian", "linear"], .listChecks),
    (["dispatch", "ledger"], .chartBar),
]

/// The icon of a tool server (its name in words); `plugsConnected` for a server the table does not know.
public func serverIcon(_ server: String) -> IconName {
    let s = server.lowercased()
    return serverIcons.first { words, _ in words.contains { s.contains($0) } }?.1 ?? .plugsConnected
}

/// `callState`: no result yet is running; a failed step is an error ("no match" and "differs" are not).
public func callState(_ call: ToolCall) -> CallState {
    call.result == nil ? .running : stepFailed(call) ? .error : .ok
}

/// `dir` of toolLookViews.tsx: the last 3 folders of a path.
private func dirOf(_ p: String) -> String {
    var s = JS.split(p, "/").filter { !$0.isEmpty }
    if !s.isEmpty { s.removeLast() }
    return s.suffix(3).joined(separator: "/")
}

/// `new URL(url)`: its `host` and `pathname + search`, or nil where the web code's `new URL` throws.
private func webURL(_ text: String) -> (host: String, path: String)? {
    guard let c = URLComponents(string: text), let scheme = c.scheme?.lowercased(), !scheme.isEmpty else { return nil }
    let defaults: [String: Int] = ["http": 80, "https": 443, "ws": 80, "wss": 443, "ftp": 21]
    let special = defaults[scheme] != nil || scheme == "file"
    // A host that is not ASCII shows as punycode, as `new URL(url).host` does (review D11h).
    let encoded = c.percentEncodedHost ?? ""
    let host = Punycode.host(encoded.contains("%") ? c.host ?? encoded : encoded)
    if special && scheme != "file" && host.isEmpty { return nil }
    let port = c.port.flatMap { $0 == defaults[scheme] ? nil : ":\($0)" } ?? ""
    var path = c.percentEncodedPath
    if special && path.isEmpty { path = "/" }
    let search = (c.percentEncodedQuery ?? "").isEmpty ? "" : "?" + c.percentEncodedQuery!
    return (host + port, path + search)
}

/// One call, described: its kind, icon, title, summary, chips, state and error line.
public func describeCall(_ call: ToolCall) -> CallView {
    let kind = stepKind(call.name)
    let p = inputObject(call.input)
    let state = callState(call)
    let live = state == .running
    let file = fileOf(p)
    var icon = kindIcon(kind)
    var server: String?
    var title = stepPhrase(call, live: live)
    var summary: String?
    var mono = false
    var pairs: [ArgPair] = []

    func argSummary() {
        let a = argPairs(call.input)
        if !a.isEmpty { pairs = a; summary = a.map { "\($0.key) \($0.value)" }.joined(separator: " · ") }
    }

    if kind == .mcp {
        if let m = mcpParts(call.name) { server = m.server; title = m.action; icon = serverIcon(m.server) }
        argSummary()
    } else if kind == .run {
        let cmd = commandOf(p)
        let desc = p["description"]?.string.map { JS.trim($0) } ?? ""
        title = !desc.isEmpty ? desc : (live ? "Running a command" : "Ran a command")
        var c = cmd
        for sh in ["bash -lc ", "zsh -lc ", "sh -lc "] where c.hasPrefix(sh) { c = String(c.dropFirst(sh.count)); break }
        let clean = JS.trim(dropLeadingCd(c))
        if !clean.isEmpty { summary = clean; mono = true }
    } else if (kind == .read || kind == .edit), let file {
        if kind == .edit && call.name.lowercased() == "write" { title = "\(live ? "Writing" : "Wrote") \(JS.baseName(file))" }
        let d = dirOf(file)
        if !d.isEmpty { summary = d; mono = true }
    } else if kind == .search {
        let where_ = ["path", "glob", "type"].compactMap { p[$0]?.string }.filter { !$0.isEmpty }.joined(separator: " · ")
        if !where_.isEmpty { summary = where_; mono = true }
    } else if kind == .web {
        if let u = webURL(p["url"]?.string ?? "") { title = "\(live ? "Fetching" : "Fetched") \(u.host)"; summary = u.path; mono = true }
    } else if kind == .agent {
        if let d = p["description"]?.string, !d.isEmpty { title = d }
        if let t = p["subagent_type"]?.string { summary = t }
    } else {
        if call.name == "TodoWrite" { title = "Updated the to-do list" } else { argSummary() }
    }

    var chips: [Chip] = []
    let quiet = state == .ok ? quietExit(call) : nil
    if state == .error {
        // One label: the exit code when the result states one, else "Failed".
        let code = exitCode(call.result?.text ?? "")
        chips.append(Chip(text: code.map { $0 != 0 ? "exit \($0)" : "Failed" } ?? "Failed", tone: .warn))
    } else if let quiet {
        chips.append(Chip(text: quiet.rawValue, tone: .muted))
    } else if state == .ok {
        if let d = editDiffStat(toolName: call.name, input: call.input) {
            chips.append(Chip(text: "+\(d.add)", tone: .add))
            if d.del != 0 { chips.append(Chip(text: "\u{2212}\(d.del)", tone: .del)) }
        } else if let size = resultSize(kind, call.result?.text ?? "") {
            chips.append(Chip(text: size, tone: .muted))
        }
    }
    return CallView(kind: kind, icon: icon, server: server, title: title, summary: summary, summaryIsMono: mono, summaryPairs: pairs,
                    chips: chips, state: state, error: state == .error ? errorLine(call.result?.text ?? "") : nil, file: file)
}
