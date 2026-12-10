import SwiftUI
import UIKit
import DispatchKit

/// `files`: a list with name, size and type. A tap opens Quick Look for a type it can show, else the share sheet;
/// each row has Share. At most `InboxItem.filesMax` rows, then "+N more". A plain stack, not a lazy one: in a `LazyVStack` the Copy pill lost its "Copied" state (InboxDetailUITests.testCopyOnACommand); the cut bounds the work.
struct FilesKindView: View {
    let drop: InboxDrop
    let files: InboxFileLoader
    @State private var busy: String?
    /// The line of the file that loads: "Loading… 3.1 MB of 20.0 MB".
    @State private var progress: String?
    @State private var problem: String?

    var body: some View {
        let cut = InboxItem.cut(drop.files, max: InboxItem.filesMax)
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            if drop.files.isEmpty { ItemHint(text: "This item has no files.") }
            ForEach(cut.shown, id: \.id) { f in row(f) }
            MoreLine(more: cut.more)
            if let problem { ItemHint(text: problem) }
            if let text = drop.text, !text.isEmpty { TextKindView(drop: drop) }
        }
    }

    private func row(_ f: InboxFile) -> some View {
        ItemCard {
            HStack(spacing: Theme.Metric.itemCardGap) {
                Button { Task { await open(f) } } label: {
                    HStack(spacing: Theme.Metric.itemCardGap) {
                        IconView(InboxItem.isImage(f) ? .image : .file, size: Theme.Metric.itemFileIcon)
                            .foregroundStyle(Theme.Color.accent.swiftUI)
                        VStack(alignment: .leading, spacing: Theme.Metric.previewTop) {
                            HiddenText(text: f.name, color: Theme.Color.text).themeText(Theme.Text.inboxTitle).themeLineLimit(2)
                            Text(busy == f.id ? (progress ?? "Loading…") : "\(InboxItem.size(f.size)) · \(f.type)")
                                .themeText(Theme.Text.meta).foregroundStyle(Theme.Color.dim.swiftUI).themeLineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(f.name), \(InboxItem.size(f.size))")
                .accessibilityHint(InboxItem.canQuickLook(f) ? "Opens Quick Look" : "Opens Share")
                Button { Task { await share(f) } } label: {
                    IconView(.export, size: Theme.Metric.itemCopyIcon)
                        .foregroundStyle(Theme.Color.body.swiftUI)
                        .frame(width: Theme.Metric.copyPillHeight, height: Theme.Metric.copyPillHeight)
                        .background(Circle().fill(Theme.Color.itemCopyFill.swiftUI))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Share \(f.name)")
            }
        }
        .accessibilityElement(children: .contain)
    }

    /// The file on disk, or nil with the reason. A file above 200 MB gives only the line (no Share of nothing).
    private func load(_ f: InboxFile) async -> URL? {
        busy = f.id; problem = nil; progress = nil
        defer { busy = nil; progress = nil }
        do {
            return try await files.file(dropId: drop.id, f) { received, expected in
                let line = InboxItem.progressText(received: received, expected: expected)
                Task { @MainActor in progress = line }
            }
        } catch InboxFileLoader.Problem.tooLarge {
            problem = InboxItem.fileTooLargeText; return nil
        } catch InboxFileLoader.Problem.closed {
            return nil
        } catch {
            problem = "Could not load \(f.name)."; return nil
        }
    }

    private func open(_ f: InboxFile) async {
        guard let url = await load(f) else { return }
        // Quick Look only for a passive extension whose type agrees (`InboxItem.quickLookName`), under that name (a text
        // kind as `.txt`); every other file goes to Share with its real name.
        if let name = InboxItem.quickLookName(f), let shown = try? InboxFileLoader.quickLookCopy(of: url, named: name) {
            ItemPresenter.quickLook([shown])
        } else {
            ItemPresenter.share([url])
        }
    }

    private func share(_ f: InboxFile) async {
        guard let url = await load(f) else { return }
        ItemPresenter.share([url])
    }
}
