import UIKit

/// Measures text with TextKit 1, off the main thread. Each call makes its own TextKit objects, so calls
/// from many threads at once are safe. The settings are those of `TranscriptTextView` (no inset, no
/// line fragment padding), so a measured height is the drawn height.
final class RowMeasurer: Sendable {
    func height(of text: NSAttributedString, width: CGFloat) -> CGFloat {
        size(of: text, width: width).height
    }

    /// The used size of the text in a box of `width` (the width of the longest line, rounded up).
    func size(of text: NSAttributedString, width: CGFloat) -> CGSize {
        guard text.length > 0 else { return .zero }
        let storage = NSTextStorage(attributedString: text)
        let container = NSTextContainer(size: CGSize(width: max(1, width), height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        let manager = NSLayoutManager()
        manager.addTextContainer(container)
        storage.addLayoutManager(manager)
        manager.ensureLayout(for: container)
        let used = manager.usedRect(for: container)
        return CGSize(width: ceil(used.width), height: ceil(used.height))
    }

    /// The size of a text that does not wrap (code, a table cell).
    func unwrapped(_ text: NSAttributedString) -> CGSize {
        size(of: text, width: 100_000)
    }
}
