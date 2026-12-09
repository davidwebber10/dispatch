import SwiftUI

extension View {
    /// A text style of the theme: its font, tracking, case and line height.
    func themeText(_ style: Theme.TextStyle) -> some View {
        let font = style.font()
        return self
            .font(SwiftUI.Font(font))
            .tracking(style.kern(for: font))
            .textCase(style.upperCase ? .uppercase : nil)
            .lineSpacing(style.lineHeight(for: font).map { max(0, $0 - font.lineHeight) } ?? 0)
    }
}
