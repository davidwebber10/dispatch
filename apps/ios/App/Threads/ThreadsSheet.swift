import SwiftUI
import DispatchKit

/// The Threads sheet (screen 8), drawn inside `BottomSheet`: the groups, the bell, Archive (asks one time) and Open.
struct ThreadsSheet: View {
    let store: ThreadsStore
    let onOpen: (PaneThread) -> Void

    @State private var archiving: PaneThread?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Capsule().fill(Theme.Color.grabber.swiftUI)
                .frame(width: Theme.Metric.grabberWidth, height: Theme.Metric.grabberHeight)
                .frame(maxWidth: .infinity)
                .padding(.bottom, Theme.Metric.sheetGrabberBottom)
                .accessibilityHidden(true)
            Text("Threads")
                .themeText(Theme.Text.sheetTitleTracked)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .padding(.bottom, Theme.Metric.sheetTitleBottom)
                .accessibilityAddTraits(.isHeader)
            ViewThatFits(in: .vertical) {
                groups
                ScrollView { groups }.scrollIndicators(.hidden)
            }
        }
        .padding(.top, Theme.Metric.sheetPaddingTop)
        .padding(.horizontal, Theme.Metric.sheetPaddingH)
        .padding(.bottom, Theme.Metric.sheetPaddingBottom)
        .frame(maxHeight: UIScreen.main.bounds.height * Theme.Metric.threadsSheetMax, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
        .task { await store.load() }
        .onDisappear { store.sheetClosed() }
        .confirmationDialog(archiving.map { "Archive \($0.label)?" } ?? "", isPresented: Binding(get: { archiving != nil }, set: { if !$0 { archiving = nil } }),
                            titleVisibility: .visible, presenting: archiving) { t in
            Button("Archive", role: .destructive) { Task { await store.archive(t.id) } }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("The thread stops and goes to the archive on the Mac.")
        }
    }

    @ViewBuilder private var groups: some View {
        let now = SceneClock.now
        VStack(alignment: .leading, spacing: 0) {
            if store.groups.isEmpty {
                Text(store.loaded ? "No threads from Chat yet." : "Loading the threads")
                    .themeText(Theme.Text.threadSubLined)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .padding(.horizontal, Theme.Metric.sectionLabelSide)
                    .padding(.bottom, Theme.Metric.sectionLabelBottom)
            }
            ForEach(Array(store.groups.enumerated()), id: \.element.title) { index, group in
                // Upper case in the text itself (the label that VoiceOver and the tests read), as the mockup shows it.
                Text(group.title.uppercased())
                    .themeText(Theme.Text.sectionLabel)
                    .foregroundStyle((group.title == "Needs you" ? Theme.Color.amber : Theme.Color.dim).swiftUI)
                    .padding(.top, index == 0 ? 0 : Theme.Metric.sectionLabelTop)
                    .padding(.bottom, Theme.Metric.sectionLabelBottom)
                    .padding(.horizontal, Theme.Metric.sectionLabelSide)
                    .accessibilityAddTraits(.isHeader)
                VStack(spacing: 0) {
                    ForEach(Array(group.threads.enumerated()), id: \.element.id) { k, t in
                        ThreadRow(thread: t, bellOn: store.bells.contains(t.id), now: now,
                                  onOpen: { onOpen(t) },
                                  onBell: { Task { await store.setBell(t.id, on: !store.bells.contains(t.id)) } },
                                  onArchive: { archiving = t })
                            .overlay(alignment: .top) { if k > 0 { Theme.Color.hair.swiftUI.frame(height: 1) } }
                    }
                }
                .background(Theme.Color.listBg.swiftUI)
                .clipShape(RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
            }
        }
    }
}
