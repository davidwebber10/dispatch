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
        case .day(let label):
            return RowLayout(height: ceil(Theme.Font.dayLabel().lineHeight), body: .day(label))
        case .item(let item):
            return itemLayout(item, content: content)
        case .fold(let fold, let open):
            return RowLayout(height: FoldLayout.height, body: .fold(FoldLayout(fold: fold, open: open)))
        // MARK: Send
        case .send(let s):
            return sendLayout(s, width: width)
        case .turnError(let text):
            return turnErrorLayout(text, width: width)
        case .step(let call, _, let rail):
            return RowLayout(height: Theme.Metric.stepRowHeight, body: .step(.make(callID: call.id, view: describeCall(call), rail: rail)))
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
            let b = blocksLayout(text, width: content, images: images, files: files)
            return RowLayout(height: b.height, body: .blocks(b))
        case .started(let s): return cardLayout(.started(s), content: content)
        case .work(let w): return cardLayout(.work(w), content: content)
        case .note(_, let text): return quiet(text)
        case .recalled(_, let text): return quiet(text)
        case .tool:
            // A tool call is drawn in its fold.
            return .empty
        case .loneResult(_, let result):
            return RowLayout(height: Theme.Metric.stepRowHeight, body: .step(.make(callID: nil, view: loneResultView(result), rail: .none)))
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

    static func blocksLayout(_ markdown: String, width: CGFloat, images: [String] = [], files: [String] = []) -> BlocksLayout {
        var placed: [BlocksLayout.Placed] = []
        var y: CGFloat = 0
        for block in MarkdownRenderer.blocks(markdown) {
            if !placed.isEmpty { y += Theme.Metric.paragraphGap }
            let prepared: BlocksLayout.Prepared
            let h: CGFloat
            switch block {
            case .text(let s):
                prepared = .text(s); h = measurer.height(of: s, width: width)
            case .code(let language, let text):
                let c = CodeLayout.make(language: language, raw: text, measurer: measurer)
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
        let b = blocksLayout(text, width: content)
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
            .font: font, .foregroundColor: Theme.Color.text, .paragraphStyle: p,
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
        let inner = content - Theme.Metric.cardPaddingH * 2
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
            let b = blocksLayout(w.body, width: inner)
            body = b.height > 0 ? b : nil
        }
        let head = max(Theme.Metric.cardGlyph, ceil(Theme.Font.cardTitle().lineHeight) + Theme.Metric.cardSubTop + ceil(Theme.Font.cardSub().lineHeight))
        var h = Theme.Metric.cardPaddingV * 2 + head
        let bodyOrigin = CGPoint(x: Theme.Metric.cardPaddingH, y: Theme.Metric.cardPaddingV + head + Theme.Metric.cardBodyTop)
        if let body { h += Theme.Metric.cardBodyTop + body.height }
        return RowLayout(height: h, body: .card(CardLayout(kind: kind, title: title, subtitle: subtitle, pulse: pulse, icon: icon,
                                                          cardFrame: CGRect(x: 0, y: 0, width: content, height: h), body: body, bodyOrigin: bodyOrigin)))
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
