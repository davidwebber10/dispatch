import SwiftUI
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import DispatchKit

/// Where the composer's attachments come from: Photos (`PhotosPicker`, which needs no photo library
/// permission), the camera (`UIImagePickerController`), Files (the document picker) and a paste.
/// Each read is off the main thread; each item goes through `ComposerModel.add`, which checks it.
@MainActor enum Pickers {
    static let noCameraText = "This iPhone has no camera that the app can use."
    nonisolated static let unreadableFileText = "This file cannot be read."
    nonisolated static let unknownSizeText = "The size of this file is not known. Download it to this iPhone in Files, then attach it again."

    /// What the Files picker does with a file, from its name, type and size (read inside its security scope).
    enum FileVerdict: Equatable { case read(mediaType: String), refuse(String) }

    /// A file of a type that Chat does not take, of no known size, or too big is refused before any read.
    nonisolated static func fileVerdict(name: String, type: UTType?, size: Int?) -> FileVerdict {
        guard let media = mediaType(name: name, type: type) else { return .refuse(AttachmentRules.wrongTypeText) }
        guard let size else { return .refuse(unknownSizeText) }
        if case .refused(let why) = AttachmentRules.check(mediaType: media, bytes: size) { return .refuse(why) }
        return .read(mediaType: media)
    }

    /// The types of the document picker: the images and the files of `AttachmentRules`, and the images to convert.
    static var fileTypes: [UTType] {
        let mime = AttachmentRules.imageTypes + AttachmentRules.fileTypes
        var types = mime.compactMap { UTType(mimeType: $0) }
        types += [.heic, .heif, .tiff, .bmp]
        if let md = UTType("net.daringfireball.markdown") { types.append(md) }
        return types
    }

    /// The media type of a file: its extension, else its type.
    nonisolated static func mediaType(name: String, type: UTType?) -> String? {
        AttachmentRules.mediaType(forExtension: (name as NSString).pathExtension) ?? type?.preferredMIMEType
    }

    /// Photos: each picked item as data, with its media type from the data itself.
    static func load(_ items: [PhotosPickerItem], into composer: ComposerModel) async {
        for (n, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else { composer.refuse(unreadableFileText); continue }
            let type = item.supportedContentTypes.first
            let media = await Task.detached { ImageConverter.mediaType(of: data) }.value ?? type?.preferredMIMEType ?? "image/jpeg"
            let ext = UTType(mimeType: media)?.preferredFilenameExtension ?? "jpg"
            composer.add(data: data, name: "photo-\(n + 1).\(ext)", mediaType: media)
        }
    }

    /// Files: inside the file's security scope, the type and the size are read first, and a file that `fileVerdict`
    /// refuses is never read. The read is coordinated (a file provider brings the file to the iPhone first).
    static func load(_ urls: [URL], into composer: ComposerModel) async {
        for url in urls {
            let name = url.lastPathComponent
            let outcome = await Task.detached { readFile(url) }.value
            switch outcome {
            case .success(let file): composer.add(data: file.data, name: name, mediaType: file.mediaType)
            case .failure(let refusal): composer.refuse(refusal.text)
            }
        }
    }

    struct PickedFile: Sendable { var data: Data; var mediaType: String }
    struct Refusal: Error { var text: String }

    /// Off the main thread: the scope, the coordinated read of the type and the size, the verdict, then the data.
    nonisolated static func readFile(_ url: URL) -> Result<PickedFile, Refusal> {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var outcome: Result<PickedFile, Refusal> = .failure(Refusal(text: unreadableFileText))
        var coordination: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [.withoutChanges], error: &coordination) { at in
            let values = try? at.resourceValues(forKeys: [.contentTypeKey, .fileSizeKey])
            switch fileVerdict(name: url.lastPathComponent, type: values?.contentType, size: values?.fileSize) {
            case .refuse(let why):
                outcome = .failure(Refusal(text: why))
            case .read(let media):
                if let data = try? Data(contentsOf: at, options: .mappedIfSafe) { outcome = .success(PickedFile(data: data, mediaType: media)) }
            }
        }
        return outcome
    }

    /// A paste of images or files: the first type of each item that Chat takes, else its image.
    static func load(_ providers: [NSItemProvider], into composer: ComposerModel) async {
        for p in providers {
            let types = p.registeredTypeIdentifiers.compactMap(UTType.init)
            guard let type = types.first(where: { t in t.conforms(to: .image) || fileTypes.contains(where: { t.conforms(to: $0) }) }) else { continue }
            let data: Data? = await withCheckedContinuation { c in
                _ = p.loadDataRepresentation(for: type) { data, _ in c.resume(returning: data) }
            }
            guard let data else { composer.refuse(unreadableFileText); continue }
            let ext = type.preferredFilenameExtension ?? "bin"
            let name = p.suggestedName.map { ($0 as NSString).pathExtension.isEmpty ? "\($0).\(ext)" : $0 } ?? "pasted.\(ext)"
            let media = mediaType(name: name, type: type) ?? type.preferredMIMEType ?? "application/octet-stream"
            composer.add(data: data, name: name, mediaType: media)
        }
    }

    static var hasCamera: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }
}

/// The camera (`UIImagePickerController`). Only shown when `Pickers.hasCamera`; the simulator has none.
struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    let onClose: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.delegate = context.coordinator
        return c
    }

    func updateUIViewController(_ c: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.onClose()
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.onClose() }
    }
}

extension ComposerModel {
    /// A photo of the camera, as a JPEG that fits the image limit (off the main thread).
    func addPhoto(_ image: UIImage) {
        Task {
            let data: Data? = await Task.detached(priority: .userInitiated) {
                guard let raw = image.jpegData(compressionQuality: 0.85) else { return nil }
                return raw.count <= AttachmentRules.maxImageBytes ? raw : ImageConverter.jpeg(from: raw, maxBytes: AttachmentRules.maxImageBytes)
            }.value
            guard let data else { refuse(AttachmentRules.imageTooBigText); return }
            add(data: data, name: "photo.jpg", mediaType: "image/jpeg")
        }
    }
}
