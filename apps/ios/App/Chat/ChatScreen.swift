import SwiftUI
import DispatchKit

/// Chat (the frame): the status line in the top bar. Task 17 adds the transcript; Task 23 the composer.
struct ChatScreen: View {
    let model: AppModel
    @State private var showConnection = false

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            content
                .padding(.top, Theme.Metric.statusBarHeight)
                .ignoresSafeArea(edges: .top)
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
            Spacer(minLength: 0)
        }
        #if DEBUG
        // A screen check opens the sheet at launch: `-sheet connection`.
        .onAppear { if ProcessInfo.processInfo.arguments.contains("connection"), ProcessInfo.processInfo.arguments.contains("-sheet") { showConnection = true } }
        #endif
    }
}
