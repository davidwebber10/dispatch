import UIKit
import DispatchKit

/// What a cell asks of the transcript.
@MainActor protocol TranscriptActions: AnyObject {
    /// A tap on an image or a file: Quick Look.
    func openMedia(_ name: String, from view: UIView)
    /// A tap on a thread card, on a report card, on "Open thread" or on a thread link: the thread's page.
    /// `projectId`: the project when the caller knows it (the Mac is asked for the thread first).
    func openThread(terminalId: String, projectId: String?)
    /// A tap on the head of a long report or notice card: it opens or closes.
    func toggleReport(_ item: WorkItem)
    /// The image of a media file, small (nil while it loads; `done` runs when it is there).
    func thumbnail(_ name: String, done: @escaping @MainActor (UIImage?) -> Void)
}

/// The base of each transcript cell: the layout gives its size, so it skips the Auto Layout fit, and it
/// places its views by hand from the `RowLayout`.
class TranscriptCell: UICollectionViewCell {
    weak var actions: TranscriptActions?
    private(set) var rowLayout = RowLayout.empty

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentView.backgroundColor = .clear
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Takes a measured row. Subclasses draw it in `apply(_:)` and place their views in `layoutSubviews`.
    func configure(_ layout: RowLayout, actions: TranscriptActions?) {
        rowLayout = layout
        self.actions = actions
        apply(layout)
        setNeedsLayout()
    }

    func apply(_ layout: RowLayout) {}

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        layoutAttributes
    }

    /// The x of the row's content (the side padding of the list).
    var inset: CGFloat { Theme.Metric.sidePadding }
}

/// A row this version does not draw: height 0, nothing in it.
final class EmptyCell: TranscriptCell {}

/// Selectable text that does not scroll and is not editable, with TextKit 1 so that `RowMeasurer` gives its
/// height. Inline code gets a rounded background (radius 6). VoiceOver reads it as static text.
final class TranscriptTextView: UITextView, UITextViewDelegate {
    init() {
        let storage = NSTextStorage()
        let manager = RoundedBackgroundLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        manager.addTextContainer(container)
        storage.addLayoutManager(manager)
        super.init(frame: .zero, textContainer: container)
        isEditable = false
        isSelectable = true
        isScrollEnabled = false
        textContainerInset = .zero
        backgroundColor = .clear
        dataDetectorTypes = []
        linkTextAttributes = [.foregroundColor: Theme.Color.accent]
        tintColor = Theme.Color.accent
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        isAccessibilityElement = true
        delegate = self
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The transcript, for a link to a thread (`ThreadLink`). Nil: such a link opens nothing.
    weak var actions: TranscriptActions? {
        didSet { if actions !== oldValue { accessibilityCustomActions = Self.linkActions(attributedText, actions: actions) } }
    }

    // MARK: VoiceOver (review D11g): the row reads as one text, so each link of it is a custom action ("Open <text>").

    override var attributedText: NSAttributedString! {
        didSet { accessibilityCustomActions = Self.linkActions(attributedText, actions: actions) }
    }

    static func linkActions(_ text: NSAttributedString?, actions: TranscriptActions? = nil) -> [UIAccessibilityCustomAction]? {
        guard let text, text.length > 0 else { return nil }
        var out: [UIAccessibilityCustomAction] = []
        text.enumerateAttribute(.link, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            let url = (value as? URL) ?? (value as? String).flatMap(URL.init(string:))
            guard let url, route(url, actions: actions) != nil else { return }
            let words = text.attributedSubstring(from: range).string.trimmingCharacters(in: .whitespacesAndNewlines)
            out.append(UIAccessibilityCustomAction(name: "Open \(words.isEmpty ? url.absoluteString : words)") { [weak actions] _ in
                open(url, actions: actions)
            })
        }
        return out.isEmpty ? nil : out
    }

    // MARK: Links (review D6): a tap opens a web link only through `LinkPolicy.open`, which checks its scheme again, and a
    // thread link only through the transcript's own action. Nothing else opens.

    /// Where a link goes: the system (http, https, mailto), the transcript (a thread of the Mac), or nowhere (nil).
    enum LinkRoute: Equatable { case web(URL), thread(ThreadLink) }

    static func route(_ url: URL, actions: TranscriptActions?) -> LinkRoute? {
        if LinkPolicy.allows(url) { return .web(url) }
        if actions != nil, let link = ThreadLink(url: url) { return .thread(link) }
        return nil
    }

    /// Opens a link by its route. False: it opens nothing.
    @discardableResult static func open(_ url: URL, actions: TranscriptActions?) -> Bool {
        switch route(url, actions: actions) {
        case .web(let url): LinkPolicy.open(url); return true
        case .thread(let link): actions?.openThread(terminalId: link.thread, projectId: link.project); return true
        case nil: return false
        }
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        return linkAction(url)
    }

    func textView(_ textView: UITextView, menuConfigurationFor textItem: UITextItem, defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
        // A thread link has no menu either: the system's "Open Link" would go past the route.
        if case .link(let url) = textItem.content, !LinkPolicy.allows(url) { return nil }
        return UITextItem.MenuConfiguration(menu: defaultMenu)
    }

    /// The action of a tap on a link: nil for a target that may not open.
    func linkAction(_ url: URL) -> UIAction? {
        guard Self.route(url, actions: actions) != nil else { return nil }
        return UIAction { [weak self] _ in Self.open(url, actions: self?.actions) }
    }

    /// Words before the text for VoiceOver ("You: " in the owner's bubble).
    var spokenPrefix = ""

    override var accessibilityTraits: UIAccessibilityTraits { get { .staticText } set {} }
    override var accessibilityLabel: String? { get { spokenPrefix + attributedText.string } set {} }
    override var accessibilityValue: String? { get { nil } set {} }
}

/// Draws a background colour of the text with round corners, at the height of its own font (inline code).
final class RoundedBackgroundLayoutManager: NSLayoutManager {
    override func fillBackgroundRectArray(_ rectArray: UnsafePointer<CGRect>, count rectCount: Int, forCharacterRange charRange: NSRange, color: UIColor) {
        guard let storage = textStorage, charRange.location < storage.length else {
            return super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: color)
        }
        let font = storage.attribute(.font, at: charRange.location, effectiveRange: nil) as? UIFont ?? Theme.Font.inlineCode()
        let shift = storage.attribute(.baselineOffset, at: charRange.location, effectiveRange: nil) as? CGFloat ?? 0
        let h = ceil(font.lineHeight) + 4
        color.setFill()
        for k in 0..<rectCount {
            let r = rectArray[k]
            // The line box is taller than the code's font: the background sits around the glyphs, at the line's bottom less the shift.
            let box = CGRect(x: r.minX, y: r.maxY - h - shift + 1, width: r.width, height: h)
            UIBezierPath(roundedRect: box, cornerRadius: Theme.Metric.inlineCodeRadius).fill()
        }
    }
}
