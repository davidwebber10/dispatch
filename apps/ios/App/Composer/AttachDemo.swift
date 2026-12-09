#if DEBUG
import UIKit

/// The screen check of screen 3 (`-attachDemo 1`): an image, the file "q4-plan.pdf" (1.2 MB), the mockup's
/// text, and the plus menu open. Only in a DEBUG build.
@MainActor enum AttachDemo {
    private static var done = false

    static func run(_ composer: ComposerModel, openMenu: () -> Void) {
        let args = ProcessInfo.processInfo.arguments
        guard !done, let i = args.firstIndex(of: "-attachDemo"), args.dropFirst(i + 1).first == "1" else { return }
        done = true
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let png = UIGraphicsImageRenderer(size: CGSize(width: 120, height: 120), format: format).pngData { ctx in
            let colors = [Theme.Color.accent.withAlphaComponent(0.35).cgColor, Theme.Color.raised.cgColor, Theme.Color.accentSoft.cgColor] as CFArray
            let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 0.55, 1])!
            ctx.cgContext.drawLinearGradient(g, start: .zero, end: CGPoint(x: 120, y: 120), options: [])
        }
        composer.add(data: png, name: "screen.png", mediaType: "image/png")
        var pdf = Data("%PDF-1.4\n".utf8)
        pdf.append(Data(count: 1_258_291 - pdf.count))
        composer.add(data: pdf, name: "q4-plan.pdf", mediaType: "application/pdf")
        composer.text = "Compare this screen with the plan"
        openMenu()
    }
}
#endif
