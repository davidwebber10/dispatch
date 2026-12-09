import UIKit
import SwiftUI
import QuickLook
import Observation
import DispatchKit

/// The transcript: one `UICollectionView` on the measured layout, with a diffable data source of row ids.
///
/// Budget (spec section 8, RESULTS.md): each row is measured off the main thread (`RowSizer`, many rows at
/// once) and kept by (row id, width, content size category); a cell places its views by hand, with no Auto
/// Layout pass in a scroll; a change of the rows applies one snapshot in which a known id is reconfigured,
/// not made again.
@MainActor final class TranscriptController: UIViewController, UICollectionViewDelegate, TranscriptActions {
    let model: AppModel
    var store: ChatStore { model.chat }

    /// Which folds and steps are open. Task 19 changes it.
    var open = OpenState()

    /// Space under the last row (the composer is over it). The safe area is added to it.
    var bottomInset: CGFloat = Theme.Metric.transcriptBottom { didSet { if isViewLoaded { updateInsets() } } }
    /// A tap on a thread card (Task 30 opens the Threads sheet there).
    var onOpenThread: ((StartedItem) -> Void)?

    private(set) var collectionView: UICollectionView!
    let layout = TranscriptLayout()
    private var dataSource: UICollectionViewDiffableDataSource<Int, String>!

    /// The rows on screen, in order.
    private(set) var rows: [RowNode] = []
    private var index: [String: Int] = [:]
    private var measured: [String: Measured] = [:]
    private var renderScheduled = false
    private var renderedOnce = false
    private var measuredWidth: CGFloat = 0
    private var measuredCategory: UIContentSizeCategory = .unspecified

    private struct Measured { var node: RowNode; var width: CGFloat; var category: UIContentSizeCategory; var layout: RowLayout }

    init(model: AppModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    // MARK: - View

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.Color.bg
        let cv = UICollectionView(frame: view.bounds, collectionViewLayout: layout)
        cv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cv.backgroundColor = Theme.Color.bg
        cv.contentInsetAdjustmentBehavior = .never
        cv.alwaysBounceVertical = true
        cv.keyboardDismissMode = .interactive
        cv.delegate = self
        cv.showsVerticalScrollIndicator = true
        cv.indicatorStyle = .white
        cv.accessibilityIdentifier = "transcript"
        view.addSubview(cv)
        collectionView = cv

        let day = UICollectionView.CellRegistration<DayLabelCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        let user = UICollectionView.CellRegistration<UserBubbleCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        let reply = UICollectionView.CellRegistration<ReplyCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        let card = UICollectionView.CellRegistration<CardCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        let empty = UICollectionView.CellRegistration<EmptyCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        dataSource = UICollectionViewDiffableDataSource<Int, String>(collectionView: cv) { [weak self] cv, path, id in
            switch self?.cellKind(id) ?? .empty {
            case .day: cv.dequeueConfiguredReusableCell(using: day, for: path, item: id)
            case .user: cv.dequeueConfiguredReusableCell(using: user, for: path, item: id)
            case .reply: cv.dequeueConfiguredReusableCell(using: reply, for: path, item: id)
            case .card: cv.dequeueConfiguredReusableCell(using: card, for: path, item: id)
            case .empty: cv.dequeueConfiguredReusableCell(using: empty, for: path, item: id)
            }
        }
        updateInsets()
        observeStore()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateInsets()
        let width = collectionView.bounds.width
        let category = traitCollection.preferredContentSizeCategory
        if width > 0 && (width != measuredWidth || category != measuredCategory) {
            let pinned = isPinnedToBottom
            render()
            if pinned { scrollToBottom() }
        }
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        updateInsets()
    }

    private func updateInsets() {
        guard let cv = collectionView else { return }
        let insets = UIEdgeInsets(top: Theme.Metric.transcriptTop, left: 0, bottom: bottomInset + view.safeAreaInsets.bottom, right: 0)
        if cv.contentInset != insets {
            let pinned = renderedOnce && isPinnedToBottom
            cv.contentInset = insets
            cv.verticalScrollIndicatorInsets = insets
            if pinned { scrollToBottom() }
        }
    }

    // MARK: - The store

    /// Draws again when the rows, the turn or the window change. The live text does not come here
    /// (Task 18 draws it once for each frame).
    private func observeStore() {
        withObservationTracking {
            let s = store
            _ = s.rows; _ = s.turn; _ = s.focus; _ = s.atTail; _ = s.hasMore
        } onChange: { [weak self] in
            Task { @MainActor in self?.scheduleRender() }
        }
    }

    /// One render for each turn of the run loop, however many fields changed.
    func scheduleRender() {
        guard !renderScheduled else { return }
        renderScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.renderScheduled = false
            self.observeStore()
            let pinned = !self.renderedOnce || self.isPinnedToBottom
            self.render()
            if pinned { self.scrollToBottom() }
        }
    }

    // MARK: - Render

    /// The rows of the transcript from the store, as one snapshot.
    func render() {
        guard isViewLoaded, let cv = collectionView else { return }
        let width = cv.bounds.width
        guard width > 0 else { return }
        let category = traitCollection.preferredContentSizeCategory
        measuredWidth = width
        measuredCategory = category

        let next = buildRows()
        // Measure the rows that are new or changed, many at once off the main thread.
        var missing: [(Int, RowNode)] = []
        for (k, node) in next.enumerated() {
            if let m = measured[node.id], m.width == width, m.category == category, m.node == node { continue }
            missing.append((k, node))
        }
        let made = Self.measure(missing.map(\.1), width: width)
        var changed: [String] = []
        let old = Set(rows.map(\.id))
        for ((_, node), layout) in zip(missing, made) {
            if old.contains(node.id) { changed.append(node.id) }
            measured[node.id] = Measured(node: node, width: width, category: category, layout: layout)
        }
        rows = next
        index = Dictionary(next.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        let live = Set(index.keys)
        if measured.count > next.count * 2 + 64 { measured = measured.filter { live.contains($0.key) } }

        var heights: [CGFloat] = [], gaps: [CGFloat] = []
        heights.reserveCapacity(next.count); gaps.reserveCapacity(next.count)
        var previous: RowNode?
        for node in next {
            let h = measured[node.id]?.layout.height ?? 0
            heights.append(h)
            gaps.append(h == 0 ? 0 : gap(before: node, after: previous))
            if h > 0 { previous = node }
        }
        layout.setRows(heights: heights, gaps: gaps)

        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(next.map(\.id))
        let kept = changed.filter { dataSource.snapshot().indexOfItem($0) != nil }
        if !kept.isEmpty { snapshot.reconfigureItems(kept) }
        dataSource.apply(snapshot, animatingDifferences: false)
        renderedOnce = renderedOnce || !next.isEmpty
    }

    /// The nodes of the store's rows, in order.
    private func buildRows() -> [RowNode] {
        let s = store
        var created: [Int: Int64] = [:]
        created.reserveCapacity(s.rows.count)
        for r in s.rows { created[r.i] = r.createdAt }
        let items = ConvItems.build(s.rows)
        let nodes = Timeline.build(items, liveText: s.liveText, liveThinking: s.liveThinking, calendar: .current, now: Date(), createdAt: { created[$0] })
        return rowNodes(nodes, open: open, focus: s.focus)
    }

    /// The gap over a row: 20 between rows; a fold row reaches 4 pt into the gap at each side.
    private func gap(before node: RowNode, after previous: RowNode?) -> CGFloat {
        guard let previous else { return 0 }
        var g = Theme.Metric.rowGap
        if case .fold = node { g -= Theme.Metric.foldOutset }
        if case .fold = previous { g -= Theme.Metric.foldOutset }
        return g
    }

    /// Many rows at once on the worker threads (and this one); one or two rows here.
    nonisolated static func measure(_ nodes: [RowNode], width: CGFloat) -> [RowLayout] {
        guard nodes.count > 2 else { return nodes.map { RowSizer.layout(for: $0, width: width) } }
        let out = UnsafeMutableBufferPointer<RowLayout>.allocate(capacity: nodes.count)
        out.initialize(repeating: .empty)
        defer { out.deallocate() }
        let box = SendableBuffer(pointer: out)
        DispatchQueue.concurrentPerform(iterations: nodes.count) { k in
            box.pointer[k] = RowSizer.layout(for: nodes[k], width: width)
        }
        return Array(out)
    }

    private struct SendableBuffer: @unchecked Sendable { let pointer: UnsafeMutableBufferPointer<RowLayout> }

    // MARK: - Cells

    enum CellKind { case day, user, reply, card, empty }

    private func cellKind(_ id: String) -> CellKind {
        guard let m = measured[id] else { return .empty }
        switch m.layout.body {
        case .day, .quiet: return .day
        case .user: return .user
        case .blocks: return .reply
        case .card: return .card
        case .empty: return .empty
        }
    }

    private func fill(_ cell: TranscriptCell, _ id: String) {
        cell.configure(measured[id]?.layout ?? .empty, actions: self)
    }

    // MARK: - Scroll

    /// The bottom of the rows shows (within 40 pt).
    var isPinnedToBottom: Bool {
        guard let cv = collectionView else { return true }
        let maxY = cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height
        return cv.contentOffset.y >= maxY - 40
    }

    func scrollToBottom() {
        guard let cv = collectionView else { return }
        cv.layoutIfNeeded()
        let y = max(-cv.adjustedContentInset.top, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        cv.setContentOffset(CGPoint(x: 0, y: y), animated: false)
    }

    /// Runs `change` (which renders) so that the row `id` keeps its place on the screen.
    func keepingRowInPlace(_ id: String, _ change: () -> Void) {
        guard let cv = collectionView, let k = index[id] else { change(); return }
        let before = layout.frame(at: k).minY - cv.contentOffset.y
        change()
        cv.layoutIfNeeded()
        guard let k2 = index[id] else { return }
        let target = layout.frame(at: k2).minY - before
        let minY = -cv.adjustedContentInset.top
        let maxY = max(minY, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        cv.contentOffset = CGPoint(x: 0, y: min(max(target, minY), maxY))
    }

    /// The frame of the row `id` in the list, or nil when it is not a row.
    func frameOfRow(_ id: String) -> CGRect? { index[id].map { layout.frame(at: $0) } }

    // MARK: - Long press: Copy and Share

    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemsAt indexPaths: [IndexPath], point: CGPoint) -> UIContextMenuConfiguration? {
        guard let path = indexPaths.first, path.item < rows.count, let text = RowSizer.copyText(rows[path.item]) else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            UIMenu(children: [
                UIAction(title: "Copy", image: IconName.copy.image) { _ in UIPasteboard.general.string = text },
                UIAction(title: "Share", image: IconName.export.image) { [weak self] _ in self?.share(text, from: path) },
            ])
        }
    }

    private func share(_ text: String, from path: IndexPath) {
        let sheet = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = collectionView.cellForItem(at: path) ?? view
        present(sheet, animated: true)
    }

    // MARK: - TranscriptActions

    private var loader: (client: ObjectIdentifier, loader: MediaLoader)?
    private let thumbs = NSCache<NSString, UIImage>()

    private func mediaLoader() -> MediaLoader? {
        guard let client = model.client else { return nil }
        if let l = loader, l.client == ObjectIdentifier(client) { return l.loader }
        let l = MediaLoader(client: client)
        loader = (ObjectIdentifier(client), l)
        return l
    }

    func thumbnail(_ name: String, done: @escaping @MainActor (UIImage?) -> Void) {
        if let image = thumbs.object(forKey: name as NSString) { done(image); return }
        guard let loader = mediaLoader() else { done(nil); return }
        let side = Theme.Metric.mediaTile, scale = traitCollection.displayScale
        Task { @MainActor [weak self] in
            guard let url = try? await loader.file(named: name) else { done(nil); return }
            let image = await Task.detached(priority: .userInitiated) { MediaLoader.thumbnail(of: url, side: side, scale: scale) }.value
            if let image { self?.thumbs.setObject(image, forKey: name as NSString) }
            done(image)
        }
    }

    private var preview: PreviewSource?

    func openMedia(_ name: String, from view: UIView) {
        guard let loader = mediaLoader() else { return }
        Task { @MainActor [weak self] in
            guard let self, let url = try? await loader.file(named: name) else { return }
            let source = PreviewSource(url: url)
            self.preview = source
            let ql = QLPreviewController()
            ql.dataSource = source
            self.present(ql, animated: true)
        }
    }

    func openThread(_ item: StartedItem) { onOpenThread?(item) }
}

/// The one file that Quick Look shows.
final class PreviewSource: NSObject, QLPreviewControllerDataSource {
    let url: URL
    init(url: URL) { self.url = url }
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
}

/// The transcript in SwiftUI.
struct TranscriptView: UIViewControllerRepresentable {
    let model: AppModel

    func makeUIViewController(context: Context) -> TranscriptController { TranscriptController(model: model) }
    func updateUIViewController(_ controller: TranscriptController, context: Context) {}
}
