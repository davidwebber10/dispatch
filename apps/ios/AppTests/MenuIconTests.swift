import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The icons of a system menu (owner, 2026-12-09): the icon assets are 256 pt vectors, and a system menu draws an
/// image at the image's own size. The "Tool calls" icon covered the whole Chat menu. A menu takes `menuImage`.
final class MenuIconTests: XCTestCase {
    func testAnIconAssetHasTheSizeOfItsVector() {
        // The reason for `menuImage`: the plain image is far larger than a menu row.
        XCTAssertGreaterThan(IconName.terminalWindow.image.size.width, 100)
    }

    func testAMenuImageHasTheMenuSizeAndIsATemplate() {
        for icon in [IconName.magnifyingGlass, .terminalWindow, .gear, .copy, .export, .trash] {
            let image = icon.menuImage
            XCTAssertEqual(image.size, CGSize(width: Theme.Metric.menuIcon, height: Theme.Metric.menuIcon), icon.rawValue)
            XCTAssertEqual(image.renderingMode, .alwaysTemplate, icon.rawValue)
        }
        XCTAssertLessThanOrEqual(Theme.Metric.menuIcon, 24, "a menu icon is no larger than a line of the menu")
    }

    /// No menu, context menu or bar button of the app takes the plain image of an icon, or an asset by its name.
    func testNoMenuTakesAnIconAtItsAssetSize() throws {
        let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("App")
        let files = try XCTUnwrap(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        XCTAssertGreaterThan(files.count, 50)
        let bad = [#"Image\(uiImage: IconName\.\w+\.image\)"#, #"UIAction\([^)]*image: IconName\.\w+\.image\b"#,
                   #"UIBarButtonItem\([^)]*image: IconName\.\w+\.image\b"#, #"Label\("[^"]*", image:"#,
                   // An asset by its name draws at its 256 pt vector size too (the Servers rows' menu, multi-server).
                   #"Image\(IconName\.\w+\.assetName\)"#]
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for pattern in bad {
                XCTAssertNil(text.range(of: pattern, options: .regularExpression), "\(file.lastPathComponent): \(pattern)")
            }
        }
    }
}
