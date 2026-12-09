import SwiftUI
import DispatchKit

/// Chat: the status line in the top bar, the transcript under it (with a fade at its top), and the quiet
/// lines over the composer. Task 23 adds the composer.
struct ChatScreen: View {
    let model: AppModel
    @State private var showConnection = false

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            content
                // A container with the same frame as the root merges into it: this one has the safe-area frame and a label.
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Chat")
                .accessibilityIdentifier("chat-root")
            // MARK: Composer
            ComposerLayer(model: model)         // the composer, its menus and the model sheet (Tasks 23 to 25); its height: ComposerInsetKey
            // MARK: Inbox
            ChatSideButtons(model: model)       // the tray and Threads buttons, the Inbox and the Threads sheet (Tasks 27, 30)
            // MARK: Voice
            VoiceLayer(model: model)            // the voice screen over Chat, its events and the app's life (Task 29)
            BottomSheet(isPresented: $showConnection) { ConnectionSheet(model: model) }
            // MARK: Notifications
            PushLayer(model: model)             // the permission sheet, presence and the DEBUG -openPush (Task 31)
            // MARK: Settings
            SettingsLayer(model: model)         // the Settings page over Chat and its sheets (Task 33)
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            HStack(spacing: Theme.Metric.statusDotGap) {
                StatusLine(status: model.status) { showConnection = true }
                Spacer(minLength: 0)
            }
            .padding(.leading, Theme.Metric.topBarLeading)
            .padding(.trailing, Theme.Metric.topBarTrailing)
            .frame(height: Theme.Metric.topBarHeight)
            ZStack(alignment: .top) {
                TranscriptView(model: model)
                    .ignoresSafeArea(edges: .bottom)
                // The rows fade out under the top bar (`.tfade`).
                LinearGradient(colors: [Theme.Color.bg.swiftUI, Theme.Color.bg.swiftUI.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(height: Theme.Metric.transcriptFade)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            QuietLines(chat: model.chat)
        }
        #if DEBUG
        // A screen check opens the sheet at launch: `-sheet connection`.
        .onAppear { if ProcessInfo.processInfo.arguments.contains("connection"), ProcessInfo.processInfo.arguments.contains("-sheet") { showConnection = true } }
        #endif
    }
}

/// The quiet lines over the composer: Chat is unavailable, or its account is signed out.
struct QuietLines: View {
    let chat: ChatStore

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.foldMetaTop) {
            if let text = chat.unavailable { line(text) }
            if chat.signedOut.contains(where: { $0.signedOut }) { line("Chat's account is signed out. Sign in on the Mac.") }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, Theme.Metric.sidePadding)
    }

    private func line(_ text: String) -> some View {
        Text(text).themeText(Theme.Text.foldMeta).foregroundStyle(Theme.Color.amber.swiftUI).padding(.vertical, Theme.Metric.foldMetaTop)
    }
}
