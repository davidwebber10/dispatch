import UIKit
import DispatchKit

/// The images (tiles) and files (chips) of a message. A tap opens Quick Look.
final class MediaStripView: UIView {
    weak var actions: TranscriptActions?
    private var tiles: [UIButton] = []
    private var media: MediaLayout?
    /// The name that each tile shows now: an image that arrives late for an old name is dropped.
    private var shown: [ObjectIdentifier: String] = [:]

    /// The tiles that show, for VoiceOver: their words ("Image chart.png") and an action that opens each one. The row
    /// they are in is one element, so the tiles are not elements of their own.
    var spokenItems: [String] { tiles.filter { !$0.isHidden && !isHidden }.compactMap(\.accessibilityLabel) }
    var openActions: [UIAccessibilityCustomAction] {
        guard !isHidden else { return [] }
        return tiles.filter { !$0.isHidden }.compactMap { b in
            guard let label = b.accessibilityLabel else { return nil }
            return UIAccessibilityCustomAction(name: "Open \(label)") { [weak b] _ in
                b?.sendActions(for: .primaryActionTriggered)
                return b != nil
            }
        }
    }

    func configure(_ media: MediaLayout?, actions: TranscriptActions?) {
        self.media = media
        self.actions = actions
        let items = media?.items ?? []
        while tiles.count < items.count {
            let b = UIButton(type: .custom)
            b.clipsToBounds = true
            b.layer.cornerCurve = .continuous
            b.imageView?.contentMode = .scaleAspectFill
            b.contentHorizontalAlignment = .fill
            b.contentVerticalAlignment = .fill
            b.addAction(UIAction { [weak self, weak b] _ in
                guard let self, let b, let name = self.shown[ObjectIdentifier(b)] else { return }
                self.actions?.openMedia(name, from: b)
            }, for: .primaryActionTriggered)
            addSubview(b)
            tiles.append(b)
        }
        for (k, b) in tiles.enumerated() {
            guard k < items.count else { b.isHidden = true; continue }
            let item = items[k]
            b.isHidden = false
            b.frame = item.frame
            shown[ObjectIdentifier(b)] = item.name
            let label = ConvItems.displayName(media: item.name)
            if item.isImage {
                b.layer.cornerRadius = Theme.Metric.mediaTileRadius
                b.backgroundColor = Theme.Color.raised
                b.configuration = nil
                b.contentHorizontalAlignment = .fill
                b.setImage(nil, for: .normal)
                b.setTitle(nil, for: .normal)
                b.accessibilityLabel = "Image \(label)"
                actions?.thumbnail(item.name) { [weak self, weak b] image in
                    guard let self, let b, self.shown[ObjectIdentifier(b)] == item.name else { return }
                    b.setImage(image, for: .normal)
                }
            } else {
                b.layer.cornerRadius = Theme.Metric.fileChipRadius
                b.backgroundColor = Theme.Color.raised
                b.setImage(nil, for: .normal)
                var c = UIButton.Configuration.plain()
                c.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: Theme.Metric.fileChipPaddingH, bottom: 0, trailing: Theme.Metric.fileChipPaddingH)
                c.image = IconName.fileText.image.resized(to: Theme.Metric.fileChipIcon)
                c.imagePadding = Theme.Metric.codeCopyGap
                c.baseForegroundColor = Theme.Color.sec
                c.titleLineBreakMode = .byTruncatingMiddle
                c.attributedTitle = AttributedString(label, attributes: AttributeContainer([.font: Theme.Font.fileChip(), .foregroundColor: Theme.Color.body]))
                b.configuration = c
                b.contentHorizontalAlignment = .leading
                b.accessibilityLabel = "File \(label)"
            }
        }
    }
}
