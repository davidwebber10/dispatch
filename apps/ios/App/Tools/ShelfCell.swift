import UIKit
import DispatchKit

/// A tab of a shelf. A plain call has "Input" and "Output" ("Output" first); each other view has one.
enum ShelfTab: String, Sendable, CaseIterable {
    case input = "Input", output = "Output", changes = "Changes", plan = "Updated plan", page = "Page", query = "Query"
}

/// The open body of a step (screens 16 and 17), measured for one width and one tab: the tabs, "View file",
/// and the body of the tab. Made off the main thread when a tap opens it.
struct ShelfLayout: @unchecked Sendable {
    enum Body { case mono(MonoLines), blocks(BlocksLayout), todo(TodoLayout, empty: Bool) }

    var callID: String
    /// The call it was made from: a result that comes later makes it again.
    var call: ToolCall
    var railThrough: Bool
    var tabs: [ShelfTab]
    var tab: ShelfTab
    /// The file of "View file" (the call names a file and has a project), else nil.
    var viewFile: String?
    var body: Body
    /// The whole text of the tab (not the clipped text): what Copy takes.
    var copyText: String
    var tabBarHeight: CGFloat
    /// The height of the body on screen (360 pt for the whole box at most) and of all of it.
    var bodyHeight: CGFloat
    var contentHeight: CGFloat
    var contentWidth: CGFloat

    var height: CGFloat { Theme.Metric.shelfTop + tabBarHeight + bodyHeight + Theme.Metric.shelfBottom }

    /// The width of the box for a list of `width`.
    static func boxWidth(_ width: CGFloat) -> CGFloat { max(40, width - Theme.Metric.shelfLeading - Theme.Metric.shelfTrailing) }

    static var tabBarHeightNow: CGFloat {
        Theme.Metric.shelfTabBarTop + Theme.Metric.shelfTabPaddingV * 2 + ceil(max(Theme.Font.shelfTab().lineHeight, Theme.Font.shelfTabOn().lineHeight))
    }

    /// `tab`: the tab the owner picked, or nil for the first one ("Output" when the call has output).
    static func make(call: ToolCall, tab: ShelfTab?, railThrough: Bool, width: CGFloat) -> ShelfLayout {
        let box = boxWidth(width)
        let content = shelfContent(for: call)
        let m = Theme.Metric.self
        let inner = box - m.shelfTextPaddingH * 2
        var tabs: [ShelfTab]
        let picked: ShelfTab
        let body: Body
        let copy: String
        switch content {
        case .plain(let input, let output):
            let hasIn = !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let hasOut = !(output ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            tabs = [ShelfTab.input, .output].filter { $0 == .input ? hasIn : hasOut }
            if tabs.isEmpty { tabs = [.input] }
            picked = tab.flatMap { tabs.contains($0) ? $0 : nil } ?? (hasOut ? .output : tabs[0])
            copy = picked == .output ? (output ?? "") : input
            let clip = clipForShelf(copy)
            body = .mono(.wrapped(clip.text, width: box, more: clip.more))
        case .diff(let file, let lines):
            tabs = [.changes]; picked = .changes
            let shown = lines.prefix(MonoLines.diffLineLimit)
            body = .mono(.diff(file: file, lines: Array(shown), width: box, more: lines.count - shown.count))
            copy = lines.map { l in (l.kind == .add ? "+ " : l.kind == .del ? "- " : "  ") + l.text }.joined(separator: "\n")
        case .todo(let entries):
            tabs = [.plan]; picked = .plan
            body = .todo(.make(entries, width: box, measurer: RowSizer.measurer), empty: entries.isEmpty)
            copy = entries.map { "\($0.status == .completed ? "[x]" : "[ ]") \($0.text)" }.joined(separator: "\n")
        case .web(let url, let query, let prompt, let output):
            tabs = [.page]; picked = .page
            body = .blocks(WebFacts.blocks(url: url, query: query, prompt: prompt, output: output, width: inner))
            copy = output
        case .query(let sql, let table, let raw):
            tabs = [.query]; picked = .query
            body = .blocks(QueryBlock.blocks(sql: sql, table: table, raw: raw, width: inner))
            copy = raw.isEmpty ? sql : "\(sql)\n\n\(raw)"
        }
        let contentHeight: CGFloat, contentWidth: CGFloat
        switch body {
        case .mono(let l): contentHeight = l.height; contentWidth = l.width
        case .blocks(let b): contentHeight = b.height + m.shelfTextPaddingV * 2; contentWidth = box
        case .todo(let t, _): contentHeight = t.height; contentWidth = box
        }
        let bar = tabBarHeightNow
        let bodyHeight = min(contentHeight, m.shelfMaxHeight - bar)
        let view = describeCall(call)
        return ShelfLayout(callID: call.id, call: call, railThrough: railThrough, tabs: tabs, tab: picked,
                           viewFile: call.project == nil ? nil : view.file, body: body, copyText: copy, tabBarHeight: bar,
                           bodyHeight: bodyHeight, contentHeight: contentHeight, contentWidth: contentWidth)
    }
}

extension MonoLines {
    /// The most lines of a diff that a shelf draws.
    static let diffLineLimit = 5_000
}

/// The shelf under an open step (screens 16 and 17): a box on `raised` with a hair line, its tabs on
/// `surface`, "View file", and the body of the tab, which scrolls inside the box past 360 pt. The rail of
/// the fold runs through it to the next step.
final class ShelfCell: TranscriptCell {
    var onTab: ((ShelfTab) -> Void)?
    var onViewFile: ((String) -> Void)?

    private let rail = RailLayer()
    private let box = UIView()
    private let tabBar = UIView()
    private var tabButtons: [UIButton] = []
    private let singleTab = UILabel()
    private let singleBack = UIView()
    private let viewFile = UIButton(type: .system)
    let bodyScroll = UIScrollView()
    private let mono = MonoLinesView()
    private let blocks = BlocksView()
    private let todo = TodoBlockView()
    private var shelf: ShelfLayout?

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.layer.addSublayer(rail)
        box.backgroundColor = Theme.Color.raised
        box.layer.cornerRadius = Theme.Metric.shelfRadius
        box.layer.cornerCurve = .continuous
        box.layer.borderWidth = Theme.Metric.hairline
        box.layer.borderColor = Theme.Color.hair2.cgColor
        box.clipsToBounds = true
        tabBar.backgroundColor = Theme.Color.surface
        singleBack.backgroundColor = Theme.Color.raised
        singleBack.layer.cornerRadius = Theme.Metric.shelfTabRadius
        singleBack.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        singleTab.font = Theme.Font.shelfTabOn()
        singleTab.adjustsFontForContentSizeCategory = true
        singleTab.textColor = Theme.Color.text
        singleTab.textAlignment = .center
        var c = UIButton.Configuration.plain()
        c.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 6, bottom: 4, trailing: 6)
        c.imagePadding = Theme.Metric.shelfViewFileGap
        c.baseForegroundColor = Theme.Color.accent
        c.image = IconName.fileText.image.resized(to: Theme.Metric.shelfViewFileIcon)
        c.attributedTitle = AttributedString("View file", attributes: AttributeContainer([.font: Theme.Font.shelfViewFile()]))
        viewFile.configuration = c
        viewFile.accessibilityLabel = "View file"
        viewFile.addAction(UIAction { [weak self] _ in
            if let f = self?.shelf?.viewFile { self?.onViewFile?(f) }
        }, for: .primaryActionTriggered)
        bodyScroll.indicatorStyle = .white
        bodyScroll.alwaysBounceVertical = false
        bodyScroll.alwaysBounceHorizontal = false
        bodyScroll.showsHorizontalScrollIndicator = true
        for v in [mono, blocks, todo] as [UIView] { bodyScroll.addSubview(v) }
        tabBar.addSubview(singleBack)
        tabBar.addSubview(singleTab)
        tabBar.addSubview(viewFile)
        box.addSubview(tabBar)
        box.addSubview(bodyScroll)
        contentView.addSubview(box)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        onTab = nil
        onViewFile = nil
    }

    override func apply(_ layout: RowLayout) {
        guard case .shelf(let s) = layout.body else { shelf = nil; return }
        let same = shelf.map { $0.callID == s.callID && $0.tab == s.tab } ?? false
        shelf = s
        rail.show(s.railThrough ? RailLayer.through(height: s.height) : [])
        let single = s.tabs.count == 1
        singleTab.isHidden = !single
        singleBack.isHidden = !single
        singleTab.text = s.tabs.first?.rawValue
        while tabButtons.count < 2 {
            let b = UIButton(type: .custom)
            b.layer.cornerRadius = Theme.Metric.shelfTabRadius
            b.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
            b.addAction(UIAction { [weak self, weak b] _ in
                guard let self, let b, let t = ShelfTab(rawValue: b.accessibilityLabel ?? ""), t != self.shelf?.tab else { return }
                self.onTab?(t)
            }, for: .primaryActionTriggered)
            tabBar.addSubview(b)
            tabButtons.append(b)
        }
        for (k, b) in tabButtons.enumerated() {
            b.isHidden = single || k >= s.tabs.count
            guard !b.isHidden else { continue }
            let t = s.tabs[k], on = t == s.tab
            b.setAttributedTitle(NSAttributedString(string: t.rawValue, attributes: [.font: on ? Theme.Font.shelfTabOn() : Theme.Font.shelfTab(),
                                                                                    .foregroundColor: on ? Theme.Color.text : Theme.Color.sec]), for: .normal)
            b.backgroundColor = on ? Theme.Color.raised : .clear
            b.accessibilityLabel = t.rawValue
            b.accessibilityTraits = on ? [.button, .selected] : .button
        }
        viewFile.isHidden = s.viewFile == nil
        mono.isHidden = true; blocks.isHidden = true; todo.isHidden = true
        switch s.body {
        case .mono(let l):
            mono.isHidden = false
            mono.show(l)
        case .blocks(let b):
            blocks.isHidden = false
            blocks.configure(b, actions: nil)
        case .todo(let t, let empty):
            todo.isHidden = false
            todo.show(t, empty: empty)
        }
        bodyScroll.contentSize = CGSize(width: s.contentWidth, height: s.contentHeight)
        if !same { bodyScroll.contentOffset = .zero }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let s = shelf else { return }
        let m = Theme.Metric.self
        rail.frame = contentView.bounds
        let w = ShelfLayout.boxWidth(bounds.width)
        box.frame = CGRect(x: m.shelfLeading, y: m.shelfTop, width: w, height: s.tabBarHeight + s.bodyHeight)
        tabBar.frame = CGRect(x: 0, y: 0, width: w, height: s.tabBarHeight)
        let tabH = s.tabBarHeight - m.shelfTabBarTop
        var x = m.shelfTabBarLeading
        if s.tabs.count == 1 {
            let tw = ceil(singleTab.sizeThatFits(CGSize(width: w, height: tabH)).width) + m.shelfTabPaddingH * 2
            singleBack.frame = CGRect(x: x, y: m.shelfTabBarTop, width: tw, height: tabH)
            singleTab.frame = singleBack.frame
        } else {
            for b in tabButtons where !b.isHidden {
                let tw = ceil(b.titleLabel?.sizeThatFits(CGSize(width: w, height: tabH)).width ?? 0) + m.shelfTabPaddingH * 2
                b.frame = CGRect(x: x, y: m.shelfTabBarTop, width: tw, height: tabH)
                x += tw + m.shelfTabGap
            }
        }
        let vf = viewFile.sizeThatFits(CGSize(width: w, height: tabH))
        viewFile.frame = CGRect(x: w - m.shelfTabBarLeading - vf.width, y: m.shelfTabBarTop + (tabH - vf.height) / 2, width: vf.width, height: vf.height)
        bodyScroll.frame = CGRect(x: 0, y: s.tabBarHeight, width: w, height: s.bodyHeight)
        let cw = max(w, s.contentWidth)
        switch s.body {
        case .mono: mono.frame = CGRect(x: 0, y: 0, width: cw, height: s.contentHeight)
        case .blocks(let b): blocks.frame = CGRect(x: m.shelfTextPaddingH, y: m.shelfTextPaddingV, width: w - m.shelfTextPaddingH * 2, height: b.height)
        case .todo(let t, _): todo.frame = CGRect(x: 0, y: 0, width: w, height: t.height)
        }
        bodyScroll.contentSize = CGSize(width: cw, height: s.contentHeight)
    }

    // For the tests.
    var shown: ShelfLayout? { shelf }
}
