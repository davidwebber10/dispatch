// Spike C: 2,000 rows in one UICollectionView, two layouts. Throwaway code (see RESULTS.md).
// Launch argument `-layout list` or `-layout measured`.
import SwiftUI
import UIKit

@main
struct SpikeScrollApp: App {
    var body: some Scene {
        WindowGroup {
            ScrollHost(mode: UserDefaults.standard.string(forKey: "layout") ?? "list")
                .ignoresSafeArea()
        }
    }
}

struct ScrollHost: UIViewControllerRepresentable {
    let mode: String
    func makeUIViewController(context: Context) -> ScrollViewController { ScrollViewController(mode: mode) }
    func updateUIViewController(_ controller: ScrollViewController, context: Context) {}
}

final class ScrollViewController: UIViewController, UICollectionViewDelegate {
    private let mode: String
    private let rows = SpikeRows.make()
    private let meter = FrameMeter()
    private let meterLabel = UILabel()
    private var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, Int>!
    private let measured = MeasuredLayout()
    private let measurer = RowMeasurer()
    private var heightCache: [HeightKey: CGFloat] = [:]
    private var measuredWidth: CGFloat = 0

    init(mode: String) {
        self.mode = mode
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        RowCell.selfSizing = (mode == "list")
        collectionView = UICollectionView(frame: view.bounds, collectionViewLayout: mode == "list" ? Self.listLayout() : measured)
        collectionView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        collectionView.backgroundColor = .black
        collectionView.delegate = self
        view.addSubview(collectionView)

        let registration = UICollectionView.CellRegistration<RowCell, SpikeRow> { cell, _, row in
            cell.configure(row)
        }
        let rows = self.rows
        dataSource = UICollectionViewDiffableDataSource<Int, Int>(collectionView: collectionView) { cv, indexPath, id in
            cv.dequeueConfiguredReusableCell(using: registration, for: indexPath, item: rows[id])
        }

        meterLabel.accessibilityIdentifier = "frame-meter"
        meterLabel.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        meterLabel.textColor = .systemGreen
        meterLabel.backgroundColor = UIColor.black.withAlphaComponent(0.7)
        meterLabel.text = meter.summary
        meterLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(meterLabel)
        NSLayoutConstraint.activate([
            meterLabel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            meterLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -8),
        ])
        meter.onChange = { [weak self] in
            guard let self else { return }
            self.meterLabel.text = self.meter.summary
        }

        if mode == "list" { applySnapshot() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard mode == "measured" else { return }
        let width = collectionView.bounds.width
        guard width > 0, width != measuredWidth else { return }
        measuredWidth = width
        measure(width: width)
    }

    /// Heights off the main thread, kept by (row id, width, content size category).
    private func measure(width: CGFloat) {
        let category = traitCollection.preferredContentSizeCategory
        let rows = self.rows
        let measurer = self.measurer
        let cache = self.heightCache
        Task.detached(priority: .userInitiated) {
            var found: [HeightKey: CGFloat] = [:]
            var heights: [CGFloat] = []
            heights.reserveCapacity(rows.count)
            for row in rows {
                let key = HeightKey(id: row.id, width: width, category: category)
                let h = cache[key] ?? RowStyle.height(row, textHeight: measurer.height(of: row.text, width: RowStyle.textWidth(row.kind, cellWidth: width)))
                found[key] = h
                heights.append(h)
            }
            let result = MeasureResult(found: found, heights: heights)
            await MainActor.run {
                self.heightCache.merge(result.found) { $1 }
                self.measured.setHeights(result.heights)
                self.applySnapshot()
            }
        }
    }

    private func applySnapshot() {
        var snapshot = NSDiffableDataSourceSnapshot<Int, Int>()
        snapshot.appendSections([0])
        snapshot.appendItems(rows.map(\.id))
        dataSource.apply(snapshot, animatingDifferences: false)
    }

    private static func listLayout() -> UICollectionViewLayout {
        // Self-sizing cells with an estimated height of 80. `UICollectionViewCompositionalLayout.list`
        // does not let the estimate be set, so this is the same list built from a section.
        let size = NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .estimated(80))
        let item = NSCollectionLayoutItem(layoutSize: size)
        let group = NSCollectionLayoutGroup.vertical(layoutSize: size, subitems: [item])
        return UICollectionViewCompositionalLayout(section: NSCollectionLayoutSection(group: group))
    }

    // MARK: the meter runs while the list moves

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) { meter.start() }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { meter.stop() }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { meter.stop() }
}

struct HeightKey: Hashable, Sendable {
    let id: Int
    let width: CGFloat
    let category: UIContentSizeCategory
}

private struct MeasureResult: Sendable {
    let found: [HeightKey: CGFloat]
    let heights: [CGFloat]
}

/// A vertical list whose item heights come from outside (RowMeasurer). Frames are built once per
/// height set or width; a scroll does not invalidate the layout.
final class MeasuredLayout: UICollectionViewLayout {
    private var heights: [CGFloat] = []
    private var frames: [CGRect] = []
    private var attributes: [UICollectionViewLayoutAttributes] = []
    private var contentHeight: CGFloat = 0
    private var builtWidth: CGFloat = -1

    func setHeights(_ heights: [CGFloat]) {
        self.heights = heights
        builtWidth = -1
        invalidateLayout()
    }

    override func prepare() {
        guard let cv = collectionView else { return }
        let width = cv.bounds.width
        let count = cv.numberOfSections > 0 ? min(cv.numberOfItems(inSection: 0), heights.count) : 0
        guard width != builtWidth || attributes.count != count else { return }
        builtWidth = width
        var y: CGFloat = 0
        attributes = (0..<count).map { i in
            let a = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: i, section: 0))
            a.frame = CGRect(x: 0, y: y, width: width, height: heights[i])
            y += heights[i]
            return a
        }
        contentHeight = y
    }

    override var collectionViewContentSize: CGSize {
        CGSize(width: collectionView?.bounds.width ?? 0, height: contentHeight)
    }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        // Binary search for the first frame that reaches into rect.
        var lo = 0, hi = attributes.count
        while lo < hi {
            let mid = (lo + hi) / 2
            if attributes[mid].frame.maxY < rect.minY { lo = mid + 1 } else { hi = mid }
        }
        var out: [UICollectionViewLayoutAttributes] = []
        var i = lo
        while i < attributes.count, attributes[i].frame.minY <= rect.maxY {
            out.append(attributes[i]); i += 1
        }
        return out
    }

    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        indexPath.item < attributes.count ? attributes[indexPath.item] : nil
    }

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
        newBounds.width != builtWidth
    }
}

/// The one cell of both layouts: a text label (with a bubble or a box behind it for some kinds)
/// and, for an open fold, the step rows on a rail, drawn by the cell itself.
final class RowCell: UICollectionViewCell {
    /// false in the measured layout: the layout gives the size, so the cell skips Auto Layout fitting.
    nonisolated(unsafe) static var selfSizing = true

    private let label = UILabel()
    private let box = UIView()
    private let steps = StepsView()
    private var labelTop: NSLayoutConstraint!
    private var labelLeading: NSLayoutConstraint!
    private var labelTrailing: NSLayoutConstraint!
    private var stepsTop: NSLayoutConstraint!
    private var stepsHeight: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        label.numberOfLines = 0
        box.layer.cornerRadius = 12
        for v in [box, label, steps] {
            v.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(v)
        }
        labelTop = label.topAnchor.constraint(equalTo: contentView.topAnchor)
        labelLeading = label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor)
        labelTrailing = label.trailingAnchor.constraint(equalTo: contentView.trailingAnchor)
        stepsTop = steps.topAnchor.constraint(equalTo: label.bottomAnchor)
        stepsHeight = steps.heightAnchor.constraint(equalToConstant: 0)
        let bottom = steps.bottomAnchor.constraint(equalTo: contentView.bottomAnchor)
        bottom.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([
            labelTop, labelLeading, labelTrailing, stepsTop, stepsHeight, bottom,
            steps.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            steps.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -16),
            box.topAnchor.constraint(equalTo: label.topAnchor, constant: -10),
            box.bottomAnchor.constraint(equalTo: label.bottomAnchor, constant: 10),
            box.leadingAnchor.constraint(equalTo: label.leadingAnchor, constant: -10),
            box.trailingAnchor.constraint(equalTo: label.trailingAnchor, constant: 10),
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(_ row: SpikeRow) {
        let i = RowStyle.insets(row.kind)
        labelTop.constant = i.top
        labelLeading.constant = i.left
        labelTrailing.constant = -i.right
        stepsTop.constant = i.bottom
        stepsHeight.constant = CGFloat(row.steps.count) * RowStyle.stepHeight
        label.attributedText = row.text
        steps.set(row.steps)
        switch row.kind {
        case .user: box.isHidden = false; box.backgroundColor = .systemBlue.withAlphaComponent(0.35); box.layer.borderWidth = 0
        case .code: box.isHidden = false; box.backgroundColor = UIColor(white: 0.12, alpha: 1); box.layer.borderWidth = 0
        case .card: box.isHidden = false; box.backgroundColor = .clear; box.layer.borderWidth = 1; box.layer.borderColor = UIColor.separator.cgColor
        case .reply, .fold: box.isHidden = true
        }
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        Self.selfSizing ? super.preferredLayoutAttributesFitting(layoutAttributes) : layoutAttributes
    }
}

/// The step rows of an open fold: one 38 pt label each, laid out by hand, with a rail.
final class StepsView: UIView {
    private var labels: [UILabel] = []
    private let rail = UIView()
    private var count = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        rail.backgroundColor = .separator
        addSubview(rail)
        clipsToBounds = true
    }

    required init?(coder: NSCoder) { fatalError() }

    func set(_ steps: [String]) {
        count = steps.count
        while labels.count < count {
            let l = UILabel()
            l.font = .preferredFont(forTextStyle: .footnote)
            l.textColor = .secondaryLabel
            addSubview(l)
            labels.append(l)
        }
        for (i, l) in labels.enumerated() {
            if i < count { l.text = steps[i]; l.isHidden = false } else { l.isHidden = true }
        }
        rail.isHidden = count == 0
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        rail.frame = CGRect(x: 6, y: 0, width: 2, height: bounds.height)
        for i in 0..<count {
            labels[i].frame = CGRect(x: 20, y: CGFloat(i) * RowStyle.stepHeight, width: bounds.width - 20, height: RowStyle.stepHeight)
        }
    }
}
