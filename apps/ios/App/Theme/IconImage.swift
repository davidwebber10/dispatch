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
