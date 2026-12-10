import UIKit

/// The reply that streams: the text so far as Markdown, the caret (9 by 19, `accent`) after its last
/// character, and the thinking text over it in `sec` italics. The caret is a view over the text, not a
/// character, so it never wraps a line: the reply row that replaces the bubble has the same height.
final class LiveBubbleCell: TranscriptCell {
    private let thinking = TranscriptTextView()
    private let blocks = BlocksView()
    private let caret = UIView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        caret.backgroundColor = Theme.Color.accent
        caret.layer.cornerRadius = Theme.Metric.caretRadius
        caret.isAccessibilityElement = false
        for v in [thinking, blocks, caret] { contentView.addSubview(v) }
        // VoiceOver does not read the reply piece by piece while it streams: one quiet element, and one announcement
        // ("Chat replied", ChatScreen) when the turn ends; the reply's row then reads the whole text.
        isAccessibilityElement = true
        accessibilityLabel = "Chat is replying"
        accessibilityTraits = .staticText
        accessibilityIdentifier = "live-reply"
    }

    override func apply(_ layout: RowLayout) {
        guard case .live(let l) = layout.body else { return }
        thinking.isHidden = l.thinking == nil
        if let t = l.thinking, thinking.attributedText != t { thinking.attributedText = t }
        blocks.frame = CGRect(origin: CGPoint(x: inset + l.blocksOrigin.x, y: l.blocksOrigin.y), size: CGSize(width: bounds.width - inset * 2, height: l.blocks.height))
        blocks.configure(l.blocks, actions: actions)
        placeViews()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        placeViews()
    }

    private func placeViews() {
        guard case .live(let l) = rowLayout.body else { return }
        thinking.frame = l.thinkingFrame.offsetBy(dx: inset, dy: 0)
        blocks.frame = CGRect(origin: CGPoint(x: inset + l.blocksOrigin.x, y: l.blocksOrigin.y), size: CGSize(width: bounds.width - inset * 2, height: l.blocks.height))
        let size = CGSize(width: Theme.Metric.caretWidth, height: Theme.Metric.caretHeight)
        // After the last character of the last text block. While a code block, a table or a rule is the last
        // block, no caret: a caret on a line of its own would change the height of the row.
        caret.isHidden = false
        if let last = l.blocks.blocks.last?.block, !isText(last) { caret.isHidden = true; return }
        if let text = blocks.lastText, case .text? = l.blocks.blocks.last?.block, text.textStorage.length > 0 {
            let lm = text.layoutManager
            lm.ensureLayout(for: text.textContainer)
            let glyph = lm.glyphIndexForCharacter(at: text.textStorage.length - 1)
            var line = lm.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            let used = lm.lineFragmentUsedRect(forGlyphAt: glyph, effectiveRange: nil)
            line.size.width = used.width
            let x = min(used.maxX + 2, text.bounds.width - size.width)
            let origin = text.convert(CGPoint(x: x, y: line.maxY - (line.height - size.height) / 2 - size.height), to: contentView)
            caret.frame = CGRect(origin: origin, size: size)
        } else {
            // No reply text yet: the caret at the start of the bubble's line.
            let lineH = MarkdownRenderer.Style.base().para.maximumLineHeight
            let y = l.blocks.height > 0 ? blocks.frame.maxY - lineH : (l.thinking == nil ? 0 : thinking.frame.maxY - lineH)
            caret.frame = CGRect(x: inset, y: max(0, y) + (lineH - size.height) / 2, width: size.width, height: size.height)
        }
    }

    private func isText(_ b: BlocksLayout.Prepared) -> Bool { if case .text = b { return true } else { return false } }
}
