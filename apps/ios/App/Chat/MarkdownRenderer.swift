import UIKit
import Markdown
import DispatchKit

/// The schemes that a link of a reply or an Inbox doc opens: http, https and mailto (any case). A relative target, a
/// target with no scheme and each other scheme (`javascript:`, `file:`, `tel:`, `shortcuts:`, an app's own) is no link.
enum LinkPolicy {
    static let schemes: Set<String> = ["http", "https", "mailto"]

    static func allows(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), schemes.contains(scheme) else { return false }
        return scheme == "mailto" ? !url.absoluteString.dropFirst("mailto:".count).isEmpty : !(url.host ?? "").isEmpty
    }

    /// The URL of a Markdown link's target, when it may open.
    static func url(_ destination: String?) -> URL? {
        guard let d = destination?.trimmingCharacters(in: .whitespaces), let url = URL(string: d), allows(url) else { return nil }
        return url
    }

    /// The one way a link of the text opens: its scheme is checked again.
    @MainActor static func open(_ url: URL) {
        guard allows(url) else { return }
        UIApplication.shared.open(url)
    }

    /// The URL of a Markdown target that is a thread of the Mac (`ThreadLink`: exactly `/p/<project>/t/<thread>`), kept
    /// as a URL with no scheme and no host. It is never a web link: `allows` refuses it, and only the transcript's own
    /// action opens it (`TranscriptTextView.linkAction`).
    static func threadURL(_ destination: String?) -> URL? {
        guard let d = destination, let link = ThreadLink(target: d), let url = URL(string: link.target), ThreadLink(url: url) == link else { return nil }
        return url
    }
}

/// One block of a reply. Paragraphs, lists, headings and quotes that follow each other are one `.text`
/// (one text view, so a selection can cross them); code, a table and a rule are their own views.
enum MarkdownBlock: Equatable {
    case text(NSAttributedString)
    case code(language: String?, text: String)
    case table(headers: [String], rows: [[String]])
    case rule
}

/// Markdown to blocks, with swift-markdown. Never throws: a text that is cut at any place (the live
/// bubble) still gives blocks. Safe on any thread (the transcript measures off the main thread).
enum MarkdownRenderer {
    /// `threadLinks`: a link to a thread (`ThreadLink`) is a link that opens the thread in the app (Chat's replies and the
    /// bodies of reports). Off: it is text with its target after it, as each other relative target.
    static func blocks(_ markdown: String, threadLinks: Bool = false) -> [MarkdownBlock] {
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        // The parser uses the stack for each level of nesting (75 quote levels end a 512 KB stack): a text that
        // nests deeper than `maxDepth` shows as one plain block.
        if nestingDepth(markdown) > maxDepth { return [.text(NSAttributedString(string: markdown, attributes: Style.base().attributes))] }
        var builder = Builder(threadLinks: threadLinks)
        for child in Document(parsing: markdown).children { builder.block(child, depth: 0) }
        builder.flush()
        if builder.out.isEmpty { return [.text(NSAttributedString(string: markdown, attributes: Style.base().attributes))] }
        return builder.out
    }

    /// The most levels of quotes and lists that are parsed.
    static let maxDepth = 32

    /// The most container levels at the start of a line, outside code fences: each `>`, each list marker
    /// (`-`, `*`, `+`, `1.`, `1)` before a space) and each 2 spaces of indent (a tab is 4) is one level.
    static func nestingDepth(_ markdown: String) -> Int {
        var deepest = 0
        var inFence = false
        for line in markdown.utf8.split(separator: 0x0A, omittingEmptySubsequences: false) {
            var k = line.startIndex
            var depth = 0, spaces = 0
            // The fence marks (``` or ~~~) after the indent open or close a code block, whose lines are not counted.
            var p = k
            while p < line.endIndex, line[p] == 0x20 || line[p] == 0x09 { p = line.index(after: p) }
            let rest = line[p...]
            if rest.starts(with: [0x60, 0x60, 0x60]) || rest.starts(with: [0x7E, 0x7E, 0x7E]) { inFence.toggle(); continue }
            if inFence { continue }
            scan: while k < line.endIndex {
                let c = line[k]
                switch c {
                case 0x20: spaces += 1; k = line.index(after: k)
                case 0x09: spaces += 4; k = line.index(after: k)
                case 0x3E:                                                   // >
                    depth += 1 + spaces / 2; spaces = 0; k = line.index(after: k)
                case 0x2D, 0x2A, 0x2B:                                       // - * +
                    let n = line.index(after: k)
                    guard n == line.endIndex || line[n] == 0x20 || line[n] == 0x09 else { break scan }
                    depth += 1 + spaces / 2; spaces = 0; k = n
                case 0x30...0x39:                                            // 1. 1)
                    var n = k
                    while n < line.endIndex, (0x30...0x39).contains(line[n]) { n = line.index(after: n) }
                    guard n < line.endIndex, line[n] == 0x2E || line[n] == 0x29 else { break scan }
                    n = line.index(after: n)
                    guard n == line.endIndex || line[n] == 0x20 || line[n] == 0x09 else { break scan }
                    depth += 1 + spaces / 2; spaces = 0; k = n
                default: break scan
                }
                if depth > maxDepth { return depth }
            }
            depth += spaces / 2
            deepest = max(deepest, depth)
            if deepest > maxDepth { return deepest }
        }
        return deepest
    }

    /// The text of a code block, with colour for keywords and strings in the languages that the plan names.
    static func highlight(_ code: String, language: String?) -> NSAttributedString {
        let font = Theme.Font.code()
        let para = NSMutableParagraphStyle()
        let line = Theme.Text.code.lineHeight(for: font) ?? font.lineHeight
        para.minimumLineHeight = line; para.maximumLineHeight = line
        let s = NSMutableAttributedString(string: code, attributes: [
            .font: font, .foregroundColor: Theme.Color.text, .paragraphStyle: para,
            .baselineOffset: (line - font.lineHeight) / 4,
        ])
        guard code.utf16.count <= highlightLimit, let lang = language?.lowercased(), let words = keywordSets[lang] else { return s }
        let u = Array(code.utf16)
        let spans = highlightSpans(u, shell: lang == "bash" || lang == "sh", words: words)
        s.beginEditing()
        for span in spans {
            let color: UIColor = switch span.kind { case .command: Theme.Color.accent; case .string: Theme.Color.syntaxString; case .keyword: Theme.Color.syntaxKeyword }
            s.addAttribute(.foregroundColor, value: color, range: span.range)
        }
        s.endEditing()
        return s
    }

    /// A longer code block is plain mono text (the highlight is linear, but a block this long is rarely read for its colours).
    static let highlightLimit = 20_000

    struct Span: Equatable {
        enum Kind: Equatable { case command, string, keyword }
        var kind: Kind
        var range: NSRange
    }

    /// The coloured ranges of a code block, in the order they are applied (a later one wins): the command of each shell
    /// line, then the strings, then the keywords outside strings. One pass for each, with no regular expression, so the
    /// time grows with the length of the text whatever the text is (review D3: `^\s*` and the string patterns took
    /// seconds on blank lines and on unclosed backticks).
    static func highlightSpans(_ u: [UInt16], shell: Bool, words: Set<String>) -> [Span] {
        var out: [Span] = []
        let n = u.count
        func isSpace(_ c: UInt16) -> Bool { c == 0x20 || c == 0x09 || c == 0x0A || c == 0x0D || c == 0x0B || c == 0x0C || c == 0x85 || c == 0xA0 || c == 0x2028 || c == 0x2029 }
        func isLineEnd(_ c: UInt16) -> Bool { c == 0x0A || c == 0x0D || c == 0x85 || c == 0x2028 || c == 0x2029 }
        // A shell line's command in `accent` (the mockup's `.pre pre em`): after the indent and an optional "$ " prompt, a
        // word with no "=" that a space or the line end follows.
        if shell {
            var k = 0
            while k < n {
                var p = k
                while p < n, u[p] == 0x20 || u[p] == 0x09 { p += 1 }
                if p < n, u[p] == 0x24 {                                        // "$ " prompt
                    var q = p + 1
                    while q < n, u[q] == 0x20 || u[q] == 0x09 { q += 1 }
                    if q > p + 1, q < n, !isSpace(u[q]), u[q] != 0x3D { p = q }
                }
                var e = p
                while e < n, !isSpace(u[e]), u[e] != 0x3D { e += 1 }
                if e > p, e == n || isSpace(u[e]) { out.append(Span(kind: .command, range: NSRange(location: p, length: e - p))) }
                // The next line.
                var l = e
                while l < n, u[l] != 0x0A { l += 1 }
                k = l + 1
            }
        }
        // Strings: "…" and '…' end at a line end; `…` may cross lines; a backslash escapes the next character (not a line
        // end). A quote with no end is no string. A scan that failed from one quote fails from each later quote of the same
        // kind that it passed (both go on from the same place), so `failedUntil` skips them: each character is scanned at
        // most once for each kind of quote.
        var strings: [NSRange] = []
        var failedUntil: [UInt16: Int] = [:]
        var k = 0
        while k < n {
            let q = u[k]
            guard q == 0x22 || q == 0x27 || q == 0x60 else { k += 1; continue }
            if let f = failedUntil[q], k < f { k += 1; continue }
            var p = k + 1
            var closed = false
            while p < n {
                let c = u[p]
                if c == q { closed = true; break }
                if c == 0x5C {
                    guard p + 1 < n, !isLineEnd(u[p + 1]) else { break }
                    p += 2; continue
                }
                if c == 0x0A && q != 0x60 { break }
                p += 1
            }
            if closed {
                let r = NSRange(location: k, length: p + 1 - k)
                strings.append(r)
                out.append(Span(kind: .string, range: r))
                k = p + 1
            } else {
                failedUntil[q] = p
                k += 1
            }
        }
        // Keywords: whole words (ASCII letters, digits and "_"; a character past ASCII joins a word), outside strings.
        func isWord(_ c: UInt16) -> Bool { (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x5F || c >= 0x80 }
        var s = 0
        k = 0
        while k < n {
            guard isWord(u[k]) else { k += 1; continue }
            var e = k
            while e < n, isWord(u[e]) { e += 1 }
            if e - k <= 10 {
                while s < strings.count, NSMaxRange(strings[s]) <= k { s += 1 }
                let inString = s < strings.count && strings[s].location < e
                if !inString, words.contains(String(decoding: u[k..<e], as: UTF16.self)) {
                    out.append(Span(kind: .keyword, range: NSRange(location: k, length: e - k)))
                }
            }
            k = e
        }
        return out
    }

    private static let shell = ["if", "then", "else", "fi", "for", "do", "done", "while", "case", "esac", "function", "export", "local", "return", "in", "echo", "cd", "sudo"]
    private static let script = ["const", "let", "var", "function", "return", "if", "else", "for", "while", "import", "from", "export", "default",
                                 "class", "new", "await", "async", "type", "interface", "extends", "true", "false", "null", "undefined", "of", "in"]
    private static let keywords: [String: [String]] = [
        "bash": shell, "sh": shell, "js": script, "ts": script, "tsx": script,
        "swift": ["let", "var", "func", "return", "if", "else", "guard", "for", "while", "import", "struct", "class", "enum", "case",
                  "switch", "async", "await", "try", "throws", "true", "false", "nil", "self", "in", "private", "public", "static", "final"],
        "json": ["true", "false", "null"],
    ]
    private static let keywordSets: [String: Set<String>] = keywords.mapValues(Set.init)

    // MARK: - Styles

    /// The attributes of a run of reply text.
    struct Style {
        var font: UIFont
        var color: UIColor
        var link: URL?
        var code = false
        var strike = false
        var para: NSParagraphStyle

        static func base() -> Style {
            let font = Theme.Font.reply()
            return Style(font: font, color: Theme.Color.body, para: paragraph(font: font, lineMultiple: Theme.Text.reply.line ?? 1.5))
        }

        static func paragraph(font: UIFont, lineMultiple: CGFloat, indent: CGFloat = 0, spacing: CGFloat = 0) -> NSMutableParagraphStyle {
            let p = NSMutableParagraphStyle()
            let line = (font.pointSize * lineMultiple).rounded(.toNearestOrAwayFromZero)
            p.minimumLineHeight = line; p.maximumLineHeight = line
            p.headIndent = indent; p.firstLineHeadIndent = indent
            p.paragraphSpacing = spacing
            return p
        }

        var attributes: [NSAttributedString.Key: Any] {
            let line = para.maximumLineHeight > 0 ? para.maximumLineHeight : font.lineHeight
            var a: [NSAttributedString.Key: Any] = [
                .font: font, .foregroundColor: color, .paragraphStyle: para,
                .kern: -0.012 * font.pointSize,
                .baselineOffset: max(0, (line - font.lineHeight) / 4),
            ]
            if let link { a[.link] = link; a[.foregroundColor] = Theme.Color.accent }
            if code { a[.backgroundColor] = Theme.Color.raised }
            if strike { a[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            return a
        }
    }

    // MARK: - The walk

    private struct Builder {
        var threadLinks = false
        var out: [MarkdownBlock] = []
        /// The paragraphs of the text block that is open.
        var text = NSMutableAttributedString()

        mutating func flush() {
            guard text.length > 0 else { return }
            // No space after the last paragraph: the gap between blocks is the transcript's.
            let last = (text.string as NSString).paragraphRange(for: NSRange(location: text.length - 1, length: 0))
            text.enumerateAttribute(.paragraphStyle, in: last) { value, range, _ in
                guard let p = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
                p.paragraphSpacing = 0
                text.addAttribute(.paragraphStyle, value: p, range: range)
            }
            out.append(.text(text))
            text = NSMutableAttributedString()
        }

        /// Starts a paragraph in the open text block.
        mutating func newParagraph() {
            if text.length > 0 { text.append(NSAttributedString(string: "\n")) }
        }

        mutating func block(_ m: Markup, depth: Int, style: Style = .base(), listGap: CGFloat = Theme.Metric.paragraphGap) {
            // A second guard for the walk itself: past `maxDepth` levels the rest is its plain text.
            if depth > MarkdownRenderer.maxDepth {
                let plain = (m as? PlainTextConvertibleMarkup)?.plainText ?? ""
                guard !plain.isEmpty else { return }
                newParagraph()
                text.append(NSAttributedString(string: plain, attributes: style.attributes))
                return
            }
            switch m {
            case let p as Paragraph:
                newParagraph()
                var s = style
                s.para = paragraphStyle(from: style.para, spacing: listGap)
                inlines(p, s)
            case let h as Heading:
                newParagraph()
                let size: CGFloat = h.level <= 1 ? 22 : h.level == 2 ? 19 : 17
                let font = UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: size, weight: .semibold))
                var s = style
                s.font = font; s.color = Theme.Color.text
                s.para = Style.paragraph(font: font, lineMultiple: 1.3, indent: style.para.headIndent, spacing: Theme.Metric.paragraphGap)
                inlines(h, s)
            case let code as CodeBlock:
                flush()
                var body = code.code
                while body.hasSuffix("\n") { body.removeLast() }
                let lang = code.language.map { $0.trimmingCharacters(in: .whitespaces) }.flatMap { $0.isEmpty ? nil : $0 }
                out.append(.code(language: lang, text: body))
            case let t as Markdown.Table:
                flush()
                let headers = Array(t.head.cells.map { $0.plainText.trimmingCharacters(in: .whitespaces) })
                let rows = t.body.rows.map { row in Array(row.cells.map { $0.plainText.trimmingCharacters(in: .whitespaces) }) }
                out.append(.table(headers: headers, rows: Array(rows)))
            case is ThematicBreak:
                flush()
                out.append(.rule)
            case let list as OrderedList:
                appendList(list.listItems.map { $0 }, ordered: true, start: Int(list.startIndex), depth: depth, style: style)
            case let list as UnorderedList:
                appendList(list.listItems.map { $0 }, ordered: false, start: 1, depth: depth, style: style)
            case let q as BlockQuote:
                var s = style
                s.color = Theme.Color.sec
                let indent = style.para.headIndent + Theme.Metric.listNumberWidth
                s.para = Style.paragraph(font: style.font, lineMultiple: Theme.Text.reply.line ?? 1.5, indent: indent, spacing: Theme.Metric.paragraphGap)
                for child in q.children { block(child, depth: depth + 1, style: s) }
            case let html as HTMLBlock:
                newParagraph()
                text.append(NSAttributedString(string: html.rawHTML.trimmingCharacters(in: .newlines), attributes: style.attributes))
            default:
                // A block this renderer does not know: its plain text, never nothing.
                let plain = (m as? PlainTextConvertibleMarkup)?.plainText ?? m.format()
                guard !plain.isEmpty else { return }
                newParagraph()
                text.append(NSAttributedString(string: plain, attributes: style.attributes))
            }
        }

        private func paragraphStyle(from p: NSParagraphStyle, spacing: CGFloat) -> NSParagraphStyle {
            let m = p.mutableCopy() as! NSMutableParagraphStyle
            m.paragraphSpacing = spacing
            return m
        }

        /// A list: the number (or the bullet) in a column of 24, the text after a tab.
        mutating func appendList(_ items: [ListItem], ordered: Bool, start: Int, depth: Int, style: Style) {
            let indent = style.para.headIndent
            let column = indent + Theme.Metric.listNumberWidth
            for (k, item) in items.enumerated() {
                let last = k == items.count - 1
                var first = true
                for child in item.children {
                    if first, let p = child as? Paragraph {
                        newParagraph()
                        let para = Style.paragraph(font: style.font, lineMultiple: Theme.Text.reply.line ?? 1.5, indent: column,
                                                   spacing: last ? Theme.Metric.paragraphGap : Theme.Metric.listItemGap)
                        para.firstLineHeadIndent = indent
                        para.tabStops = [NSTextTab(textAlignment: .left, location: column)]
                        para.defaultTabInterval = Theme.Metric.listNumberWidth
                        let numberFont = Theme.Font.listNumber()
                        var marker = style.attributes
                        marker[.font] = numberFont
                        marker[.foregroundColor] = ordered ? Theme.Color.accent : Theme.Color.sec
                        marker[.paragraphStyle] = para
                        marker[.kern] = 0
                        // The number sits on the text's baseline (the mockup's 3.5 pt from the top of a 13 pt number).
                        marker[.baselineOffset] = (style.attributes[.baselineOffset] as? CGFloat ?? 0)
                        let label = ordered ? "\(start + k)" : "\u{2022}"
                        text.append(NSAttributedString(string: label + "\t", attributes: marker))
                        var s = style
                        s.para = para
                        inlines(p, s)
                    } else if first {
                        // An item with no text yet ("1. " while a reply streams): its number alone.
                        newParagraph()
                        var marker = style.attributes
                        marker[.font] = Theme.Font.listNumber()
                        marker[.foregroundColor] = ordered ? Theme.Color.accent : Theme.Color.sec
                        text.append(NSAttributedString(string: (ordered ? "\(start + k)" : "\u{2022}") + "\t", attributes: marker))
                        var s = style
                        s.para = Style.paragraph(font: style.font, lineMultiple: Theme.Text.reply.line ?? 1.5, indent: column, spacing: Theme.Metric.listItemGap)
                        block(child, depth: depth + 1, style: s, listGap: Theme.Metric.listItemGap)
                    } else {
                        var s = style
                        s.para = Style.paragraph(font: style.font, lineMultiple: Theme.Text.reply.line ?? 1.5, indent: column, spacing: Theme.Metric.listItemGap)
                        block(child, depth: depth + 1, style: s, listGap: Theme.Metric.listItemGap)
                    }
                    first = false
                }
                if first {
                    newParagraph()
                    var marker = style.attributes
                    marker[.font] = Theme.Font.listNumber()
                    marker[.foregroundColor] = ordered ? Theme.Color.accent : Theme.Color.sec
                    text.append(NSAttributedString(string: (ordered ? "\(start + k)" : "\u{2022}") + "\t", attributes: marker))
                }
            }
        }

        mutating func inlines(_ m: Markup, _ style: Style) {
            for child in m.children { inline(child, style) }
        }

        mutating func inline(_ m: Markup, _ style: Style) {
            switch m {
            case let t as Markdown.Text:
                text.append(NSAttributedString(string: t.string, attributes: style.attributes))
            case let s as Strong:
                var st = style
                st.font = .systemFont(ofSize: style.font.pointSize, weight: Theme.Text.replyBold.weight)
                if style.link == nil { st.color = Theme.Color.text }
                inlines(s, st)
            case let e as Emphasis:
                var st = style
                if let d = style.font.fontDescriptor.withSymbolicTraits(style.font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
                    st.font = UIFont(descriptor: d, size: style.font.pointSize)
                }
                inlines(e, st)
            case let s as Strikethrough:
                var st = style
                st.strike = true
                inlines(s, st)
            case let c as InlineCode:
                var st = style
                st.font = Theme.Font.inlineCode()
                st.color = Theme.Color.text
                st.code = true
                // A narrow space each side stands for the 6 pt padding of the mockup's code. It is the no-break kind (U+202F,
                // the width of a thin space): a thin space (U+2009) is a place where a line may break, so a line could end
                // with the padding alone in an empty box while the code went to the next line.
                text.append(NSAttributedString(string: "\u{202F}" + c.code + "\u{202F}", attributes: st.attributes))
            case let l as Markdown.Link:
                // Only a web or mail link is a link (review D6), and in Chat a link to a thread of the Mac. Any other target is
                // the link's text with the target after it.
                if let url = LinkPolicy.url(l.destination) ?? (threadLinks ? LinkPolicy.threadURL(l.destination) : nil) {
                    var st = style
                    st.link = url
                    inlines(l, st)
                } else {
                    inlines(l, style)
                    let target = (l.destination ?? "").trimmingCharacters(in: .whitespaces)
                    if !target.isEmpty && target != l.plainText {
                        text.append(NSAttributedString(string: " (\(target))", attributes: style.attributes))
                    }
                }
            case let i as Markdown.Image:
                let alt = i.plainText
                text.append(NSAttributedString(string: alt.isEmpty ? (i.source ?? "") : alt, attributes: style.attributes))
            case is SoftBreak:
                text.append(NSAttributedString(string: " ", attributes: style.attributes))
            case is LineBreak:
                text.append(NSAttributedString(string: "\u{2028}", attributes: style.attributes))
            case let h as InlineHTML:
                text.append(NSAttributedString(string: h.rawHTML, attributes: style.attributes))
            default:
                if m.childCount > 0 { inlines(m, style) }
                else if let p = m as? PlainTextConvertibleMarkup { text.append(NSAttributedString(string: p.plainText, attributes: style.attributes)) }
            }
        }
    }
}
