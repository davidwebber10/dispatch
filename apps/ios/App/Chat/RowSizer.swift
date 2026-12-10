import UIKit
import DispatchKit

/// Measures a row for a width: TextKit and arithmetic, no view. Safe on any thread; the controller runs it
/// on many threads at once for a page of rows. A row kind this version does not draw measures 0.
enum RowSizer {
    static let measurer = RowMeasurer()

    /// `width` is the width of the list; the rows sit inside its side padding.
    /// A shelf needs its call (the step row before it) and the tab that the owner picked: `shelf`.
    static func layout(for node: RowNode, width: CGFloat, shelf: ShelfInput? = nil) -> RowLayout {
        let content = max(1, width - Theme.Metric.sidePadding * 2)
        switch node {
        case .day(let label, _):
            return RowLayout(height: ceil(Theme.Font.dayLabel().lineHeight), body: .day(label))
        case .item(let item):
            return itemLayout(item, content: content)
        case .fold(let fold, let open):
            let f = FoldLayout.make(fold: fold, open: open, width: width)          // Task 34: taller at the accessibility sizes
            return RowLayout(height: f.height, body: .fold(f))
        // MARK: Send
        case .send(let s):
            return sendLayout(s, width: width)
        case .turnError(let text):
            return turnErrorLayout(text, width: width)
        case .step(let call, _, let rail):
            let s = StepLayout.make(callID: call.id, view: describeCall(call), rail: rail, width: width)     // Task 34: Dynamic Type
            return RowLayout(height: s.height, body: .step(s))
        case .shelf(_, _, let through):
            guard let shelf else { return .empty }
            let s = ShelfLayout.make(call: shelf.call, tab: shelf.tab, railThrough: through, width: width)
            return RowLayout(height: s.height, body: .shelf(s))
        default:
            return .empty
        }
    }

    static func itemLayout(_ item: ConvItem, content: CGFloat) -> RowLayout {
        switch item {
        case .user(let u): return userLayout(u, content: content)
        case .reply(_, let text, let media):
            let images = media.filter { ConvItems.isImage(media: $0) }, files = media.filter { !ConvItems.isImage(media: $0) }
            let b = blocksLayout(text, width: content, images: images, files: files, threadLinks: true)
            return RowLayout(height: b.height, body: .blocks(b))
        case .started(let s): return cardLayout(.started(s), content: content)
        case .work(let w): return cardLayout(.work(w), content: content)
        case .note(_, let text): return quiet(text)
        case .recalled(_, let text): return quiet(text)
        case .tool:
            // A tool call is drawn in its fold.
            return .empty
        case .loneResult(_, let result):
            let s = StepLayout.make(callID: nil, view: loneResultView(result), rail: .none, width: content + Theme.Metric.sidePadding * 2)
            return RowLayout(height: s.height, body: .step(s))
        }
    }

    /// A result with no call: a step row "Result" with its first line and its size.
    static func loneResultView(_ r: ToolResult) -> CallView {
        let first = r.text.prefix(2_000).split(whereSeparator: \.isNewline).first.map(String.init)
        let failed = r.isError
        let size = resultSize(.other, r.text)
        return CallView(kind: .other, icon: .wrench, server: nil, title: "Result", summary: first, summaryIsMono: true,
                        chips: failed ? [Chip(text: "Failed", tone: .warn)] : size.map { [Chip(text: $0, tone: .muted)] } ?? [],
                        state: failed ? .error : .ok, error: nil, file: nil)
    }

    /// What a shelf row is measured with.
    struct ShelfInput: Sendable { var call: ToolCall; var tab: ShelfTab? }

    /// The layout of a shelf still holds: the same call, tab and rail.
    static func shelfIsFresh(_ l: RowLayout, input: ShelfInput?, railThrough: Bool) -> Bool {
        guard case .shelf(let s) = l.body, let input else { return false }
        return s.call == input.call && s.railThrough == railThrough && (input.tab == nil || input.tab == s.tab)
    }

    static func quiet(_ text: String) -> RowLayout {
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
        return RowLayout(height: ceil(Theme.Font.foldMeta().lineHeight), body: .quiet(line))
    }

    // MARK: - Blocks

    /// `threadLinks`: Chat's own text (a reply, the live bubble, a report): a link to a thread opens it (`ThreadLink`).
    static func blocksLayout(_ markdown: String, width: CGFloat, images: [String] = [], files: [String] = [], threadLinks: Bool = false) -> BlocksLayout {
        var placed: [BlocksLayout.Placed] = []
        var y: CGFloat = 0
        // A fence that is not closed yet (the live bubble) is plain mono text until it closes.
        let blocks = MarkdownRenderer.blocks(markdown, threadLinks: threadLinks)
        let open = blocks.last.map { if case .code = $0 { MarkdownFence.scan(Array(markdown.utf8)).open != nil } else { false } } ?? false
        for (k, block) in blocks.enumerated() {
            if !placed.isEmpty { y += Theme.Metric.paragraphGap }
            let prepared: BlocksLayout.Prepared
            let h: CGFloat
            switch block {
            case .text(let s):
                prepared = .text(s); h = measurer.height(of: s, width: width)
            case .code(let language, let text):
                let c = CodeLayout.make(language: language, raw: text, measurer: measurer, highlight: !(open && k == blocks.count - 1))
                prepared = .code(c); h = c.height
            case .table(let headers, let rows):
                let t = TableLayout.make(headers: headers, rows: rows, measurer: measurer)
                prepared = .table(t); h = t.height
            case .rule:
                prepared = .rule; h = Theme.Metric.hairline
            }
            placed.append(.init(block: prepared, frame: CGRect(x: 0, y: y, width: width, height: h)))
            y += h
        }
        let media = MediaLayout.make(images: images, files: files, width: width, trailing: false, measurer: measurer)
        if let media {
            if !placed.isEmpty { y += Theme.Metric.paragraphGap }
            y += media.size.height
        }
        return BlocksLayout(blocks: placed, media: media, height: y)
    }

    // MARK: - The live bubble

    static func thinkingText(_ text: String) -> NSAttributedString {
        let base = Theme.Font.reply()
        let font = base.fontDescriptor.withSymbolicTraits(.traitItalic).map { UIFont(descriptor: $0, size: base.pointSize) } ?? base
        let p = MarkdownRenderer.Style.paragraph(font: font, lineMultiple: Theme.Text.reply.line ?? 1.5)
        return NSAttributedString(string: text.trimmingCharacters(in: .whitespacesAndNewlines), attributes: [
            .font: font, .foregroundColor: Theme.Color.sec, .paragraphStyle: p,
            .kern: -0.012 * font.pointSize, .baselineOffset: max(0, (p.maximumLineHeight - font.lineHeight) / 4),
        ])
    }

    /// The live bubble for a width of the list. With no thinking, its height is the height of the reply row of
    /// the same text.
    static func liveLayout(text: String, thinking: String, width: CGFloat) -> RowLayout {
        var cache = LiveBlocksCache()
        return liveLayout(text: text, thinking: thinking, width: width, cache: &cache)
    }

    /// The same, with the blocks before the last closed code fence kept in `cache` between frames: only the open tail
    /// is parsed and measured again (review D5).
    static func liveLayout(text: String, thinking: String, width: CGFloat, cache: inout LiveBlocksCache) -> RowLayout {
        let content = max(1, width - Theme.Metric.sidePadding * 2)
        var y: CGFloat = 0
        var t: NSAttributedString?
        var tf = CGRect.zero
        if !thinking.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let s = thinkingText(thinking)
            let h = measurer.height(of: s, width: content)
            t = s
            tf = CGRect(x: 0, y: 0, width: content, height: h)
            y = h
        }
        let b = cache.blocks(text, width: content)
        if t != nil && b.height > 0 { y += Theme.Metric.paragraphGap }
        let origin = CGPoint(x: 0, y: y)
        y += b.height
        // An empty reply with no thinking yet still shows the caret on one line.
        if y == 0 { y = ceil(MarkdownRenderer.Style.base().para.maximumLineHeight) }
        return RowLayout(height: y, body: .live(LiveLayout(thinking: t, thinkingFrame: tf, blocks: b, blocksOrigin: origin)))
    }

    // MARK: - The owner's message

    static func bubbleText(_ text: String) -> NSAttributedString {
        let font = Theme.Font.bubble()
        let p = MarkdownRenderer.Style.paragraph(font: font, lineMultiple: Theme.Text.bubble.line ?? 1.38)
        let line = p.maximumLineHeight
        return NSAttributedString(string: text, attributes: [
            .font: font, .foregroundColor: Theme.Color.bubbleInk, .paragraphStyle: p,
            .kern: -0.012 * font.pointSize, .baselineOffset: max(0, (line - font.lineHeight) / 4),
        ])
    }

    static func userLayout(_ u: UserItem, content: CGFloat) -> RowLayout {
        var y: CGFloat = 0
        var projectFrame = CGRect.zero
        if let name = u.projectName, !name.isEmpty {
            let h = ceil(Theme.Font.meta().lineHeight)
            projectFrame = CGRect(x: 0, y: 0, width: content, height: h)
            y += h + Theme.Metric.bubbleMetaGap
        }
        let media = MediaLayout.make(images: u.images, files: u.files, width: content * Theme.Metric.bubbleMaxWidth, trailing: true, measurer: measurer)
        var mediaOrigin = CGPoint.zero
        if let media {
            mediaOrigin = CGPoint(x: content - content * Theme.Metric.bubbleMaxWidth, y: y)
            y += media.size.height + Theme.Metric.mediaGap
        }
        let text = bubbleText(u.text)
        let iconW = u.voice ? Theme.Metric.bubbleVoiceIcon + Theme.Metric.bubbleVoiceGap : 0
        let maxText = content * Theme.Metric.bubbleMaxWidth - Theme.Metric.bubblePaddingH * 2 - iconW
        let size = u.text.isEmpty ? .zero : measurer.size(of: text, width: maxText)
        if u.text.isEmpty && media != nil {
            // Media alone: no empty bubble.
            y -= Theme.Metric.mediaGap
            return RowLayout(height: y, body: .user(UserLayout(project: u.projectName, projectFrame: projectFrame, media: media, mediaOrigin: mediaOrigin,
                                                                text: text, bubbleFrame: .zero, textFrame: .zero, voice: u.voice)))
        }
        let bw = size.width + iconW + Theme.Metric.bubblePaddingH * 2
        let bh = max(size.height, ceil(Theme.Font.bubble().lineHeight)) + Theme.Metric.bubblePaddingV * 2
        let bubble = CGRect(x: content - bw, y: y, width: bw, height: bh)
        let textFrame = CGRect(x: Theme.Metric.bubblePaddingH + iconW, y: Theme.Metric.bubblePaddingV, width: size.width, height: size.height)
        return RowLayout(height: y + bh, body: .user(UserLayout(project: u.projectName, projectFrame: projectFrame, media: media, mediaOrigin: mediaOrigin,
                                                                text: text, bubbleFrame: bubble, textFrame: textFrame, voice: u.voice)))
    }

    // MARK: - Cards

    static func cardLayout(_ kind: CardLayout.Kind, content: CGFloat) -> RowLayout {
        let title: String, subtitle: String?, pulse: Bool, icon: IconName
        var body: BlocksLayout?
        var fold = CardLayout.Fold.none
        let m = Theme.Metric.self
        let inner = content - m.cardPaddingH * 2
        switch kind {
        case .started(let s):
            title = s.label
            icon = .treeStructure
            switch s.state {
            case .starting: subtitle = "Starting"; pulse = true
            case .started: subtitle = ["Started", s.projectName].compactMap { $0 }.joined(separator: " · "); pulse = true
            case .failed: subtitle = s.error ?? "Could not start"; pulse = false
            }
        case .work(let w):
            title = w.title
            icon = w.notice ? .bell : .treeStructure
            subtitle = w.notice ? "Notice" : "Report"
            pulse = false
            // A long report that is closed lays out no body: its head and one line only.
            fold = w.short ? .none : w.open ? .open : .closed
            if fold != .closed {
                let b = blocksLayout(w.body, width: inner, threadLinks: true)
                body = b.height > 0 ? b : nil
            }
        }
        let go: Bool = { if case .started = kind { true } else { fold != .none } }()
        let titleH = CardLayout.titleHeight(title, content: content, go: go)  // Task 34
        let head = max(m.cardGlyph, (titleH ?? ceil(Theme.Font.cardTitle().lineHeight)) + m.cardSubTop + ceil(Theme.Font.cardSub().lineHeight))
        let headBottom = m.cardPaddingV + head
        var h = m.cardPaddingV * 2 + head
        let bodyOrigin = CGPoint(x: m.cardPaddingH, y: headBottom + m.cardBodyTop)
        if let body { h += m.cardBodyTop + body.height }
        var preview: String?, previewFrame = CGRect.zero, buttonFrame: CGRect?
        var toggleBottom: CGFloat = 0
        switch (kind, fold) {
        case (.work(let w), .closed):
            let line = ReportFold.preview(w.body)
            toggleBottom = h
            if !line.isEmpty {
                let x = m.cardPaddingH + m.cardGlyph + m.cardGap
                let ph = previewHeight(line, width: content - m.cardPaddingH - x)
                preview = line
                previewFrame = CGRect(x: x, y: headBottom + m.cardPreviewTop, width: content - m.cardPaddingH - x, height: ph)
                h = previewFrame.maxY + m.cardPaddingV
                toggleBottom = h
            }
        case (.work(let w), .open):
            toggleBottom = headBottom + m.cardPaddingV / 2
            if w.terminalId != nil {
                let font = Theme.Font.cardButton()
                let label = ceil(("Open thread" as NSString).size(withAttributes: [.font: font]).width)
                let bh = max(m.cardButtonHeight, ceil(font.lineHeight) + m.cardPaddingV)
                let y = body.map { bodyOrigin.y + $0.height + m.cardButtonTop } ?? headBottom + m.cardButtonTop
                buttonFrame = CGRect(x: m.cardPaddingH, y: y, width: min(inner, label + m.cardButtonPaddingH * 2), height: bh)
                h = y + bh + m.cardPaddingV
            }
        default:
            break
        }
        var c = CardLayout(kind: kind, title: title, subtitle: subtitle, pulse: pulse, icon: icon,
                           cardFrame: CGRect(x: 0, y: 0, width: content, height: h), body: body, bodyOrigin: bodyOrigin, titleHeight: titleH)
        c.fold = fold
        c.preview = preview
        c.previewFrame = previewFrame
        c.buttonFrame = buttonFrame
        c.toggleBottom = toggleBottom
        return RowLayout(height: h, body: .card(c))
    }

    /// The height of a preview line at `width`: its lines, at most `cardPreviewLines` of them.
    static func previewHeight(_ text: String, width: CGFloat) -> CGFloat {
        let font = Theme.Font.cardPreview()
        let most = ceil(font.lineHeight * CGFloat(Theme.Metric.cardPreviewLines))
        let measured = ceil((text as NSString).boundingRect(with: CGSize(width: max(1, width), height: most * 2), options: [.usesLineFragmentOrigin, .usesFontLeading],
                                                          attributes: [.font: font], context: nil).height)
        return min(most, max(ceil(font.lineHeight), measured))
    }

    // MARK: - Text for Copy and Share

    /// The plain text of a row (a long press gives Copy and Share), or nil for a row with none.
    static func copyText(_ node: RowNode) -> String? {
        guard case .item(let item) = node else { return nil }
        switch item {
        case .user(let u): return u.text.isEmpty ? nil : u.text
        case .reply(_, let text, _): return text
        case .started(let s): return s.label
        case .work(let w): return "\(w.title)\n\n\(w.body)"
        case .note(_, let text), .recalled(_, let text): return text
        case .tool, .loneResult: return nil
        }
    }
}

// MARK: - The live bubble's blocks (review D5)

/// The code fences of a text: the end of the last top-level fence that closed, and the fence that is open at its end.
/// A fence counts only at the start of a line (column 0): one there ends any list or quote before it, so the blocks
/// before its close are the blocks of the whole text.
struct MarkdownFence {
    struct Open: Equatable { var mark: UInt8; var count: Int; var language: String?; var bodyStart: Int }
    /// Where the next line to look at starts (a line with no line end yet is looked at again).
    var offset = 0
    var open: Open?
    /// The end (after its line end) of the last fence that closed; 0: none.
    var lastClosedEnd = 0

    static func scan(_ u: [UInt8]) -> MarkdownFence { var f = MarkdownFence(); f.advance(u); return f }

    /// Looks at the whole lines of `u` from `offset`.
    mutating func advance(_ u: [UInt8]) {
        while offset < u.count, let nl = u[offset...].firstIndex(of: 0x0A) {
            let line = u[offset..<nl]
            if let o = open {
                if Self.closes(line, o) { open = nil; lastClosedEnd = nl + 1 }
            } else if let (mark, count, info) = Self.opens(line) {
                let lang = String(decoding: info, as: UTF8.self).trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init)
                open = Open(mark: mark, count: count, language: lang, bodyStart: nl + 1)
            }
            offset = nl + 1
        }
    }

    static func opens(_ line: ArraySlice<UInt8>) -> (UInt8, Int, ArraySlice<UInt8>)? {
        guard let c = line.first, c == 0x60 || c == 0x7E else { return nil }
        let run = line.prefix { $0 == c }.count
        guard run >= 3 else { return nil }
        let info = line.dropFirst(run)
        if c == 0x60 && info.contains(0x60) { return nil }
        return (c, run, info)
    }

    static func closes(_ line: ArraySlice<UInt8>, _ o: Open) -> Bool {
        let run = line.prefix { $0 == o.mark }.count
        return run >= o.count && line.dropFirst(run).allSatisfy { $0 == 0x20 || $0 == 0x09 || $0 == 0x0D }
    }
}

/// The live bubble's Markdown, kept between the frames of one reply: the placed blocks of the text up to the end of the
/// last closed code fence, and the line count of a fence that is still open. A frame parses and measures only the text
/// after the last closed fence; an open fence is plain mono text whose size is counted from its new characters only.
struct LiveBlocksCache {
    private var width: CGFloat = 0
    /// The UTF-8 of the text the cache was made from (the live text only grows while a turn runs).
    private var known: [UInt8] = []
    private var fence = MarkdownFence()
    /// The blocks of `known[..<kept]`, placed from y 0, and the bottom of the last one.
    private var kept = 0
    private var placed: [BlocksLayout.Placed] = []
    private var keptHeight: CGFloat = 0
    /// The open fence's body, counted so far.
    private var count = FenceCount()

    struct FenceCount { var start = -1; var scanned = 0; var newlines = 0; var lines = 0; var cols = 0; var maxCols = 0 }

    init() {}

    mutating func blocks(_ text: String, width: CGFloat) -> BlocksLayout {
        let u = Array(text.utf8)
        // A text that does not go on from the one before (a new reply), or a new width: start again.
        if width != self.width || u.count < known.count || !u.withUnsafeBufferPointer({ a in known.withUnsafeBufferPointer { b in
            b.count == 0 || memcmp(a.baseAddress!, b.baseAddress!, b.count) == 0 } }) {
            self = LiveBlocksCache()
            self.width = width
        }
        known = u
        fence.advance(u)
        // Each fence that closed since the last frame: the text up to it is kept as placed blocks.
        if fence.lastClosedEnd > kept {
            let part = String(decoding: u[kept..<fence.lastClosedEnd], as: UTF8.self)
            let b = RowSizer.blocksLayout(part, width: width, threadLinks: true)
            for p in b.blocks {
                if !placed.isEmpty { keptHeight += Theme.Metric.paragraphGap }
                placed.append(.init(block: p.block, frame: p.frame.offsetBy(dx: 0, dy: keptHeight - p.frame.minY)))
                keptHeight += p.frame.height
            }
            kept = fence.lastClosedEnd
            count = FenceCount()
        }
        var out = placed
        var y = keptHeight
        func put(_ b: BlocksLayout.Placed) {
            if !out.isEmpty { y += Theme.Metric.paragraphGap }
            out.append(.init(block: b.block, frame: CGRect(x: 0, y: y, width: width, height: b.frame.height)))
            y += b.frame.height
        }
        // The text after the kept part: its prose, then an open fence.
        let proseEnd = fence.open.map { o in
            // The fence line starts after the last line end before the body.
            var k = o.bodyStart - 1
            while k > kept, u[k - 1] != 0x0A { k -= 1 }
            return k
        } ?? u.count
        if proseEnd > kept {
            let prose = String(decoding: u[kept..<proseEnd], as: UTF8.self)
            for p in RowSizer.blocksLayout(prose, width: width, threadLinks: true).blocks { put(p) }
        }
        if let o = fence.open {
            let c = openCode(u, o)
            put(.init(block: .code(c), frame: CGRect(x: 0, y: 0, width: width, height: c.height)))
        }
        return BlocksLayout(blocks: out, media: nil, height: y)
    }

    /// The open fence's body as plain mono code; its size is the line count times the line height and the longest line
    /// times the mono advance, counted from the characters that came since the last frame.
    private mutating func openCode(_ u: [UInt8], _ o: MarkdownFence.Open) -> CodeLayout {
        if count.start != o.bodyStart { count = FenceCount(start: o.bodyStart, scanned: o.bodyStart) }
        var k = count.scanned
        while k < u.count {
            let b = u[k]
            if b == 0x0A { count.newlines += 1; count.cols = 0 }
            else if b & 0xC0 != 0x80 {
                count.cols += b == 0x09 ? 4 : 1
                count.lines = count.newlines + 1
                count.maxCols = max(count.maxCols, count.cols)
            }
            k += 1
        }
        count.scanned = u.count
        var raw = String(decoding: u[min(o.bodyStart, u.count)...], as: UTF8.self)
        while raw.hasSuffix("\n") { raw.removeLast() }
        let font = Theme.Font.code()
        let line = Theme.Text.code.lineHeight(for: font) ?? font.lineHeight
        let advance = ("0" as NSString).size(withAttributes: [.font: font]).width
        let size = count.lines == 0 ? .zero : CGSize(width: ceil(CGFloat(count.maxCols) * advance), height: ceil(CGFloat(count.lines) * line))
        return CodeLayout.plain(language: o.language, raw: raw, size: size)
    }
}
