import Foundation

/// The snippet of a Chat search hit: the daemon marks each hit with `\u{2}` before it and `\u{3}` after it.
public enum SearchSnippet {
    /// The text in parts, each a hit or not, in order; the marks are gone. An open mark with no close runs to the end.
    public static func parts(_ snippet: String) -> [(text: String, hit: Bool)] {
        var out: [(text: String, hit: Bool)] = []
        var run = ""
        var hit = false
        func flush() { if !run.isEmpty { out.append((run, hit)); run = "" } }
        for ch in snippet {
            switch ch {
            case "\u{2}": flush(); hit = true
            case "\u{3}": flush(); hit = false
            default: run.append(ch)
            }
        }
        flush()
        return out
    }
}
