import SwiftUI
import DispatchKit

/// The Inbox over Chat: the list (screen 5) at the root of a navigation stack, so a row pushes its item (screen 6)
/// and the normal back swipe goes back; the sheet of Send a secret; and the line that says an item went away.
struct InboxLayer: View {
    let model: AppModel
    @Bindable var nav: InboxNavigation

    var body: some View {
        NavigationStack(path: $nav.path) {
            InboxScreen(store: model.side.inbox, onBack: { nav.close() }, onOpen: { nav.push($0.id) }, onSendSecret: { nav.sendingSecret = true })
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: String.self) { id in
                    // One page for one id: a page never takes over the state (a shown secret, files) of another.
                    InboxDetailScreen(app: model, nav: nav, id: id).id(id)
                }
        }
        .environment(nav)
        .overlay(alignment: .top) { if let notice = nav.notice { noticeLine(notice) } }
        .animation(Motion.animation(.snappy(duration: 0.25)), value: nav.notice)
        .sheet(isPresented: $nav.sendingSecret) {
            let api = model.side.api
            SendSecretSheet(api: api, projects: { try await api.projects() }, reload: model.client.map(ObjectIdentifier.init)) { nav.sendingSecret = false }
        }
        // Opened at launch (a notification, `-open`), the list's own first load can run before the Mac is attached:
        // load it again when the client comes.
        .task(id: model.client.map(ObjectIdentifier.init)) {
            if model.client != nil { await model.side.inbox.loadOnce() }   // joins the screen's first load (review G9e)
        }
        .onAppear { InboxFileLoader.removeAll(in: model.environment.inboxFilesURL, keeping: nav.path) }
        .onDisappear { InboxFileLoader.removeAll(in: model.environment.inboxFilesURL) }
        .onChange(of: nav.path) { old, new in
            for id in Set(old).subtracting(new) { InboxFileLoader.remove(pageId: id, in: model.environment.inboxFilesURL) }
        }
        .task(id: nav.notice) {
            guard nav.notice != nil else { return }
            try? await Task.sleep(for: .seconds(Theme.Metric.itemNoticeSeconds))
            if !Task.isCancelled { nav.notice = nil }
        }
    }

    private func noticeLine(_ text: String) -> some View {
        Text(text)
            .themeText(Theme.Text.status)
            .foregroundStyle(Theme.Color.text.swiftUI)
            .padding(.horizontal, Theme.Metric.latestPillPaddingH)
            .frame(height: Theme.Metric.latestPillHeight)
            .background(Capsule().fill(Theme.Color.raised2.swiftUI))
            .overlay(Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: Theme.Metric.hairline))
            .padding(.top, Theme.Metric.topBarHeight + Theme.Metric.itemTop)
            .transition(Motion.transition(.move(edge: .top).combined(with: .opacity)))
            .accessibilityIdentifier("inbox-notice")
            .onTapGesture { nav.notice = nil }
    }
}
