import Foundation

// A port of `foldStats`, `settledLine`, `fmtSecs` and the fold row's text of
// packages/web/src/components/tabs/chat/timeline/activityFold.tsx and toolLookViews.tsx (LookFold,
// FailedBadge, KindStack): only what the data holds.

public struct FoldStats: Sendable, Equatable {
    public var steps: Int
    /// The calls with no result yet.
    public var running: Int
    public var filesRead: Int
    public var filesEdited: Int
    /// The summed edit figure, only when each edit gives one (a partial sum would misstate the strip).
    public var diff: DiffStat?
    /// The failed steps. "no match" and "differs" are not errors.
    public var errors: Int
    /// The newest call that still runs, in live words ("Reading SearchSelect.tsx").
    public var live: String?
    public init(steps: Int, running: Int, filesRead: Int, filesEdited: Int, diff: DiffStat?, errors: Int, live: String?) {
        self.steps = steps; self.running = running; self.filesRead = filesRead; self.filesEdited = filesEdited
        self.diff = diff; self.errors = errors; self.live = live
    }
}

public func foldStats(_ calls: [ToolCall]) -> FoldStats {
    var read = Set<String>(), edited = Set<String>()
    var add = 0, del = 0, edits = 0, stated = 0, errors = 0, running = 0
    var live: ToolCall?
    for c in calls {
        let k = stepKind(c.name)
        let f = fileOf(inputObject(c.input))
        if k == .read, let f { read.insert(f) }
        if k == .edit {
            edits += 1
            if let f { edited.insert(f) }
            if let s = editDiffStat(toolName: c.name, input: c.input) { stated += 1; add += s.add; del += s.del }
        }
        if stepFailed(c) { errors += 1 }
        if c.result == nil { running += 1; live = c }
    }
    return FoldStats(steps: calls.count, running: running, filesRead: read.count, filesEdited: edited.count,
                     diff: edits > 0 && stated == edits ? DiffStat(add: add, del: del) : nil, errors: errors,
                     live: live.map { stepPhrase($0, live: true) })
}

/// The figures of each fold, kept by its id while its number of calls and of results (and their lengths) is the same (a result never
/// changes once it came; a new call or result makes them again). Review D4: each render counted each fold again.
public struct FoldStatsCache: Sendable {
    private struct Entry: Sendable { var calls: Int; var results: Int; var resultBytes: Int; var stats: FoldStats }
    private var entries: [String: Entry] = [:]
    public init() {}

    public var count: Int { entries.count }

    public mutating func stats(_ fold: Fold) -> FoldStats {
        // The stand-in "(no output recorded)" can give way to the real result: its length is in the key too.
        var results = 0, bytes = 0
        for c in fold.calls { if let r = c.result { results += 1; bytes &+= r.text.utf8.count &+ (r.isError ? 1 : 0) } }
        if let e = entries[fold.id], e.calls == fold.calls.count, e.results == results, e.resultBytes == bytes { return e.stats }
        let s = foldStats(fold.calls)
        entries[fold.id] = Entry(calls: fold.calls.count, results: results, resultBytes: bytes, stats: s)
        return s
    }

    /// Keeps only the folds with these ids.
    public mutating func keep(_ ids: Set<String>) {
        if entries.count > ids.count { entries = entries.filter { ids.contains($0.key) } }
    }
}

/// Whether the fold row shows as running: a call has no result, or it is the tail fold and the turn runs
/// (the pause between two calls, while the model picks the next step).
public func foldIsRunning(_ s: FoldStats, isTail: Bool, turnRunning: Bool) -> Bool { s.running > 0 || (isTail && turnRunning) }

/// The step that the fold row names: the newest call that runs, else the last call in done words.
public func foldLiveStep(_ calls: [ToolCall]) -> String {
    if let c = calls.last(where: { $0.result == nil }) { return stepPhrase(c, live: true) }
    return calls.last.map { stepPhrase($0, live: false) } ?? ""
}

/// "48s", "1m 04s".
public func fmtSecs(_ seconds: Int) -> String {
    seconds >= 60 ? "\(seconds / 60)m \(seconds % 60 < 10 ? "0" : "")\(seconds % 60)s" : "\(seconds)s"
}

private func stepCount(_ n: Int) -> String { "\(n) step\(n != 1 ? "s" : "")" }

/// "Worked 48s · 7 steps · 2 read · 2 edited": the time only from 1 second, "N read" and "N edited" only above 0.
public func settledLine(_ s: FoldStats, seconds: Int?) -> String {
    var parts = [stepCount(s.steps)]
    if s.filesRead > 0 { parts.append("\(s.filesRead) read") }
    if s.filesEdited > 0 { parts.append("\(s.filesEdited) edited") }
    if let seconds, seconds >= 1 { parts.insert("Worked \(fmtSecs(seconds))", at: 0) }
    return parts.joined(separator: " · ")
}

/// The meta line of a running fold: "34s · 6 steps"; with no time: "6 steps".
public func liveMeta(_ s: FoldStats, seconds: Int?) -> String {
    ([seconds.map(fmtSecs) ?? ""] + [stepCount(s.steps)]).filter { !$0.isEmpty }.joined(separator: " · ")
}

/// "1 failed" (amber; red only on the tail fold of a turn that failed); nil for 0.
public func failedBadge(_ s: FoldStats) -> String? { s.errors > 0 ? "\(s.errors) failed" : nil }

/// ("+16", "−4"), with U+2212 MINUS SIGN.
public func diffText(_ d: DiffStat) -> (add: String, del: String) { ("+\(d.add)", "\u{2212}\(d.del)") }

/// The label of the fold row for VoiceOver (the web row's aria-label): "Working: <live step>, <meta>"
/// while it runs, else the settled line.
public func foldAccessibilityLabel(_ s: FoldStats, seconds: Int?, liveStep: String, running: Bool) -> String {
    running ? "Working: \(liveStep), \(liveMeta(s, seconds: seconds))" : settledLine(s, seconds: seconds)
}

/// The kinds of work of a strip as up to 5 icons, one for each tool server or kind, in the order of first use.
public func kindStack(_ calls: [ToolCall]) -> [IconName] {
    var seen = Set<String>()
    var out: [IconName] = []
    for c in calls {
        let kind = stepKind(c.name)
        // describeCall's server and icon, without the rest of its work.
        let server = kind == .mcp ? mcpParts(c.name)?.server : nil
        let key = server ?? kind.rawValue
        if seen.insert(key).inserted { out.append(server.map(serverIcon) ?? kindIcon(kind)) }
        if out.count >= 5 { break }
    }
    return out
}
