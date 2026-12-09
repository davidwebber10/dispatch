import UIKit
import DispatchKit

/// The line after a turn that failed: its error and Retry (`POST /api/endless/retry`). A turn that was interrupted
/// (Stop) has no such line.
final class TurnErrorCell: TranscriptCell {
    private let box = UIView()
    private let label = UILabel()
    private let retry = OutboxButton(type: .system)
    private var errorLayout: TurnErrorLayout?
    var onRetry: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        box.layer.borderColor = Theme.Color.red.cgColor
        box.layer.borderWidth = Theme.Metric.hairline
        box.layer.cornerRadius = Theme.Metric.cardRadius
        box.layer.cornerCurve = .continuous
        label.numberOfLines = 0
        label.accessibilityIdentifier = "turn-error"
        retry.setTitle(SendStatusLayout.retryTitle, for: .normal)
        retry.titleLabel?.font = Theme.Text.outboxButton.font()
        retry.titleLabel?.adjustsFontForContentSizeCategory = true
        retry.setTitleColor(Theme.Color.text, for: .normal)
        retry.backgroundColor = Theme.Color.raised2
        retry.layer.cornerRadius = Theme.Metric.outboxButtonHeight / 2
        retry.accessibilityIdentifier = "turn-retry"
        retry.addAction(UIAction { [weak self] _ in self?.onRetry?() }, for: .primaryActionTriggered)
        contentView.addSubview(box)
        box.addSubview(label)
        box.addSubview(retry)
    }

    override func apply(_ layout: RowLayout) {
        guard case .quiet(let text) = layout.body else { return }
        errorLayout = TurnErrorLayout.make(text: text, content: max(1, bounds.width - inset * 2))
        label.attributedText = errorLayout?.text
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard case .quiet(let text) = rowLayout.body else { return }
        let content = max(1, bounds.width - inset * 2)
        if errorLayout?.retryFrame.maxX != content - Theme.Metric.cardPaddingH {
            errorLayout = TurnErrorLayout.make(text: text, content: content)
            label.attributedText = errorLayout?.text
        }
        guard let l = errorLayout else { return }
        box.frame = CGRect(x: inset, y: 0, width: content, height: l.height)
        label.frame = l.textFrame
        retry.frame = l.retryFrame
    }
}
