import UIKit
import Synchronization
import DispatchKit

/// One line of mono text in a shelf: its text, its colour and its background (a diff line).
struct MonoLine: @unchecked Sendable, Equatable {
    var text: String
    var color: UIColor
    var background: UIColor?
    /// What VoiceOver says for the line when it is not its text: "added: …", "removed: …" (a diff's colour in words).
    var said: String? = nil
}

/// Mono text of a shelf, cut into the lines that it draws: the plain Input and Output (wrapped at the width,
/// as the web client's `pre-wrap`) and a diff (not wrapped; it scrolls sideways, `.dl` of the mockup).
/// A mono font makes the wrap arithmetic, so a text of 200,000 characters is cut in a few ms off the main
/// thread and its height is exact with no TextKit pass.
struct MonoLines: @unchecked Sendable, Equatable {
    var header: String?
    var lines: [MonoLine]
    /// The width of the content (the longest line, with the side padding); at least the width of the box.
    var width: CGFloat
    var height: CGFloat
    var lineHeight: CGFloat
    var headerHeight: CGFloat

    /// The longest line that a diff draws; a longer one ends with an ellipsis (the width of a layer is bounded).
    static let lineLimit = 2_000

    static var font: UIFont { Theme.Font.shelfText() }
    static var lineHeightNow: CGFloat { ceil(Theme.Text.shelfText.lineHeight(for: font) ?? font.lineHeight) }
    static var charWidth: CGFloat { ("0" as NSString).size(withAttributes: [.font: font]).width }

    /// Plain text, wrapped at `width` (the width of the box). `more`: the characters left out ("+N more characters").
    /// The wrap is by measured width (review D11e): an ASCII character takes the mono advance, any other its own
    /// measured width (a wide character, an emoji); a line breaks after a space in its last 30%, else at the width. ANSI
    /// codes do not show (Copy keeps the raw text). Tabs show as 4 spaces.
    static func wrapped(_ text: String, width: CGFloat, more: Int) -> MonoLines {
        let m = Theme.Metric.self
        let avail = max(charWidth * 8, width - m.shelfTextPaddingH * 2)
        let shown = ANSI.strip(text).replacingOccurrences(of: "\t", with: "    ")
        let ascii = charWidth
        let font = MonoLines.font
        var widths: [Character: CGFloat] = [:]
        func advance(_ c: Character) -> CGFloat {
            if c.isASCII { return ascii }
            if let w = widths[c] { return w }
            let w = (String(c) as NSString).size(withAttributes: [.font: font]).width
            widths[c] = w
            return w
        }
        let color = Theme.Color.body                        // one colour for each line (review D11d)
        var out: [MonoLine] = []
        out.reserveCapacity(shown.utf8.count / 40 + 8)
        for raw in shown.split(separator: "\n", omittingEmptySubsequences: false) {
            if raw.isEmpty { out.append(MonoLine(text: "", color: color)); continue }
            var start = raw.startIndex
            var w: CGFloat = 0
            var space: (after: Substring.Index, width: CGFloat)?
            var k = raw.startIndex
            while k < raw.endIndex {
                let c = raw[k]
                let cw = advance(c)
                if w + cw > avail + 0.5, k > start {
                    if let s = space, s.width >= avail * 0.7 {
                        out.append(MonoLine(text: String(raw[start..<s.after]), color: color))
                        start = s.after
                        w -= s.width
                    } else {
                        out.append(MonoLine(text: String(raw[start..<k]), color: color))
                        start = k
                        w = 0
                    }
                    space = nil
                    continue
                }
                w += cw
                k = raw.index(after: k)
                if c == " " { space = (k, w) }
            }
            if start < raw.endIndex { out.append(MonoLine(text: String(raw[start...]), color: color)) }
        }
        if more > 0 { out.append(MonoLine(text: "+\(more.formatted()) more characters", color: Theme.Color.dim)) }
        let lh = lineHeightNow
        return MonoLines(header: nil, lines: out, width: width, height: m.shelfTextPaddingV * 2 + lh * CGFloat(out.count), lineHeight: lh, headerHeight: 0)
    }

    /// A diff: the file name, then each line with its sign ("+", "−" or a space) on its background.
    static func diff(file: String?, lines: [DiffLine], width: CGFloat, more: Int) -> MonoLines {
        let m = Theme.Metric.self
        var out: [MonoLine] = []
        out.reserveCapacity(lines.count + 1)
        var longest = 0
        for l in lines {
            var t = l.text.count > lineLimit ? String(l.text.prefix(lineLimit)) + "\u{2026}" : l.text
            switch l.kind {
            case .add: out.append(MonoLine(text: "+ " + t, color: Theme.Color.diffAddText, background: Theme.Color.diffAddBg, said: "added: " + t)); t = "+ " + t
            case .del: out.append(MonoLine(text: "\u{2212} " + t, color: Theme.Color.diffDelText, background: Theme.Color.diffDelBg, said: "removed: " + t)); t = "\u{2212} " + t
            case .ctx: t = "  " + t; out.append(MonoLine(text: t, color: Theme.Color.sec))
            }
            longest = max(longest, t.count)
        }
        if more > 0 { out.append(MonoLine(text: "+\(more.formatted()) more lines", color: Theme.Color.dim)) }
        let lh = lineHeightNow
        let header = file.map { ($0 as NSString).lastPathComponent }
        let hh = header == nil ? m.shelfTextPaddingV : m.diffHeaderTop + ceil(Theme.Font.diffHeader().lineHeight) + m.diffHeaderBottom
        let w = max(width, ceil(CGFloat(longest) * charWidth) + m.shelfTextPaddingH * 2)
        return MonoLines(header: header, lines: out, width: w, height: hh + lh * CGFloat(out.count) + m.shelfTextPaddingV, lineHeight: lh, headerHeight: hh)
    }

    /// The text that VoiceOver reads (the start of it).
    var spoken: String {
        var s = header.map { $0 + "\n" } ?? ""
        for l in lines { if s.count > 2_000 { break }; s += (l.said ?? l.text) + "\n" }
        return s
    }
}

/// The layer that draws mono lines in tiles, on the threads of Core Animation: only the tiles on screen,
/// so 10,000 lines draw as fast as 10. Its lines are set from the main thread under a lock.
final class MonoTileLayer: CATiledLayer, @unchecked Sendable {
    private let model = Mutex<MonoLines?>(nil)

    override class func fadeDuration() -> CFTimeInterval { 0 }

    func set(_ lines: MonoLines?) {
        model.withLock { $0 = lines }
        setNeedsDisplay()
    }

    override func draw(in ctx: CGContext) {
        guard let m = model.withLock({ $0 }) else { return }
        let clip = ctx.boundingBoxOfClipPath
        let pad = Theme.Metric.shelfTextPaddingH
        UIGraphicsPushContext(ctx)
        defer { UIGraphicsPopContext() }
        if let header = m.header, clip.minY < m.headerHeight {
            let font = Theme.Font.diffHeader()
            (header as NSString).draw(at: CGPoint(x: pad, y: Theme.Metric.diffHeaderTop), withAttributes: [.font: font, .foregroundColor: Theme.Color.dim])
        }
        guard !m.lines.isEmpty else { return }
        let lh = m.lineHeight
        let top = m.header == nil ? Theme.Metric.shelfTextPaddingV : m.headerHeight
        let first = max(0, Int(((clip.minY - top) / lh).rounded(.down)))
        let last = min(m.lines.count - 1, Int(((clip.maxY - top) / lh).rounded(.down)))
        guard first <= last else { return }
        let font = MonoLines.font
        let shift = (lh - font.lineHeight) / 2
        for k in first...last {
            let line = m.lines[k]
            let y = top + CGFloat(k) * lh
            if let bg = line.background {
                ctx.setFillColor(bg.cgColor)
                ctx.fill(CGRect(x: clip.minX, y: y, width: clip.width, height: lh))
            }
            guard !line.text.isEmpty else { continue }
            (line.text as NSString).draw(at: CGPoint(x: pad, y: y + shift), withAttributes: [.font: font, .foregroundColor: line.color])
        }
    }
}

/// Mono lines of a shelf (the diff of an edit, and the plain Input and Output), drawn in tiles.
final class MonoLinesView: UIView {
    override class var layerClass: AnyClass { MonoTileLayer.self }
    private var tiles: MonoTileLayer { layer as! MonoTileLayer }
    private(set) var lines: MonoLines?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        backgroundColor = .clear
        tiles.tileSize = CGSize(width: 1024, height: 1024)
        isAccessibilityElement = true
        accessibilityTraits = .staticText
        accessibilityIdentifier = "shelf-text"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let w = window { tiles.contentsScale = w.screen.scale }
    }

    func show(_ m: MonoLines?) {
        guard m != lines else { return }
        lines = m
        tiles.set(m)
        accessibilityLabel = m?.spoken
    }
}
