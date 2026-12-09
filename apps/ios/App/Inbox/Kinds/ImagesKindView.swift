import SwiftUI
import UIKit
import DispatchKit

/// `images`: a grid of the pictures (loaded with the cookie from the Mac only, never from another address); a tap
/// opens a pager with pinch zoom, Save and Share. Other files of the drop are listed under it.
struct ImagesKindView: View {
    let drop: InboxDrop
    let files: InboxFileLoader
    @State private var pager: PagerStart?

    struct PagerStart: Identifiable { let index: Int; var id: Int { index } }

    private var pictures: [InboxFile] { drop.files.filter(InboxItem.isImage) }

    var body: some View {
        let columns = [GridItem(.flexible(), spacing: Theme.Metric.itemThumbGap), GridItem(.flexible(), spacing: Theme.Metric.itemThumbGap)]
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            if pictures.isEmpty { ItemHint(text: "This item has no pictures.") }
            LazyVGrid(columns: columns, spacing: Theme.Metric.itemThumbGap) {
                ForEach(Array(pictures.enumerated()), id: \.element.id) { k, f in
                    Button { pager = PagerStart(index: k) } label: { Thumb(dropId: drop.id, file: f, files: files) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Picture \(k + 1) of \(pictures.count), \(f.name)")
                        .accessibilityIdentifier("item-image-\(k)")
                }
            }
            let others = drop.files.filter { !InboxItem.isImage($0) }
            if !others.isEmpty {
                FilesKindView(drop: InboxDrop(id: drop.id, threadId: nil, threadTitle: nil, projectId: nil, projectName: nil, title: drop.title, note: nil,
                                              kind: .files, createdAt: drop.createdAt, read: true, files: others, text: nil, url: nil, commands: nil,
                                              cwd: nil, language: nil, steps: nil, secret: nil), files: files)
            }
            if let text = drop.text, !text.isEmpty { TextKindView(drop: drop) }
        }
        .fullScreenCover(item: $pager) { start in
            ImagePager(dropId: drop.id, pictures: pictures, start: start.index, files: files) { pager = nil }
        }
    }

    /// One tile: a small image made off the main thread from the downloaded file.
    struct Thumb: View {
        let dropId: String
        let file: InboxFile
        let files: InboxFileLoader
        @State private var image: UIImage?
        @Environment(\.displayScale) private var scale

        var body: some View {
            RoundedRectangle(cornerRadius: Theme.Metric.mediaTileRadius, style: .continuous)
                .fill(Theme.Color.surface.swiftUI)
                .aspectRatio(1, contentMode: .fit)
                .overlay {
                    if let image { Image(uiImage: image).resizable().scaledToFit().padding(Theme.Metric.itemThumbGap / 2) }
                    else { IconView(.image, size: Theme.Metric.itemFileIcon).foregroundStyle(Theme.Color.dim.swiftUI) }
                }
                .clipShape(RoundedRectangle(cornerRadius: Theme.Metric.mediaTileRadius, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Theme.Metric.mediaTileRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: Theme.Metric.hairline))
                .task(id: file.id) {
                    guard let url = try? await files.file(dropId: dropId, file) else { return }
                    let s = scale
                    image = await Built.make { MediaLoader.thumbnail(of: url, side: 180, scale: s) }.value
                }
        }
    }
}

/// The pictures one at a time: a swipe goes to the next, a pinch or a double tap zooms; Save (to Photos) and Share.
struct ImagePager: View {
    let dropId: String
    let pictures: [InboxFile]
    let files: InboxFileLoader
    let onClose: () -> Void
    @State private var index: Int
    @State private var saved = false

    init(dropId: String, pictures: [InboxFile], start: Int, files: InboxFileLoader, onClose: @escaping () -> Void) {
        self.dropId = dropId; self.pictures = pictures; self.files = files; self.onClose = onClose
        _index = State(initialValue: start)
    }

    var body: some View {
        ZStack(alignment: .top) {
            Theme.Color.itemPagerBg.swiftUI.ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(Array(pictures.enumerated()), id: \.element.id) { k, f in
                    ZoomPage(dropId: dropId, file: f, files: files).tag(k)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: pictures.count > 1 ? .automatic : .never))
            .ignoresSafeArea()
            HStack(spacing: Theme.Metric.roundButtonGap) {
                Button(action: onClose) { RoundIcon(icon: .x) }.buttonStyle(.plain).accessibilityLabel("Close")
                Spacer(minLength: 0)
                Button { Task { await save() } } label: { RoundIcon(icon: saved ? .check : .downloadSimple) }
                    .buttonStyle(.plain).accessibilityLabel(saved ? "Saved" : "Save")
                Button { Task { await share() } } label: { RoundIcon(icon: .export) }
                    .buttonStyle(.plain).accessibilityLabel("Share")
            }
            .padding(.horizontal, Theme.Metric.topBarTrailing)
            .frame(height: Theme.Metric.topBarHeight)
        }
        .preferredColorScheme(.dark)
        .onChange(of: index) { saved = false }
    }

    private var current: InboxFile? { pictures.indices.contains(index) ? pictures[index] : nil }

    private func save() async {
        guard let f = current, let url = try? await files.file(dropId: dropId, f), let image = UIImage(contentsOfFile: url.path) else { return }
        UIImageWriteToSavedPhotosAlbum(image, nil, nil, nil)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        saved = true
    }

    private func share() async {
        guard let f = current, let url = try? await files.file(dropId: dropId, f) else { return }
        ItemPresenter.share([url])
    }
}

/// One picture in a scroll view that zooms (1 to 4 times).
private struct ZoomPage: View {
    let dropId: String
    let file: InboxFile
    let files: InboxFileLoader
    @State private var image: UIImage?

    var body: some View {
        ZoomView(image: image)
            .accessibilityLabel(file.name)
            .task(id: file.id) {
                guard let url = try? await files.file(dropId: dropId, file) else { return }
                image = await Built.make { UIImage(contentsOfFile: url.path)?.preparingForDisplay() }.value
            }
    }
}

private struct ZoomView: UIViewRepresentable {
    let image: UIImage?

    func makeUIView(context: Context) -> ZoomScroll { ZoomScroll() }
    func updateUIView(_ v: ZoomScroll, context: Context) { v.set(image) }

    final class ZoomScroll: UIScrollView, UIScrollViewDelegate {
        private let imageView = UIImageView()
        override init(frame: CGRect) {
            super.init(frame: frame)
            delegate = self
            minimumZoomScale = 1; maximumZoomScale = 4
            showsVerticalScrollIndicator = false; showsHorizontalScrollIndicator = false
            imageView.contentMode = .scaleAspectFit
            addSubview(imageView)
            let double = UITapGestureRecognizer(target: self, action: #selector(doubleTap(_:)))
            double.numberOfTapsRequired = 2
            addGestureRecognizer(double)
        }
        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
        func set(_ image: UIImage?) { if imageView.image !== image { imageView.image = image; setNeedsLayout() } }
        override func layoutSubviews() {
            super.layoutSubviews()
            if zoomScale == 1 { imageView.frame = bounds; contentSize = bounds.size }
        }
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
        @objc private func doubleTap(_ g: UITapGestureRecognizer) {
            if zoomScale > 1 { setZoomScale(1, animated: true) }
            else { zoom(to: CGRect(origin: g.location(in: imageView), size: .zero).insetBy(dx: -bounds.width / 5, dy: -bounds.height / 5), animated: true) }
        }
    }
}
