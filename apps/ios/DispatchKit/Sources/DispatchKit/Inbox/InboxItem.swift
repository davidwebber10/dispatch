import Foundation

/// The rules of an Inbox item's page (screen 6), ported from packages/plugins/previews/web.js. Pure, so a test
/// checks them on the Mac; the views of `App/Inbox/Kinds` draw what these give.
public enum InboxItem {
    /// How many rows a table shows (`TABLE_ROWS` of web.js); the rest is "+N more rows".
    public static let tableRows = 50

    // MARK: The kind

    /// The kind to draw: the drop's own kind, else (null, or a kind newer than this app) the look the content asks
    /// for, as `inferKind` of web.js: pictures only → images; other files → files; a lone http(s) URL → link;
    /// Markdown → doc; any other text → text.
    /// Above this many characters a text with no kind is `text`: no detection runs on it.
    public static let kindDetectMax = 100_000

    public static func kind(of d: InboxDrop) -> InboxKind {
        if d.kind != .unknown { return d.kind }
        let text = d.text ?? ""
        if text.utf16.count > kindDetectMax { return .text }
        if JS.trim(text).isEmpty {
            if !d.files.isEmpty && d.files.allSatisfy({ $0.type.hasPrefix("image/") }) { return .images }
            return d.files.isEmpty ? .text : .files
        }
        let t = JS.trim(text)
        if !t.contains(where: \.isWhitespace), httpURL(t) != nil { return .link }
        if looksLikeMarkdown(text, title: d.title) { return .doc }
        return .text
    }

    /// The marks of `looksLikeMarkdown` of web.js, compiled one time. Each runs in a time that grows in a line with the
    /// text: a list line starts with `^[ \t]*` (the web's `^\s*` crosses blank lines, so 60,000 of them took a
    /// minute), and a link's two parts cannot hold their own opening bracket (a line of "[" or of "[a](" was quadratic).
    /// A link with a nested bracket still has an inner part that matches, so the answer is the web's.
    private static let marks: [NSRegularExpression] = [
        #"^#{1,6}\s+\S"#, #"\*\*[^*\n]+\*\*"#, #"(^[ \t]*[-*+]\s+\S.*\n){2,}"#, #"(^[ \t]*\d+[.)]\s+\S.*\n){2,}"#,
        #"^```"#, #"^\|.+\|\s*$"#, #"\[[^\[\]\n]+\]\([^()\s]+\)"#,
    ].map { try! NSRegularExpression(pattern: $0, options: [.anchorsMatchLines]) }

    /// `looksLikeMarkdown` of web.js: a title that ends in .md, or two different Markdown marks.
    public static func looksLikeMarkdown(_ text: String, title: String) -> Bool {
        let tl = JS.trim(title).lowercased()
        if tl.hasSuffix(".md") || tl.hasSuffix(".markdown") { return true }
        let s = text.hasSuffix("\n") ? text : text + "\n"
        let all = NSRange(location: 0, length: (s as NSString).length)
        var found = 0
        for m in marks where m.firstMatch(in: s, range: all) != nil {
            found += 1
            if found >= 2 { return true }
        }
        return false
    }

    // MARK: Links

    /// An http or https URL with a host, else nil. `javascript:`, `file:`, `data:` and the rest are never links.
    public static func httpURL(_ s: String?) -> URL? {
        guard let s else { return nil }
        let t = JS.trim(s)
        guard let u = URL(string: t), let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = u.host(percentEncoded: true), !host.isEmpty else { return nil }
        return u
    }

    /// The host in full, with the port (`URL.host` of the web): the owner sees where a link goes. No user part.
    public static func host(of u: URL) -> String {
        let h = u.host(percentEncoded: true) ?? ""
        return u.port.map { "\(h):\($0)" } ?? h
    }

    // MARK: Commands, steps, diff

    /// The commands of a `command` drop: its list, else one for each line of its text that is not blank.
    public static func commands(_ d: InboxDrop) -> [String] {
        if let c = d.commands, !c.isEmpty { return c }
        return (d.text ?? "").components(separatedBy: .newlines).filter { !JS.trim($0).isEmpty }
    }

    /// A diff's text as lines (`lineKind` of web.js): "+" adds, "-" removes, file and hunk headers are context.
    public static func diffLines(_ text: String) -> [DiffLine] {
        var t = text
        if t.hasSuffix("\n") { t.removeLast() }
        return t.split(separator: "\n", omittingEmptySubsequences: false).map { raw in
            let l = raw.hasSuffix("\r") ? String(raw.dropLast()) : String(raw)
            if l.hasPrefix("+++ ") || l.hasPrefix("--- ") || l.hasPrefix("diff --git ") || l.hasPrefix("index ") || l.hasPrefix("@@") { return DiffLine(kind: .ctx, text: l) }
            if l.hasPrefix("+") { return DiffLine(kind: .add, text: String(l.dropFirst())) }
            if l.hasPrefix("-") { return DiffLine(kind: .del, text: String(l.dropFirst())) }
            if l.hasPrefix(" ") { return DiffLine(kind: .ctx, text: String(l.dropFirst())) }
            return DiffLine(kind: .ctx, text: l)
        }
    }

    // MARK: Tables

    /// `parseCsv` of web.js (RFC 4180: quotes, doubled quotes, commas and line breaks inside quotes).
    public static func parseCSV(_ text: String) -> [[String]] {
        var rows: [[String]] = [], row: [String] = [], cell = "", quoted = false
        let s = Array(text.unicodeScalars)
        var i = 0
        func flushCell() { row.append(cell); cell = "" }
        while i < s.count {
            let c = s[i]
            if quoted {
                if c == "\"" && i + 1 < s.count && s[i + 1] == "\"" { cell.unicodeScalars.append("\""); i += 1 }
                else if c == "\"" { quoted = false }
                else { cell.unicodeScalars.append(c) }
            } else if c == "\"" && cell.isEmpty { quoted = true }
            else if c == "," { flushCell() }
            else if c == "\n" || c == "\r" {
                if c == "\r" && i + 1 < s.count && s[i + 1] == "\n" { i += 1 }
                flushCell(); rows.append(row); row = []
            } else { cell.unicodeScalars.append(c) }
            i += 1
        }
        if !cell.isEmpty || !row.isEmpty { flushCell(); rows.append(row) }
        return rows
    }

    /// A CSV text as a table: the first row is the header; the first `tableRows` rows, and the count of the rest.
    public static func table(csv: String) -> TableData? { table(rows: parseCSV(csv)) }

    /// A JSON file as a table (`tableFromJson` of web.js): a list of objects (the keys are the columns) or of lists.
    public static func table(json: Data) -> TableData? {
        guard let v = try? JSONSerialization.jsonObject(with: json, options: [.fragmentsAllowed]) as? [Any], !v.isEmpty else { return nil }
        func cell(_ x: Any?) -> String {
            switch x {
            case nil, is NSNull: return ""
            case let s as String: return s
            case let n as NSNumber: return CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
            case let o?:
                guard JSONSerialization.isValidJSONObject(o), let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes]) else { return "\(o)" }
                return String(decoding: d, as: UTF8.self)
            }
        }
        if let lists = v as? [[Any]] { return table(rows: lists.map { $0.map(cell) }) }
        guard let objects = v as? [[String: Any]] else { return nil }
        var head: [String] = []
        // Key order: JSONSerialization does not keep it, so the columns are in the order of the text.
        let text = String(decoding: json, as: UTF8.self)
        for o in objects { for k in o.keys.sorted(by: { (text.range(of: "\"\($0)\"")?.lowerBound ?? text.endIndex) < (text.range(of: "\"\($1)\"")?.lowerBound ?? text.endIndex) }) where !head.contains(k) { head.append(k) } }
        return table(rows: [head] + objects.map { o in head.map { cell(o[$0]) } })
    }

    private static func table(rows all: [[String]]) -> TableData? {
        guard let head = all.first, !head.isEmpty else { return nil }
        let body = all.dropFirst()
        let shown = body.prefix(tableRows).map { r in (0..<head.count).map { $0 < r.count ? r[$0] : "" } }
        return TableData(headers: head, rows: Array(shown), more: max(0, body.count - tableRows))
    }

    // MARK: Files

    /// `fmtSize` of web.js.
    public static func size(_ n: Int) -> String {
        if n < 1024 { return "\(n) B" }
        if n < 1024 * 1024 { return "\(Int((Double(n) / 1024).rounded())) KB" }
        return String(format: "%.1f MB", Double(n) / 1024 / 1024)
    }

    /// A picture the app draws itself (SVG is markup: it is a file, not a picture).
    public static func isImage(_ f: InboxFile) -> Bool { f.type.hasPrefix("image/") && f.type != "image/svg+xml" }

    /// The files that Quick Look may show: a passive extension, and the types that agree with it. Quick Look picks its
    /// renderer from the extension of the file on disk, and both the name and the type come from a thread, so both
    /// must agree. Markdown, CSV, JSON and logs go to disk with `.txt` added: Quick Look shows them as plain text.
    private static let quickLook: [String: (types: Set<String>, asText: Bool)] = [
        "pdf": (["application/pdf"], false),
        "png": (["image/png"], false),
        "jpg": (["image/jpeg", "image/jpg"], false),
        "jpeg": (["image/jpeg", "image/jpg"], false),
        "gif": (["image/gif"], false),
        "webp": (["image/webp"], false),
        "heic": (["image/heic", "image/heif"], false),
        "txt": (["text/plain"], false),
        "md": (["text/markdown", "text/x-markdown", "text/plain"], true),
        "csv": (["text/csv", "text/plain"], true),
        "json": (["application/json", "text/plain"], true),
        "log": (["text/plain"], true),
    ]

    /// The name of the file that Quick Look gets (the safe disk name, `.txt` added for a text kind), or nil: the file
    /// goes to Share only, with its real name (HTML, SVG, webloc, mobileconfig, shortcut, an unknown extension, or a
    /// type that does not agree with the extension).
    public static func quickLookName(_ f: InboxFile) -> String? {
        let name = diskName(f.name)
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return nil }
        let ext = name[name.index(after: dot)...].lowercased()
        let type = f.type.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        guard let rule = quickLook[ext], rule.types.contains(type) else { return nil }
        return rule.asText ? name + ".txt" : name
    }

    /// Quick Look, or Share only (`quickLookName`).
    public static func canQuickLook(_ f: InboxFile) -> Bool { quickLookName(f) != nil }

    /// A file name that is safe as the last part of a path on the phone.
    public static func diskName(_ name: String) -> String {
        let last = name.split(separator: "/").last.map(String.init) ?? ""
        let clean = last.replacingOccurrences(of: "\0", with: "")
        return clean.isEmpty || clean == "." || clean == ".." ? "file" : clean
    }

    /// One path segment (or folder name): a "/" or ".." cannot leave its place.
    public static func segment(_ s: String) -> String { DaemonClient.segment(s) }

    /// The route of one file of one drop, made from the two ids: never the `url` of the answer, so a file can
    /// only come from this Mac's Inbox route, with its checks.
    public static func filePath(dropId: String, file: InboxFile) -> String {
        "/api/inbox/drops/\(DaemonClient.segment(dropId))/files/\(DaemonClient.segment(file.id))"
    }

    // MARK: Share

    /// What "Share" of the menu gives: the title and the content. A secret has nothing to share.
    public static func shareText(_ d: InboxDrop) -> String? { shareText(d, kind: kind(of: d)) }

    /// The same, with the kind that the page already worked out.
    public static func shareText(_ d: InboxDrop, kind: InboxKind) -> String? {
        let body: String
        switch kind {
        case .secret: return nil
        case .command: body = commands(d).joined(separator: "\n")
        case .link, .card: body = [d.text, d.url].compactMap { $0 }.joined(separator: "\n")
        case .steps: body = (d.steps ?? []).enumerated().map { "\($0.offset + 1). \($0.element.text)" + ($0.element.command.map { "\n   \($0)" } ?? "") }.joined(separator: "\n")
        case .images, .files: body = d.files.map(\.name).joined(separator: "\n")
        default: body = d.text ?? ""
        }
        return body.isEmpty ? d.title : "\(d.title)\n\n\(body)"
    }
}
