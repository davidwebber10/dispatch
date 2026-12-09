import SwiftUI
import UIKit
import DispatchKit

// The transcript's own block views (Task 17 and Task 21) on an Inbox item's page: the code block, the table, the
// Markdown blocks and the diff lines. Each is measured off the main thread, as the transcript does, and the view only
// places what the layout holds, so a large item does not hold up the main thread.

/// A value made off the main thread. The layouts hold attributed strings that nothing changes after they are made.
struct Built<T>: @unchecked Sendable {
    let value: T
    static func make(_ f: @escaping @Sendable () -> T) async -> Built<T> {
        await Task.detached(priority: .userInitiated) { Built(value: f()) }.value
    }
}

/// The width that a block has, read from the layout.
private struct WidthKey: ViewModifier {
    @Binding var width: CGFloat
    func body(content: Content) -> some View {
        content.onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { w in if abs(w - width) > 0.5 { width = w } }
    }
}

/// The space a block takes while its layout is made (a few ms; a 64 KB text a little more).
private struct Placeholder: View {
    var body: some View {
        RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous)
            .fill(Theme.Color.surface.swiftUI)
            .frame(height: Theme.Metric.itemFieldHeight)
            .accessibilityLabel("Loading")
    }
}

// MARK: Code

struct CodeBlockBox: View {
    let language: String?
    let text: String
    @State private var layout: Built<CodeLayout>?

    var body: some View {
        Group {
            if let l = layout?.value { CodeRep(layout: l).frame(height: l.height) } else { Placeholder() }
        }
        .task(id: text) {
            let (language, text) = (language, text)
            layout = await Built.make { CodeLayout.make(language: language, raw: text, measurer: RowSizer.measurer) }
        }
    }

    private struct CodeRep: UIViewRepresentable {
        let layout: CodeLayout
        func makeUIView(context: Context) -> CodeBlockView { let v = CodeBlockView(); v.accessibilityIdentifier = "item-code"; return v }
        func updateUIView(_ v: CodeBlockView, context: Context) { v.configure(layout) }
    }
}

// MARK: Table

struct TableBox: View {
    let table: TableData
    @State private var layout: Built<TableLayout>?

    var body: some View {
        Group {
            if let l = layout?.value { TableRep(layout: l).frame(height: l.height) } else { Placeholder() }
        }
        .task(id: table) {
            let t = table
            layout = await Built.make { TableLayout.make(headers: t.headers, rows: t.rows, measurer: RowSizer.measurer) }
        }
    }

    private struct TableRep: UIViewRepresentable {
        let layout: TableLayout
        func makeUIView(context: Context) -> TableBlockView { let v = TableBlockView(); v.accessibilityIdentifier = "item-table"; return v }
        func updateUIView(_ v: TableBlockView, context: Context) { v.configure(layout) }
    }
}

// MARK: Markdown

struct MarkdownBox: View {
    let markdown: String
    @State private var width: CGFloat = 0
    @State private var layout: Built<BlocksLayout>?

    var body: some View {
        Group {
            if let l = layout?.value { BlocksRep(layout: l).frame(height: l.height) } else { Placeholder() }
        }
        .frame(maxWidth: .infinity)
        .modifier(WidthKey(width: $width))
        .task(id: "\(Int(width))|\(markdown.hashValue)") {
            guard width > 0 else { return }
            let (text, w) = (markdown, width)
            layout = await Built.make { RowSizer.blocksLayout(text, width: w) }
        }
    }

    private struct BlocksRep: UIViewRepresentable {
        let layout: BlocksLayout
        func makeUIView(context: Context) -> BlocksView { let v = BlocksView(); v.accessibilityIdentifier = "item-doc"; return v }
        func updateUIView(_ v: BlocksView, context: Context) { v.configure(layout, actions: nil) }
    }
}

// MARK: Diff

/// The diff lines of Task 21 (`MonoLines.diff`, drawn in tiles): a 10,000-line diff draws as fast as 10 lines.
struct DiffBox: View {
    let lines: [DiffLine]
    @State private var width: CGFloat = 0
    @State private var mono: Built<MonoLines>?

    var body: some View {
        Group {
            if let m = mono?.value { DiffRep(lines: m).frame(height: m.height) } else { Placeholder() }
        }
        .frame(maxWidth: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous).fill(Theme.Color.surface.swiftUI))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: Theme.Metric.hairline))
        .modifier(WidthKey(width: $width))
        .task(id: Int(width)) {
            guard width > 0 else { return }
            let (l, w) = (lines, width)
            mono = await Built.make { MonoLines.diff(file: nil, lines: l, width: w, more: 0) }
        }
    }

    private struct DiffRep: UIViewRepresentable {
        let lines: MonoLines
        func makeUIView(context: Context) -> UIScrollView {
            let s = UIScrollView()
            s.showsHorizontalScrollIndicator = false
            s.showsVerticalScrollIndicator = false
            s.alwaysBounceVertical = false
            let v = MonoLinesView()
            v.accessibilityIdentifier = "item-diff"
            s.addSubview(v)
            return s
        }
        func updateUIView(_ s: UIScrollView, context: Context) {
            guard let v = s.subviews.compactMap({ $0 as? MonoLinesView }).first else { return }
            v.show(lines)
            v.frame = CGRect(x: 0, y: 0, width: lines.width, height: lines.height)
            s.contentSize = v.frame.size
        }
    }
}

// MARK: Plain text

/// Plain text that the owner can select (`text`): a TextKit 2 text view that lays out only what is on screen. Its
/// height is measured off the main thread; a text higher than `itemTextMaxHeight` scrolls inside its box.
struct SelectableTextBox: View {
    let text: String
    @State private var width: CGFloat = 0
    @State private var height: CGFloat?

    nonisolated static var attributes: [NSAttributedString.Key: Any] {
        let font = Theme.Text.itemMono.font()
        let para = NSMutableParagraphStyle()
        let line = Theme.Text.itemMono.lineHeight(for: font) ?? font.lineHeight
        para.minimumLineHeight = line; para.maximumLineHeight = line
        para.lineBreakMode = .byCharWrapping
        return [.font: font, .foregroundColor: Theme.Color.body, .paragraphStyle: para]
    }
    nonisolated static let inset = UIEdgeInsets(top: Theme.Metric.codePaddingV, left: Theme.Metric.codePaddingH, bottom: Theme.Metric.codePaddingV, right: Theme.Metric.codePaddingH)

    var body: some View {
        Group {
            if let height { TextRep(text: text).frame(height: height) } else { Placeholder() }
        }
        .frame(maxWidth: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous).fill(Theme.Color.surface.swiftUI))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Metric.codeRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: Theme.Metric.hairline))
        .modifier(WidthKey(width: $width))
        .task(id: "\(Int(width))|\(text.hashValue)") {
            guard width > 0 else { return }
            let (t, w) = (text, width)
            let h = await Built.make { () -> CGFloat in
                let inner = w - Self.inset.left - Self.inset.right
                let r = NSAttributedString(string: t, attributes: Self.attributes)
                    .boundingRect(with: CGSize(width: max(1, inner), height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin], context: nil)
                return ceil(r.height) + Self.inset.top + Self.inset.bottom
            }.value
            height = min(h, Theme.Metric.itemTextMaxHeight)
        }
    }

    private struct TextRep: UIViewRepresentable {
        let text: String
        func makeUIView(context: Context) -> UITextView {
            let v = UITextView(usingTextLayoutManager: true)
            v.isEditable = false
            v.isSelectable = true
            v.isScrollEnabled = true
            v.backgroundColor = .clear
            v.textContainerInset = SelectableTextBox.inset
            v.textContainer.lineFragmentPadding = 0
            v.dataDetectorTypes = []
            v.tintColor = Theme.Color.accent
            v.indicatorStyle = .white
            v.accessibilityIdentifier = "item-text"
            return v
        }
        func updateUIView(_ v: UITextView, context: Context) {
            guard v.text != text else { return }
            v.attributedText = NSAttributedString(string: text, attributes: SelectableTextBox.attributes)
        }
    }
}
