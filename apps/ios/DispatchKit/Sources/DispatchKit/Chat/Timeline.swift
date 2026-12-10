import Foundation

/// A run of tool calls with nothing between them: one fold row (activityFold.tsx). The app shows one
/// step row for each call (plan G6: no group row for a run of the same tool).
public struct Fold: Sendable, Equatable, Identifiable {
    /// "fold:<id of its first call>": the fold keeps it while the run grows.
    public var id: String
    public var calls: [ToolCall]
    /// The fold ends the rows (a live text or thinking can follow it). It counts as running while
    /// the turn runs, also between two calls.
    public var isTail: Bool
    /// The results whose call is not in the rows, inside the run (the web client keeps them in its machinery strip):
    /// they do not cut the fold and do not count in its figures; an open fold shows them between its steps (D11f).
    public var loose: [ToolResult]
    public init(id: String, calls: [ToolCall], isTail: Bool, loose: [ToolResult] = []) {
        self.id = id; self.calls = calls; self.isTail = isTail; self.loose = loose
    }
}

public enum TimelineNode: Sendable, Equatable, Identifiable {
    /// A day's label ("TODAY", "Sun 6 Dec"); `first` is the `i` of the first row under it (its id: two days can have one
    /// label, and a clock that went back gives one day two times).
    case day(String, first: Int)
    case item(ConvItem)
    case fold(Fold)
    case live(text: String, thinking: String)

    public var id: String {
        switch self {
        case .day(_, let first): "day:\(first)"
        case .item(let item): item.id
        case .fold(let f): f.id
        case .live: "live"
        }
    }
}

public enum Timeline {
    /// The nodes of the transcript, in order (renderTimeline.tsx):
    /// - a run of `.tool` items with nothing between them is one `.fold`; each other item closes the run
    ///   (text, images, cards, the recalled line and the Started card never fold); a lone result inside a run stays in
    ///   it (`Fold.loose`), and one with no run before it is a row of its own;
    /// - a reply whose text is blank draws nothing and does not close a run;
    /// - a `.day` node comes before the first item of each day ("TODAY", "YESTERDAY", else `EEE d MMM`);
    ///   an item with no time gets none;
    /// - a `.live` node is last when one of the live texts is not empty.
    public static func build(_ items: [ConvItem], liveText: String, liveThinking: String, calendar: Calendar, now: Date,
                             createdAt: (Int) -> Int64?) -> [TimelineNode] {
        var nodes: [TimelineNode] = []
        nodes.reserveCapacity(items.count + 4)
        var run: [ToolCall] = []
        var loose: [ToolResult] = []
        var lastDay: Date?
        let label = DayLabel(calendar: calendar, now: now)

        func dayNode(_ i: Int) {
            guard let ms = createdAt(i) else { return }
            let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
            let start = calendar.startOfDay(for: date)
            if start != lastDay { nodes.append(.day(label.text(for: date), first: i)); lastDay = start }
        }
        func flush() {
            guard let first = run.first else { return }
            nodes.append(.fold(Fold(id: "fold:\(first.id)", calls: run, isTail: false, loose: loose)))
            run = []
            loose = []
        }

        for item in items {
            switch item {
            case .tool(let call):
                if run.isEmpty { dayNode(call.i) }
                run.append(call)
            case .reply(_, let text, _) where JS.isBlank(text):
                continue
            case .loneResult(_, let result) where !run.isEmpty:
                loose.append(result)
            default:
                flush()
                dayNode(item.i)
                nodes.append(.item(item))
            }
        }
        flush()
        // The tail: the fold that ends the rows. The live text draws after the rows (EndlessColumn), so it
        // does not end the fold's tail (renderTimeline's flushGroup(true)).
        if case .fold(var f)? = nodes.last { f.isTail = true; nodes[nodes.count - 1] = .fold(f) }
        if !liveText.isEmpty || !liveThinking.isEmpty { nodes.append(.live(text: liveText, thinking: liveThinking)) }
        return nodes
    }
}

/// "TODAY", "YESTERDAY", or the date as `EEE d MMM` ("Sun 6 Dec").
struct DayLabel {
    let calendar: Calendar
    let now: Date
    let formatter: DateFormatter

    init(calendar: Calendar, now: Date) {
        self.calendar = calendar
        self.now = now
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE d MMM"
        formatter = f
    }

    func text(for date: Date) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "TODAY" }
        if let y = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: y) { return "YESTERDAY" }
        return formatter.string(from: date)
    }
}
