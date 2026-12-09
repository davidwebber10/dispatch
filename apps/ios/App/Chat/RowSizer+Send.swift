import UIKit
import DispatchKit

// The rows of Task 26: a send with no row yet (the bubble of its row to be, and under it "Not sent" with Retry and
// Discard when it failed, or "Not confirmed" with Send again and Discard when the daemon may have it), and the line of a turn that failed (its error and Retry).

extension Theme.Metric {
    /// The gap between a bubble and its "Not sent" line.
    static let outboxStatusTop: CGFloat = 6
    /// The height of the Retry and Discard buttons under a bubble, and of the Retry of a failed turn.
    static let outboxButtonHeight: CGFloat = 30
    static let outboxButtonGap: CGFloat = 18
    static let outboxButtonPaddingH: CGFloat = 12
}

extension Theme.Text {
    static let outboxStatus = Theme.TextStyle(size: 13.5, weight: .regular)
    static let outboxButton = Theme.TextStyle(size: 13.5, weight: .semibold)
}

/// The "Not sent" line under a bubble: the text (it wraps, at the right), then Retry and Discard at the right.
struct SendStatusLayout {
    var text: NSAttributedString
    /// In the coordinates of the line (x from the row's content edge).
    var textFrame: CGRect
    var retryFrame: CGRect
    var discardFrame: CGRect
    var height: CGFloat

    static let retryTitle = "Retry", discardTitle = "Discard", sendAgainTitle = "Send again"

    /// "Send again" for a send that the daemon may have ("Not confirmed", in amber), else "Retry" ("Not sent", in red).
    static func retryTitle(_ state: PendingSend.State) -> String { state == .unknownResult ? sendAgainTitle : retryTitle }

    static func make(_ state: PendingSend.State, content: CGFloat) -> SendStatusLayout {
        let font = Theme.Text.outboxStatus.font()
        let p = NSMutableParagraphStyle()
        p.alignment = .right
        let color = state == .unknownResult ? Theme.Color.amber : Theme.Color.red
        let s = NSAttributedString(string: state.text ?? "", attributes: [.font: font, .foregroundColor: color, .paragraphStyle: p])
        let maxW = content * Theme.Metric.bubbleMaxWidth
        let size = RowSizer.measurer.size(of: s, width: maxW)
        let textFrame = CGRect(x: content - size.width, y: 0, width: size.width, height: size.height)
        let button = Theme.Text.outboxButton.font()
        let retryW = ceil((retryTitle(state) as NSString).size(withAttributes: [.font: button]).width)
        let discardW = ceil((discardTitle as NSString).size(withAttributes: [.font: button]).width)
        let y = textFrame.maxY
        let h = Theme.Metric.outboxButtonHeight
        let discard = CGRect(x: content - discardW, y: y, width: discardW, height: h)
        let retry = CGRect(x: discard.minX - Theme.Metric.outboxButtonGap - retryW, y: y, width: retryW, height: h)
        return SendStatusLayout(text: s, textFrame: textFrame, retryFrame: retry, discardFrame: discard, height: y + h)
    }
}

/// The line of a turn that failed: a box with a red hair line, the text at the left and Retry at the right.
struct TurnErrorLayout {
    var text: NSAttributedString
    var textFrame: CGRect
    var retryFrame: CGRect
    var height: CGFloat

    static func make(text: String, content: CGFloat) -> TurnErrorLayout {
        let s = NSAttributedString(string: text, attributes: [.font: Theme.Text.outboxStatus.font(), .foregroundColor: Theme.Color.text])
        let button = Theme.Text.outboxButton.font()
        let retryW = ceil((SendStatusLayout.retryTitle as NSString).size(withAttributes: [.font: button]).width) + Theme.Metric.outboxButtonPaddingH * 2
        let padH = Theme.Metric.cardPaddingH, padV = Theme.Metric.cardPaddingV
        let textW = max(1, content - padH * 2 - retryW - Theme.Metric.outboxButtonGap)
        let textH = RowSizer.measurer.height(of: s, width: textW)
        let inner = max(textH, Theme.Metric.outboxButtonHeight)
        let height = inner + padV * 2
        return TurnErrorLayout(text: s,
                               textFrame: CGRect(x: padH, y: padV + (inner - textH) / 2, width: textW, height: textH),
                               retryFrame: CGRect(x: content - padH - retryW, y: padV + (inner - Theme.Metric.outboxButtonHeight) / 2,
                                                  width: retryW, height: Theme.Metric.outboxButtonHeight),
                               height: height)
    }
}

extension RowSizer {
    /// A send: the layout of the `user` row that will confirm it (the same text, project name and media), so the row
    /// takes its place with no change of height. A send that is not sending adds the "Not sent" line.
    static func sendLayout(_ s: SendRow, width: CGFloat) -> RowLayout {
        let content = max(1, width - Theme.Metric.sidePadding * 2)
        let u = UserItem(i: -1, text: s.text, projectName: s.projectName, voice: false, images: s.images, files: s.files, clientId: s.clientId)
        var l = userLayout(u, content: content)
        if s.state.text != nil { l.height += Theme.Metric.outboxStatusTop + SendStatusLayout.make(s.state, content: content).height }
        return l
    }

    static func turnErrorLayout(_ text: String, width: CGFloat) -> RowLayout {
        let content = max(1, width - Theme.Metric.sidePadding * 2)
        return RowLayout(height: TurnErrorLayout.make(text: text, content: content).height, body: .quiet(text))
    }

    /// The text of the line of a failed turn (the web client's `TurnError`).
    static func turnErrorText(_ error: String?, retryError: String?) -> String {
        let line = "The last turn failed: \(error?.isEmpty == false ? error! : "unknown error")"
        return retryError.map { "\(line)\n\($0)" } ?? line
    }
}
