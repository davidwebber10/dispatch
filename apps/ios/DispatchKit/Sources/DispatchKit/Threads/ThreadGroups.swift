import Foundation

/// One group of the Threads sheet (screen 8).
public struct ThreadGroup: Sendable, Equatable {
    public var title: String
    public var threads: [PaneThread]
    public init(title: String, threads: [PaneThread]) { self.title = title; self.threads = threads }
}

/// The rules of the Threads sheet: which threads, in which groups, with which line.
public enum ThreadGroups {
    /// The threads that Chat started, and each thread with the bell on (G9), in the groups of the web client.
    /// A group with no thread is left out. The threads keep the order of the answer.
    public static func build(_ threads: [PaneThread], bells: Set<String>) -> [ThreadGroup] {
        let shown = threads.filter { $0.startedBy == "chat" || bells.contains($0.id) }
        let order: [(String, (PaneState) -> Bool)] = [
            ("Needs you", { $0 == .needs_you }),
            ("Running", { $0 == .working }),
            ("Queued", { $0 == .queued }),
            ("Finished", { $0 == .done || $0 == .idle || $0 == .error }),
        ]
        return order.compactMap { title, has in
            let ts = shown.filter { has($0.state) }
            return ts.isEmpty ? nil : ThreadGroup(title: title, threads: ts)
        }
    }

    /// The line under the title: the question; "<harness> · 2 min"; "Queued"; "Finished 9:12"; "Stopped with an error".
    public static func subline(_ t: PaneThread, now: Date) -> String {
        switch t.state {
        case .needs_you:
            let q = t.question?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return q.isEmpty ? "Needs you" : q
        case .working:
            guard let start = InboxPreview.parse(t.startedAt) else { return runsOn(t) }
            return "\(runsOn(t)) · \(age(now.timeIntervalSince(start)))"
        case .queued:
            return "Queued"
        case .error:
            return "Stopped with an error"
        default:
            guard let last = t.lastActivityAt, !last.isEmpty else { return "Finished" }
            let time = InboxPreview.time(last, now: now, calendar: .current)
            return time.isEmpty ? "Finished" : "Finished \(time)"
        }
    }

    /// The thread's page of the web client: `<address>/p/<sessionId>/t/<terminalId>` (packages/web/src/lib/routes.ts).
    public static func pageURL(address: DaemonAddress, sessionId: String, terminalId: String) -> URL {
        var c = URLComponents(url: address.url, resolvingAgainstBaseURL: false)!
        c.percentEncodedPath = "/p/\(segment(sessionId))/t/\(segment(terminalId))"
        c.query = nil
        c.fragment = nil
        return c.url!
    }

    /// What a thread runs on, for its row (screen 8): the model when the Mac names it ("Opus 5.5"; an alias such as
    /// "opus" gets a capital), else the harness.
    public static func runsOn(_ t: PaneThread) -> String {
        let model = t.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !model.isEmpty else { return harnessName(t.harness) }
        let label = ChatModelCatalog.label(for: model)
        return label == model ? String(model.prefix(1)).uppercased() + String(model.dropFirst()) : label
    }

    /// The name of a harness for a person: the thread types of the daemon (`THREAD_TYPES`, agent-types.ts) and the names of
    /// their CLIs. An id of a newer Mac shows as it is.
    public static func harnessName(_ id: String) -> String {
        switch id {
        case "claude-code", "claude": "Claude Code"
        case "codex": "Codex"
        case "grok": "Grok"
        case "opencode": "OpenCode"
        case "antigravity", "agy": "Antigravity"
        case "gemini": "Gemini"
        case "shell": "Shell"
        default: id
        }
    }

    /// "0 min", "14 min", "2 h 30 min".
    static func age(_ seconds: TimeInterval) -> String {
        let minutes = max(0, Int(seconds / 60))
        if minutes < 60 { return "\(minutes) min" }
        let rest = minutes % 60
        return rest == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(rest) min"
    }

    private static func segment(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.~"))) ?? s
    }
}
