import SwiftUI
import DispatchKit

/// The Inbox list (screen 5). It opens from the tray button of Chat and goes back with "Chat" or a drag from the left edge.
struct InboxScreen: View {
    @Bindable var store: InboxStore
    let onBack: () -> Void
    /// A tap on a row (after it is marked read). Task 28 opens the item.
    var onOpen: (InboxDrop) -> Void = { _ in }
    /// "Send a secret". Task 28 opens its sheet.
    var onSendSecret: () -> Void = {}

    @State private var searching = false
    @State private var query = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        ZStack(alignment: .bottom) {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            VStack(spacing: 0) {
                topBar
                title
                if searching { searchField }
                chips
                list
            }
            // The top bar starts at the real safe area (the status bar of this phone), not at the mockup's 58.
            // The fade and the button sit on the screen's edge, not on the safe area (`.fab` bottom 34).
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                ZStack(alignment: .bottom) { fade; sendSecret }
            }
            .ignoresSafeArea(edges: .bottom)
        }
        .overlay(alignment: .leading) { edgeSwipe }
        .task { await store.load() }
        .onChange(of: store.filter) { Task { await store.load() } }
    }

    // MARK: The parts

    private var topBar: some View {
        HStack(spacing: Theme.Metric.roundButtonGap) {
            Button(action: onBack) {
                HStack(spacing: Theme.Metric.backGap) {
                    IconView(.caretLeft, size: Theme.Metric.backIcon)
                    Text("Chat").themeText(Theme.Text.back)
                }
                .foregroundStyle(Theme.Color.accent.swiftUI)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Chat")
            Spacer(minLength: 0)
            Menu {
                Button("Mark all read") { Task { await store.markAllRead() } }
                    .disabled(store.unread == 0)
            } label: {
                RoundIcon(icon: .dotsThree)
            }
            .accessibilityLabel("More")
            .accessibilityIdentifier("inbox-menu")
            Button {
                withAnimation(.snappy(duration: 0.2)) { searching.toggle() }
                if searching { searchFocused = true } else { query = "" }
            } label: {
                RoundIcon(icon: .magnifyingGlass)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search")
            .accessibilityIdentifier("inbox-search")
        }
        .padding(.leading, Theme.Metric.topBarLeading)
        .padding(.trailing, Theme.Metric.topBarTrailing)
        .frame(height: Theme.Metric.topBarHeight)
    }

    private var title: some View {
        Text("Inbox")
            .themeText(Theme.Text.bigTitleTracked)
            .foregroundStyle(Theme.Color.text.swiftUI)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Theme.Metric.sidePadding)
            .padding(.top, Theme.Metric.bigTitleTop)
            .padding(.bottom, Theme.Metric.bigTitleBottom)
            .accessibilityAddTraits(.isHeader)
    }

    private var searchField: some View {
        HStack(spacing: Theme.Metric.filterChipInnerGap) {
            IconView(.magnifyingGlass, size: Theme.Metric.foldIcon).foregroundStyle(Theme.Color.sec.swiftUI)
            TextField("", text: $query, prompt: Text("Search the Inbox").foregroundStyle(Theme.Color.dim.swiftUI))
                .themeText(Theme.Text.preview)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .focused($searchFocused)
                .submitLabel(.search)
                .autocorrectionDisabled()
                .accessibilityIdentifier("inbox-search-field")
        }
        .padding(.horizontal, Theme.Metric.filterChipPaddingH)
        .frame(height: Theme.Metric.filterChipHeight)
        .background(Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
        .padding(.horizontal, Theme.Metric.sidePadding)
        .padding(.top, Theme.Metric.chipsTop)
        .transition(.opacity)
    }

    private var chips: some View {
        HStack(spacing: Theme.Metric.chipsGap) {
            FilterChip(label: "All", count: nil, on: store.filter == .all) { store.filter = .all }
            FilterChip(label: "Unread", count: store.unread, on: store.filter == .unread) { store.filter = .unread }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Theme.Metric.sidePadding)
        .padding(.top, Theme.Metric.chipsTop)
        .padding(.bottom, Theme.Metric.chipsBottom)
    }

    private var shown: [InboxDrop] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return store.drops }
        // A secret's note is never shown, so it is not searched either.
        return store.drops.filter { $0.title.localizedCaseInsensitiveContains(q) || ($0.kind != .secret && ($0.note ?? "").localizedCaseInsensitiveContains(q)) }
    }

    private var list: some View {
        let rows = shown
        let now = SceneClock.now
        return List {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, drop in
                InboxRow(drop: drop, now: now)
                    .overlay(alignment: .top) { if index > 0 { Theme.Color.hair.swiftUI.frame(height: 1) } }
                    .accessibilityElement(children: .contain)
                    .accessibilityAddTraits(.isButton)
                    .onTapGesture {
                        Task { await store.open(drop.id) }
                        onOpen(drop)
                    }
                    .onAppear { if drop.id == rows.last?.id, query.isEmpty { Task { await store.loadMore() } } }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {          // a delete needs the tap on Delete
                        Button(role: .destructive) { Task { await store.delete(drop.id) } } label: { Text("Delete") }
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: Theme.Metric.sidePadding, bottom: 0, trailing: Theme.Metric.sidePadding))
                    .listRowBackground(Theme.Color.bg.swiftUI)
                    .listRowSeparator(.hidden)
            }
            if rows.isEmpty && store.loaded {
                Text(empty)
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .frame(maxWidth: .infinity)
                    .padding(.top, Theme.Metric.rowGap)
                    .listRowBackground(Theme.Color.bg.swiftUI)
                    .listRowSeparator(.hidden)
            } else if rows.isEmpty, let error = store.error {
                Text(error)
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .frame(maxWidth: .infinity)
                    .padding(.top, Theme.Metric.rowGap)
                    .listRowBackground(Theme.Color.bg.swiftUI)
                    .listRowSeparator(.hidden)
            }
            // Room for the last row above "Send a secret".
            Color.clear.frame(height: Theme.Metric.fabFade)
                .listRowBackground(Theme.Color.bg.swiftUI)
                .listRowSeparator(.hidden)
                .accessibilityHidden(true)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 0)
        .contentMargins(.top, Theme.Metric.rowsTop, for: .scrollContent)
        .refreshable { await store.load() }
    }

    private var empty: String {
        if !query.trimmingCharacters(in: .whitespaces).isEmpty { return "Nothing matches." }
        return store.filter == .unread ? "No unread items." : "The Inbox is empty."
    }

    private var fade: some View {
        LinearGradient(stops: [.init(color: Theme.Color.bg.swiftUI.opacity(0), location: 0), .init(color: Theme.Color.bg.swiftUI, location: 0.46)],
                       startPoint: .top, endPoint: .bottom)
            .frame(height: Theme.Metric.fabFade)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    private var sendSecret: some View {
        Button(action: onSendSecret) {
            HStack(spacing: Theme.Metric.fabGap) {
                IconView(.lock, size: Theme.Metric.fabIcon).foregroundStyle(Theme.Color.accent.swiftUI)
                Text("Send a secret").themeText(Theme.Text.fabTracked).foregroundStyle(Theme.Color.text.swiftUI)
            }
            .frame(maxWidth: .infinity)
            .frame(height: Theme.Metric.sendSecretHeight)
            .background(
                Capsule().fill(.ultraThinMaterial)
                    .overlay(Capsule().fill(Theme.Color.fab.swiftUI))
                    .overlay(Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
                    .shadow(color: Theme.Color.fabShadow.swiftUI, radius: Theme.Metric.fabShadowRadius, y: Theme.Metric.fabShadowY)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send a secret")
        .padding(.horizontal, Theme.Metric.fabSide)
        .padding(.bottom, Theme.Metric.fabBottom)
    }

    /// A drag from the left edge goes back to Chat.
    private var edgeSwipe: some View {
        Color.clear
            .frame(width: Theme.Metric.edgeSwipe)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 10).onEnded { v in
                if v.translation.width > Theme.Metric.edgeSwipeDistance { onBack() }
            })
            .accessibilityHidden(true)
    }
}

/// A filter chip (`.chip`): the picked one is dark text on `text`.
struct FilterChip: View {
    let label: String
    let count: Int?
    let on: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Metric.filterChipInnerGap) {
                Text(label).themeText(Theme.Text.filterChip)
                if let count { Text("\(count)").themeText(Theme.Text.chipCount) }
            }
            .foregroundStyle((on ? Theme.Color.ink : Theme.Color.sec).swiftUI)
            .padding(.horizontal, Theme.Metric.filterChipPaddingH)
            .frame(height: Theme.Metric.filterChipHeight)
            .background {
                if on { Capsule().fill(Theme.Color.text.swiftUI) }
                else { Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1) }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count.map { "\(label) \($0)" } ?? label)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// A round button of a top bar (`.gbtn`): 42, white at 5.5%, a hairline, the icon 21 in `body`.
struct RoundIcon: View {
    let icon: IconName

    var body: some View {
        IconView(icon, size: Theme.Metric.roundButtonIcon)
            .foregroundStyle(Theme.Color.body.swiftUI)
            .frame(width: Theme.Metric.roundButton, height: Theme.Metric.roundButton)
            .background(Circle().fill(Theme.Color.glass.swiftUI))
            .overlay(Circle().strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
            .contentShape(Circle())
    }
}
