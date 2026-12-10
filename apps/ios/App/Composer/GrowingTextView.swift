import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The text of the composer: a `UITextView` that grows from 1 line to `Theme.Metric.composerMaxLines`
/// lines and then scrolls, with the placeholder "Message". A key press does no more than the text view's
/// own work and one write of the binding. The keyboard's dictation is the keyboard's own; the composer's microphone
/// button puts its text at the caret of `caret`.
struct GrowingTextView: UIViewRepresentable {
    @Binding var text: String
    /// A paste of an image or a file (Task 24). Nil: the text view pastes as usual.
    var onPasteItems: (@MainActor ([NSItemProvider]) -> Void)?
    /// The caret, kept outside the view: a text view made again (after a dictation row) gets its caret back.
    var caret: CaretBox?

    func makeCoordinator() -> Coordinator { Coordinator(text: $text, caret: caret) }

    func makeUIView(context: Context) -> ComposerTextView {
        let v = ComposerTextView()
        v.delegate = context.coordinator
        v.backgroundColor = .clear
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.isScrollEnabled = false
        v.showsVerticalScrollIndicator = true
        v.keyboardAppearance = .dark
        v.tintColor = Theme.Color.accent
        v.typingAttributes = ComposerTextView.attributes
        v.font = ComposerTextView.font
        v.textColor = Theme.Color.text
        v.adjustsFontForContentSizeCategory = true
        v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        v.setContentHuggingPriority(.defaultLow, for: .horizontal)
        v.accessibilityLabel = "Message"
        v.accessibilityIdentifier = "composer-text"
        v.onPasteItems = onPasteItems
        v.set(text)
        context.coordinator.restoreCaret(v)
        return v
    }

    func updateUIView(_ v: ComposerTextView, context: Context) {
        context.coordinator.text = $text
        context.coordinator.caret = caret
        v.onPasteItems = onPasteItems
        context.coordinator.apply(text, to: v)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView v: ComposerTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? v.bounds.width
        guard width > 0 else { return nil }
        let line = ComposerTextView.lineHeight
        let fit = v.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let most = line * CGFloat(Theme.Metric.composerMaxLines)
        let scrolls = fit > most + 0.5
        if v.isScrollEnabled != scrolls { v.isScrollEnabled = scrolls }
        return CGSize(width: width, height: max(line, min(fit, most)).rounded(.up))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var text: Binding<String>
        var caret: CaretBox?
        init(text: Binding<String>, caret: CaretBox? = nil) { self.text = text; self.caret = caret }

        /// The model's texts of before the view's own changes that the model's updates have not yet caught up with
        /// (several fast keys can give several). Empty once an update shows the view's text.
        private var passed: [String] = []

        /// The text of the model, in `updateUIView`. A text that the view already shows, or the model's text of
        /// before the view's own last change (an update that SwiftUI runs with the old value, seen 2026-12-09), is
        /// not written back: a write puts the caret at the end. Any other text is a new text of the model (a picked
        /// slash command, a cleared field after a send, a restored draft): it is set and the caret goes to the end.
        /// While an input method composes (marked text), nothing is set.
        func apply(_ value: String, to v: ComposerTextView) {
            if v.text == value { passed.removeAll(); return }
            if passed.contains(value) { return }
            guard v.markedTextRange == nil else { return }
            passed.removeAll()
            v.set(value)
            if caret?.next != nil { restoreCaret(v) }
        }

        /// The caret of the box: the one that a dictation asks for, else the last one (a text view made again).
        func restoreCaret(_ v: ComposerTextView) {
            guard let caret, let want = caret.next ?? caret.location else { return }
            caret.next = nil
            let length = (v.text as NSString).length
            v.selectedRange = NSRange(location: min(max(0, want), length), length: 0)
            caret.location = v.selectedRange.location
        }

        func textViewDidChangeSelection(_ v: UITextView) {
            caret?.location = v.selectedRange.location + v.selectedRange.length
        }

        func textViewDidChange(_ v: UITextView) {
            (v as? ComposerTextView)?.updatePlaceholder()
            if passed.count == 64 { passed.removeFirst() }
            passed.append(text.wrappedValue)
            text.wrappedValue = v.text
            v.invalidateIntrinsicContentSize()
        }
    }
}

/// The text view of the composer, with its placeholder and the paste of images and files.
final class ComposerTextView: UITextView {
    var onPasteItems: (@MainActor ([NSItemProvider]) -> Void)?
    /// The general pasteboard (a test gives its own).
    var pasteboard = UIPasteboard.general
    private let placeholder = UILabel()

    static var font: UIFont { Theme.Text.composerText.font() }
    static var lineHeight: CGFloat { (Theme.Text.composerText.lineHeight(for: font) ?? font.lineHeight).rounded(.up) }
    static var attributes: [NSAttributedString.Key: Any] {
        let f = font
        let p = NSMutableParagraphStyle()
        p.minimumLineHeight = lineHeight
        p.maximumLineHeight = lineHeight
        return [.font: f, .foregroundColor: Theme.Color.text, .kern: Theme.Text.composerText.kern(for: f), .paragraphStyle: p]
    }

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholder.text = "Message"
        placeholder.font = Self.font
        placeholder.textColor = Theme.Color.dim
        placeholder.adjustsFontForContentSizeCategory = true
        placeholder.isAccessibilityElement = false
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: leadingAnchor),
            placeholder.centerYAnchor.constraint(equalTo: topAnchor, constant: Self.lineHeight / 2),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// Sets the text with the attributes of the composer (a programmatic set loses the typing attributes).
    /// The caret goes to the end.
    func set(_ value: String) {
        attributedText = NSAttributedString(string: value, attributes: Self.attributes)
        selectedRange = NSRange(location: (value as NSString).length, length: 0)
        typingAttributes = Self.attributes
        updatePlaceholder()
        invalidateIntrinsicContentSize()
    }

    func updatePlaceholder() { placeholder.isHidden = !text.isEmpty }

    // MARK: Paste of an image or a file

    /// The types that a paste adds as an attachment. A check of the types does not read the pasteboard,
    /// so it shows no paste prompt; the read is in `paste(_:)`, which the owner starts.
    static let pasteTypes = ["public.image", "com.adobe.pdf", "public.json", "public.comma-separated-values-text", "net.daringfireball.markdown", "public.file-url"]

    private var pasteHasItems: Bool {
        pasteboard.hasImages || pasteboard.contains(pasteboardTypes: Self.pasteTypes)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), onPasteItems != nil, pasteHasItems { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    /// Images and files become attachments; a text of the same paste goes into the box (both are kept).
    override func paste(_ sender: Any?) {
        if let onPasteItems, pasteHasItems {
            onPasteItems(pasteboard.itemProviders)
            // Plain text items only: the path of a pasted file or the address of a pasted image is not the owner's text.
            let text = pasteboard.items.compactMap { $0[UTType.utf8PlainText.identifier] as? String }.joined(separator: "\n")
            if !text.isEmpty { insertText(text) }
            return
        }
        super.paste(sender)
    }
}
