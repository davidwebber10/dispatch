import SwiftUI
import DispatchKit

/// Chat: the status line in the top bar, the transcript under it (with a fade at its top), and the quiet
/// lines over the composer. Task 23 adds the composer.
struct ChatScreen: View {
    let model: AppModel
    @State private var showConnection = false
    @Environment(ServerShelf.self) private var shelf: ServerShelf?

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            // VoiceOver reads the top bar (the status line, then the round buttons), then the transcript, then the composer:
            // the code has that order, and the sort priorities say it. The zIndex keeps the order of the layers on the screen.
            topBar.accessibilityHidden(covered).accessibilitySortPriority(3).zIndex(2)
            // MARK: Inbox
            ChatSideButtons(model: model)       // the tray and Threads buttons, the Inbox and the Threads sheet (Tasks 27, 30)
                .accessibilitySortPriority(2)
                .zIndex(2)
            content
                // A container with the same frame as the root merges into it: this one has the safe-area frame and a label.
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Chat")
                .accessibilityIdentifier("chat-root")
                .accessibilitySortPriority(1)
                .accessibilityHidden(covered)
            // MARK: Composer
            ComposerLayer(model: model)         // the composer, its menus and the model sheet (Tasks 23 to 25); its height: ComposerInsetKey
                .modifier(HiddenWhenCovered(covered: covered))
                .zIndex(1)
            // MARK: Voice
            VoiceLayer(model: model).zIndex(3)  // the voice screen over Chat, its events and the app's life (Task 29)
            BottomSheet(isPresented: $showConnection) { ConnectionSheet(model: model, close: { showConnection = false }) }.zIndex(4)
            // MARK: Notifications
            PushLayer(model: model).zIndex(5)   // the permission sheet, presence and the DEBUG -openPush (Task 31)
            // MARK: Settings
            SettingsLayer(model: model).zIndex(6)   // the Settings page over Chat and its sheets (Task 33)
        }
        // A tap on a notification closes the Connection sheet (final review R8a; ChatSideButtons opens the place).
        .onChange(of: model.push.open?.id) { _, id in if id != nil { showConnection = false } }
        // VoiceOver: one announcement when a reply ends; the focus stays where it is (the live reply is not read piece by piece).
        .onChange(of: model.chat.turn.status) { old, new in
            guard UIAccessibility.isVoiceOverRunning, let text = Self.announcement(from: old, to: new) else { return }
            UIAccessibility.post(notification: .announcement, argument: text)
        }
    }

    /// A layer covers Chat (the Inbox, the Threads sheet, the voice screen, the Connection sheet or Settings): VoiceOver
    /// does not find Chat under it.
    private var covered: Bool {
        let push = model.push
        return push.inboxShown || push.threadsSheetShown || push.settingsShown || model.voice.showScreen || showConnection
    }

    /// The words that VoiceOver says when the turn changes: "Chat replied" when a turn that ran ends well, else nil.
    static func announcement(from old: TurnStatus, to new: TurnStatus) -> String? {
        let ran = old == .running || old == .waiting
        return ran && new == .idle ? "Chat replied" : nil
    }

    /// The status line at the left of the top bar (the round buttons at its right are ChatSideButtons).
    private var topBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: Theme.Metric.statusDotGap) {
                StatusLine(status: model.status, serverName: shelf.flatMap { $0.list.ids.count > 1 ? model.macName : nil }) { showConnection = true }
                Spacer(minLength: 0)
            }
            .padding(.leading, Theme.Metric.topBarLeading)
            // The round buttons are in another layer (ChatSideButtons): the line ends before them (security check 3, T7c).
            .padding(.trailing, StatusLine.buttonsWidth)
            .frame(height: Theme.Metric.topBarHeight)
            Spacer(minLength: 0)
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            Color.clear.frame(height: Theme.Metric.topBarHeight).accessibilityHidden(true)       // under the top bar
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
        // Review 4, F2: "Restore the servers" made the model again; its Connection sheet opens again on the restored list.
        .onAppear { if shelf?.takeReopenConnection() == true { showConnection = true } }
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

/// Hides a layer from VoiceOver while another layer covers Chat. It adds no accessibility modifier when Chat is not
/// covered (an `accessibilityHidden(false)` made the composer layer a container with no label).
private struct HiddenWhenCovered: ViewModifier {
    let covered: Bool
    func body(content: Content) -> some View {
        if covered { content.accessibilityHidden(true) } else { content }
    }
}

