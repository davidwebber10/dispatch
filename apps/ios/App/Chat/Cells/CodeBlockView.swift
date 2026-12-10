import UIKit
import DispatchKit

/// A code block (`.pre`): the language and "Copy" in a header; the text scrolls sideways and does not wrap.
final class CodeBlockView: UIView {
    private let language = UILabel()
    private let copyButton = UIButton(type: .system)
    private let header = UIView()
    private let rule = UIView()
    private let scroll = UIScrollView()
    private let text = TranscriptTextView()
    private var layoutInfo: CodeLayout?
    private var copiedTask: Task<Void, Never>?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.Color.surface
        layer.cornerRadius = Theme.Metric.codeRadius
        layer.cornerCurve = .continuous
        layer.borderWidth = Theme.Metric.hairline
        layer.borderColor = Theme.Color.hair.cgColor
        clipsToBounds = true
        language.font = Theme.Font.codeHeader()
        language.adjustsFontForContentSizeCategory = true
        language.textColor = Theme.Color.dim
        rule.backgroundColor = Theme.Color.hair
        var config = UIButton.Configuration.plain()
        config.contentInsets = .zero
        config.imagePadding = Theme.Metric.codeCopyGap
        config.baseForegroundColor = Theme.Color.sec
        config.image = IconName.copy.image.resized(to: Theme.Metric.codeCopyIcon)
        copyButton.configuration = config
        setCopyTitle("Copy")
        copyButton.addAction(UIAction { [weak self] _ in self?.copy() }, for: .primaryActionTriggered)
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.alwaysBounceHorizontal = false
        scroll.isScrollEnabled = true
        scroll.addSubview(text)
        for v in [header, rule, scroll] { addSubview(v) }
        header.addSubview(language)
        header.addSubview(copyButton)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func setCopyTitle(_ title: String) {
        var c = copyButton.configuration
        c?.attributedTitle = AttributedString(title, attributes: AttributeContainer([.font: Theme.Font.codeCopy()]))
        copyButton.configuration = c
        copyButton.accessibilityLabel = title
    }

    func configure(_ code: CodeLayout) {
        layoutInfo = code
        let lang = (code.language ?? "").uppercased()
        language.attributedText = NSAttributedString(string: lang, attributes: [.font: Theme.Font.codeHeader(), .foregroundColor: Theme.Color.dim,
                                                                               .kern: 0.06 * Theme.Font.codeHeader().pointSize])
        if text.attributedText != code.text { text.attributedText = code.text }
        copiedTask?.cancel()
        setCopyTitle("Copy")
        scroll.contentOffset = .zero
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let code = layoutInfo else { return }
        let w = bounds.width
        let hh = code.headerHeight - Theme.Metric.hairline
        header.frame = CGRect(x: 0, y: 0, width: w, height: hh)
        rule.frame = CGRect(x: 0, y: hh, width: w, height: Theme.Metric.hairline)
        let copySize = copyButton.sizeThatFits(CGSize(width: w, height: hh))
        copyButton.frame = CGRect(x: w - Theme.Metric.codeHeaderTrailing - copySize.width, y: (hh - copySize.height) / 2, width: copySize.width, height: copySize.height)
        language.frame = CGRect(x: Theme.Metric.codePaddingH, y: 0, width: max(0, copyButton.frame.minX - Theme.Metric.codePaddingH - 8), height: hh)
        scroll.frame = CGRect(x: 0, y: code.headerHeight, width: w, height: bounds.height - code.headerHeight)
        text.frame = CGRect(x: Theme.Metric.codePaddingH, y: Theme.Metric.codePaddingV, width: code.textSize.width + 1, height: code.textSize.height)
        scroll.contentSize = CGSize(width: code.textSize.width + 1 + Theme.Metric.codePaddingH * 2, height: scroll.frame.height)
    }

    /// VoiceOver (the row is one element): "Code, <language>", then the code.
    var spoken: String? {
        guard let code = layoutInfo else { return nil }
        let lang = code.language.flatMap { $0.isEmpty ? nil : $0 }
        return (lang.map { "Code, \($0)" } ?? "Code") + ". " + code.raw
    }
    /// The action "Copy" of the row (the code block's button as a VoiceOver action).
    var copyAction: UIAccessibilityCustomAction {
        UIAccessibilityCustomAction(name: "Copy") { [weak self] _ in self?.copy(); return self != nil }
    }

    private func copy() {
        guard let raw = layoutInfo?.raw else { return }
        UIPasteboard.general.string = raw
        setCopyTitle("Copied")
        copiedTask?.cancel()
        copiedTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled else { return }
            self?.setCopyTitle("Copy")
        }
    }
}

extension UIImage {
    /// The image drawn at a square size, keeping its rendering mode (a template takes its view's tint).
    func resized(to side: CGFloat) -> UIImage {
        let r = UIGraphicsImageRenderer(size: CGSize(width: side, height: side))
        return r.image { _ in draw(in: CGRect(x: 0, y: 0, width: side, height: side)) }.withRenderingMode(renderingMode)
    }
}
