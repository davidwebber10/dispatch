import SwiftUI
import UIKit
import DispatchKit

/// The row of a dictation, in the place of the composer's text while it records, sends, transcribes or failed.
/// The draft stays in the composer's model; the text comes back when the row goes.
struct DictationRow: View {
    let dictation: DictationModel

    var body: some View {
        Group {
            switch dictation.phase {
            case .idle: EmptyView()
            case .recording: recording
            case .sending: working("Sending…")
            case .transcribing: working("Transcribing…")
            case .failed(let text): problem(text, isError: true, retry: true)
            case .noSetup: problem(DictationModel.noSetupText, isError: false, retry: true)
            case .denied: problem(DictationModel.deniedText, isError: true, retry: false)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dictation-row")
    }

    private var recording: some View {
        HStack(spacing: Theme.Metric.dictationGap) {
            round(icon: .x, ink: Theme.Color.body, fill: Theme.Color.composerButton, label: "Cancel the recording", id: "dictation-cancel") { dictation.cancel() }
                .padding(.leading, Theme.Metric.plusLead)
            Circle().fill(Theme.Color.red.swiftUI)
                .frame(width: Theme.Metric.dictationDot, height: Theme.Metric.dictationDot)
                .accessibilityHidden(true)
            Text(DictationModel.clock(dictation.elapsed))
                .themeText(Theme.Text.dictationTime)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .monospacedDigit()
                .accessibilityLabel("Recording, \(DictationModel.clock(dictation.elapsed))")
                .accessibilityIdentifier("dictation-time")
            LevelMeter(level: dictation.level)
            Spacer(minLength: 0)
            round(icon: .check, ink: Theme.Color.accentInk, fill: Theme.Color.accent, label: "Stop and transcribe", id: "dictation-done") { dictation.done() }
        }
        .frame(minHeight: Theme.Metric.composerButton)
    }

    private func working(_ text: String) -> some View {
        HStack(spacing: Theme.Metric.dictationGap) {
            SpinnerRing().frame(width: Theme.Metric.spinner, height: Theme.Metric.spinner)
            Text(text)
                .themeText(Theme.Text.dictationStatus)
                .foregroundStyle(Theme.Color.sec.swiftUI)
                .accessibilityIdentifier("dictation-status")
        }
        .frame(minHeight: Theme.Metric.composerButton)
    }

    private func problem(_ text: String, isError: Bool, retry: Bool) -> some View {
        VStack(alignment: .leading, spacing: Theme.Metric.dictationGap) {
            Text(text)
                .themeText(Theme.Text.dictationStatus)
                .foregroundStyle((isError ? Theme.Color.red : Theme.Color.sec).swiftUI)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("dictation-message")
            HStack(spacing: Theme.Metric.dictationGap) {
                if retry {
                    pill("Try again", id: "dictation-retry", strong: true) { dictation.retry() }
                    pill("Discard", id: "dictation-discard", strong: false) { dictation.discard() }
                } else {
                    pill("Open Settings", id: "dictation-settings", strong: true) {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }
                    pill("Close", id: "dictation-close", strong: false) { dictation.discard() }
                }
            }
        }
        .padding(.trailing, Theme.Metric.composerPaddingLeading - Theme.Metric.composerPaddingTrailing)
    }

    private func round(icon: IconName, ink: UIColor, fill: UIColor, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            IconView(icon, size: Theme.Metric.composerIcon)
                .foregroundStyle(ink.swiftUI)
                .frame(width: Theme.Metric.composerButton, height: Theme.Metric.composerButton)
                .background(Circle().fill(fill.swiftUI))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func pill(_ title: String, id: String, strong: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .themeText(Theme.Text.modelPillTracked)
                .foregroundStyle((strong ? Theme.Color.accent : Theme.Color.body).swiftUI)
                .padding(.horizontal, Theme.Metric.dictationPillPaddingH)
                .frame(height: Theme.Metric.projectChipHeight)
                .background(Capsule().fill((strong ? Theme.Color.accentSoft : Theme.Color.composerButton).swiftUI))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}

/// A few bars that follow the level of the sound.
private struct LevelMeter: View {
    let level: Double
    /// The bars in the middle move most.
    private static let weights: [Double] = [0.55, 0.8, 1, 0.8, 0.55]

    var body: some View {
        HStack(alignment: .center, spacing: Theme.Metric.meterBarGap) {
            ForEach(Self.weights.indices, id: \.self) { i in
                Capsule()
                    .fill(Theme.Color.sec.swiftUI)
                    .frame(width: Theme.Metric.meterBarWidth,
                           height: max(Theme.Metric.meterBarWidth, Theme.Metric.meterHeight * level * Self.weights[i]))
            }
        }
        .frame(height: Theme.Metric.meterHeight)
        .animation(Motion.animation(.linear(duration: 0.1)), value: level)
        .accessibilityHidden(true)
    }
}

/// The app's spinner (a fold that runs) in SwiftUI.
private struct SpinnerRing: UIViewRepresentable {
    func makeUIView(context: Context) -> SpinnerView { SpinnerView() }
    func updateUIView(_ v: SpinnerView, context: Context) {}
}
