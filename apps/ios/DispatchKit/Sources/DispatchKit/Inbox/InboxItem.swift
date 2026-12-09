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

    /// The host in full (the owner sees where a link goes), as the browser will reach it (review G9a): Punycode for
    /// a host that is not ASCII, brackets for IPv6, and the port only when it is not the scheme's default. No user part.
    public static func host(of u: URL) -> String {
        var h = asciiHost(u.host(percentEncoded: false) ?? "")
        if let p = u.port, p != defaultPort(u.scheme) { h += ":\(p)" }
        return h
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

    // The table: InboxTable.swift.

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

    /// The most characters of a name on disk before its extension (review G9b).
    public static let diskNameMax = 120
    /// The longest extension that stays an extension; a longer one is part of the name.
    static let diskExtensionMax = 16

    /// The name of a file on disk (review G9b): the last part after "/", with no control, format, direction or
    /// separator character (`InboxHidden.isHidden`, tab and newline too), trimmed, the part before the extension cut to
    /// `diskNameMax` characters, never more than 255 bytes, and never empty, "." or "..".
    public static func diskName(_ name: String) -> String {
        let last = name.split(separator: "/").last.map(String.init) ?? ""
        let scalars = last.unicodeScalars.filter { !InboxHidden.isHidden($0) && $0 != "\t" && $0 != "\n" }
        let clean = JS.trim(String(String.UnicodeScalarView(scalars)))
        guard !clean.isEmpty, clean != ".", clean != ".." else { return "file" }
        var stem = clean, ext = ""
        if let dot = clean.lastIndex(of: "."), dot != clean.startIndex {
            let e = String(clean[clean.index(after: dot)...])
            if !e.isEmpty, e.count <= diskExtensionMax { stem = String(clean[..<dot]); ext = "." + e }
        }
        stem = String(stem.prefix(diskNameMax))
        while !stem.isEmpty, (stem + ext).utf8.count > 255 { stem.removeLast() }
        if JS.trim(stem).isEmpty || stem == "." || stem == ".." { stem = "file" }
        return stem + ext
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
