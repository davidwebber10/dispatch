import Foundation

/// Characters that a person cannot see in a command, a step's command, a link or a file name (review G8): control
/// characters (Cc) other than tab and newline, format characters (Cf, which hold every direction control such as
/// U+202E and U+2066 and the zero-width ones), and the line and paragraph separators (U+2028, U+2029). Such a
/// character can make a command read as something other than what runs. The views show each one as a visible mark.
public enum InboxHidden {
    public static let warning = "This command has hidden characters. Read it before you run it."
    /// The visible mark of a newline in a command (U+21B5, a text arrow with no emoji form); the next line is indented.
    public static let lineBreakMark = "\u{21B5}"
    public static let lineBreakIndent = "  "

    public enum Piece: Equatable, Sendable {
        case text(String)
        /// A hidden character, written as `<U+202E>`.
        case mark(String)
        /// A newline: the view shows a visible line-break mark and indents the next line.
        case lineBreak
    }

    public static func isHidden(_ u: Unicode.Scalar) -> Bool {
        if u == "\t" || u == "\n" { return false }
        switch u.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator: return true
        default: return false
        }
    }

    public static func has(_ s: String) -> Bool { s.unicodeScalars.contains(where: isHidden) }

    /// True when any command, step command, link or file name of the item has a hidden character.
    public static func has(_ d: InboxDrop) -> Bool {
        (d.commands ?? []).contains(where: has)
            || (d.steps ?? []).contains { has($0.command ?? "") }
            || has(d.url ?? "")
            || (d.kind == .link && has(d.text ?? ""))
            || d.files.contains { has($0.name) }
    }

    public static func mark(_ u: Unicode.Scalar) -> String {
        let hex = String(u.value, radix: 16, uppercase: true)
        return "<U+\(String(repeating: "0", count: max(0, 4 - hex.count)))\(hex)>"
    }

    /// The text in pieces for the screen. Copy always uses the original text.
    public static func pieces(_ s: String) -> [Piece] {
        var out: [Piece] = []
        var run = String.UnicodeScalarView()
        func flush() { if !run.isEmpty { out.append(.text(String(run))); run = String.UnicodeScalarView() } }
        for u in s.unicodeScalars {
            if u == "\n" { flush(); out.append(.lineBreak) }
            else if isHidden(u) { flush(); out.append(.mark(mark(u))) }
            else { run.append(u) }
        }
        flush()
        return out
    }
}

extension InboxItem {
    /// The most commands, steps and files that a page shows; the rest is "+N more".
    public static let commandsMax = 50
    public static let stepsMax = 30
    public static let filesMax = 20

    public static func cut<T>(_ items: [T], max: Int) -> (shown: [T], more: Int) {
        (Array(items.prefix(max)), Swift.max(0, items.count - max))
    }

    public static func moreText(_ n: Int) -> String { "+\(n) more" }
}
