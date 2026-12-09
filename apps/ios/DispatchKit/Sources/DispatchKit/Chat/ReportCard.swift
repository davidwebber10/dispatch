import Foundation

// The fold of a report card and the thread links of Chat: ports of `WorkCard` in
// packages/web/src/components/endless/EndlessMessageRow.tsx (FOLD_CHARS, FOLD_LINES, the preview line)
// and of the in-app thread route `/p/<project>/t/<thread>`.

/// When a report or notice card shows whole, and the line that a folded card shows.
public enum ReportFold {
    /// A report of at most this many characters and lines shows in full; a longer one folds.
    public static let chars = 240
    public static let lines = 3
    /// The most characters of the first line that the preview reads (it shows at most 2 lines).
    static let previewLimit = 400

    /// The web's rule on the row's whole text (`m.text`, with its `[<name>] report: ` head): at most 240 UTF-16 units
    /// (JavaScript's `length`) and at most 3 lines (`split('\n').length`).
    public static func isShort(_ text: String) -> Bool {
        let u = text.utf16
        guard u.count <= chars else { return false }
        var breaks = 0
        for c in u where c == 0x0A {
            breaks += 1
            if breaks + 1 > lines { return false }
        }
        return true
    }

    /// The first line of the body that is not blank, as plain text: no code marks, no bold marks, a link as its text,
    /// no heading, quote or bullet mark at its start. Empty when the body has no such line.
    public static func preview(_ body: String) -> String {
        guard let line = body.split(whereSeparator: { $0 == "\n" || $0 == "\r\n" })
            .first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return "" }
        var s = Substring(line.trimmingCharacters(in: .whitespacesAndNewlines).prefix(previewLimit))
        // The marks at the start of the line: "#", ">", "-", "*", "+" each with a space after it.
        while let c = s.first, "#>-*+".contains(c) {
            let marks = s.prefix { $0 == c }
            let rest = s.dropFirst(marks.count)
            guard c == "#" || c == ">" || marks.count == 1, let space = rest.first, space == " " || space == "\t" else { break }
            s = rest.drop { $0 == " " || $0 == "\t" }
        }
        var out = unlink(String(s))
        out = out.replacingOccurrences(of: "`", with: "")
        for mark in ["**", "__", "~~"] { out = out.replacingOccurrences(of: mark, with: "") }
        return out.trimmingCharacters(in: .whitespaces)
    }

    /// `[text](target)` and `![text](target)` as their text. A bracket with no target stays as it is.
    static func unlink(_ s: String) -> String {
        let c = Array(s)
        var out = ""
        var k = 0
        while k < c.count {
            let image = c[k] == "!" && k + 1 < c.count && c[k + 1] == "["
            let open = image ? k + 1 : k
            if c[open] == "[", let close = c[(open + 1)...].firstIndex(of: "]"), close + 1 < c.count, c[close + 1] == "(",
               let end = c[(close + 2)...].firstIndex(of: ")") {
                out += String(c[(open + 1)..<close])
                k = end + 1
                continue
            }
            out.append(c[k])
            k += 1
        }
        return out
    }
}

/// A link of Chat to a thread of the Mac: the exact target `/p/<project id>/t/<thread id>`, each id 8 to 64 characters
/// of `[A-Za-z0-9-]`. Nothing before or after it (no scheme, no host, no query, no fragment, no dot segment).
public struct ThreadLink: Sendable, Equatable {
    public var project: String
    public var thread: String

    public init(project: String, thread: String) { self.project = project; self.thread = thread }

    public init?(target: String) {
        let parts = target.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 5, parts[0].isEmpty, parts[1] == "p", parts[3] == "t", Self.isID(parts[2]), Self.isID(parts[4]) else { return nil }
        project = String(parts[2])
        thread = String(parts[4])
    }

    /// The link of a URL that has no scheme, no host and no base (a Markdown target kept as a relative URL).
    public init?(url: URL) {
        guard url.scheme == nil, url.host == nil, url.baseURL == nil else { return nil }
        self.init(target: url.relativeString)
    }

    /// The target as the text has it.
    public var target: String { "/p/\(project)/t/\(thread)" }

    static func isID(_ s: Substring) -> Bool {
        (8...64).contains(s.utf8.count) && s.utf8.allSatisfy { c in
            (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x2D
        }
    }
}

/// An id of the daemon that may go in the path of a route: 1 to 128 characters of `[A-Za-z0-9_.:-]`, and not "." or "..".
public enum DaemonID {
    public static func isSafe(_ s: String) -> Bool {
        guard (1...128).contains(s.utf8.count), s != ".", s != ".." else { return false }
        return s.utf8.allSatisfy { c in
            (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x5F || c == 0x2E || c == 0x3A || c == 0x2D
        }
    }
}
