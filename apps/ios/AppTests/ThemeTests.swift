import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

final class ThemeTests: XCTestCase {
    func testTokensAreTheMockupValues() {
        XCTAssertEqual(Theme.Color.bg.hex, "#09090B");      XCTAssertEqual(Theme.Color.accent.hex, "#6FB4C0")
        XCTAssertEqual(Theme.Color.amber.hex, "#E8B04B");   XCTAssertEqual(Theme.Color.accentSoft.alpha, 0.13, accuracy: 0.001)
        XCTAssertEqual(Theme.Metric.stepRowHeight, 38);     XCTAssertEqual(Theme.Metric.railX, 29.25)
        XCTAssertEqual(Theme.Metric.shelfMaxHeight, 360);   XCTAssertEqual(Theme.Metric.marqueeFade, 22)
        XCTAssertEqual(Theme.Font.reply().pointSize, UIFontMetrics.default.scaledValue(for: 17))
    }

    func testTheOtherColoursAreTheMockupValues() {
        let solid: [(UIColor, String)] = [
            (Theme.Color.surface, "#131315"), (Theme.Color.raised, "#1A1A1D"), (Theme.Color.raised2, "#222226"),
            (Theme.Color.text, "#EFEFF2"), (Theme.Color.body, "#D6D6DB"), (Theme.Color.sec, "#8E8E96"),
            (Theme.Color.dim, "#85858D"), (Theme.Color.faint, "#3C3C43"), (Theme.Color.accentInk, "#06262B"),
            (Theme.Color.red, "#F0616D"), (Theme.Color.green, "#3ECF6A"), (Theme.Color.addText, "#9FD8AE"),
            (Theme.Color.diffAddText, "#BDE6C8"), (Theme.Color.diffDelText, "#F0AEB3"), (Theme.Color.sheet, "#151517"),
            (Theme.Color.segOn, "#2C2C31"), (Theme.Color.syntaxKeyword, "#C678DD"), (Theme.Color.syntaxString, "#98C379"),
            (Theme.Color.markTop, "#8FD0DB"), (Theme.Color.markBottom, "#4A8E9A"),
            (Theme.Color.bubble, "#3ECF6A"), (Theme.Color.bubbleInk, "#08240F"),       // the web's accent and on-accent
        ]
        for (c, hex) in solid { XCTAssertEqual(c.hex, hex); XCTAssertEqual(c.alpha, 1, accuracy: 0.001) }
        let clear: [(UIColor, String, CGFloat)] = [
            (Theme.Color.hair, "#FFFFFF", 0.07), (Theme.Color.hair2, "#FFFFFF", 0.11), (Theme.Color.accentLine, "#6FB4C0", 0.32),
            (Theme.Color.warnBg, "#E8B04B", 0.13), (Theme.Color.diffAddBg, "#3ECF6A", 0.10), (Theme.Color.diffDelBg, "#F0616D", 0.10),
            (Theme.Color.composer, "#1E1E22", 0.82), (Theme.Color.menu, "#26262B", 0.90), (Theme.Color.scrim, "#000000", 0.42),
            (Theme.Color.rail, "#68686F", 0.60), (Theme.Color.openRow, "#FFFFFF", 0.035), (Theme.Color.listBg, "#FFFFFF", 0.04),
        ]
        for (c, hex, a) in clear { XCTAssertEqual(c.hex, hex); XCTAssertEqual(c.alpha, a, accuracy: 0.001) }
    }

    func testMonoFontsAreMonospacedAndUpperCaseStylesSaySo() {
        XCTAssertTrue(Theme.Font.code().fontDescriptor.symbolicTraits.contains(.traitMonoSpace))
        XCTAssertFalse(Theme.Font.reply().fontDescriptor.symbolicTraits.contains(.traitMonoSpace))
        XCTAssertTrue(Theme.Text.dayLabel.upperCase);  XCTAssertEqual(Theme.Text.dayLabel.tracking, 0.09, accuracy: 0.0001)
        XCTAssertEqual(Theme.Text.reply.line, 1.5)
    }

    func testEachIconHasAnAsset() { for icon in IconName.allCases { XCTAssertNotNil(UIImage(named: "ph-\(icon.rawValue)"), icon.rawValue) } }

    func testAnIconImageIsATemplate() {
        XCTAssertEqual(IconName.treeStructure.image.renderingMode, .alwaysTemplate)
    }
}
