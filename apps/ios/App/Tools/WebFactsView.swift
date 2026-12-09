import UIKit
import DispatchKit

/// The shelf of a WebFetch or WebSearch call (WebView.tsx): the URL, the query and the prompt, then the
/// page that came back as Markdown. Markdown is laid out for its first 20,000 characters; the rest is
/// counted ("+N more characters") and Copy takes all of it.
enum WebFacts {
    static let markdownLimit = 20_000

    static func blocks(url: String?, query: String?, prompt: String?, output: String, width: CGFloat) -> BlocksLayout {
        var facts: [NSAttributedString] = []
        if let url { facts.append(NSAttributedString(string: url, attributes: [.font: Theme.Font.shelfURL(), .foregroundColor: Theme.Color.accent])) }
        if let query { facts.append(NSAttributedString(string: query, attributes: [.font: Theme.Font.shelfQuery(), .foregroundColor: Theme.Color.text])) }
        if let prompt { facts.append(NSAttributedString(string: prompt, attributes: [.font: Theme.Font.shelfPrompt(), .foregroundColor: Theme.Color.dim])) }
        let clip = clipForShelf(output, limit: markdownLimit)
        var tail: [NSAttributedString] = []
        if clip.more > 0 {
            tail.append(NSAttributedString(string: "+\(clip.more.formatted()) more characters", attributes: [.font: Theme.Font.shelfPrompt(), .foregroundColor: Theme.Color.dim]))
        }
        return ShelfBlocks.layout(head: facts, markdown: clip.text, tail: tail, width: width)
    }
}

/// Markdown blocks in a shelf: lines of facts over them and under them, each a text block of its own.
enum ShelfBlocks {
    static func layout(head: [NSAttributedString], markdown: String?, extra: [BlocksLayout.Prepared] = [], tail: [NSAttributedString], width: CGFloat) -> BlocksLayout {
        let measurer = RowSizer.measurer
        var placed: [BlocksLayout.Placed] = []
        var y: CGFloat = 0
        func put(_ block: BlocksLayout.Prepared, _ h: CGFloat, gap: CGFloat) {
            if !placed.isEmpty { y += gap }
            placed.append(.init(block: block, frame: CGRect(x: 0, y: y, width: width, height: h)))
            y += h
        }
        for s in head { put(.text(s), measurer.height(of: s, width: width), gap: Theme.Metric.shelfFactGap) }
        for b in extra {
            switch b {
            case .code(let c): put(b, c.height, gap: Theme.Metric.shelfFactGap)
            case .table(let t): put(b, t.height, gap: Theme.Metric.shelfFactGap)
            case .text(let s): put(b, measurer.height(of: s, width: width), gap: Theme.Metric.shelfFactGap)
            case .rule: put(b, Theme.Metric.hairline, gap: Theme.Metric.shelfFactGap)
            }
        }
        if let markdown, !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let md = RowSizer.blocksLayout(markdown, width: width)
            if !placed.isEmpty { y += Theme.Metric.shelfFactGap }
            for p in md.blocks { placed.append(.init(block: p.block, frame: p.frame.offsetBy(dx: 0, dy: y))) }
            y += md.height
        }
        for s in tail { put(.text(s), measurer.height(of: s, width: width), gap: Theme.Metric.shelfFactGap) }
        return BlocksLayout(blocks: placed, media: nil, height: y)
    }
}
