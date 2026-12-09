import SwiftUI
import DispatchKit

/// The model pill of the composer (`.pill`): the label of the model in use and `caretDown`. A tap opens the model sheet.
struct ModelPill: View {
    let settings: ChatSettings?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Metric.pillGap) {
                Text(Self.label(settings))
                    .themeText(Theme.Text.modelPillTracked)
                    .foregroundStyle(Theme.Color.body.swiftUI)
                    .lineLimit(1)
                IconView(.caretDown, size: Theme.Metric.pillCaret)
                    .foregroundStyle(Theme.Color.dim.swiftUI)
            }
            .padding(.horizontal, Theme.Metric.pillPaddingH)
            .frame(height: Theme.Metric.modelPillHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Model")
        .accessibilityValue(Self.label(settings))
        .accessibilityIdentifier("model-pill")
    }

    /// The label of the model in use: the picked model, else the default of the harness. "Model" before the settings arrive.
    static func label(_ s: ChatSettings?) -> String {
        guard let s else { return "Model" }
        if s.model == nil, s.harness == "codex" { return "Codex default" }
        let id = s.model ?? s.defaultModel
        return id.prefix(1).uppercased() + id.dropFirst()
    }
}
