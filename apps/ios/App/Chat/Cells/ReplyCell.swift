import UIKit
import DispatchKit

/// Markdown blocks at the full width of the list: a reply, and the body of a report card.
/// The views of each kind are kept and reused in order, so a reuse makes no new view in the common case.
final class BlocksView: UIView {
    private var texts: [TranscriptTextView] = []
    private var codes: [CodeBlockView] = []
    private var tables: [TableBlockView] = []
    private var rules: [UIView] = []
    private let media = MediaStripView()
    private var placed: BlocksLayout?

    override init(frame: CGRect) {
        super.init(frame: frame)
        addSubview(media)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The last text view (the live bubble puts its caret after it).
    private(set) var lastText: TranscriptTextView?

    func configure(_ layout: BlocksLayout, actions: TranscriptActions?) {
        placed = layout
        var t = 0, c = 0, b = 0, r = 0
        lastText = nil
        for p in layout.blocks {
            switch p.block {
            case .text(let s):
                if t == texts.count { let v = TranscriptTextView(); addSubview(v); texts.append(v) }
                let v = texts[t]; t += 1
                v.actions = actions
                if v.attributedText != s { v.attributedText = s }
                v.frame = p.frame
                v.isHidden = false
                lastText = v
            case .code(let code):
                if c == codes.count { let v = CodeBlockView(); addSubview(v); codes.append(v) }
                let v = codes[c]; c += 1
                v.frame = p.frame
                v.configure(code)
                v.isHidden = false
            case .table(let table):
                if b == tables.count { let v = TableBlockView(); addSubview(v); tables.append(v) }
                let v = tables[b]; b += 1
                v.frame = p.frame
                v.configure(table)
                v.isHidden = false
            case .rule:
                if r == rules.count { let v = UIView(); v.backgroundColor = Theme.Color.hair; addSubview(v); rules.append(v) }
                let v = rules[r]; r += 1
                v.frame = p.frame
                v.isHidden = false
            }
        }
        texts[t...].forEach { $0.isHidden = true }
        codes[c...].forEach { $0.isHidden = true }
        tables[b...].forEach { $0.isHidden = true }
        rules[r...].forEach { $0.isHidden = true }
        if let m = layout.media {
            media.isHidden = false
            media.frame = CGRect(x: 0, y: layout.height - m.size.height, width: bounds.width, height: m.size.height)
            media.configure(m, actions: actions)
        } else {
            media.isHidden = true
            media.configure(nil, actions: actions)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if let m = placed?.media, let h = placed?.height { media.frame = CGRect(x: 0, y: h - m.size.height, width: bounds.width, height: m.size.height) }
    }

    // MARK: VoiceOver: the blocks read as one text, in their order

    var spoken: String {
        var parts: [String] = []
        var t = 0, c = 0, b = 0
        for p in placed?.blocks ?? [] {
            switch p.block {
            case .text: if t < texts.count { parts.append(texts[t].attributedText.string) }; t += 1
            case .code: if c < codes.count, let s = codes[c].spoken { parts.append(s) }; c += 1
            case .table: if b < tables.count, let s = tables[b].spoken { parts.append(s) }; b += 1
            case .rule: break
            }
        }
        return (parts + media.spokenItems).joined(separator: "\n")
    }

    /// Each link ("Open <text>"), "Copy" of each code block, and "Open <file>" of each image or file.
    var spokenActions: [UIAccessibilityCustomAction] {
        let shownCodes = codes.filter { !$0.isHidden }
        let copies = shownCodes.enumerated().map { k, v in
            let a = v.copyAction
            if shownCodes.count > 1 { a.name = "Copy code \(k + 1)" }
            return a
        }
        return texts.filter { !$0.isHidden }.flatMap { $0.accessibilityCustomActions ?? [] } + copies + media.openActions
    }
}

/// A reply of Chat: Markdown blocks at full width in `body`. For VoiceOver the row is one element: its text, with
/// each link, each Copy and each file as an action.
final class ReplyCell: TranscriptCell {
    let blocks = BlocksView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.addSubview(blocks)
        isAccessibilityElement = true
    }

    override var accessibilityLabel: String? { get { blocks.spoken } set {} }
    override var accessibilityTraits: UIAccessibilityTraits { get { .staticText } set {} }
    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? { get { blocks.spokenActions } set {} }

    override func apply(_ layout: RowLayout) {
        guard case .blocks(let b) = layout.body else { blocks.isHidden = true; return }
        blocks.isHidden = false
        blocks.frame = CGRect(x: inset, y: 0, width: bounds.width - inset * 2, height: b.height)
        blocks.configure(b, actions: actions)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if case .blocks(let b) = rowLayout.body { blocks.frame = CGRect(x: inset, y: 0, width: bounds.width - inset * 2, height: b.height) }
    }
}
