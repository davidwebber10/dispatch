import Foundation

/// The words, the icon and the time of an Inbox row (screen 5).
public enum InboxPreview {
    /// The text of a secret row: never its note, never its value.
    public static let secretLine = "A secret. Open it to see it"

    /// The second line of a row: a secret's fixed text; else the note; else a line from the kind.
    public static func line(_ d: InboxDrop) -> String {
        if d.kind == .secret { return secretLine }
        if let note = d.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty { return note }
        switch d.kind {
        case .command: return count(d.commands?.count ?? 0, "command")
        case .link: return d.url.map(linkLine) ?? firstLine(d.text)
        case .images: return count(d.files.count, "image")
        case .files: return count(d.files.count, "file")
        case .steps where !(d.steps ?? []).isEmpty: return count(d.steps?.count ?? 0, "step")
        default: return firstLine(d.text)
        }
    }

    /// The kind tile's icon. A kind that this app does not know shows the tray.
    public static func icon(_ k: InboxKind) -> IconName {
        switch k {
        case .command: .terminal
        case .link: .link
        case .code, .doc: .fileText
        case .secret: .key
        case .steps: .listNumbers
        case .diff: .gitDiff
        case .table: .table
        case .text: .textAlignLeft
        case .images: .image
        case .files: .files
        case .card: .cards
        default: .tray
        }
    }

    /// Today "9:38"; in the last 6 days "Mon"; else "7 Dec". An ISO time that does not parse gives "".
    public static func time(_ iso: String, now: Date, calendar: Calendar) -> String {
        guard let date = parse(iso) else { return "" }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.dateFormat = days <= 0 ? "H:mm" : days < 7 ? "EEE" : "d MMM"
        return f.string(from: date)
    }

    /// An ISO 8601 time, with or without fractional seconds.
    public static func parse(_ iso: String) -> Date? {
        if let d = try? Date(iso, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) { return d }
        return try? Date(iso, strategy: Date.ISO8601FormatStyle())
    }

    /// The host and the path of a link, joined with " › ".
    static func linkLine(_ text: String) -> String {
        guard let u = URL(string: text), let host = u.host(percentEncoded: false), !host.isEmpty else { return text }
        let parts = u.path(percentEncoded: false).split(separator: "/").map(String.init)
        return ([host] + parts).joined(separator: " › ")
    }

    private static func count(_ n: Int, _ noun: String) -> String { "\(n) \(noun)\(n == 1 ? "" : "s")" }

    private static func firstLine(_ text: String?) -> String {
        (text ?? "").split(whereSeparator: \.isNewline).lazy.map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
    }
}
