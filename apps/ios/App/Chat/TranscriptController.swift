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

    private(set) var collectionView: UICollectionView!
    let layout = TranscriptLayout()
    private var dataSource: UICollectionViewDiffableDataSource<Int, String>!

    /// The rows on screen, in order.
    private(set) var rows: [RowNode] = []
    private var index: [String: Int] = [:]
    private var measured: [String: Measured] = [:]
    /// The split of each tool row and the figures of each fold, kept between renders (review D4: a render read all rows again).
    private var itemCache = ConvItemCache()
    private var foldCache = FoldStatsCache()
    private var renderScheduled = false
    /// A snapshot is being applied (`render`).
    private(set) var applying = false
    private var renderedOnce = false
    /// The rows were drawn one time in a list that has room for rows. Until then the place of the list is its bottom:
    /// "at the bottom" cannot be read from a list with no height (SwiftUI can lay the list out first with a width and
    /// no height; a switch to a server whose cache has rows then left Chat at its first row).
    private var placedOnce = false
    /// The list has room for rows between its insets.
    private var hasRoom: Bool {
        guard let cv = collectionView else { return false }
        return cv.bounds.height - cv.adjustedContentInset.top - cv.adjustedContentInset.bottom > 0
    }
    private var measuredWidth: CGFloat = 0
    private var measuredCategory: UIContentSizeCategory = .unspecified

    // MARK: Send
    /// The sends and the line of a failed turn (Task 26; `TranscriptController+Outbox.swift`).
    var sendState = SendState()
    // MARK: Composer inset
    /// The keyboard layout guide's top, as a view (`TranscriptController+Composer.swift`), and its moves under a finger.
    var keyboardProbe: KeyboardProbe?
    /// The move of the bottom inset in the keyboard's spring, while it runs.
    var insetAnimator: UIViewPropertyAnimator?
    var insetIsAnimating: Bool { insetAnimator?.state == .active }
    /// An inset that came during an apply: it is applied after it.
    var pendingInset: CGFloat?
    /// A test puts a finger on the list (`isTracking` and `isDragging` are read-only).
    var fingerDownForTests = false
    var interactiveKeyboardMoves = 0
    #if DEBUG
    /// `-perf 1` (Task 35): the launch time and the frame meter over the list. Nil with no flag.
    private(set) var perf: PerfOverlay?
    private var renderedOnceWithRows = false
    #endif

    struct Measured: @unchecked Sendable { var node: RowNode; var width: CGFloat; var category: UIContentSizeCategory; var layout: RowLayout }

    init(model: AppModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    // MARK: - View

    override func viewDidLoad() {
        super.viewDidLoad()
        #if DEBUG
        LaunchClock.mark("transcript-load")
        #endif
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
        let live = UICollectionView.CellRegistration<LiveBubbleCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        let fold = UICollectionView.CellRegistration<FoldRowCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        // MARK: Send
        let pending = UICollectionView.CellRegistration<PendingBubbleCell, String> { [weak self] cell, _, id in self?.fill(cell, id); self?.fillSend(cell, id) }
        let turnError = UICollectionView.CellRegistration<TurnErrorCell, String> { [weak self] cell, _, id in self?.fill(cell, id); self?.fillTurnError(cell) }
        let step = UICollectionView.CellRegistration<StepRowCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        let shelf = UICollectionView.CellRegistration<ShelfCell, String> { [weak self] cell, _, id in self?.fill(cell, id) }
        dataSource = UICollectionViewDiffableDataSource<Int, String>(collectionView: cv) { [weak self] cv, path, id in
            let began = CACurrentMediaTime()
            defer { self?.logStage("cell: dequeue, configure", began) }
            // MARK: Send
            if id.hasPrefix("pending:") { return cv.dequeueConfiguredReusableCell(using: pending, for: path, item: id) }
            if id == "turn-error" { return cv.dequeueConfiguredReusableCell(using: turnError, for: path, item: id) }
            return switch self?.cellKind(id) ?? .empty {
            case .day: cv.dequeueConfiguredReusableCell(using: day, for: path, item: id)
            case .user: cv.dequeueConfiguredReusableCell(using: user, for: path, item: id)
            case .reply: cv.dequeueConfiguredReusableCell(using: reply, for: path, item: id)
            case .card: cv.dequeueConfiguredReusableCell(using: card, for: path, item: id)
            case .empty: cv.dequeueConfiguredReusableCell(using: empty, for: path, item: id)
            case .live: cv.dequeueConfiguredReusableCell(using: live, for: path, item: id)
            case .fold: cv.dequeueConfiguredReusableCell(using: fold, for: path, item: id)
            case .step: cv.dequeueConfiguredReusableCell(using: step, for: path, item: id)
            case .shelf: cv.dequeueConfiguredReusableCell(using: shelf, for: path, item: id)
            }
        }
        setUpLatestButton()
        setUpSends()                            // MARK: Send
        setUpComposerInset()                    // MARK: Composer inset
        setUpSearch()                                   // the Chat menu's mode and the jump of a search (Task 22)
        ticker.onFrame = { [weak self] in self?.frameTick() }
        updateInsets()
        observeStore()
        followToolCalls()                       // MARK: Settings
        #if DEBUG
        if PerfOverlay.isOn { perf = PerfOverlay(in: view, liveLayouts: { [weak self] in self?.liveLayouts ?? 0 }) }
        #endif
        memoryWarnings = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.memoryWarning() }
        }
    }

    // MARK: Settings

    /// Tool calls Hidden or Shown (`AppModel.toolCalls`, set by Settings or the Chat menu; the one source, review D9):
    /// a new open epoch and a new render at each change, and the mode of the last run at the first draw.
    private func followToolCalls() {
        toolCallsModeChanged()
        withObservationTracking { _ = model.toolCalls } onChange: { [weak self] in
            Task { @MainActor in self?.followToolCalls() }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateInsets()
        let width = collectionView.bounds.width
        let category = traitCollection.preferredContentSizeCategory
        let unplaced = !placedOnce
        if width > 0 && (width != measuredWidth || category != measuredCategory) {
            let pinned = unplaced || isPinnedToBottom
            render()
            if pinned { scrollToBottom() }
        } else if unplaced, renderedOnce, hasRoom {
            // The rows were drawn before the list had its height: this is their first place, one time.
            placedOnce = true
            scrollToBottom()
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
        latestButton.frame.origin = CGPoint(x: (view.bounds.width - Theme.Metric.roundButton) / 2,
                                            y: view.bounds.height - insets.bottom - Theme.Metric.roundButton - Theme.Metric.latestButtonGap)
    }

    // MARK: - The store

    /// Draws again when the rows, the turn or the window change. The live text does not come here
    /// (Task 18 draws it once for each frame).
    private func observeStore() {
        withObservationTracking {
            let s = store
            _ = s.rows; _ = s.turn; _ = s.focus; _ = s.atTail; _ = s.hasMore; _ = s.jumps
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
            if self.prepending {
                // A page of older rows is being prepared: a change of the store waits for it (the page draws the store
                // as it is when it lands). A jump or "Back to latest" does not wait: the page goes (review D10a).
                guard !Self.sameWindow(self.pageStart, self.windowMark) else { self.renderWanted = true; return }
                self.cancelOlderPage()
            }
            self.renderFromStore()
        }
    }

    /// The draw of a change of the store: at the bottom the list stays at its bottom; else the first row on screen keeps
    /// its place (rows of a page that came after its own apply was cancelled come in here); a new jump scrolls to its row.
    private func renderFromStore() {
        let same = Self.sameWindow(drawnMark, windowMark)
        // A window that grows down (its newer rows) keeps the row on screen; the tail at its bottom stays at its bottom.
        let pinned = !renderedOnce || (isPinnedToBottom && !(same && drawnMark?.atTail == false))
        if pinned { layout.floorFill = 0 }      // at the bottom: a short list sits at the bottom again
        open.setFocus(store.focus)              // a new search jump opens its fold again (Task 22)
        let anchor = !pinned && same ? firstVisibleRow() : nil
        render()
        if pinned { scrollToBottom() } else if let anchor { keepingRowInPlace(anchor.id, offsetBefore: anchor.screenY) }
        showFocus()                             // Task 22
    }

    /// What says which rows the store holds: the tail or a window, and the jump that made it.
    struct WindowMark: Equatable { var atTail: Bool; var focus: Int?; var jumps: Int }
    var windowMark: WindowMark { WindowMark(atTail: store.atTail, focus: store.focus, jumps: store.jumps) }

    /// The rows of `b` are those of `a` (or more of them): the same mark, or the window of the same jump that its newer
    /// pages made the tail (`ChatStore.loadNewer`). A jump or "Back to latest" is another window.
    nonisolated static func sameWindow(_ a: WindowMark?, _ b: WindowMark) -> Bool {
        guard let a else { return false }
        return a == b || (a.jumps == b.jumps && a.focus == b.focus && a.focus != nil && !a.atTail && b.atTail)
    }

    // MARK: - Render

    /// The rows of the transcript from the store, as one snapshot.
    func render(prepared: PreparedRows? = nil) {
        guard isViewLoaded, let cv = collectionView else { return }
        // One queue (review D10b): each render that is not the page's own runs now, and a page of older rows that is
        // on its way goes (its rows, when they come, come as a change of the store, with the rows on screen kept).
        if prepared == nil, prepending { cancelOlderPage() }
        // One render at a time: a render asked for inside an apply (a layout pass, a scroll) runs after it, with the
        // newest state.
        if applying {
            #if DEBUG
            consistencyProblems.append("a render was asked for inside an apply")
            #endif
            scheduleRender()
            return
        }
        let width = cv.bounds.width
        guard width > 0 else { return }
        let category = traitCollection.preferredContentSizeCategory
        measuredWidth = width
        measuredCategory = category

        let t0 = CACurrentMediaTime()
        var next: [RowNode]
        if let prepared, prepared.width == width, prepared.category == category {
            next = prepared.nodes
            itemCache = prepared.items
            for (id, m) in prepared.made { measured[id] = m }
        } else {
            next = buildRows()
        }
        next = withSends(next)                  // MARK: Send
        // Each id is unique by construction (review D7: `rowNodes` asserts it; a send's id is its client id). A list that
        // still held one id two times would make the data source throw: it keeps the first, and the snapshot and the
        // index are made from the same list.
        var ids = Set<String>()
        ids.reserveCapacity(next.count)
        if !next.allSatisfy({ ids.insert($0.id).inserted }) {
            #if DEBUG
            consistencyProblems.append("two rows had one id")
            #endif
            var kept = Set<String>()
            next = next.filter { kept.insert($0.id).inserted }
        }
        let t1 = CACurrentMediaTime()
        // Measure the rows that are new or changed, many at once off the main thread. The live bubble is
        // measured here from the store's text (its node holds no text).
        var missing: [(Int, RowNode)] = []
        var liveChanged = false
        var shelves: [String: RowSizer.ShelfInput] = [:]
        for (k, node) in next.enumerated() {
            if case .live = node {
                measured[node.id] = Measured(node: node, width: width, category: category, layout: liveLayout(width: width))
                liveChanged = true
                continue
            }
            if case .shelf(_, _, let through) = node {
                // A shelf is measured with its call and its tab (Task 21).
                let input = Self.shelfInput(next, k, tabs: shelfTabs)
                if let m = measured[node.id], m.width == width, m.category == category, RowSizer.shelfIsFresh(m.layout, input: input, railThrough: through) { continue }
                shelves[node.id] = input
                missing.append((k, node))
                continue
            }
            if let m = measured[node.id], m.width == width, m.category == category, m.node == node { continue }
            missing.append((k, node))
        }
        drawnRevision = store.liveRevision
        let made = Self.measure(missing.map(\.1), width: width, shelves: shelves)
        let t2 = CACurrentMediaTime()
        logStage(prepared != nil ? "page render: build, ids" : "render: build, ids", t0, t1)
        logStage(prepared != nil ? "page render: scan, measure" : "render: scan, measure", t1, t2)
        var changed: [String] = []
        let old = Set(rows.map(\.id))
        for ((_, node), layout) in zip(missing, made) {
            if old.contains(node.id) { changed.append(node.id) }
            measured[node.id] = Measured(node: node, width: width, category: category, layout: layout)
        }
        rows = next
        index = Dictionary(uniqueKeysWithValues: next.enumerated().map { ($1.id, $0) })
        if measured.count > next.count * 2 + 64 || pruneMeasured {
            pruneMeasured = false
            measured = measured.filter { index[$0.key] != nil }
        }

        var heights: [CGFloat] = [], gaps: [CGFloat] = []
        heights.reserveCapacity(next.count); gaps.reserveCapacity(next.count)
        var previous: RowNode?
        for node in next {
            let h = measured[node.id]?.layout.height ?? 0
            heights.append(h)
            gaps.append(h == 0 ? 0 : gap(before: node, after: previous))
            if h > 0 { previous = node }
        }
        // The layout takes these rows in the update that applies the snapshot, not before (see `TranscriptLayout`).
        layout.stageRows(heights: heights, gaps: gaps)
        finishInsetMove()                       // review D10d: the inset's move and the apply do not overlap
        let t2a = CACurrentMediaTime()
        logStage(prepared != nil ? "page render: rows, index, heights" : "render: rows, index, heights", t2, t2a)

        var snapshot: NSDiffableDataSourceSnapshot<Int, String>
        let shown = dataSource.snapshot()
        let shownIDs = shown.itemIdentifiers
        // Review D8: a page of older rows changes the head of the ids too (the first day row takes the `i` of the new
        // first row; a fold that crosses the edge of the page takes the id of its new first call). The ids after the
        // head are the end of the new ids: the head is deleted and the new head inserted before the first kept row.
        let common = Self.commonEnd(shownIDs, next)
        let oldHead = shownIDs.count - common, newHead = next.count - common
        // The same for the rows that the window limit drops at the top (a long old head, a short new one), and for the rows
        // of a newer page after a window (the same ids at the start; the end deleted and the new end appended).
        let lead = common > 0 ? 0 : Self.commonStart(shownIDs, next)
        if common > 0, (newHead >= oldHead && oldHead <= Self.headLimit) || (newHead <= Self.headLimit && oldHead > newHead) {
            snapshot = shown
            if oldHead > 0 { snapshot.deleteItems(Array(shownIDs[..<oldHead])) }
            if newHead > 0 { snapshot.insertItems(next[..<newHead].map(\.id), beforeItem: shownIDs[oldHead]) }
        } else if lead > 0, shownIDs.count - lead <= Self.headLimit, next.count >= shownIDs.count {
            snapshot = shown
            if shownIDs.count > lead { snapshot.deleteItems(Array(shownIDs[lead...])) }
            if next.count > lead { snapshot.appendItems(next[lead...].map(\.id)) }
        } else {
            snapshot = NSDiffableDataSourceSnapshot<Int, String>()
            snapshot.appendSections([0])
            snapshot.appendItems(next.map(\.id))
            wholeSnapshots += 1
        }
        if liveChanged && old.contains("live") { changed.append("live") }
        // The data source diffs by id: an id in the old snapshot and in the new one keeps its cell (also an id of the head
        // that was deleted and inserted again), so each such row whose layout changed is reconfigured.
        let kept = changed.filter { shown.indexOfItem($0) != nil && snapshot.indexOfItem($0) != nil }
        if !kept.isEmpty { snapshot.reconfigureItems(kept) }
        // (A reload for a prepended page costs more: each visible cell draws again; measured 22 long frames against 4.)
        checkConsistency("before the apply", layoutHolds: shownIDs.count)
        let t2b = CACurrentMediaTime()
        logStage(prepared != nil ? "page render: snapshot" : "render: snapshot", t2a, t2b)
        applying = true
        dataSource.apply(snapshot, animatingDifferences: false)
        layout.commitStagedRows()
        applying = false
        drawnMark = windowMark
        checkConsistency("after the apply", layoutHolds: next.count)
        let t3 = CACurrentMediaTime()
        logStage(prepared != nil ? "page render: apply, commit" : "render: apply, commit", t2b, t3)
        renderTimes.append(RenderTime(rows: next.count, measured: missing.count, buildMs: (t1 - t0) * 1000, measureMs: (t2 - t1) * 1000,
                                      applyMs: (t3 - t2) * 1000, prepared: prepared != nil))
        if renderTimes.count > 400 { renderTimes.removeFirst(200) }
        renderedOnce = renderedOnce || !next.isEmpty
        // Each first draw of rows goes to the bottom (its caller scrolls). In a list with room, the place counts.
        if renderedOnce, hasRoom { placedOnce = true }
        #if DEBUG
        if !next.isEmpty, !renderedOnceWithRows { renderedOnceWithRows = true; LaunchClock.mark("first-rows-applied"); perf?.rowsDrawn() }
        #endif
        let streaming = [.running, .waiting].contains(store.turn.status) || index["live"] != nil
        if streaming { ticker.start() } else { ticker.stop() }
        updateLatestButton()
        updateFolds()
        if let inset = pendingInset { pendingInset = nil; applyComposerInset(inset) }
        logStage(prepared != nil ? "page render: folds, buttons" : "render: folds, buttons", t3)
    }

    // MARK: - Stage log (DEBUG)

    #if DEBUG
    /// The stages of a page of older rows, of a render and of each cell's configuration, with their times
    /// (`CACurrentMediaTime`): the frame meter test reads them against its long frames. Numbers only.
    struct StageTime { var name: String; var start: CFTimeInterval; var ms: Double; var main: Bool }
    private(set) var stageLog: [StageTime] = []
    var logsStages = false
    #endif

    func logStage(_ name: @autoclosure () -> String, _ start: CFTimeInterval, _ end: CFTimeInterval = CACurrentMediaTime(), main: Bool = true) {
        #if DEBUG
        guard logsStages, stageLog.count < 50_000 else { return }
        stageLog.append(StageTime(name: name(), start: start, ms: (end - start) * 1000, main: main))
        #endif
    }

    // MARK: - Consistency (DEBUG)

    #if DEBUG
    /// Each time that the layout, the collection view and the snapshot did not hold the same items. Tests read it.
    private(set) var consistencyProblems: [String] = []
    #endif

    /// The first time that the layout and the collection view did not agree (nil: they always agreed).
    func consistencyProblem() -> String? {
        #if DEBUG
        return consistencyProblems.first ?? layout.problems.first
        #else
        return nil
        #endif
    }

    /// The layout must describe the items that the collection view holds: before an apply the items on screen, after it
    /// the snapshot's items (UIKit asks the layout for the attributes of each visible cell when an update starts).
    private func checkConsistency(_ moment: String, layoutHolds expected: Int) {
        #if DEBUG
        guard let cv = collectionView, consistencyProblems.count < 20 else { return }
        let items = cv.numberOfSections > 0 ? cv.numberOfItems(inSection: 0) : 0
        let snapshot = dataSource.snapshot().numberOfItems
        if layout.count != expected || items != expected || snapshot != (moment == "before the apply" ? items : expected) {
            consistencyProblems.append("\(moment): the layout holds \(layout.count) items, the collection view \(items), the snapshot \(snapshot), expected \(expected)")
        }
        #endif
    }

    /// The renders that applied a whole new snapshot (each visible cell draws again). Tests read it.
    private(set) var wholeSnapshots = 0
    /// The ids of the snapshot on screen. Tests read it.
    var shownIDs: [String] { dataSource.snapshot().itemIdentifiers }

    /// The time of the last renders, for the frame meter test: the rows, the rows measured, and the parts.
    struct RenderTime { var rows: Int; var measured: Int; var buildMs: Double; var measureMs: Double; var applyMs: Double; var prepared = false }
    private(set) var renderTimes: [RenderTime] = []

    // MARK: - The stream (Task 18)

    /// The live bubble's layout passes (one at most for each display frame).
    private(set) var liveLayouts = 0
    private let ticker = FrameTicker()
    /// The `liveRevision` of the store that is on screen.
    private var drawnRevision = -1

    /// The live bubble's blocks before its last closed code fence, kept between frames (review D5).
    private var liveCache = LiveBlocksCache()

    private func liveLayout(width: CGFloat) -> RowLayout {
        RowSizer.liveLayout(text: store.liveText, thinking: store.liveThinking, width: width, cache: &liveCache)
    }

    /// Once for each display frame while a turn runs: when the live text moved, set the text of the one live
    /// cell and lay out that cell (and move the rows after it): no snapshot, no reload. When the bubble
    /// comes or goes, one snapshot.
    private func frameTick() {
        let rev = store.liveRevision
        guard rev != drawnRevision, let cv = collectionView else { return }
        // The live bubble belongs to the tail (review D10f).
        let hasLive = store.atTail && (!store.liveText.isEmpty || !store.liveThinking.isEmpty)
        let pinned = isPinnedToBottom
        guard hasLive, let k = index["live"] else {
            // The bubble comes or goes: the rows change.
            render()
            if pinned { scrollToBottom() }
            return
        }
        drawnRevision = rev
        let l = liveLayout(width: cv.bounds.width)
        measured["live"] = Measured(node: .live, width: cv.bounds.width, category: traitCollection.preferredContentSizeCategory, layout: l)
        layout.setHeight(l.height, at: k)
        if let cell = cv.cellForItem(at: IndexPath(item: k, section: 0)) as? LiveBubbleCell {
            var f = cell.frame
            f.size.height = l.height
            cell.frame = f
            cell.configure(l, actions: self)
            cell.layoutIfNeeded()
        }
        liveLayouts += 1
        if pinned { scrollToBottom() } else { updateLatestButton() }
    }

    // MARK: - Back to the newest row

    private let latestButton = UIButton(type: .custom)

    /// The round button over the composer shows (the owner moved the list away from its bottom).
    var showsLatestButton: Bool { !latestButton.isHidden }

    private func setUpLatestButton() {
        let b = latestButton
        let side = Theme.Metric.roundButton
        b.frame = CGRect(x: 0, y: 0, width: side, height: side)
        b.backgroundColor = Theme.Color.raised2
        b.layer.cornerRadius = side / 2
        b.layer.borderWidth = Theme.Metric.hairline
        b.layer.borderColor = Theme.Color.hair2.cgColor
        b.setImage(IconName.caretDown.image.resized(to: Theme.Metric.roundButtonIcon), for: .normal)
        b.tintColor = Theme.Color.body
        b.accessibilityLabel = "Scroll to the newest message"
        b.accessibilityIdentifier = "scroll-to-latest"
        b.isHidden = true
        b.addAction(UIAction { [weak self] _ in self?.endFling(); self?.scrollToLatest(animated: true) }, for: .primaryActionTriggered)
        view.addSubview(b)
    }

    private func updateLatestButton() {
        guard renderedOnce else { latestButton.isHidden = true; return }
        latestButton.isHidden = isPinnedToBottom || !store.atTail      // in a window, "Back to latest" shows instead
    }

    func scrollToLatest(animated: Bool) {
        guard let cv = collectionView else { return }
        cv.layoutIfNeeded()
        let y = max(-cv.adjustedContentInset.top, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        guard moveList(to: y, animated: animated) else { updateLatestButton(); return }
        if !animated { updateLatestButton() } else { latestButton.isHidden = true }
    }

    // MARK: - The window limit (memory)

    private var memoryWarnings: NSObjectProtocol?
    /// The next render keeps only the layouts of its rows (rows were dropped).
    private var pruneMeasured = false
    /// A memory warning came while the list moved or a page came: its drop waits for the list to rest.
    private var warningDropWaits = false

    /// The first row on screen, as the row number of the store (a binary search of the layout: each scroll may ask).
    private func topRowNumber() -> Int? {
        guard let cv = collectionView, !rows.isEmpty else { return nil }
        let top = cv.contentOffset.y + cv.adjustedContentInset.top
        var lo = 0, hi = min(rows.count, layout.count)
        while lo < hi { let mid = (lo + hi) / 2; if layout.frame(at: mid).maxY <= top { lo = mid + 1 } else { hi = mid } }
        return rows[lo...].lazy.compactMap(Self.rowNumber).first
    }

    /// The row number of the store that a node starts with (nil: a node of no row, a send or the live bubble).
    nonisolated static func rowNumber(_ node: RowNode) -> Int? {
        switch node {
        case .day(_, let first): first
        case .item(let item): item.i
        case .fold(let f, _): f.calls.first?.i
        case .step(let c, _, _): c.i
        default: nil
        }
    }

    /// The tail holds more than `limits.holdLimit` rows and the screen is in its newest `limits.screenZone`: the rows above
    /// the newest `limits.keepAfterDrop` go (with their layouts and cache entries), in one apply that keeps the rows on
    /// screen in place (`renderFromStore`). Never while the list moves, under a finger or while a page comes. A window that
    /// is not the tail drops nothing here (its rows below are its way back to the tail).
    @discardableResult
    func dropOlderRowsIfOver(_ limits: ChatStore.HoldLimits = .normal) -> Int {
        guard store.atTail, store.rows.count > limits.holdLimit, renderedOnce, !loadingOlder, !fingerIsDown,
              let cv = collectionView, !cv.isDecelerating, let top = topRowNumber() else { return 0 }
        let zone = store.rows[store.rows.count - min(limits.screenZone, store.rows.count)].i
        guard top >= zone else { return 0 }
        let dropped = store.dropOlder(keepingNewest: limits.keepAfterDrop)
        if dropped > 0 { pruneMeasured = true }
        return dropped
    }

    /// A memory warning: the layouts of rows that are not shown and the pictures that are not on screen go, and the rows
    /// go down to the warning's limits (600 held, the screen in the newest 300), as soon as the list rests.
    func memoryWarning() {
        thumbs.removeAllObjects()               // the cells on screen keep their pictures
        if index["live"] == nil { liveCache = LiveBlocksCache() }
        measured = measured.filter { index[$0.key] != nil }
        warningDropWaits = dropOlderRowsIfOver(.warning) == 0 && store.rows.count > ChatStore.HoldLimits.warning.holdLimit
    }

    /// The list came to rest (the end of a deceleration, or of a drag with none): the drops that wait.
    func listRested() {
        if warningDropWaits, dropOlderRowsIfOver(.warning) > 0 { warningDropWaits = false }
        dropOlderRowsIfOver()
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { listRested() }

    // MARK: - Older rows

    private var loadingOlder = false
    /// A page of older rows is prepared off the main thread; a render that the store asks for waits.
    private var prepending = false
    private var renderWanted = false
    /// The page on its way, its number (a page whose number is old does nothing more), and the window it is for.
    private var olderTask: Task<Void, Never>?
    private var olderEpoch = 0
    private var pageStart: WindowMark?
    /// The window that is on screen.
    private var drawnMark: WindowMark?

    /// A page of older rows that is on its way does nothing more.
    private func cancelOlderPage() {
        olderEpoch &+= 1
        olderTask?.cancel()
        olderTask = nil
        pageStart = nil
        prepending = false
        loadingOlder = false
        renderWanted = false
    }

    /// The finger is on the list. The code moves the list only when it is not (review D10e).
    var fingerIsDown: Bool { fingerDownForTests || (collectionView.map { $0.isTracking || $0.isDragging } ?? false) }

    /// The owner's tap on a button asks for a move while a fling still moves the list: the fling ends here. `isDragging`
    /// stays true until the list rests, so `moveList` would refuse the move. A finger that holds the list keeps it.
    func endFling() {
        guard let cv = collectionView, !cv.isTracking, cv.isDragging || cv.isDecelerating else { return }
        cv.setContentOffset(cv.contentOffset, animated: false)
    }

    /// The one way that the code moves the list: never under the finger.
    @discardableResult
    func moveList(to y: CGFloat, animated: Bool = false) -> Bool {
        guard let cv = collectionView, !fingerIsDown else { return false }
        if animated { cv.setContentOffset(CGPoint(x: 0, y: y), animated: true) } else { cv.contentOffset = CGPoint(x: 0, y: y) }
        return true
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        trackSpeed(scrollView)
        updateLatestButton()
        maybeLoadOlder()
        maybeLoadNewer()
    }

    /// Near the top: the page before the first row. The rows on screen do not move.
    private func maybeLoadOlder() {
        guard let cv = collectionView, renderedOnce, !loadingOlder, store.hasMore, store.loaded,
              ScrollRule.shouldLoadOlder(offsetY: Double(cv.contentOffset.y + cv.adjustedContentInset.top), threshold: pageLead) else { return }
        startPage(older: true)
    }

    /// A window of a search jump, scrolled by the owner near its bottom: the page after its last row, appended with the
    /// rows on screen in place; the last one makes the window the tail (`ChatStore.loadNewer`). The jump's own scroll
    /// does not ask: a window stays a window until the owner scrolls in it.
    private func maybeLoadNewer() {
        guard let cv = collectionView, renderedOnce, !loadingOlder, !store.atTail, store.hasMoreAfter, store.loaded,
              fingerIsDown || cv.isDecelerating else { return }
        let below = cv.contentSize.height + cv.adjustedContentInset.bottom - (cv.contentOffset.y + cv.bounds.height)
        guard ScrollRule.shouldLoadOlder(offsetY: Double(below), threshold: pageLead) else { return }
        startPage(older: false)
    }

    /// How far before an end of the rows a page is asked for: 2,500 pt, or 0.8 s at the speed of the scroll.
    private var pageLead: Double {
        let recent = lastScroll.map { CACurrentMediaTime() - $0.t < 0.1 } ?? false
        return ScrollRule.pageLead(speed: recent ? Double(scrollSpeed) : 0)
    }
    /// The speed of the owner's scroll in pt/s (a drag or a fling, smoothed), for the lead of a page. A move of the code
    /// (a jump, a page's offset) is not a speed.
    private var scrollSpeed: CGFloat = 0
    private var lastScroll: (y: CGFloat, t: CFTimeInterval)?

    private func trackSpeed(_ cv: UIScrollView) {
        let t = CACurrentMediaTime(), y = cv.contentOffset.y
        guard cv.isDragging || cv.isDecelerating else { scrollSpeed = 0; lastScroll = nil; return }
        if let last = lastScroll, t > last.t {
            let v = abs(y - last.y) / CGFloat(t - last.t)
            scrollSpeed = t - last.t > 0.1 ? v : scrollSpeed * 0.5 + v * 0.5
        }
        lastScroll = (y, t)
    }

    /// One page at a time: the older page, or the newer page of a window. The build and the measure run off the main
    /// thread; the main thread applies them at the start of a frame, with the rows on screen in place.
    private func startPage(older: Bool) {
        guard let cv = collectionView else { return }
        loadingOlder = true
        prepending = true
        renderWanted = false
        olderEpoch &+= 1
        let epoch = olderEpoch
        pageStart = windowMark
        let first = store.rows.first?.i, last = store.rows.last?.i, wasTail = store.atTail
        olderTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let asked = CACurrentMediaTime()
            if older { await self.store.loadOlder() } else { await self.store.loadNewer() }
            if older, let p = self.store.lastPageTiming {
                let back = CACurrentMediaTime()
                self.logStage("page: request, decode", asked, asked + p.fetchMs / 1000, main: false)
                self.logStage("page: store join", back - p.mainMs / 1000, back)
            }
            guard epoch == self.olderEpoch else { return }
            defer {
                if epoch == self.olderEpoch {
                    self.olderTask = nil
                    self.pageStart = nil
                    self.loadingOlder = false
                    self.prepending = false
                    if self.renderWanted { self.renderWanted = false; self.scheduleRender() }
                }
            }
            let came = older ? self.store.rows.first?.i != first : (self.store.rows.last?.i != last || self.store.atTail != wasTail)
            guard came else { return }
            // The build and the measure of all rows run off the main thread; the main thread only applies them.
            let s = self.store
            let signature = self.storeSignature
            let (rows, text, thinking, open, focus) = (s.rows, s.atTail ? s.liveText : "", s.atTail ? s.liveThinking : "", self.open, s.focus)
            let (width, category, known, tabs, items) = (cv.bounds.width, self.traitCollection.preferredContentSizeCategory, self.measured, self.shelfTabs, self.itemCache)
            let prepared = await Task.detached(priority: .userInitiated) {
                Self.prepare(rows: rows, liveText: text, liveThinking: thinking, open: open, focus: focus, width: width, category: category, known: known,
                             tabs: tabs, items: items)
            }.value
            self.logStage("page: build (off main)", prepared.started, prepared.started + prepared.buildMs / 1000, main: false)
            self.logStage("page: measure \(prepared.made.count) rows (off main)", prepared.started + prepared.buildMs / 1000,
                          prepared.started + (prepared.buildMs + prepared.measureMs) / 1000, main: false)
            guard epoch == self.olderEpoch else { return }
            // The finger is on the list: the rows that came in above would move the rows under it. The page waits for
            // the finger to lift (review D10e). The apply runs at the start of a display frame, with the whole frame for
            // it and its layout pass.
            repeat {
                while self.fingerIsDown {
                    try? await Task.sleep(for: .milliseconds(16))
                    guard epoch == self.olderEpoch else { return }
                }
                await NextFrame.wait()
                guard epoch == self.olderEpoch else { return }
            } while self.fingerIsDown
            let same = self.storeSignature == signature && self.open == open
            let lastID = self.rows.last?.id
            let oldHeight = cv.contentSize.height, oldOffset = cv.contentOffset.y
            let anchor = self.firstVisibleRow()
            self.prepending = false                 // the page's own render
            guard older else {
                // Rows came after the window (and maybe its live tail): the row on screen keeps its place.
                if let anchor {
                    self.keepingRowInPlace(anchor.id) { self.render(prepared: same ? prepared : nil) }
                } else {
                    self.render(prepared: same ? prepared : nil)
                }
                if same { self.renderWanted = false }
                self.showFocus()                    // the pill goes when the window became the tail
                self.maybeLoadNewer()
                return
            }
            // The page's rows come only before (the store is the one it was built from): the update itself moves the offset
            // by their height.
            if same { self.layout.prependFrom = (oldOffset, oldHeight) }
            self.render(prepared: same ? prepared : nil)
            if same { self.renderWanted = false }
            let laid = CACurrentMediaTime()
            cv.layoutIfNeeded()
            defer { self.logStage("page: layout pass, offset", laid) }
            if self.rows.last?.id == lastID {
                // Rows came only before: the rows on screen move down by the height that came in.
                self.moveList(to: CGFloat(ScrollRule.offsetAfterPrepend(offsetY: Double(oldOffset), oldContentHeight: Double(oldHeight),
                                                                        newContentHeight: Double(cv.contentSize.height))))
            } else if let anchor {
                self.keepingRowInPlace(anchor.id, offsetBefore: anchor.screenY)
            }
        }
    }

    /// The first row on screen whose id a page of older rows does not change: a day row takes the `i` of its new
    /// first row, and a fold at the edge of the page the id of its new first call, so they are passed over.
    private func firstVisibleRow() -> (id: String, screenY: CGFloat)? {
        guard let cv = collectionView else { return nil }
        let top = cv.contentOffset.y
        guard let first = (0..<rows.count).first(where: { layout.frame(at: $0).maxY > top && layout.height(at: $0) > 0 }) else { return nil }
        let bottom = top + cv.bounds.height
        let k = (first..<rows.count).prefix { layout.frame(at: $0).minY < bottom }
            .first { k in layout.height(at: k) > 0 && !rows[k].id.hasPrefix("day:") && !rows[k].id.hasPrefix("fold:") } ?? first
        return (rows[k].id, layout.frame(at: k).minY - top)
    }

    private func keepingRowInPlace(_ id: String, offsetBefore before: CGFloat) {
        guard let cv = collectionView, let k = index[id] else { return }
        let minY = -cv.adjustedContentInset.top
        let maxY = max(minY, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        moveList(to: min(max(layout.frame(at: k).minY - before, minY), maxY))
    }

    /// The nodes of the store's rows, in order.
    private func buildRows() -> [RowNode] {
        // The live bubble belongs to the tail (review D10f): a window shows none.
        Self.buildNodes(rows: store.rows, liveText: store.atTail ? store.liveText : "", liveThinking: store.atTail ? store.liveThinking : "",
                        open: open, focus: store.focus, cache: &itemCache)
    }

    nonisolated static func buildNodes(rows: [ChatRow], liveText: String, liveThinking: String, open: OpenState, focus: Int?,
                                       cache: inout ConvItemCache) -> [RowNode] {
        var created: [Int: Int64] = [:]
        created.reserveCapacity(rows.count)
        for r in rows { created[r.i] = r.createdAt }
        let items = ConvItems.build(rows, cache: &cache)
        let nodes = Timeline.build(items, liveText: liveText, liveThinking: liveThinking, calendar: .current, now: SceneClock.now, createdAt: { created[$0] })
        return rowNodes(nodes, open: open, focus: focus)
    }

    /// The nodes of a store, and the layouts of the rows that `known` does not hold, made off the main
    /// thread (a page of older rows: the build of all rows grows with their count).
    struct PreparedRows: @unchecked Sendable {
        var nodes: [RowNode]
        /// The item cache after the build (the controller takes it with the nodes).
        var items: ConvItemCache
        var made: [String: Measured]
        var width: CGFloat
        var category: UIContentSizeCategory
        /// When the build started, and the time of the build and of the measure (the stage log).
        var started: CFTimeInterval = 0
        var buildMs = 0.0
        var measureMs = 0.0
    }

    nonisolated static func prepare(rows: [ChatRow], liveText: String, liveThinking: String, open: OpenState, focus: Int?,
                                    width: CGFloat, category: UIContentSizeCategory, known: [String: Measured],
                                    tabs: [String: ShelfTab] = [:], items: ConvItemCache = ConvItemCache()) -> PreparedRows {
        var items = items
        let started = CACurrentMediaTime()
        let nodes = buildNodes(rows: rows, liveText: liveText, liveThinking: liveThinking, open: open, focus: focus, cache: &items)
        let built = CACurrentMediaTime()
        var shelves: [String: RowSizer.ShelfInput] = [:]
        let missing = nodes.enumerated().filter { k, node in
            if case .live = node { return false }
            if case .shelf(_, _, let through) = node {
                let input = shelfInput(nodes, k, tabs: tabs)
                shelves[node.id] = input
                guard let m = known[node.id] else { return true }
                return !(m.width == width && m.category == category && RowSizer.shelfIsFresh(m.layout, input: input, railThrough: through))
            }
            guard let m = known[node.id] else { return true }
            return !(m.width == width && m.category == category && m.node == node)
        }.map(\.1)
        let layouts = measure(missing, width: width, shelves: shelves)
        var made: [String: Measured] = [:]
        for (node, l) in zip(missing, layouts) { made[node.id] = Measured(node: node, width: width, category: category, layout: l) }
        return PreparedRows(nodes: nodes, items: items, made: made, width: width, category: category, started: started,
                            buildMs: (built - started) * 1000, measureMs: (CACurrentMediaTime() - built) * 1000)
    }

    /// The count of ids at the end of `shown` that are the end of `next` too.
    nonisolated static func commonEnd(_ shown: [String], _ next: [RowNode]) -> Int {
        var n = 0
        while n < shown.count, n < next.count, shown[shown.count - 1 - n] == next[next.count - 1 - n].id { n += 1 }
        return n
    }

    /// The count of ids at the start of `shown` that are the start of `next` too.
    nonisolated static func commonStart(_ shown: [String], _ next: [RowNode]) -> Int {
        var n = 0
        while n < shown.count, n < next.count, shown[n] == next[n].id { n += 1 }
        return n
    }

    /// The most rows of the old head that an insert before the kept rows replaces (a day row, a fold row, a quiet row; a
    /// longer head is a change in the middle: a whole new snapshot).
    static let headLimit = 8

    /// What the store observation draws: when it is the same after a prepared page, no second render. The live text is
    /// not part of it (the live bubble is measured at each render and each frame); that a bubble shows is. A change of
    /// the Outbox is: its sends are rows (review D8).
    private var storeSignature: [Int] {
        let s = store
        return [s.rows.count, s.rows.first?.i ?? -1, s.rows.last?.i ?? -1, s.focus ?? -1, s.atTail ? 1 : 0, s.hasMore ? 1 : 0,
                s.turn.status.hashValue, s.liveText.isEmpty && s.liveThinking.isEmpty ? 0 : 1, model.outbox.revision]
    }

    /// The gap over a row: 20 between rows; a fold row reaches 4 pt into the gap at each side.
    private func gap(before node: RowNode, after previous: RowNode?) -> CGFloat {
        guard let previous else { return 0 }
        // The steps of an open fold (`.strip`: margin-top -12, padding 2): 6 under the fold row, none between
        // two steps or a step and its shelf, and 2 more after the last one.
        switch (previous, node) {
        case (.fold, .step): return Theme.Metric.rowGap - Theme.Metric.foldOutset - Theme.Metric.stripPull + Theme.Metric.stripPadding
        case (.step, .step), (.step, .shelf), (.shelf, .step): return 0
        case (.step, _), (.shelf, _): return Theme.Metric.rowGap + Theme.Metric.stripPadding
        default: break
        }
        var g = Theme.Metric.rowGap
        if case .fold = node { g -= Theme.Metric.foldOutset }
        if case .fold = previous { g -= Theme.Metric.foldOutset }
        return g
    }

    /// Many rows at once on the worker threads (and this one); one or two rows here.
    nonisolated static func measure(_ nodes: [RowNode], width: CGFloat, shelves: [String: RowSizer.ShelfInput] = [:]) -> [RowLayout] {
        guard nodes.count > 2 else { return nodes.map { RowSizer.layout(for: $0, width: width, shelf: shelves[$0.id]) } }
        let out = UnsafeMutableBufferPointer<RowLayout>.allocate(capacity: nodes.count)
        out.initialize(repeating: .empty)
        defer { out.deallocate() }
        let box = SendableBuffer(pointer: out)
        DispatchQueue.concurrentPerform(iterations: nodes.count) { k in
            box.pointer[k] = RowSizer.layout(for: nodes[k], width: width, shelf: shelves[nodes[k].id])
        }
        return Array(out)
    }

    private struct SendableBuffer: @unchecked Sendable { let pointer: UnsafeMutableBufferPointer<RowLayout> }

    // MARK: - Cells

    enum CellKind { case day, user, reply, card, empty, live, fold, step, shelf }

    private func cellKind(_ id: String) -> CellKind {
        guard let m = measured[id] else { return .empty }
        switch m.layout.body {
        case .day, .quiet: return .day
        case .user: return .user
        case .blocks: return .reply
        case .card: return .card
        case .empty: return .empty
        case .live: return .live
        case .fold: return .fold
        case .step: return .step
        case .shelf: return .shelf
        }
    }

    private func fill(_ cell: TranscriptCell, _ id: String) {
        let began = CACurrentMediaTime()
        defer { logStage("cell: configure", began) }
        let l = measured[id]?.layout ?? .empty
        cell.configure(l, actions: self)
        if let c = cell as? FoldRowCell, case .fold(let f) = l.body {
            c.onToggle = { [weak self] in self?.toggleFold(f.fold) }
            c.show(foldState(f))
        }
        if let c = cell as? StepRowCell, case .step(let s) = l.body {
            c.onToggle = s.callID.map { callID in { [weak self] in self?.toggleStep(callID) } }
            c.show(stepState(s))
        }
        if let c = cell as? ShelfCell, case .shelf(let s) = l.body {
            c.onTab = { [weak self] tab in self?.setShelfTab(s.callID, tab) }
            c.onViewFile = { [weak self] file in self?.openFile(file, project: s.call.project) }
        }
    }

    // MARK: - Folds (Task 19)

    /// The time of each fold, as the app saw it.
    var clock = SeenClock()
    private var foldTimer: Task<Void, Never>?
    private var seenFolds: Set<String> = []

    /// The state that the row `id` of a fold shows. Tests read it.
    func foldRowStateForTests(_ id: String) -> FoldRowState? {
        guard let m = measured[id], case .fold(let f) = m.layout.body else { return nil }
        return foldState(f)
    }

    private func foldState(_ f: FoldLayout) -> FoldRowState {
        FoldRowState.make(fold: f.fold, stats: foldCache.stats(f.fold), open: f.open, turn: store.turn.status, seconds: clock.seconds(foldID: f.fold.id, now: Date()),
                          atTail: store.atTail)
    }

    /// Each render: the clock looks at each fold, the cells on screen take their new state, and the meta
    /// timer runs while a fold runs.
    private func updateFolds() {
        let now = Date()
        var anyRunning = false
        var ids: Set<String> = []
        for node in rows {
            guard case .fold(let f, _) = node else { continue }
            ids.insert(f.id)
            let running = store.atTail && foldIsRunning(foldCache.stats(f), isTail: f.isTail, turnRunning: store.turn.status == .running)
            clock.observe(foldID: f.id, steps: f.calls.count, running: running, now: now)
            anyRunning = anyRunning || running
        }
        for gone in seenFolds.subtracting(ids) { clock.forget(foldID: gone) }
        foldCache.keep(ids)
        seenFolds = ids
        refreshFoldCells()
        if anyRunning, foldTimer == nil {
            // One tick each second gives the meta line its new time.
            foldTimer = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(1))
                    guard let self, !Task.isCancelled else { return }
                    self.refreshFoldCells()
                }
            }
        } else if !anyRunning {
            foldTimer?.cancel()
            foldTimer = nil
        }
    }

    private func refreshFoldCells() {
        guard let cv = collectionView else { return }
        for case let c as FoldRowCell in cv.visibleCells {
            if case .fold(let f) = c.rowLayout.body { c.show(foldState(f)) }
        }
        refreshStepCells()
    }

    // MARK: - Steps (Task 20)

    /// When the app first saw each call run (a step shows the seconds it saw; never a guess at its start).
    private var stepSeen: [String: Date] = [:]

    private func stepState(_ s: StepLayout) -> StepRowState {
        var running: String?
        if store.atTail, s.view.state == .running, let id = s.callID {         // a step runs only at the tail (D10f)
            let start = stepSeen[id] ?? Date()
            if stepSeen[id] == nil { stepSeen[id] = start }
            let secs = Int(Date().timeIntervalSince(start).rounded())
            running = secs >= 1 ? fmtSecs(secs) : "running"
        }
        return StepRowState(open: s.callID.map { open.isStepOpen($0) } ?? false, runningText: running)
    }

    private func refreshStepCells() {
        guard let cv = collectionView else { return }
        for case let c as StepRowCell in cv.visibleCells {
            if case .step(let s) = c.rowLayout.body { c.show(stepState(s)) }
        }
        if stepSeen.count > 64 {
            let live = Set(rows.compactMap { if case .step(let c, _, _) = $0, c.result == nil { c.id } else { nil } })
            stepSeen = stepSeen.filter { live.contains($0.key) }
        }
    }

    /// A tap on a step row: its shelf opens or closes, and the row under the finger does not move.
    func toggleStep(_ callID: String) {
        guard !open.isStepOpen(callID), let k = index["step:\(callID)"], case .step(let call, _, _) = rows[k] else {
            keepingRowInPlace("step:\(callID)") { open.toggleStep(callID); render() }
            return
        }
        // Opening: the shelf is made off the main thread (a call can have 1 MB of output), then shown.
        let through = k + 1 < rows.count && { if case .step = rows[k + 1] { true } else { false } }()
        showShelf(call: call, tab: shelfTabs[callID], railThrough: through) { [weak self] in self?.open.toggleStep(callID) }
    }

    // MARK: - The Chat menu and search (Task 22)

    private let backPill = UIButton(type: .custom)
    private let focusMark = UIView()
    /// The search focus that the list has scrolled to.
    private var shownFocus: Int?
    /// The jump (`ChatStore.jumps`) that the list has scrolled to: a second pick of the same hit is a new jump (D10g).
    private var shownJump = -1

    private func setUpSearch() {
        open.setMode(model.toolCalls)
        var c = UIButton.Configuration.filled()
        c.cornerStyle = .capsule
        c.baseBackgroundColor = Theme.Color.raised2
        c.baseForegroundColor = Theme.Color.text
        c.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: Theme.Metric.latestPillPaddingH, bottom: 0, trailing: Theme.Metric.latestPillPaddingH)
        c.attributedTitle = AttributedString("Back to latest", attributes: AttributeContainer([.font: Theme.Font.latestPill()]))
        backPill.configuration = c
        backPill.layer.borderWidth = Theme.Metric.hairline
        backPill.layer.borderColor = Theme.Color.hair2.cgColor
        backPill.layer.cornerRadius = Theme.Metric.latestPillHeight / 2
        backPill.accessibilityLabel = "Back to latest"
        backPill.isHidden = true
        backPill.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            self.backPill.isHidden = true
            self.endFling()
            self.cancelOlderPage()                 // review D10a: the tail draws when it comes, with no page to wait for
            Task { await self.store.backToLatest() }
        }, for: .primaryActionTriggered)
        view.addSubview(backPill)
        focusMark.backgroundColor = Theme.Color.accentSoft
        focusMark.isUserInteractionEnabled = false
        focusMark.alpha = 0
        collectionView.addSubview(focusMark)
    }

    /// Tool calls changed (the Chat menu or Settings): a new epoch of the open state.
    private func toolCallsModeChanged() {
        let mode = model.toolCalls
        guard mode != open.mode else { return }
        // The first row on screen stays where it is; at the bottom the list stays at the bottom.
        guard let cv = collectionView, !isPinnedToBottom,
              let top = rows.indices.first(where: { layout.frame(at: $0).maxY > cv.contentOffset.y + cv.adjustedContentInset.top }) else {
            open.setMode(mode)
            render()
            scrollToBottom()
            return
        }
        keepingRowInPlace(rows[top].id) {
            open.setMode(mode)
            render()
        }
    }

    /// The row that holds the row `i` of the store: its own row, the step of a call or its result, else the fold.
    nonisolated static func rowIndex(holding i: Int, in rows: [RowNode]) -> Int? {
        var fold: Int?
        for (k, node) in rows.enumerated() {
            switch node {
            case .item(let item) where item.i == i: return k
            case .step(let c, _, _) where c.i == i || c.result?.i == i: return k
            case .fold(let f, _) where f.calls.contains(where: { $0.i == i || $0.result?.i == i }) || f.loose.contains(where: { $0.i == i }): fold = k
            default: break
            }
        }
        return fold
    }

    /// After a render: the pill shows while the list is a window; a new focus scrolls to its row and marks it for 2 s.
    func showFocus() {
        let window = !store.atTail
        backPill.isHidden = !window
        if window { latestButton.isHidden = true }
        let size = backPill.systemLayoutSizeFitting(CGSize(width: view.bounds.width, height: Theme.Metric.latestPillHeight))
        backPill.frame = CGRect(x: (view.bounds.width - size.width) / 2, y: latestButton.frame.maxY - Theme.Metric.latestPillHeight,
                                width: size.width, height: Theme.Metric.latestPillHeight)
        guard let focus = store.focus else { shownFocus = nil; shownJump = -1; return }
        let jump = store.jumps
        guard focus != shownFocus || jump != shownJump, !fingerIsDown, let k = Self.rowIndex(holding: focus, in: rows), let cv = collectionView else { return }
        shownFocus = focus
        shownJump = jump
        cv.layoutIfNeeded()
        let frame = layout.frame(at: k)
        let visible = cv.bounds.height - cv.adjustedContentInset.top - cv.adjustedContentInset.bottom
        let y = frame.midY - cv.adjustedContentInset.top - visible / 2
        let maxY = max(-cv.adjustedContentInset.top, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        moveList(to: min(max(-cv.adjustedContentInset.top, y), maxY))
        focusMark.layer.removeAllAnimations()
        focusMark.frame = frame
        cv.bringSubviewToFront(focusMark)
        focusMark.alpha = 1
        // The mark stays 2 s, then fades (a later jump starts its own 2 s).
        let mark = focusMark
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard self?.shownJump == jump else { return }
            UIView.animate(withDuration: 0.4) { mark.alpha = 0 }
        }
        UIAccessibility.post(notification: .layoutChanged, argument: cv.cellForItem(at: IndexPath(item: k, section: 0)))
    }

    // For the tests.
    var showsBackPill: Bool { !backPill.isHidden }
    var markedRowFrame: CGRect? { focusMark.alpha > 0 ? focusMark.frame : nil }
    func tapBackPill() { backPill.sendActions(for: .primaryActionTriggered) }

    // MARK: - Shelves (Task 21)

    /// The tab that the owner picked on each shelf, by the id of the call.
    private var shelfTabs: [String: ShelfTab] = [:]
    private var shelfTask: Task<Void, Never>?

    /// The input of the shelf at `k`: its call is the step row before it.
    nonisolated static func shelfInput(_ nodes: [RowNode], _ k: Int, tabs: [String: ShelfTab]) -> RowSizer.ShelfInput? {
        guard k > 0, case .step(let call, _, _) = nodes[k - 1] else { return nil }
        return RowSizer.ShelfInput(call: call, tab: tabs[call.id])
    }

    /// Makes the shelf of `call` off the main thread, then runs `change` and draws it, with the step row in place.
    private func showShelf(call: ToolCall, tab: ShelfTab?, railThrough: Bool, change: @escaping () -> Void) {
        guard let cv = collectionView else { return }
        let width = cv.bounds.width, category = traitCollection.preferredContentSizeCategory
        shelfTask?.cancel()
        shelfTask = Task { @MainActor [weak self] in
            let made = await Task.detached(priority: .userInitiated) {
                ShelfLayout.make(call: call, tab: tab, railThrough: railThrough, width: width)
            }.value
            guard let self, !Task.isCancelled else { return }
            let id = "shelf:\(call.id)"
            self.keepingRowInPlace("step:\(call.id)") {
                change()
                self.measured[id] = Measured(node: .shelf(callID: call.id, foldID: "", railThrough: railThrough), width: width, category: category,
                                             layout: RowLayout(height: made.height, body: .shelf(made)))
                self.render()
                // A shelf on screen (a new tab) takes its new layout.
                if self.dataSource.snapshot().indexOfItem(id) != nil {
                    var snap = self.dataSource.snapshot()
                    snap.reconfigureItems([id])
                    self.dataSource.apply(snap, animatingDifferences: false)
                }
            }
        }
    }

    /// A tap on a tab of a shelf.
    func setShelfTab(_ callID: String, _ tab: ShelfTab) {
        guard let k = index["shelf:\(callID)"], k > 0, case .step(let call, _, _) = rows[k - 1],
              case .shelf(_, _, let through) = rows[k] else { return }
        showShelf(call: call, tab: tab, railThrough: through) { [weak self] in self?.shelfTabs[callID] = tab }
    }

    /// "View file": the file sheet reads the file from the Mac.
    func openFile(_ path: String, project: String?) {
        guard let project, let client = model.client else { return }
        let sheet = FileSheet(client: client, project: project, path: path)
        present(UINavigationController(rootViewController: sheet), animated: true)
    }

    /// A tap on a fold row: it opens or closes, and the row under the finger does not move. A fold of many calls opens
    /// with its step rows built and measured off the main thread, and applied at the start of a frame (the fold of 200
    /// calls: 4 ms of measure and 7 ms of apply in one frame were a long frame); the apply is the queue's one render.
    func toggleFold(_ fold: Fold) {
        foldTask?.cancel()
        foldTask = nil
        var next = open
        next.toggleFold(fold, focus: store.focus)
        guard next.isFoldOpen(fold, focus: store.focus), fold.calls.count >= Self.foldPrepareLimit, let cv = collectionView else {
            keepingRowInPlace(fold.id) {
                open = next
                render()
            }
            return
        }
        let s = store
        let signature = storeSignature, before = open, opened = next
        let (rows, text, thinking, focus) = (s.rows, s.atTail ? s.liveText : "", s.atTail ? s.liveThinking : "", s.focus)
        let (width, category, known, tabs, items) = (cv.bounds.width, traitCollection.preferredContentSizeCategory, measured, shelfTabs, itemCache)
        foldTask = Task { @MainActor [weak self] in
            let prepared = await Task.detached(priority: .userInitiated) {
                Self.prepare(rows: rows, liveText: text, liveThinking: thinking, open: opened, focus: focus, width: width, category: category, known: known,
                             tabs: tabs, items: items)
            }.value
            await NextFrame.wait()
            guard let self, !Task.isCancelled else { return }
            self.foldTask = nil
            // Another tap changed the open state meanwhile: its own render drew it. The rows changed meanwhile (another
            // render ran): the fold opens with a render of its own.
            guard self.open == before else { return }
            let same = self.storeSignature == signature && !self.prepending
            self.keepingRowInPlace(fold.id) {
                self.open = opened
                self.render(prepared: same ? prepared : nil)
            }
        }
    }

    /// A fold of this many calls or more opens with its rows prepared off the main thread.
    static let foldPrepareLimit = 40
    private var foldTask: Task<Void, Never>?

    // MARK: - Scroll

    /// The bottom of the rows shows (`ScrollRule.isAtBottom`, 40 pt of slack).
    var isPinnedToBottom: Bool {
        guard let cv = collectionView else { return true }
        let i = cv.adjustedContentInset
        return ScrollRule.isAtBottom(offsetY: Double(cv.contentOffset.y + i.top), viewHeight: Double(cv.bounds.height - i.top - i.bottom),
                                     contentHeight: Double(cv.contentSize.height))
    }

    func scrollToBottom() { scrollToLatest(animated: false) }

    /// Runs `change` (which renders) so that the row `id` keeps its place on the screen.
    func keepingRowInPlace(_ id: String, _ change: () -> Void) {
        guard let cv = collectionView, let k = index[id] else { change(); return }
        let before = layout.frame(at: k).minY - cv.contentOffset.y
        change()
        cv.layoutIfNeeded()
        guard let k2 = index[id] else { return }
        var target = layout.frame(at: k2).minY - before
        let minY = -cv.adjustedContentInset.top
        // A short list (it sits at the bottom of the view) cannot scroll the row back: a fill over the first
        // row keeps it in place, and the rows that came grow down. The fill goes when it is not needed.
        if target < minY - 0.5 {
            layout.floorFill = layout.topFill + (minY - target)
            layout.invalidateLayout()
            cv.layoutIfNeeded()
            target = layout.frame(at: k2).minY - before
        } else if layout.floorFill > 0, layout.floorFill <= layout.naturalFill {
            layout.floorFill = 0
        }
        let maxY = max(minY, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        moveList(to: min(max(target, minY), maxY))
    }

    /// The frame of the row `id` in the list, or nil when it is not a row.
    func frameOfRow(_ id: String) -> CGRect? { index[id].map { layout.frame(at: $0) } }

    // MARK: - Long press: Copy and Share

    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemsAt indexPaths: [IndexPath], point: CGPoint) -> UIContextMenuConfiguration? {
        guard let path = indexPaths.first, path.item < rows.count else { return nil }
        // The shelf gives the whole text of its tab, not the clipped text it draws (Task 21).
        var shelfText: String?
        if case .shelf(let s)? = measured[rows[path.item].id]?.layout.body { shelfText = s.copyText }
        guard let text = shelfText ?? RowSizer.copyText(rows[path.item]) else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            UIMenu(children: [
                UIAction(title: "Copy", image: IconName.copy.menuImage) { _ in UIPasteboard.general.string = text },
                UIAction(title: "Share", image: IconName.export.menuImage) { [weak self] _ in self?.share(text, from: path) },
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
        let l = MediaLoader(client: client, folder: model.environment.mediaURL)
        loader = (ObjectIdentifier(client), l)
        return l
    }

    func thumbnail(_ name: String, done: @escaping @MainActor (UIImage?) -> Void) {
        if sendThumbnail(name, done: done) { return }      // MARK: Send
        // Keyed by the server too (multi-server review A5): the same media name of two servers is two pictures.
        let key = "\(model.environment.serverId)/\(name)" as NSString
        if let image = thumbs.object(forKey: key) { done(image); return }
        guard let loader = mediaLoader() else { done(nil); return }
        let side = Theme.Metric.mediaTile, scale = traitCollection.displayScale
        Task { @MainActor [weak self] in
            guard let url = try? await loader.file(named: name) else { done(nil); return }
            let image = await Task.detached(priority: .userInitiated) { MediaLoader.thumbnail(of: url, side: side, scale: scale) }.value
            if let image { self?.thumbs.setObject(image, forKey: key) }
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

    /// A thread card, a report card, "Open thread" or a thread link: the thread's page, as a tap on a notification opens
    /// it (the Mac names the thread's project; `projectId` is the fallback). A thread that the Mac does not know says so.
    func openThread(terminalId: String, projectId: String?) {
        // An id goes in the path of a route: one that could change the route opens nothing.
        guard DaemonID.isSafe(terminalId) else { threadIsGone(); return }
        let model = model
        Task { @MainActor [weak self] in
            if let page = await self?.threadPage(terminalId, projectId) {
                model.present(.thread(page))
            } else {
                self?.threadIsGone()
            }
        }
    }

    /// The page of a thread (`AppModel.threadPage`). A test sets its own.
    var threadPage: (String, String?) async -> PaneThread? {
        get { threadPageForTests ?? { [model] id, project in await model.threadPage(terminalId: id, sessionId: project) } }
        set { threadPageForTests = newValue }
    }
    private var threadPageForTests: ((String, String?) async -> PaneThread?)?

    /// The text of the alert when the Mac does not know the thread.
    static let threadGoneText = "This thread is not on your Mac any more."

    private func threadIsGone() {
        guard presentedViewController == nil else { return }
        let alert = UIAlertController(title: nil, message: Self.threadGoneText, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .cancel))
        present(alert, animated: true)
    }

    /// A tap on the head of a long report card: it opens or closes, and its top does not move on the screen (the web pins
    /// the row's top too). The state is kept by the row's `i` for the time the app runs.
    func toggleReport(_ item: WorkItem) {
        keepingRowInPlace(ConvItem.work(item).id) {
            open.toggleReport(item.i)
            render()
        }
    }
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
