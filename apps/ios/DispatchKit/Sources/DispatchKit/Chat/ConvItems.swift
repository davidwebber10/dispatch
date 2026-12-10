import Foundation

// Chat's rows as the items the transcript draws. A port of packages/web/src/components/endless/
// convItems.ts, spawn.ts and voiceBrief.ts, with the Chat cards of EndlessMessageRow.tsx
// (the recalled line, the report and notice card) and of endless/timeline.tsx (which tool rows
// are Chat's own cards). Pure: no store, no UI.

/// The result of a tool call: the text of its `echo` row.
public struct ToolResult: Sendable, Equatable {
    public var text: String
    public var isError: Bool
    /// The `i` of the echo row; nil for the stand-in "(no output recorded)". A search focus on the echo
    /// is a focus on its call (the web client's `foldOpen` looks at the call and its result).
    public var i: Int?
    public init(text: String, isError: Bool, i: Int? = nil) { self.text = text; self.isError = isError; self.i = i }
}

/// One tool call of Chat: a `tool` row, with its paired `echo` row as the result.
public struct ToolCall: Sendable, Equatable, Identifiable {
    /// "chat:t<i>".
    public var id: String
    public var i: Int
    public var name: String
    /// The JSON text of the input (the row text after the name). It may be cut or not be JSON.
    public var input: String
    /// nil while the call runs.
    public var result: ToolResult?
    public var project: String?
    public init(id: String, i: Int, name: String, input: String, result: ToolResult?, project: String?) {
        self.id = id; self.i = i; self.name = name; self.input = input; self.result = result; self.project = project
    }
}

public struct UserItem: Sendable, Equatable {
    public var i: Int
    /// For a voice work request, the brief (see `ConvItems.parseVoiceRequest`); else the whole text.
    public var text: String
    public var projectName: String?
    /// The row came from voice (`ref == "voice"`).
    public var voice: Bool
    /// The media names that are images, then the others. Show a name with `ConvItems.displayName(media:)`.
    public var images: [String]
    public var files: [String]
    public var clientId: String?
    public init(i: Int, text: String, projectName: String?, voice: Bool, images: [String], files: [String], clientId: String?) {
        self.i = i; self.text = text; self.projectName = projectName; self.voice = voice; self.images = images; self.files = files; self.clientId = clientId
    }
}

/// A `spawn_agent` call: the Started card (spawn.ts `parseSpawn`).
public struct StartedItem: Sendable, Equatable {
    public enum State: Sendable { case starting, started, failed }
    public var i: Int
    public var state: State
    public var agentId: String?
    /// The thread's label once started, else the name of the spawn.
    public var label: String
    public var projectId: String?
    public var projectName: String?
    public var task: String?
    /// The first line of the result of a spawn that failed ("Could not start <label> <error>").
    public var error: String?
    public init(i: Int, state: State, agentId: String?, label: String, projectId: String?, projectName: String?, task: String?, error: String? = nil) {
        self.i = i; self.state = state; self.agentId = agentId; self.label = label; self.projectId = projectId
        self.projectName = projectName; self.task = task; self.error = error
    }
}

/// A thread report or notice (`work` row).
public struct WorkItem: Sendable, Equatable {
    public var i: Int
    /// The thread name of `[<name>] report: ` or `[<name>] notice: `, else "Thread report (continued)".
    public var title: String
    public var body: String
    /// The thread of the report (the row's `ref`).
    public var terminalId: String?
    public var notice: Bool
    /// The row's whole text is short (`ReportFold.isShort`): the card shows whole, with no fold.
    public var short: Bool
    /// A long card that the owner opened. `rowNodes` sets it from `OpenState`; the parse leaves it false.
    public var open = false
    /// `short`: nil measures the text that the head and the body make again (for a test).
    public init(i: Int, title: String, body: String, terminalId: String?, notice: Bool, short: Bool? = nil) {
        self.i = i; self.title = title; self.body = body; self.terminalId = terminalId; self.notice = notice
        self.short = short ?? ReportFold.isShort(title == WorkItem.continued && !notice ? body : "[\(title)] \(notice ? "notice" : "report"): \(body)")
    }

    /// The title of a report row with no head.
    public static let continued = "Thread report (continued)"
}

public enum ConvItem: Sendable, Equatable, Identifiable {
    case user(UserItem)
    case reply(i: Int, text: String, media: [String])
    case tool(ToolCall)
    /// A `mcp__memory__zoom` call: one quiet line, "recalled 4+2" (EndlessMessageRow.tsx RecallLine).
    case recalled(i: Int, text: String)
    case started(StartedItem)
    case work(WorkItem)
    case note(i: Int, text: String)
    /// A result whose call is not loaded.
    case loneResult(i: Int, ToolResult)

    /// The `i` of the row the item was built from.
    public var i: Int {
        switch self {
        case .user(let u): u.i
        case .reply(let i, _, _): i
        case .tool(let c): c.i
        case .recalled(let i, _): i
        case .started(let s): s.i
        case .work(let w): w.i
        case .note(let i, _): i
        case .loneResult(let i, _): i
        }
    }
    /// "e<i>".
    public var id: String { "e\(i)" }
}

/// The split of each tool row (`ConvItems.build(_:cache:)`), by the row's `i`. A row whose text changed length is
/// split again; the entries of rows that are gone are dropped when the cache holds many more rows than the last build.
public struct ConvItemCache: Sendable {
    private struct Entry: Sendable { var length: Int; var name: String; var input: String }
    private var tools: [Int: Entry] = [:]
    private var used: Set<Int> = []
    public init() {}

    public var count: Int { tools.count }

    mutating func split(_ row: ChatRow) -> (name: String, input: String) {
        let length = row.text.utf8.count
        used.insert(row.i)
        if let e = tools[row.i], e.length == length { return (e.name, e.input) }
        let (name, input) = ConvItems.splitTool(row.text)
        tools[row.i] = Entry(length: length, name: name, input: input)
        return (name, input)
    }

    /// Ends a build: drops the entries of rows that the build did not see, when they are many.
    mutating func endBuild() {
        if tools.count > used.count * 2 + 64 { tools = tools.filter { used.contains($0.key) } }
        used.removeAll(keepingCapacity: true)
    }
}

/// A voice work request, split (voiceBrief.ts).
public struct VoiceRequest: Sendable, Equatable {
    public var brief: String
    public var talk: [String]
    public init(brief: String, talk: [String]) { self.brief = brief; self.talk = talk }
}
/// One line of the talk: `who` is "Owner" or "Voice", nil for a line with no speaker.
public struct TalkLine: Sendable, Equatable {
    public var who: String?
    public var words: String
    public init(who: String?, words: String) { self.who = who; self.words = words }
}

public enum ConvItems {
    /// A tool row's text is `<name> <input>`.
    public static func splitTool(_ text: String) -> (name: String, input: String) {
        // The first space, found in the UTF-8 bytes (a space is one byte and never part of another character).
        let u = text.utf8
        guard let sp = u.firstIndex(of: 0x20) else { return (text, "") }
        return (String(text[..<sp]), String(text[u.index(after: sp)...]))
    }

    /// Each tool row's echo row, by the tool row's `i`. A call with a `ref` pairs with the first later
    /// echo with the same `ref`, wherever it is. Rows with no `ref`: a run of N calls with no gap in `i`
    /// pairs with the run of up to N echoes right after it, in order. A call with a `ref` never pairs by position.
    public static func pairEchoes(_ rows: [ChatRow]) -> [Int: ChatRow] {
        var echoOf: [Int: ChatRow] = [:]
        var open: [String: [ChatRow]] = [:]
        var head: [String: Int] = [:]
        for m in rows {
            guard let ref = m.ref else { continue }
            if isKind(m, .tool) { open[ref, default: []].append(m) }
            else if isKind(m, .echo) {
                let k = head[ref, default: 0]
                if let waiting = open[ref], k < waiting.count { echoOf[waiting[k].i] = m; head[ref] = k + 1 }
            }
        }
        var k = 0
        while k < rows.count {
            let m = rows[k]
            if !isKind(m, .tool) || m.ref != nil { k += 1; continue }
            var tools: [ChatRow] = []
            while k < rows.count, isKind(rows[k], .tool), rows[k].ref == nil, tools.isEmpty || rows[k].i == tools[tools.count - 1].i + 1 {
                tools.append(rows[k]); k += 1
            }
            var echoes: [ChatRow] = []
            while k < rows.count, echoes.count < tools.count, isKind(rows[k], .echo), rows[k].ref == nil,
                  rows[k].i == (echoes.last ?? tools[tools.count - 1]).i + 1 {
                echoes.append(rows[k]); k += 1
            }
            for (n, echo) in echoes.enumerated() { echoOf[tools[n].i] = echo }
        }
        return echoOf
    }

    /// The `i` of the row that shows row `i` (a paired echo shows in its call's row). nil when not loaded.
    public static func rowKey(of i: Int, in rows: [ChatRow]) -> Int? {
        guard rows.contains(where: { $0.i == i }) else { return nil }
        for (tool, echo) in pairEchoes(rows) where echo.i == i { return tool }
        return i
    }

    /// Chat's rows as items, in order. A paired echo is in its call. A row of a kind this version does
    /// not know draws nothing.
    public static func build(_ rows: [ChatRow]) -> [ConvItem] {
        var cache = ConvItemCache()
        return build(rows, cache: &cache)
    }

    /// The same, with the split of each tool row kept in `cache` between calls (a render of 2,000 rows split each
    /// tool row again: review D4). A row's entry holds while its `i` and its text's length are the same.
    public static func build(_ rows: [ChatRow], cache: inout ConvItemCache) -> [ConvItem] {
        let echoOf = pairEchoes(rows)
        var callOf: [Int: Int] = [:]   // echo i -> its call's i
        for (tool, echo) in echoOf { callOf[echo.i] = tool }
        // The last reply or user row: a call before it is over, whether or not its result was logged.
        let lastTurn = rows.lastIndex { isKind($0, .user) || isKind($0, .unii) } ?? -1
        var out: [ConvItem] = []
        out.reserveCapacity(rows.count)
        // A row that came two times (the same `i`) is drawn one time: the ids of the transcript come from `i`.
        var seen = Set<Int>()
        seen.reserveCapacity(rows.count)
        for (k, m) in rows.enumerated() {
            guard seen.insert(m.i).inserted else { continue }
            switch m.kind {
            case .user:
                let isVoice = m.ref == "voice"
                let text = (isVoice ? parseVoiceRequest(m.text)?.brief : nil) ?? m.text
                out.append(.user(UserItem(i: m.i, text: text, projectName: m.projectName, voice: isVoice,
                                          images: m.media.filter { isImage(media: $0) }, files: m.media.filter { !isImage(media: $0) }, clientId: m.clientId)))
            case .unii:
                out.append(.reply(i: m.i, text: m.text, media: m.media))
            case .work:
                out.append(.work(workItem(m)))
            case .note:
                out.append(.note(i: m.i, text: m.text))
            case .tool:
                if hasToolPrefix(m.text, "mcp__memory__zoom") {
                    out.append(.recalled(i: m.i, text: "recalled \(recallLabel(m.text))".trimmingCharacters(in: .whitespaces)))
                } else if hasToolPrefix(m.text, "mcp__memory__spawn_agent") {
                    out.append(.started(parseSpawn(m, echo: echoOf[m.i])))
                } else {
                    let (name, input) = cache.split(m)
                    var result = echoOf[m.i].map { ToolResult(text: $0.text, isError: $0.isError ?? false, i: $0.i) }
                    // A call whose result was never logged and that the conversation moved past is over (2026-11-05).
                    if result == nil, k < lastTurn { result = ToolResult(text: "(no output recorded)", isError: false) }
                    out.append(.tool(ToolCall(id: "chat:t\(m.i)", i: m.i, name: name, input: input, result: result, project: m.project)))
                }
            case .echo:
                if callOf[m.i] == nil { out.append(.loneResult(i: m.i, ToolResult(text: m.text, isError: m.isError ?? false, i: m.i))) }
            default:
                continue
            }
        }
        cache.endBuild()
        return out
    }

    /// A saved media name is `<time>-<k>-<8 hex>-<the name>`: the name.
    public static func displayName(media: String) -> String {
        let u = Array(media.unicodeScalars)
        var k = 0
        func digits() -> Bool {
            let s = k
            while k < u.count, JS.isDigit(u[k]) { k += 1 }
            return k > s
        }
        func dash() -> Bool { if k < u.count, u[k] == "-" { k += 1; return true } else { return false } }
        guard digits(), dash(), digits(), dash(), k + 8 <= u.count,
              u[k..<k + 8].allSatisfy({ JS.isDigit($0) || (0x61...0x66).contains($0.value) }) else { return media }
        k += 8
        guard dash() else { return media }
        return String(String.UnicodeScalarView(u[k...]))
    }

    /// `\.(png|jpe?g|gif|webp)$`, any case.
    public static func isImage(media: String) -> Bool {
        let l = media.lowercased()
        return [".png", ".jpg", ".jpeg", ".gif", ".webp"].contains { l.hasSuffix($0) }
    }

    // MARK: voiceBrief.ts

    private static let briefMark = "Brief (written by the voice assistant):"
    private static let talkMark = "What was said ("

    /// The parts of a voice work request; nil when the text lacks a marker or has no brief (show the whole text).
    /// The talk starts at the LAST marker line, so a brief that holds a marker line keeps it.
    public static func parseVoiceRequest(_ text: String) -> VoiceRequest? {
        let lines = JS.split(text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n"), "\n")
        guard let briefAt = lines.firstIndex(where: { JS.trim($0) == briefMark }) else { return nil }
        var talkAt = -1
        var k = lines.count - 1
        while k > briefAt + 1 {
            if lines[k].hasPrefix(talkMark) && JS.trim(lines[k - 1]).isEmpty { talkAt = k; break }
            k -= 1
        }
        guard talkAt >= 0 else { return nil }
        let brief = JS.trim(lines[(briefAt + 1)..<talkAt].joined(separator: "\n"))
        guard !brief.isEmpty else { return nil }
        return VoiceRequest(brief: brief, talk: lines[(talkAt + 1)...].map { JS.trim($0) }.filter { !$0.isEmpty })
    }

    /// `^(Owner|Voice):\s*(.*)$`.
    public static func talkLine(_ line: String) -> TalkLine {
        for who in ["Owner", "Voice"] where line.hasPrefix(who + ":") {
            let rest = line.unicodeScalars.dropFirst(who.unicodeScalars.count + 1)
            let words = rest.drop { JS.isSpace($0) }
            // `.` stops at a line end: a line with one is not a talk line.
            if words.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\u{2028}" || $0 == "\u{2029}" }) { break }
            return TalkLine(who: who, words: String(String.UnicodeScalarView(words)))
        }
        return TalkLine(who: nil, words: line)
    }

    // MARK: Chat's cards

    static func isKind(_ m: ChatRow, _ kind: RowKind) -> Bool {
        switch (m.kind, kind) {
        case (.tool, .tool), (.echo, .echo), (.user, .user), (.unii, .unii), (.work, .work), (.note, .note): true
        default: false
        }
    }

    /// `^<name>\s` (ZOOM_TOOL, SPAWN_TOOL).
    static func hasToolPrefix(_ text: String, _ name: String) -> Bool {
        guard text.hasPrefix(name) else { return false }
        let u = text.unicodeScalars
        let at = u.index(u.startIndex, offsetBy: name.unicodeScalars.count)
        return at < u.endIndex && JS.isSpace(u[at])
    }
    /// The text after `^<name>\s`.
    private static func afterToolPrefix(_ text: String, _ name: String) -> String {
        String(String.UnicodeScalarView(text.unicodeScalars.dropFirst(name.unicodeScalars.count + 1)))
    }

    /// "4+2" for `{"id":4,"n":2}`, else "".
    private static func recallLabel(_ text: String) -> String {
        guard let o = ToolJSON.object(afterToolPrefix(text, "mcp__memory__zoom")), let id = o["id"]?.number, let n = o["n"]?.number else { return "" }
        return "\(JS.number(id))+\(JS.number(n))"
    }

    /// spawn.ts `parseSpawn`.
    private static func parseSpawn(_ tool: ChatRow, echo: ChatRow?) -> StartedItem {
        let input = ToolJSON.object(afterToolPrefix(tool.text, "mcp__memory__spawn_agent")) ?? ToolJSONObject()
        let trimmedName = input["name"]?.string.map { JS.trim($0) } ?? ""
        let name = !trimmedName.isEmpty ? trimmedName : "\(input["agentType"]?.string ?? "thread") agent"
        let projectName = input["project"]?.string
        let task = input["task"]?.string ?? ""
        guard let echo else {
            return StartedItem(i: tool.i, state: .starting, agentId: nil, label: name, projectId: nil, projectName: projectName, task: task)
        }
        if let r = ToolJSON.parse(echo.text)?.object, let agentId = r["agentId"]?.string, !agentId.isEmpty {
            return StartedItem(i: tool.i, state: .started, agentId: agentId, label: r["label"]?.string ?? name, projectId: r["projectId"]?.string,
                               projectName: r["project"]?.string ?? projectName, task: task)
        }
        return StartedItem(i: tool.i, state: .failed, agentId: nil, label: name, projectId: nil, projectName: projectName, task: task, error: JS.firstLine(echo.text))
    }

    /// `^\[(.+?)\] (report|notice): ?` (the head of a report card; EndlessMessageRow.tsx has `report`, the
    /// 4.22.0 notice row has `notice`). `.` does not cross a line end.
    private static func workItem(_ m: ChatRow) -> WorkItem {
        let u = Array(m.text.unicodeScalars)
        if u.first == "[" {
            var p = 2
            let report = Array("] report:".unicodeScalars), notice = Array("] notice:".unicodeScalars)
            while p < u.count {
                let c = u[p - 1]
                if c == "\n" || c == "\r" || c == "\u{2028}" || c == "\u{2029}" { break }
                let isReport = p + report.count <= u.count && Array(u[p..<p + report.count]) == report
                let isNotice = !isReport && p + notice.count <= u.count && Array(u[p..<p + notice.count]) == notice
                if isReport || isNotice {
                    var b = p + report.count
                    if b < u.count, u[b] == " " { b += 1 }
                    return WorkItem(i: m.i, title: String(String.UnicodeScalarView(u[1..<p])), body: String(String.UnicodeScalarView(u[b...])),
                                    terminalId: m.ref, notice: isNotice, short: ReportFold.isShort(m.text))
                }
                p += 1
            }
        }
        return WorkItem(i: m.i, title: WorkItem.continued, body: m.text, terminalId: m.ref, notice: false, short: ReportFold.isShort(m.text))
    }
}
