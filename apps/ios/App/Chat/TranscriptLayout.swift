import UIKit

/// The measured layout of the transcript (RESULTS.md `Decision: layout measured`): one column, each item
/// at the height the controller measured, with a gap before it. No cell sizes itself. When the rows are
/// shorter than the view they sit at its bottom, as in a chat.
///
/// A whole rebuild (`stageRows`, then the update of the snapshot) is O(n) and runs only when the rows change. One
/// height (the live bubble) moves only the items after it (`setHeight`).
///
/// The rows of a new snapshot are staged, not set: until the collection view takes the snapshot, the layout keeps
/// describing the items that it holds. When an update starts, UIKit asks the layout for the attributes of each visible
/// cell at its index path in the old snapshot; a layout that already held the new rows had none for a cell past the
/// end of a shorter list (a search jump from the tail: "missing final attributes for cell"). The staged rows become the
/// rows in the update itself (`prepare(forCollectionViewUpdates:)`, or `prepare` once the collection view holds
/// their count), or in `commitStagedRows` after an apply that made no update.
final class TranscriptLayout: UICollectionViewLayout {
    private var heights: [CGFloat] = []
    private var gaps: [CGFloat] = []
    /// The rows of the snapshot being applied, until the collection view takes it.
    private var staged: (heights: [CGFloat], gaps: [CGFloat])?
    /// The top of each item, before the fill at the top.
    private var tops: [CGFloat] = []
    private var total: CGFloat = 0
    /// Empty space over the first row when the rows are shorter than the view.
    private(set) var topFill: CGFloat = 0
    /// A fill over the first row that a short list keeps after a tap opened a fold or a step, so the row under
    /// the finger stays where it was (the rows that came grow down, not up). 0: none.
    var floorFill: CGFloat = 0
    private var builtFor = CGSize.zero
    /// A page of older rows: the offset and the content height before its apply. The update moves the offset by the height
    /// that came in, in the update itself (`targetContentOffset`), so its first layout pass is at the rows on screen: an
    /// offset that moves after the apply first lays out (dequeues and configures) a screen of the new rows for nothing.
    var prependFrom: (offsetY: CGFloat, contentHeight: CGFloat)?
    /// The times that the update took `prependFrom` (tests read it).
    private(set) var prependsTaken = 0

    /// All rows of the next snapshot: their heights, and the gap before each. Apply the snapshot next, then call
    /// `commitStagedRows`.
    func stageRows(heights: [CGFloat], gaps: [CGFloat]) {
        precondition(heights.count == gaps.count)
        staged = (heights, gaps)
    }

    /// The staged rows become the rows (when the apply made no update, they are still staged). Each apply ends here.
    func commitStagedRows() {
        adoptStagedRows()
        prependFrom = nil
        invalidateLayout()
    }

    override func targetContentOffset(forProposedContentOffset proposed: CGPoint) -> CGPoint {
        guard let p = prependFrom, staged == nil, let cv = collectionView else { return super.targetContentOffset(forProposedContentOffset: proposed) }
        prependFrom = nil
        prependsTaken += 1
        let minY = -cv.adjustedContentInset.top
        let maxY = max(minY, collectionViewContentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
        return CGPoint(x: proposed.x, y: min(max(p.offsetY + collectionViewContentSize.height - p.contentHeight, minY), maxY))
    }

    /// The collection view took the new snapshot: its item counts are the staged rows'.
    override func prepare(forCollectionViewUpdates updateItems: [UICollectionViewUpdateItem]) {
        adoptStagedRows()
        super.prepare(forCollectionViewUpdates: updateItems)
    }

    private func adoptStagedRows() {
        guard let s = staged else { return }
        staged = nil
        heights = s.heights
        gaps = s.gaps
        rebuild(from: 0)
        if let cv = collectionView { topFill = max(0, visibleHeight(cv) - total, floorFill) }
    }

    /// One row changed its height: only the rows after it move.
    func setHeight(_ h: CGFloat, at index: Int) {
        guard staged == nil, index < heights.count, heights[index] != h else { return }
        let oldSize = collectionViewContentSize.height
        heights[index] = h
        rebuild(from: index)
        let oldFill = topFill
        if let cv = collectionView { topFill = max(0, visibleHeight(cv) - total, floorFill) }
        // A short list sits at the bottom of the view: when its fill changes, each row moves.
        if topFill != oldFill { invalidateLayout(); return }
        let ctx = UICollectionViewLayoutInvalidationContext()
        ctx.invalidateItems(at: (index..<heights.count).map { IndexPath(item: $0, section: 0) })
        // The collection view takes the new content size only from this adjustment.
        ctx.contentSizeAdjustment = CGSize(width: 0, height: collectionViewContentSize.height - oldSize)
        invalidateLayout(with: ctx)
    }

    var count: Int { heights.count }
    func height(at index: Int) -> CGFloat { index < heights.count ? heights[index] : 0 }

    private func rebuild(from index: Int) {
        if tops.count != heights.count { tops = [CGFloat](repeating: 0, count: heights.count) }
        var y: CGFloat = index == 0 ? 0 : tops[index - 1] + heights[index - 1]
        for k in index..<heights.count {
            y += gaps[k]
            tops[k] = y
            y += heights[k]
        }
        total = y
    }

    private func visibleHeight(_ cv: UICollectionView) -> CGFloat {
        cv.bounds.height - cv.adjustedContentInset.top - cv.adjustedContentInset.bottom
    }

    override func prepare() {
        super.prepare()
        guard let cv = collectionView else { return }
        // A snapshot that the collection view took with no update (a reload) holds the staged rows' count.
        if let s = staged, cv.numberOfSections > 0, cv.numberOfItems(inSection: 0) == s.heights.count { adoptStagedRows() }
        builtFor = cv.bounds.size
        topFill = max(0, visibleHeight(cv) - total, floorFill)
    }

    /// The fill that a short list has with no floor.
    var naturalFill: CGFloat { collectionView.map { max(0, visibleHeight($0) - total) } ?? 0 }

    override var collectionViewContentSize: CGSize {
        CGSize(width: collectionView?.bounds.width ?? 0, height: total + topFill)
    }

    /// The frame of item `index` (no view needed).
    func frame(at index: Int) -> CGRect {
        guard index < tops.count else { return .zero }
        return CGRect(x: 0, y: topFill + tops[index], width: collectionView?.bounds.width ?? 0, height: heights[index])
    }

    private func attributes(_ index: Int) -> UICollectionViewLayoutAttributes {
        let a = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: index, section: 0))
        a.frame = frame(at: index)
        a.isHidden = heights[index] == 0
        return a
    }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        guard !tops.isEmpty, let cv = collectionView, cv.numberOfSections > 0 else { return [] }
        let n = min(tops.count, cv.numberOfItems(inSection: 0))
        // The first item whose bottom reaches into the rect.
        var lo = 0, hi = n
        while lo < hi {
            let mid = (lo + hi) / 2
            if topFill + tops[mid] + heights[mid] < rect.minY { lo = mid + 1 } else { hi = mid }
        }
        var out: [UICollectionViewLayoutAttributes] = []
        var k = lo
        while k < n, topFill + tops[k] <= rect.maxY {
            out.append(attributes(k)); k += 1
        }
        return out
    }

    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        #if DEBUG
        if indexPath.item >= tops.count, problems.count < 20 { problems.append("the layout was asked for item \(indexPath.item) and holds \(tops.count)") }
        #endif
        return indexPath.item < tops.count ? attributes(indexPath.item) : nil
    }

    #if DEBUG
    /// The queries that the layout could not answer (UIKit throws for a visible cell with no attributes). Tests read it.
    var problems: [String] = []
    #endif

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
        newBounds.size != builtFor
    }

    /// The list does not move its rows to animate an insert: a new row is there in the same frame.
    override func initialLayoutAttributesForAppearingItem(at itemIndexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        layoutAttributesForItem(at: itemIndexPath)
    }
}
