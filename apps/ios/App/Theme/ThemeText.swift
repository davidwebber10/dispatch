import SwiftUI

extension View {
    /// A text style of the theme: its font, tracking, case and line height. With Bold Text on, one weight heavier.
    func themeText(_ style: Theme.TextStyle) -> some View {
        modifier(ThemeTextModifier(style: style))
    }
}

/// The settings of the system that change the theme, each read here once (Task 34):
/// - Bold Text: a text of the theme takes the next heavier weight (`ThemeTextModifier`).
/// - Increase Contrast: `Theme.Color.dim` is `sec` (a dynamic colour).
/// - Reduce Transparency: a material background is its tint's solid colour (`GlassFill`).
/// - Differentiate Without Colour and Button Shapes have no effect of their own: each state that has a colour also
///   has words (the status line, "Not sent", "Not confirmed", "1 failed", the Tailscale states, "+"/"−" of a diff), and
///   each button that is not a round icon has its words.
struct ThemeTextModifier: ViewModifier {
    let style: Theme.TextStyle
    @Environment(\.legibilityWeight) private var legibility
    /// The text size of the environment: the font follows it when it changes (Dynamic Type while the app runs).
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        var s = style
        if legibility == .bold { s.weight = s.weight.bolder }
        let font = s.font(compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize)))
        return content
            .font(SwiftUI.Font(font))
            .tracking(s.kern(for: font))
            .textCase(s.upperCase ? .uppercase : nil)
            .lineSpacing(s.lineHeight(for: font).map { max(0, $0 - font.lineHeight) } ?? 0)
    }
}

extension UIFont.Weight {
    /// The next heavier weight (Bold Text).
    var bolder: UIFont.Weight {
        let r = rawValue
        if r < UIFont.Weight.regular.rawValue { return .regular }
        if r < UIFont.Weight.medium.rawValue { return .semibold }
        if r < UIFont.Weight.bold.rawValue { return .bold }
        return .heavy
    }
}

/// A material background: `.ultraThinMaterial` under the tint of the theme. With Reduce Transparency it is the tint
/// as a solid colour (the system's material alone would still show the tint's alpha over it).
struct GlassFill<S: Shape>: View {
    let shape: S
    let tint: UIColor
    @Environment(\.accessibilityReduceTransparency) private var solid

    var body: some View {
        if solid {
            shape.fill(tint.withAlphaComponent(1).swiftUI)
        } else {
            shape.fill(.ultraThinMaterial).overlay(shape.fill(tint.swiftUI))
        }
    }
}

extension View {
    /// `lineLimit(n)` at the normal text sizes; at the accessibility sizes the text wraps, so no word is cut.
    func themeLineLimit(_ n: Int) -> some View { modifier(ThemeLineLimit(limit: n)) }
}

struct ThemeLineLimit: ViewModifier {
    let limit: Int
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        let wraps = typeSize.isAccessibilitySize
        return content.lineLimit(wraps ? nil : limit).fixedSize(horizontal: false, vertical: wraps)
    }
}
