import XCTest
import UIKit
@testable import DispatchApp

/// Final review R8d: the WCAG contrast of the text tokens against the backgrounds that they are really used on. Text
/// needs 4.5:1 (3:1 at 18 pt regular or 14 pt bold and larger). A colour with alpha is measured over the background under
/// it; text over a blur material is measured against the material's solid fallback (its tint over `bg`).
@MainActor
final class ContrastTests: XCTestCase {
    private func rgb(_ c: UIColor, contrast: UIAccessibilityContrast = .normal) -> (r: CGFloat, g: CGFloat, b: CGFloat, a: CGFloat) {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        c.resolvedColor(with: UITraitCollection(accessibilityContrast: contrast)).getRed(&r, green: &g, blue: &b, alpha: &a)
        return (r, g, b, a)
    }
    /// `top` over `under` (both resolved), as one solid colour.
    private func over(_ top: UIColor, _ under: UIColor) -> UIColor {
        let t = rgb(top), u = rgb(under)
        return UIColor(red: t.r * t.a + u.r * (1 - t.a), green: t.g * t.a + u.g * (1 - t.a), blue: t.b * t.a + u.b * (1 - t.a), alpha: 1)
    }
    private func luminance(_ c: UIColor, contrast: UIAccessibilityContrast) -> CGFloat {
        let v = rgb(c, contrast: contrast)
        func lin(_ x: CGFloat) -> CGFloat { x <= 0.03928 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(v.r) + 0.7152 * lin(v.g) + 0.0722 * lin(v.b)
    }
    func ratio(_ a: UIColor, _ b: UIColor, contrast: UIAccessibilityContrast = .normal) -> CGFloat {
        let la = luminance(a, contrast: contrast), lb = luminance(b, contrast: contrast)
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }

    /// The backgrounds under text in `dim`: the page, the surface, the sheets, a raised field, the composer's glass (its
    /// solid fallback), a list on a sheet (the rows of the model sheet, Settings and the Connection sheet), and an open
    /// (pressed) step row.
    private var dimBackgrounds: [(String, UIColor)] {
        let C = Theme.Color.self
        return [("bg", C.bg), ("surface", C.surface), ("sheet", C.sheet), ("raised", C.raised),
                ("composer glass over bg", over(C.composer, C.bg)), ("list over sheet", over(C.listBg, C.sheet)),
                ("open row over bg", over(C.openRow, C.bg))]
    }

    func testDimTextReachesFourAndAHalf() {
        for (name, background) in dimBackgrounds {
            let r = ratio(Theme.Color.dim, background)
            XCTAssertGreaterThanOrEqual(r, 4.5, "dim on \(name): \(String(format: "%.2f", r)):1")
        }
    }

    func testIncreaseContrastMakesDimStronger() {
        for (name, background) in dimBackgrounds {
            XCTAssertGreaterThan(ratio(Theme.Color.dim, background, contrast: .high), ratio(Theme.Color.dim, background), name)
        }
    }

    /// `dim` stays the quietest text tier: below `sec`, so the three tiers of the mockups stay.
    func testDimStaysBelowSec() {
        XCTAssertLessThan(ratio(Theme.Color.dim, Theme.Color.bg), ratio(Theme.Color.sec, Theme.Color.bg))
    }

    /// The owner's green bubble: its text, and its voice icon (72% of the text's colour over the bubble).
    func testTheOwnersBubbleReachesFourAndAHalf() {
        XCTAssertGreaterThanOrEqual(ratio(Theme.Color.bubbleInk, Theme.Color.bubble), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(over(Theme.Color.bubbleInk.withAlphaComponent(0.72), Theme.Color.bubble), Theme.Color.bubble), 3)
    }

    func testSecAndTextReachFourAndAHalf() {
        for (name, background) in dimBackgrounds {
            XCTAssertGreaterThanOrEqual(ratio(Theme.Color.sec, background), 4.5, "sec on \(name)")
            XCTAssertGreaterThanOrEqual(ratio(Theme.Color.text, background), 4.5, "text on \(name)")
        }
        // The size of an attachment is on its chip, over the composer's glass.
        let chip = over(Theme.Color.fileChip, over(Theme.Color.composer, Theme.Color.bg))
        XCTAssertGreaterThanOrEqual(ratio(Theme.Color.sec, chip), 4.5, "sec on a file chip")
    }
}
