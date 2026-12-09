import UIKit
import DispatchKit

/// A send with no row yet (Task 26). While it sends it is the owner's bubble as its row will draw it, at the same
/// place and the same size, so the row takes its place with no flash and no jump. A send that failed, or whose result
/// is unknown, has "Not sent" in red under the bubble, with Retry and Discard. The app never sends it again by itself.
final class PendingBubbleCell: UserBubbleCell {
    private let status = UILabel()
    private let retry = UIButton(type: .system)
    private let discard = UIButton(type: .system)
    private var statusLayout: SendStatusLayout?

    private(set) var send: SendRow?
    var onRetry: (() -> Void)?
    var onDiscard: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        status.numberOfLines = 0
        status.accessibilityIdentifier = "send-status"
        for (b, title, color, id) in [(retry, SendStatusLayout.retryTitle, Theme.Color.accent, "send-retry"),
                                      (discard, SendStatusLayout.discardTitle, Theme.Color.sec, "send-discard")] {
            b.setTitle(title, for: .normal)
            b.titleLabel?.font = Theme.Text.outboxButton.font()
            b.setTitleColor(color, for: .normal)
            b.tintColor = color
            b.contentHorizontalAlignment = .right
            b.accessibilityIdentifier = id
            b.accessibilityLabel = title
        }
        retry.addAction(UIAction { [weak self] _ in self?.onRetry?() }, for: .primaryActionTriggered)
        discard.addAction(UIAction { [weak self] _ in self?.onDiscard?() }, for: .primaryActionTriggered)
        for v in [status, retry, discard] { contentView.addSubview(v) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The send's state. Called by the controller after `configure`.
    func show(_ s: SendRow?) {
        send = s
        let text = s?.state.text
        statusLayout = text.map { SendStatusLayout.make(text: $0, content: max(1, bounds.width - inset * 2)) }
        status.attributedText = statusLayout?.text
        for v in [status, retry, discard] { v.isHidden = text == nil }
        accessibilityIdentifier = s.map { "pending:\($0.clientId)" }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let text = send?.state.text else { return }
        let content = max(1, bounds.width - inset * 2)
        if statusLayout == nil || statusLayout?.textFrame.maxX != content { statusLayout = SendStatusLayout.make(text: text, content: content) }
        guard let l = statusLayout else { return }
        let top = bounds.height - l.height
        status.frame = l.textFrame.offsetBy(dx: inset, dy: top)
        retry.frame = l.retryFrame.offsetBy(dx: inset, dy: top)
        discard.frame = l.discardFrame.offsetBy(dx: inset, dy: top)
    }
}
