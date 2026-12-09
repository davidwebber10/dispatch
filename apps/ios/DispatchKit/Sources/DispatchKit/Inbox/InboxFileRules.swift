import Foundation

// The rules of a file or a picture of an Inbox item on the phone (review G7): a file goes to disk (never whole into
// memory) up to 200 MB, and a picture decodes at 4,096 pixels on its long side at most.
extension InboxItem {
    /// The most bytes that the phone loads for one file.
    public static let fileLimit = 200 * 1024 * 1024
    public static let fileTooLargeText = "This file is too large to open on the iPhone."

    /// True when the file must not load: the size of the list, the answer's `Content-Length` (-1 or nil when there is
    /// none), or the bytes that came are above `fileLimit`.
    public static func fileTooLarge(declared: Int, expected: Int64?, received: Int64) -> Bool {
        let limit = Int64(fileLimit)
        return Int64(declared) > limit || (expected ?? -1) > limit || received > limit
    }

    /// The line while a file loads.
    public static func progressText(received: Int64, expected: Int64?) -> String {
        guard received > 0 else { return "Loading…" }
        let r = size(Int(received))
        guard let e = expected, e > 0 else { return "Loading… \(r)" }
        return "Loading… \(r) of \(size(Int(e)))"
    }

    /// The long side of a picture on screen: its own, at most 4,096 pixels.
    public static let imageMaxSide = 4_096

    public static func imageDecodeSide(width: Int, height: Int) -> Int { max(1, min(imageMaxSide, max(width, height))) }

    /// The pager keeps the picture on screen and its two neighbours decoded; the others are let go.
    public static func pagerKeeps(_ index: Int, current: Int) -> Bool { abs(index - current) <= 1 }
}
