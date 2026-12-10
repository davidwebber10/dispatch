import SwiftUI
import UIKit
import DispatchKit

extension IconName {
    /// The asset name in Icons.xcassets.
    var assetName: String { "ph-\(rawValue)" }

    /// A template image: it takes the tint of its view.
    var image: UIImage {
        guard let image = UIImage(named: assetName) else {
            assertionFailure("No asset \(assetName): run scripts/sync-icons.sh")
            return UIImage()
        }
        return image.withRenderingMode(.alwaysTemplate)
    }

    /// A template image at the size of a menu icon, for a `Menu`, a `UIMenu` and a bar button. The plain `image` has
    /// the asset's own size (256 pt): a system menu drew "Tool calls" at that size, over the whole Chat menu (owner,
    /// 2026-12-09).
    var menuImage: UIImage { image.resized(to: Theme.Metric.menuIcon) }
}

/// A Phosphor icon at a size in points. `foregroundStyle` gives its colour.
struct IconView: View {
    let name: IconName
    let size: CGFloat

    init(_ name: IconName, size: CGFloat) {
        self.name = name
        self.size = size
    }

    var body: some View {
        Image(name.assetName)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
