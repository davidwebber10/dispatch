import UIKit
import DispatchKit

/// A send with no row yet (Task 26). While it sends it is the owner's bubble as its row will draw it, at the same
/// place and the same size, so the row takes its place with no flash and no jump. A send that failed has "Not sent" in
/// red under the bubble, with Retry and Discard; one whose result is unknown has "Not confirmed" in amber, with Send
/// again and Discard. The app never sends it again by itself.
final class PendingBubbleCell: UserBubbleCell {
    private let status = UILabel()
    private let retry = OutboxButton(type: .system)
    private let discard = OutboxButton(type: .system)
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
            b.titleLabel?.adjustsFontForContentSizeCategory = true
            b.setTitleColor(color, for: .normal)
            b.tintColor = color
            b.contentHorizontalAlignment = .right
            b.accessibilityIdentifier = id
            b.accessibilityLabel = title
        }
        retry.addAction(UIAction { [weak self] _ in self?.onRetry?() }, for: .primaryActionTriggered)
        discard.addAction(UIAction { [weak self] _ in self?.onDiscard?() }, for: .primaryActionTriggered)
        for v in [status, retry, discard] { contentView.addSubview(v) }
        // Its bubble ("You: <text>"), the status and Retry and Discard are elements of their own.
        isAccessibilityElement = false
    }

    override var accessibilityLabel: String? { get { nil } set {} }
    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? { get { nil } set {} }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The send's state. Called by the controller after `configure`.
    func show(_ s: SendRow?) {
        send = s
        let text = s?.state.text
        statusLayout = s.flatMap { s in text.map { _ in SendStatusLayout.make(s.state, content: max(1, bounds.width - inset * 2)) } }
        status.attributedText = statusLayout?.text
        if let s {
            let title = SendStatusLayout.retryTitle(s.state)
            retry.setTitle(title, for: .normal)
            retry.accessibilityLabel = title
        }
        for v in [status, retry, discard] { v.isHidden = text == nil }
        accessibilityIdentifier = s.map { "pending:\($0.clientId)" }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let state = send?.state, state.text != nil else { return }
        let content = max(1, bounds.width - inset * 2)
        if statusLayout == nil || statusLayout?.textFrame.maxX != content { statusLayout = SendStatusLayout.make(state, content: content) }
        guard let l = statusLayout else { return }
        let top = bounds.height - l.height
        status.frame = l.textFrame.offsetBy(dx: inset, dy: top)
        retry.frame = l.retryFrame.offsetBy(dx: inset, dy: top)
        discard.frame = l.discardFrame.offsetBy(dx: inset, dy: top)
    }
}
