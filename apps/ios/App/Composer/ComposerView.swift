import SwiftUI
import DispatchKit

/// The composer bar (`.comp`, screen 1): the glass with the text over a row of the plus button, the model
/// pill, the project chip, the microphone (dictation) and the right button (voice, send or stop). While a dictation
/// records, sends or failed, its row is in the place of the text.
struct ComposerView: View {
    @Bindable var composer: ComposerModel
    /// The plus menu is open: the plus button is white.
    let menuOpen: Bool
    let onPlus: () -> Void
    let onModel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let notice = composer.notice {
                Text(notice)
                    .themeText(Theme.Text.composerNotice)
                    .foregroundStyle((composer.noticeIsError ? Theme.Color.red : Theme.Color.sec).swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.bottom, Theme.Metric.composerNoticeBottom)
                    .padding(.trailing, Theme.Metric.composerPaddingLeading - Theme.Metric.composerPaddingTrailing)
                    .accessibilityIdentifier("composer-notice")
            }
            if !composer.attachments.isEmpty {
                AttachmentStrip(attachments: composer.attachments) { composer.remove($0) }
            }
            Group {
                if composer.showsMic {
                    GrowingTextView(text: $composer.text, onPasteItems: { providers in
                        let composer = composer
                        Task { await Pickers.load(providers, into: composer) }
                    }, caret: composer.caret)
                    .padding(.trailing, Theme.Metric.composerPaddingLeading - Theme.Metric.composerPaddingTrailing)
                } else {
                    // The row's round buttons line up with the plus button and the right button under them.
                    DictationRow(dictation: composer.dictation)
                }
            }
                .padding(.top, Theme.Metric.composerTextTop)
                .padding(.bottom, Theme.Metric.composerTextBottom)
            HStack(spacing: Theme.Metric.composerRowGap) {
                plusButton.padding(.leading, Theme.Metric.plusLead)
                ModelPill(settings: composer.chat.settings, action: onModel)
                if let p = composer.project { projectChip(p) }
                Spacer(minLength: 0)
                if composer.showsMic { micButton }
                rightButton
            }
        }
        .padding(EdgeInsets(top: Theme.Metric.composerPaddingTop, leading: Theme.Metric.composerPaddingLeading,
                            bottom: Theme.Metric.composerPaddingBottom, trailing: Theme.Metric.composerPaddingTrailing))
        .background { glass }
    }

    private var glass: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.composerRadius, style: .continuous)
        return GlassFill(shape: shape, tint: Theme.Color.composer)
            .overlay(shape.strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
            .overlay(alignment: .top) {
                // `inset 0 1px 0`: the light along the top edge.
                shape.stroke(Theme.Color.composerHighlight.swiftUI, lineWidth: 1)
                    .mask(alignment: .top) { Rectangle().frame(height: Theme.Metric.composerRadius / 2) }
                    .offset(y: 1)
                    .clipShape(shape)
            }
            .shadow(color: Theme.Color.composerShadow.swiftUI, radius: Theme.Metric.composerShadowRadius, y: Theme.Metric.composerShadowY)
            .environment(\.colorScheme, .dark)
    }

    private var plusButton: some View {
        Button(action: onPlus) {
            IconView(.plus, size: Theme.Metric.composerIcon)
                .foregroundStyle((menuOpen ? Theme.Color.ink : Theme.Color.body).swiftUI)
                .frame(width: Theme.Metric.composerButton, height: Theme.Metric.composerButton)
                .background(Circle().fill((menuOpen ? Theme.Color.text : Theme.Color.composerButton).swiftUI))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Attach")
        .accessibilityHint("Photos, the camera, files or a project.")
        .accessibilityIdentifier("composer-plus")
    }

    private func projectChip(_ p: ProjectStatus) -> some View {
        Button { composer.project = nil } label: {
            HStack(spacing: Theme.Metric.pillGap) {
                IconView(.tagSimple, size: Theme.Metric.projectChipIcon)
                Text(p.name).themeText(Theme.Text.modelPillTracked).lineLimit(1)
                IconView(.x, size: Theme.Metric.projectChipX)
            }
            .foregroundStyle(Theme.Color.accent.swiftUI)
            .padding(.horizontal, Theme.Metric.projectChipPaddingH)
            .frame(height: Theme.Metric.projectChipHeight)
            .background(Capsule().fill(Theme.Color.accentSoft.swiftUI))
        }
        .buttonStyle(.plain)
        .layoutPriority(-1)
        .accessibilityLabel("Project \(p.name)")
        .accessibilityHint("Removes the project")
        .accessibilityIdentifier("project-chip")
    }

    // MARK: Dictation
    private var micButton: some View {
        Button { composer.tapMic() } label: {
            IconView(.microphone, size: Theme.Metric.composerIcon)
                .foregroundStyle(Theme.Color.body.swiftUI)
                .frame(width: Theme.Metric.composerButton, height: Theme.Metric.composerButton)
                .background(Circle().fill(Theme.Color.composerButton.swiftUI))
        }
        .buttonStyle(.plain)
        .disabled(!composer.micEnabled)
        .opacity(composer.micEnabled ? 1 : Theme.Metric.disabledOpacity)
        .accessibilityLabel("Dictate")
        .accessibilityHint(composer.micEnabled ? "Records a message; the Mac writes it into the box." : "A voice call has the microphone.")
        .accessibilityIdentifier("composer-mic")
    }

    @ViewBuilder private var rightButton: some View {
        switch composer.rightButton {
        case .voice:
            round(icon: .waveformFill, size: Theme.Metric.voiceIcon, ink: Theme.Color.accent, fill: Theme.Color.accentSoft, label: "Talk to Chat", id: "composer-voice")
                .disabled(!composer.voiceEnabled)
                .opacity(composer.voiceEnabled ? 1 : Theme.Metric.disabledOpacity)
        case .send:
            round(icon: .arrowUp, size: Theme.Metric.composerIcon, ink: Theme.Color.accentInk, fill: Theme.Color.accent, label: "Send", id: "composer-send")
        case .stop:
            round(icon: .stopFill, size: Theme.Metric.stopIcon, ink: Theme.Color.ink, fill: Theme.Color.text, label: "Stop", id: "composer-stop")
        }
    }

    private func round(icon: IconName, size: CGFloat, ink: UIColor, fill: UIColor, label: String, id: String) -> some View {
        Button { Task { await composer.tapRightButton() } } label: {
            IconView(icon, size: size)
                .foregroundStyle(ink.swiftUI)
                .frame(width: Theme.Metric.composerButton, height: Theme.Metric.composerButton)
                .background(Circle().fill(fill.swiftUI))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityHint(id == "composer-voice" ? "Starts a voice call with Chat." : "")
        .accessibilityIdentifier(id)
    }
}
