import SwiftUI
import UIKit
import DispatchKit

/// The Copy pill of screen 6 (`.copy`): `copy` and "Copy" on white at 7%; after a tap `check` and "Copied" in
/// `accent` on `accentSoft` for 2 s. `copy` returns false when nothing was copied (a secret whose check failed).
struct CopyPill: View {
    var label: String = "Copy"
    var accessibilityName: String? = nil
    let copy: @MainActor () async -> Bool

    @State private var copied = false
    @State private var reset: Task<Void, Never>?

    /// A plain text: the general pasteboard, as the web's copy.
    init(text: String, label: String = "Copy", accessibilityName: String? = nil) {
        self.label = label
        self.accessibilityName = accessibilityName
        self.copy = { UIPasteboard.general.string = text; return true }
    }

    init(label: String = "Copy", accessibilityName: String? = nil, copy: @escaping @MainActor () async -> Bool) {
        self.label = label
        self.accessibilityName = accessibilityName
        self.copy = copy
    }

    var body: some View {
        Button {
            Task { @MainActor in
                guard await copy() else { return }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                copied = true
                reset?.cancel()
                reset = Task { @MainActor in
                    try? await Task.sleep(for: .seconds(Theme.Metric.itemCopiedSeconds))
                    guard !Task.isCancelled else { return }
                    copied = false
                }
            }
        } label: {
            HStack(spacing: Theme.Metric.itemCopyGap) {
                IconView(copied ? .check : .copy, size: Theme.Metric.itemCopyIcon)
                Text(copied ? "Copied" : label).themeText(Theme.Text.itemCopy).lineLimit(1)
            }
            .foregroundStyle((copied ? Theme.Color.accent : Theme.Color.body).swiftUI)
            .padding(.horizontal, Theme.Metric.itemCopyPaddingH)
            .frame(height: Theme.Metric.copyPillHeight)
            .background(Capsule().fill((copied ? Theme.Color.accentSoft : Theme.Color.itemCopyFill).swiftUI))
            .contentShape(Capsule())
            .animation(.snappy(duration: 0.18), value: copied)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel(copied ? "Copied" : (accessibilityName ?? label))
        .onDisappear { reset?.cancel() }
    }
}

/// A filled button of an item's page ("Open", "Show", "Send"): `accent` with `accentInk`, the copy pill's height.
struct ItemButton: View {
    let title: String
    var icon: IconName? = nil
    var filled = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Metric.itemCopyGap) {
                if let icon { IconView(icon, size: Theme.Metric.itemCopyIcon) }
                Text(title).themeText(Theme.Text.itemButton).lineLimit(1)
            }
            .foregroundStyle((filled ? Theme.Color.accentInk : Theme.Color.body).swiftUI)
            .padding(.horizontal, Theme.Metric.itemCopyPaddingH + 2)
            .frame(height: Theme.Metric.copyPillHeight)
            .background(Capsule().fill((filled ? Theme.Color.accent : Theme.Color.itemCopyFill).swiftUI))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel(title)
    }
}

/// A box of an item's page (`.cmd`): `surface`, radius 16, a hairline.
struct ItemCard<Content: View>: View {
    var padding = EdgeInsets(top: Theme.Metric.commandCardTop, leading: Theme.Metric.commandCardLeading,
                             bottom: Theme.Metric.commandCardBottom, trailing: Theme.Metric.commandCardTrailing)
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.Metric.commandCardRadius, style: .continuous).fill(Theme.Color.surface.swiftUI))
            .overlay(RoundedRectangle(cornerRadius: Theme.Metric.commandCardRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: Theme.Metric.hairline))
    }
}

/// A quiet line of an item's page (a count, a hint, "This kind needs a newer app.").
struct ItemHint: View {
    let text: String
    var body: some View {
        Text(text).themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.sec.swiftUI)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
