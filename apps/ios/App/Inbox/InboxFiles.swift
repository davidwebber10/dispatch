import SwiftUI
import UIKit
import QuickLook
import DispatchKit

/// The files of one item's page: `GET /api/inbox/drops/<drop>/files/<file>` with the cookie (the client's own
/// headers), into a folder of the temporary directory for that page. The folder goes when the page closes
/// (`InboxLayer` removes it) and at the next open of the Inbox. One download for each file.
actor InboxFileLoader {
    nonisolated let folder: URL
    private let box: ClientBox
    private var loading: [String: Task<URL, Error>] = [:]

    enum Problem: Error { case http(Int) }

    init(pageId: String, box: ClientBox) {
        folder = InboxFileLoader.folder(for: pageId)
        self.box = box
    }

    /// The root of all pages' folders.
    nonisolated static let root = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-files", isDirectory: true)

    nonisolated static func folder(for pageId: String) -> URL {
        root.appendingPathComponent(InboxItem.segment(pageId), isDirectory: true)
    }

    /// The folder of a page, gone (the page closed).
    nonisolated static func remove(pageId: String) { try? FileManager.default.removeItem(at: folder(for: pageId)) }

    /// Every page's folder, but those of the pages still open.
    nonisolated static func removeAll(keeping open: [String] = []) {
        let keep = Set(open.map { folder(for: $0).lastPathComponent })
        let all = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        for u in all where !keep.contains(u.lastPathComponent) { try? FileManager.default.removeItem(at: u) }
    }

    /// The file under the name that Quick Look gets: the same file when the name is the same, else a hard link named
    /// `name` in a folder beside it (Quick Look picks its renderer from that name's extension).
    nonisolated static func quickLookCopy(of url: URL, named name: String) throws -> URL {
        if url.lastPathComponent == name { return url }
        let dir = url.deletingLastPathComponent().appendingPathComponent("quicklook", isDirectory: true)
        let out = dir.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: out.path) { return out }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try FileManager.default.linkItem(at: url, to: out)
        return out
    }

    func file(dropId: String, _ f: InboxFile) async throws -> URL {
        let dir = folder.appendingPathComponent(InboxItem.segment(f.id), isDirectory: true)
        let url = dir.appendingPathComponent(InboxItem.diskName(f.name))
        if FileManager.default.fileExists(atPath: url.path) { return url }
        if let t = loading[f.id] { return try await t.value }
        let box = box
        let path = InboxItem.filePath(dropId: dropId, file: f)
        let t = Task<URL, Error> {
            let (data, response) = try await box.client().call("GET", path)
            guard response.statusCode == 200 else { throw Problem.http(response.statusCode) }
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            return url
        }
        loading[f.id] = t
        defer { loading[f.id] = nil }
        return try await t.value
    }
}

/// Quick Look and the share sheet, presented from the top of the app's windows.
@MainActor enum ItemPresenter {
    static func top() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var vc = scenes.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController
        while let p = vc?.presentedViewController { vc = p }
        return vc
    }

    static func quickLook(_ urls: [URL], at index: Int = 0) {
        let ql = QLPreviewController()
        let source = QuickLookSource(urls: urls)
        ql.dataSource = source
        objc_setAssociatedObject(ql, &QuickLookSource.key, source, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        ql.currentPreviewItemIndex = index
        top()?.present(ql, animated: true)
    }

    static func share(_ items: [Any]) {
        let vc = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let top = top() {
            vc.popoverPresentationController?.sourceView = top.view
            top.present(vc, animated: true)
        }
    }
}

final class QuickLookSource: NSObject, QLPreviewControllerDataSource {
    nonisolated(unsafe) static var key = 0
    let urls: [URL]
    init(urls: [URL]) { self.urls = urls }
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { urls.count }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { urls[index] as NSURL }
}
