import Foundation

/// The scroll rules of the transcript, with no view: where the bottom is, where the rows go after older
/// rows come in at the top, and when to ask for older rows.
public enum ScrollRule {
    /// The bottom of the rows shows, within `slack` points. A list shorter than the view is at its bottom.
    public static func isAtBottom(offsetY: Double, viewHeight: Double, contentHeight: Double, slack: Double = 40) -> Bool {
        offsetY + viewHeight >= contentHeight - slack
    }

    /// The offset that keeps the rows on screen where they were after rows were put before them.
    public static func offsetAfterPrepend(offsetY: Double, oldContentHeight: Double, newContentHeight: Double) -> Double {
        offsetY + (newContentHeight - oldContentHeight)
    }

    /// The top of the list is near: load the page before the first row.
    /// How far from the top the transcript asks for the older page: a fast fling (5,000 pt/s) has half a second for it.
    public static let olderLead: Double = 2500

    public static func shouldLoadOlder(offsetY: Double, threshold: Double = 600) -> Bool {
        offsetY < threshold
    }
}
