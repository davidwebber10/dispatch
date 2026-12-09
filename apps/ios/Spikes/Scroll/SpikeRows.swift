import UIKit

enum RowKind: Sendable { case reply, user, fold, code, card }

/// One row of the spike transcript. Immutable; the attributed text is shared by the cell and
/// by `RowMeasurer` (off the main thread), hence `@unchecked Sendable`.
struct SpikeRow: @unchecked Sendable {
    let id: Int
    let kind: RowKind
    let text: NSAttributedString
    /// Step rows of an open fold (empty when the fold is closed or the row is not a fold).
    let steps: [String]
}

/// The geometry that the cell and the measured layout share.
enum RowStyle {
    static let stepHeight: CGFloat = 38

    /// The label's insets inside the cell.
    static func insets(_ kind: RowKind) -> UIEdgeInsets {
        switch kind {
        case .reply, .fold: UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 16)
        case .user: UIEdgeInsets(top: 14, left: 74, bottom: 14, right: 26)
        case .code, .card: UIEdgeInsets(top: 16, left: 26, bottom: 16, right: 26)
        }
    }

    static func textWidth(_ kind: RowKind, cellWidth: CGFloat) -> CGFloat {
        let i = insets(kind)
        return cellWidth - i.left - i.right
    }

    static func height(_ row: SpikeRow, textHeight: CGFloat) -> CGFloat {
        let i = insets(row.kind)
        return textHeight + i.top + i.bottom + CGFloat(row.steps.count) * stepHeight
    }
}

/// 2,000 rows from a fixed seed: 40% reply text of 1 to 12 lines, 20% user bubbles, 25% fold
/// rows of two lines, 10% code blocks of 3 to 30 lines, 5% cards. One row in 10 (id % 10 == 5)
/// is an open fold with 200 step rows of 38 pt.
enum SpikeRows {
    static func make(count: Int = 2_000, seed: UInt64 = 42) -> [SpikeRow] {
        var rng = SplitMix64(seed: seed)
        let words = ["the", "daemon", "socket", "reply", "thread", "build", "commit", "fold", "token",
                     "status", "layout", "frame", "scroll", "budget", "cache", "store", "row", "cell",
                     "measure", "height", "width", "text", "swift", "phone", "chat", "inbox", "voice"]
        func sentence(chars: Int) -> String {
            var out = ""
            while out.count < chars { out += words[Int(rng.next() % UInt64(words.count))] + " " }
            return out
        }
        let body = UIFont.preferredFont(forTextStyle: .body)
        let sub = UIFont.preferredFont(forTextStyle: .subheadline)
        let mono = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        func attr(_ s: String, _ font: UIFont) -> NSAttributedString {
            NSAttributedString(string: s, attributes: [.font: font, .foregroundColor: UIColor.label])
        }

        var rows: [SpikeRow] = []
        rows.reserveCapacity(count)
        for id in 0..<count {
            if id % 10 == 5 {
                let steps = (0..<200).map { "Read packages/core/src/file\($0).ts" }
                rows.append(SpikeRow(id: id, kind: .fold, text: attr("Explored 200 steps\n12 files, 3 searches", sub), steps: steps))
                continue
            }
            let roll = rng.next() % 100
            switch roll {
            case 0..<40:
                let lines = Int(1 + rng.next() % 12)
                rows.append(SpikeRow(id: id, kind: .reply, text: attr(sentence(chars: lines * 42), body), steps: []))
            case 40..<60:
                rows.append(SpikeRow(id: id, kind: .user, text: attr(sentence(chars: Int(10 + rng.next() % 120)), body), steps: []))
            case 60..<85:
                rows.append(SpikeRow(id: id, kind: .fold, text: attr("Ran 4 commands\nnpm test, git status", sub), steps: []))
            case 85..<95:
                let lines = Int(3 + rng.next() % 28)
                let code = (0..<lines).map { "let value\($0) = compute(\(sentence(chars: 18)))" }.joined(separator: "\n")
                rows.append(SpikeRow(id: id, kind: .code, text: attr(code, mono), steps: []))
            default:
                rows.append(SpikeRow(id: id, kind: .card, text: attr("Card\n" + sentence(chars: 90), body), steps: []))
            }
        }
        return rows
    }
}

struct SplitMix64 {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
