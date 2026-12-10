import SwiftUI
import DispatchKit

/// The round buttons at the right of the top bar of Chat (screen 1) and what they open:
/// the Chat menu (`dotsThree`: Search and Tool calls; Task 22), the Threads sheet (`treeStructure`, the count that needs you; Task 30) and the Inbox (`tray`, the unread count; Task 27). ChatScreen draws this layer over the conversation.
struct ChatSideButtons: View {
    let model: AppModel
    @State private var showUpdate = false
    @State private var showThreads = false
    @State private var showSearch = false
    @State private var openThread: PaneThread?
    #if DEBUG
    /// `-open item:<id>` opens the item once the Inbox has the client (as a real tap does, after the attach).
    @State private var launchItem: String? = ChatSideButtons.launchItem()
    #endif

    private var inbox: InboxStore { model.side.inbox }
    /// Open or not, and the item page (Task 28): on the model, so a notification can open an item.
    private var nav: InboxNavigation { model.side.nav }
    private var threads: ThreadsStore { model.side.threads }
    /// Off only when the Mac answered and has no `inbox-v1`; with no answer yet the button works.
    private var inboxOn: Bool { model.facts.map { $0.has(.inbox) } ?? true }

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                HStack(spacing: Theme.Metric.roundButtonGap) {
                    Spacer(minLength: 0)
                    ChatMenu(model: model) { showSearch = true }
                    threadsButton
                    inboxButton
                }
                .padding(.trailing, Theme.Metric.topBarTrailing)
                .frame(height: Theme.Metric.topBarHeight)
                Spacer(minLength: 0)
            }
            // The buttons sit at the real safe area, level with the status line of ChatScreen.

            if nav.isOpen {
                InboxLayer(model: model, nav: nav)
                    // A layer over Chat: VoiceOver stays in it, and the escape gesture closes it.
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { nav.close() }
                    .transition(Motion.transition(.move(edge: .trailing)))
                    .zIndex(1)
            }
            BottomSheet(isPresented: $showThreads) {
                ThreadsSheet(store: threads) { t in
                    showThreads = false
                    openThread = t
                }
            }
            .zIndex(2)
        }
        .animation(Motion.animation(.snappy(duration: 0.3)), value: nav.isOpen)
        .sheet(isPresented: $showSearch) {
            SearchSheet(chat: model.client) { hit in Task { await model.chat.open(at: hit.i) } }
        }
        .fullScreenCover(item: $openThread) { t in
            ThreadWebScreen(model: model, thread: t) { openThread = nil }
                .preferredColorScheme(.dark)
        }
        .task(id: model.client.map(ObjectIdentifier.init)) {
            model.side.attach(model.connection)
            #if DEBUG
            // The item page loads through the Inbox's client: it opens only after the attach (final review R8e).
            if model.client != nil, let id = launchItem {
                launchItem = nil
                model.openInboxItem(id)
            }
            #endif
            if model.client != nil {
                async let unread: Void = model.refreshUnread()          // and the badge
                async let listed: Void = threads.load()
                _ = await (unread, listed)
            }
        }
        .onChange(of: model.link) { _, link in
            // Events were lost while the link was down: the count again.
            if link == .open { Task { await model.refreshUnread(); await threads.load() } }
        }
        .alert(updateText, isPresented: $showUpdate) { Button("OK", role: .cancel) {} }
        // MARK: Notifications
        // A tap on a notification opens its place (Task 31); the covers tell presence; the badge is the unread count.
        .onChange(of: model.push.open) { _, open in
            guard let target = open?.target else { return }
            // Final review R8a: each sheet and cover goes first (each layer closes its own on this change: Settings,
            // the Connection sheet, the model sheet and the composer's pickers, a voice screen with no live call).
            // A live call keeps its screen: the place opens under it, and shows when the owner closes the voice screen.
            showThreads = false
            showSearch = false
            openThread = nil
            // The place opens when the sheets and covers that close now have gone: the Inbox hides the composer, and a
            // cover whose view goes while it is up stays on the screen, empty, over the place (seen with the model sheet).
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(450))
                guard model.push.open?.id == open?.id else { return }
                // The Inbox opens at the item's page (Task 28), or at the list when the notification names no item.
                if case .inbox(let item) = target { nav.open(itemId: item ?? "") } else { nav.close() }
                if case .thread(let t) = target { openThread = t }
            }
        }
        .onChange(of: nav.isOpen, initial: true) { _, shown in model.push.inboxShown = shown }
        .onChange(of: openThread?.id, initial: true) { _, id in model.push.threadShown = id }
        .onChange(of: showThreads, initial: true) { _, shown in model.push.threadsSheetShown = shown }
        .onChange(of: inbox.unread) { _, unread in Task { await model.push.badge(unread) } }
        #if DEBUG
        // A screen check opens the Inbox or the Threads sheet at launch: `-open inbox`, `-open threads`;
        // an Inbox item `-open item:<id>` (the task above opens it, after the attach), and Send a secret `-open send-secret`.
        .onAppear {
            let args = ProcessInfo.processInfo.arguments
            guard let i = args.firstIndex(of: "-open"), let what = args.dropFirst(i + 1).first else { return }
            if what == "inbox" { nav.isOpen = true }
            if what == "send-secret" { nav.isOpen = true; nav.sendingSecret = true }
            if what == "threads" { showThreads = true }
        }
        #endif
    }

    #if DEBUG
    /// The id of `-open item:<id>`, if the launch has it.
    private static func launchItem() -> String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-open"), let what = args.dropFirst(i + 1).first, what.hasPrefix("item:") else { return nil }
        return String(what.dropFirst(5))
    }
    #endif

    private var threadsButton: some View {
        Button { showThreads = true } label: {
            RoundIcon(icon: .treeStructure)
                .overlay(alignment: .topTrailing) {
                    if threads.needsYou > 0 { CountBadge(count: threads.needsYou, quiet: true).accessibilityIdentifier("threads-badge") }
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Threads")
        .accessibilityHint("The threads that Chat started.")
        .accessibilityValue(threads.needsYou > 0 ? "\(threads.needsYou) need you" : "")
        .accessibilityIdentifier("threads-button")
    }

    private var inboxButton: some View {
        Button {
            if inboxOn { nav.isOpen = true } else { showUpdate = true }
        } label: {
            RoundIcon(icon: .tray)
                .opacity(inboxOn ? 1 : 0.4)
                .overlay(alignment: .topTrailing) {
                    if inboxOn, inbox.unread > 0 { CountBadge(count: inbox.unread, quiet: false).accessibilityIdentifier("inbox-badge") }
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Inbox")
        .accessibilityValue(inboxOn ? (inbox.unread > 0 ? "\(inbox.unread) unread" : "") : updateText)
        .accessibilityIdentifier("inbox-button")
    }
}

/// The count on a round button (`.badge`): `accent` with `accentInk`, or quiet (`.badge.q`) in `raised2` with `body`.
struct CountBadge: View {
    let count: Int
    let quiet: Bool

    var body: some View {
        Text("\(count)")
            .themeText(Theme.Text.badge)
            // The badge sits on a round button of a fixed size: it grows only a little (the button's value says the count).
            .dynamicTypeSize(...DynamicTypeSize.xLarge)
            .foregroundStyle((quiet ? Theme.Color.body : Theme.Color.accentInk).swiftUI)
            .padding(.horizontal, Theme.Metric.badgePaddingH)
            .frame(minWidth: Theme.Metric.badgeMin, minHeight: Theme.Metric.badgeMin)
            .background(Capsule().fill((quiet ? Theme.Color.raised2 : Theme.Color.accent).swiftUI))
            .overlay { if quiet { Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1) } }
            .padding(Theme.Metric.badgeRing)
            .background(Capsule().fill(Theme.Color.bg.swiftUI))
            .offset(x: Theme.Metric.badgeOffset + Theme.Metric.badgeRing, y: -(Theme.Metric.badgeOffset + Theme.Metric.badgeRing))
            .accessibilityLabel("\(count)")
    }
}
