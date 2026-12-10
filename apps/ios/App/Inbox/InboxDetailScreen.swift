import SwiftUI
import DispatchKit

/// One Inbox item (screen 6): the back link "Inbox", a menu (`dotsThree`: Share, Delete), the from line (the kind's
/// icon, "<project> · <thread> · <time>"), the title, the note, then the view of the kind. It draws from the list at
/// once and reads the item fresh; a 404 sends it back to the list with "This item is no longer in the Inbox."
struct InboxDetailScreen: View {
    let app: AppModel
    @Bindable var nav: InboxNavigation
    @State private var model: InboxDetailModel
    @State private var files: InboxFileLoader
    @State private var askDelete = false
    @Environment(\.scenePhase) private var scenePhase

    init(app: AppModel, nav: InboxNavigation, id: String) {
        self.app = app
        self.nav = nav
        _model = State(initialValue: InboxDetailModel(id: id, store: app.side.inbox, api: app.side.api))
        _files = State(initialValue: InboxFileLoader(pageId: id, root: app.environment.inboxFilesURL, box: app.side.api, downloader: app.inboxDownloader))
    }

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            VStack(spacing: 0) {
                topBar
                ScrollView {
                    content
                        .padding(.horizontal, Theme.Metric.sidePadding)
                        .padding(.top, Theme.Metric.itemTop)
                        .padding(.bottom, Theme.Metric.fabFade / 2)
                }
                .scrollIndicators(.hidden)
            }
            if isSecret && scenePhase != .active { SecretPrivacyCover() }
        }
        .background(BackSwipe().frame(width: 0, height: 0))
        .toolbar(.hidden, for: .navigationBar)
        .task(id: app.client.map(ObjectIdentifier.init)) { await model.load() }
        .onChange(of: nav.dropEvents) {
            guard let e = nav.dropEvent, e.id == model.id else { return }
            Task { await model.dropChanged(deleted: e.deleted) }
        }
        // The page left the stack (Back, another item in its place, the Inbox closed): its downloads stop and its
        // files go. Not `onDisappear`: the picture pager's full-screen cover makes the page disappear too.
        .onChange(of: nav.path) { _, path in
            if !path.contains(model.id) { let f = files; Task { await f.close() } }
        }
        .onChange(of: model.phase) { _, p in
            if p == .gone { nav.itemGone(model.id) }
            if p == .deleted { nav.pop(model.id) }
        }
        .confirmationDialog("Delete this item?", isPresented: $askDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { Task { await model.delete() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("It goes from the Inbox on the Mac and on each device.")
        }
    }

    private var isSecret: Bool { model.kind == .secret }

    // MARK: The parts

    private var topBar: some View {
        HStack(spacing: Theme.Metric.roundButtonGap) {
            Button { nav.pop(model.id) } label: {
                HStack(spacing: Theme.Metric.backGap) {
                    IconView(.caretLeft, size: Theme.Metric.backIcon)
                    Text("Inbox").themeText(Theme.Text.back)
                }
                .foregroundStyle(Theme.Color.accent.swiftUI)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Inbox")
            .accessibilityIdentifier("item-back")
            Spacer(minLength: 0)
            Menu {
                if let d = model.drop, let kind = model.kind, let text = InboxItem.shareText(d, kind: kind) {
                    Button { ItemPresenter.share([text]) } label: { Label { Text("Share") } icon: { Image(uiImage: IconName.export.menuImage) } }
                }
                Button(role: .destructive) { askDelete = true } label: { Label { Text("Delete") } icon: { Image(uiImage: IconName.trash.menuImage) } }
            } label: {
                RoundIcon(icon: .dotsThree)
            }
            .accessibilityLabel("More")
            .accessibilityIdentifier("item-menu")
        }
        .padding(.leading, Theme.Metric.topBarLeading)
        .padding(.trailing, Theme.Metric.topBarTrailing)
        .frame(height: Theme.Metric.topBarHeight)
    }

    @ViewBuilder private var content: some View {
        if let d = model.drop {
            VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
                if let problem = model.deleteProblem {
                    ItemHint(text: problem).accessibilityIdentifier("item-delete-problem")
                }
                fromLine(d)
                Text(d.title)
                    .themeText(Theme.Text.itemTitle)
                    .foregroundStyle(Theme.Color.text.swiftUI)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("item-title")
                if let note = d.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
                    Text(note)
                        .themeText(Theme.Text.itemNote)
                        .foregroundStyle(Theme.Color.body.swiftUI)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("item-note")
                }
                kindView(d)
            }
        } else {
            switch model.phase {
            case .failed(let t): ItemHint(text: t).padding(.top, Theme.Metric.itemGap)
            default:
                ProgressView().tint(Theme.Color.sec.swiftUI).frame(maxWidth: .infinity).padding(.top, Theme.Metric.itemGap * 2)
                    .accessibilityLabel("Loading the item")
            }
        }
    }

    private func fromLine(_ d: InboxDrop) -> some View {
        let time = InboxPreview.time(d.createdAt, now: SceneClock.now, calendar: .current)
        let parts = [d.projectName, d.threadTitle, time].compactMap { $0?.isEmpty == false ? $0 : nil }
        return HStack(spacing: Theme.Metric.itemFromGap) {
            IconView(InboxPreview.icon(model.kind ?? .unknown), size: Theme.Metric.itemFromIcon)
                .foregroundStyle(Theme.Color.accent.swiftUI)
            Text(parts.joined(separator: " · "))
                .themeText(Theme.Text.fromLine)
                .foregroundStyle(Theme.Color.sec.swiftUI)
                .themeLineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("item-from")
    }

    @ViewBuilder private func kindView(_ d: InboxDrop) -> some View {
        switch model.kind {
        case nil:
            ProgressView().tint(Theme.Color.sec.swiftUI).frame(maxWidth: .infinity).accessibilityLabel("Loading the item")
        case .command: CommandKindView(drop: d)
        case .link: LinkKindView(drop: d)
        case .code: CodeKindView(drop: d)
        case .secret: SecretKindView(drop: d, path: nav.path, api: app.side.api, auth: authenticator).id(d.id)
        case .steps: StepsKindView(drop: d)
        case .diff: DiffKindView(drop: d)
        case .table: TableKindView(drop: d, files: files)
        case .doc: DocKindView(drop: d)
        case .text: TextKindView(drop: d)
        case .images: ImagesKindView(drop: d, files: files)
        case .files: FilesKindView(drop: d, files: files)
        case .card: CardKindView(drop: d)
        default: UnknownKindView(drop: d)
        }
    }

    private var authenticator: OwnerAuthenticator {
        #if DEBUG
        if app.environment.isScene { return SceneAuthenticator() }
        #endif
        return DeviceOwnerAuthenticator()
    }
}

/// A kind with nothing this app can draw: what the item has, as text, and the web's link and files.
struct UnknownKindView: View {
    let drop: InboxDrop
    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            if let t = drop.text, !t.isEmpty { TextKindView(drop: drop) }
            if InboxItem.httpURL(drop.url) != nil { LinkKindView(drop: drop) }
            if (drop.text ?? "").isEmpty && drop.url == nil { ItemHint(text: "This kind needs a newer app.") }
        }
    }
}
