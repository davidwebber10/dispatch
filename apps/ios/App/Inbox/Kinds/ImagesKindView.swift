import SwiftUI
import UIKit
import Photos
import ImageIO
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
    @State private var saving = PictureSave()

    init(dropId: String, pictures: [InboxFile], start: Int, files: InboxFileLoader, onClose: @escaping () -> Void) {
        self.dropId = dropId; self.pictures = pictures; self.files = files; self.onClose = onClose
        _index = State(initialValue: start)
    }

    var body: some View {
        ZStack(alignment: .top) {
            Theme.Color.itemPagerBg.swiftUI.ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(Array(pictures.enumerated()), id: \.element.id) { k, f in
                    ZoomPage(dropId: dropId, file: f, files: files, kept: InboxItem.pagerKeeps(k, current: index)).tag(k)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: pictures.count > 1 ? .automatic : .never))
            .ignoresSafeArea()
            HStack(spacing: Theme.Metric.roundButtonGap) {
                Button(action: onClose) { RoundIcon(icon: .x) }.buttonStyle(.plain).accessibilityLabel("Close")
                Spacer(minLength: 0)
                Button { Task { await save() } } label: { RoundIcon(icon: saving.state == .saved ? .check : .downloadSimple) }
                    .buttonStyle(.plain).accessibilityLabel(saving.state == .saved ? "Saved" : "Save")
                Button { Task { await share() } } label: { RoundIcon(icon: .export) }
                    .buttonStyle(.plain).accessibilityLabel("Share")
            }
            .padding(.horizontal, Theme.Metric.topBarTrailing)
            .frame(height: Theme.Metric.topBarHeight)
            if case .failed(let reason) = saving.state {
                ItemHint(text: reason)
                    .padding(.horizontal, Theme.Metric.topBarTrailing)
                    .padding(.top, Theme.Metric.topBarHeight)
                    .accessibilityIdentifier("pager-save-problem")
            }
        }
        .preferredColorScheme(.dark)
        .onChange(of: index) { saving.reset() }
    }

    private var current: InboxFile? { pictures.indices.contains(index) ? pictures[index] : nil }

    /// Save: the original file goes to Photos (no decode in the app). "Saved" only when Photos took it (review G9c).
    private func save() async {
        guard let f = current else { return }
        let files = files, dropId = dropId
        await saving.save(
            load: { try await files.file(dropId: dropId, f) },
            allowed: {
                let s = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
                return s == .authorized || s == .limited
            },
            write: { url in
                try await PHPhotoLibrary.shared().performChanges {
                    _ = PHAssetCreationRequest.creationRequestForAssetFromImage(atFileURL: url)
                }
            })
        UINotificationFeedbackGenerator().notificationOccurred(saving.state == .saved ? .success : .error)
    }

    private func share() async {
        guard let f = current, let url = try? await files.file(dropId: dropId, f) else { return }
        ItemPresenter.share([url])
    }
}

/// One picture in a scroll view that zooms (1 to 4 times). It is decoded only while it is the current page or a
/// neighbour (`InboxItem.pagerKeeps`): at most 3 decoded pictures, each at 4,096 pixels on its long side at most.
private struct ZoomPage: View {
    let dropId: String
    let file: InboxFile
    let files: InboxFileLoader
    let kept: Bool
    @State private var image: UIImage?

    var body: some View {
        ZoomView(image: kept ? image : nil)
            .accessibilityLabel(file.name)
            .task(id: kept) {
                guard kept else { image = nil; return }
                guard let url = try? await files.file(dropId: dropId, file) else { return }
                image = await Built.make { InboxPicture.display(url) }.value
            }
    }
}

/// A picture for the screen: the pixel size is read from the image source first, then the picture is decoded through
/// `CGImageSourceCreateThumbnailAtIndex` at `InboxItem.imageDecodeSide` (never the whole of a 20,000 by 20,000 file).
enum InboxPicture {
    nonisolated static func display(_ url: URL) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return nil }
        let w = (props[kCGImagePropertyPixelWidth] as? Int) ?? 0, h = (props[kCGImagePropertyPixelHeight] as? Int) ?? 0
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: InboxItem.imageDecodeSide(width: w, height: h),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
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

/// The state of Save in the pager (review G9c): "Saved" only after Photos took the file; otherwise the reason.
@MainActor @Observable
final class PictureSave {
    enum State: Equatable { case idle, working, saved, failed(String) }

    static let loadFailed = "Could not load the picture."
    static let notAllowed = "Dispatch may not add to Photos. Allow it in Settings."
    static let writeFailed = "Could not save the picture to Photos."

    private(set) var state = State.idle

    func reset() { state = .idle }

    func save(load: () async throws -> URL, allowed: () async -> Bool, write: (URL) async throws -> Void) async {
        guard state != .working else { return }
        state = .working
        let url: URL
        do { url = try await load() }
        catch InboxFileLoader.Problem.tooLarge { state = .failed(InboxItem.fileTooLargeText); return }
        catch { state = .failed(Self.loadFailed); return }
        guard await allowed() else { state = .failed(Self.notAllowed); return }
        do { try await write(url); state = .saved }
        catch { state = .failed(Self.writeFailed) }
    }
}
