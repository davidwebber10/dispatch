import SwiftUI
import DispatchKit

/// The round buttons at the right of the top bar of Chat (screen 1) and what they open:
/// the Inbox (`tray`, the unread count; Task 27). ChatScreen draws this layer over the conversation.
struct ChatSideButtons: View {
    let model: AppModel
    @State private var showInbox = false
    @State private var showUpdate = false

    private var inbox: InboxStore { model.side.inbox }
    /// Off only when the Mac answered and has no `inbox-v1`; with no answer yet the button works.
    private var inboxOn: Bool { model.facts.map { $0.has(.inbox) } ?? true }

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                HStack(spacing: Theme.Metric.roundButtonGap) {
                    Spacer(minLength: 0)
                    inboxButton
                }
                .padding(.trailing, Theme.Metric.topBarTrailing)
                .frame(height: Theme.Metric.topBarHeight)
                Spacer(minLength: 0)
            }
            .padding(.top, Theme.Metric.statusBarHeight)
            .ignoresSafeArea(edges: .top)

            if showInbox {
                InboxScreen(store: inbox, onBack: { showInbox = false })
                    .transition(.move(edge: .trailing))
                    .zIndex(1)
            }
        }
        .animation(.snappy(duration: 0.3), value: showInbox)
        .task(id: model.client.map(ObjectIdentifier.init)) {
            model.side.attach(model.client)
            if model.client != nil { await inbox.refreshUnread() }
        }
        .onChange(of: model.link) { _, link in
            // Events were lost while the link was down: the count again.
            if link == .open { Task { await inbox.refreshUnread() } }
        }
        .alert(updateText, isPresented: $showUpdate) { Button("OK", role: .cancel) {} }
        #if DEBUG
        // A screen check opens the Inbox at launch: `-open inbox`.
        .onAppear { if let i = ProcessInfo.processInfo.arguments.firstIndex(of: "-open"), ProcessInfo.processInfo.arguments.dropFirst(i + 1).first == "inbox" { showInbox = true } }
        #endif
    }

    private var inboxButton: some View {
        Button {
            if inboxOn { showInbox = true } else { showUpdate = true }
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
