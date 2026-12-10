import SwiftUI
import UIKit
import QuickLook
import Synchronization
import DispatchKit

/// The files of one item's page: `GET /api/inbox/drops/<drop>/files/<file>` with the cookie (the client's own
/// headers), downloaded to a file (never whole into memory), 200 MB at most, into a folder of the temporary directory
/// for that page with the protection class `complete`. The page's close cancels its downloads, and a download that
/// ends after the close writes nothing (the generation). The folders go at the page's close, at the Inbox's close and
/// at each app start (`SideStores`). One download for each file. Each server has its own root
/// (`AppEnvironment.inboxFilesURL`, tmp/inbox-files/<server id>): a loader writes only under the root it was made with,
/// so a download of one server never lands in the folder of another (a switch closes the pages too).
actor InboxFileLoader {
    nonisolated let folder: URL
    /// Where this loader's downloads land before they are checked (inside its server's root).
    nonisolated let staging: URL
    private let box: ClientBox
    private let downloader: InboxDownloader
    private var loading: [String: Task<URL, Error>] = [:]
    /// Goes up at the close: a download of an older generation drops its file.
    private var generation = 0

    enum Problem: Error, Equatable { case http(Int), tooLarge, closed }

    init(pageId: String, root: URL, box: ClientBox, downloader: InboxDownloader) {
        folder = InboxFileLoader.folder(for: pageId, in: root)
        staging = InboxFileLoader.staging(in: root)
        self.box = box
        self.downloader = downloader
    }

    /// The folder of every server's roots: each app start empties it (`ServerShelf`).
    nonisolated static let top = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-files", isDirectory: true)
    /// Where a download lands before it is checked and moved into its page's folder.
    nonisolated static func staging(in root: URL) -> URL { root.appendingPathComponent(".staging", isDirectory: true) }

    nonisolated static func folder(for pageId: String, in root: URL) -> URL {
        root.appendingPathComponent(InboxItem.segment(pageId), isDirectory: true)
    }

    /// A folder with the protection class `complete` (no download goes on while the phone is locked).
    nonisolated static func makeFolder(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    }

    /// The folder of a page, gone (the page closed).
    nonisolated static func remove(pageId: String, in root: URL) { try? FileManager.default.removeItem(at: folder(for: pageId, in: root)) }

    /// Every page's folder of one server, but those of the pages still open.
    nonisolated static func removeAll(in root: URL, keeping open: [String] = []) {
        let keep = Set(open.map { folder(for: $0, in: root).lastPathComponent })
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
        try makeFolder(dir)
        try FileManager.default.linkItem(at: url, to: out)
        return out
    }

    /// The file on disk. `progress` gets the bytes that came and the bytes expected (nil when the Mac does not say).
    func file(dropId: String, _ f: InboxFile, progress: @escaping @Sendable (Int64, Int64?) -> Void = { _, _ in }) async throws -> URL {
        if InboxItem.fileTooLarge(declared: f.size, expected: nil, received: 0) { throw Problem.tooLarge }
        let dir = folder.appendingPathComponent(InboxItem.segment(f.id), isDirectory: true)
        let url = dir.appendingPathComponent(InboxItem.diskName(f.name))
        if FileManager.default.fileExists(atPath: url.path) { return url }
        if let t = loading[f.id] { return try await t.value }
        let gen = generation
        // The client's request: the cookie only after its gate allowed it (security A1). The download takes the network
        // of that client's own plan (security check 3, T1).
        let (client, plan) = try box.current()
        let request = try await client.request("GET", InboxItem.filePath(dropId: dropId, file: f))
        let landing = staging.appendingPathComponent(UUID().uuidString)
        let downloader = downloader, declared = f.size, staging = staging
        let t = Task<URL, Error> {
            try Self.makeFolder(staging)
            try await downloader.download(request, plan: plan, to: landing, declared: declared, progress: progress)
            return landing
        }
        loading[f.id] = t
        do {
            let got = try await t.value
            if loading[f.id] == t { loading[f.id] = nil }
            guard gen == generation else { try? FileManager.default.removeItem(at: got); throw Problem.closed }
            try Self.makeFolder(dir)
            if FileManager.default.fileExists(atPath: url.path) { try? FileManager.default.removeItem(at: got); return url }
            try FileManager.default.moveItem(at: got, to: url)
            try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            return url
        } catch {
            if loading[f.id] == t { loading[f.id] = nil }
            try? FileManager.default.removeItem(at: landing)
            throw gen == generation ? error : Problem.closed
        }
    }

    /// The page closed: its downloads stop, a late one writes nothing, and its folder goes.
    func close() {
        generation &+= 1
        for t in loading.values { t.cancel() }
        loading = [:]
        try? FileManager.default.removeItem(at: folder)
    }
}

/// Moves the bytes of one request into a file. `declared` is the size of the list: the download stops above
/// `InboxItem.fileLimit` by it, by `Content-Length` or by the bytes that came (`InboxFileLoader.Problem.tooLarge`).
/// `plan`: the plan of the client that made the request (security check 3, T1): the download takes its network from it.
protocol InboxDownloader: Sendable {
    func download(_ request: URLRequest, plan: RoutePlan?, to destination: URL, declared: Int, progress: @escaping @Sendable (Int64, Int64?) -> Void) async throws
}

/// The real download: a `URLSessionDownloadTask` on the configuration of the plan of the client that made the request
/// (never the route of the moment), with no cookie storage (the request has the cookie), no cache and no redirect.
struct URLSessionInboxDownloader: InboxDownloader {
    func download(_ request: URLRequest, plan: RoutePlan?, to destination: URL, declared: Int, progress: @escaping @Sendable (Int64, Int64?) -> Void) async throws {
        guard let plan else { throw DaemonError.unreachable(.notConnectedToInternet) }
        let c = plan.downloadConfiguration()
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        let delegate = DownloadDelegate(destination: destination, declared: declared, progress: progress)
        let session = URLSession(configuration: c, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let task = session.downloadTask(with: request)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (k: CheckedContinuation<Void, Error>) in
                delegate.wait(k)
                task.resume()
            }
        } onCancel: { task.cancel() }
    }

    private final class DownloadDelegate: NSObject, URLSessionDownloadDelegate, Sendable {
        private struct S { var waiting: CheckedContinuation<Void, Error>?; var failure: Error?; var done = false }
        private let s = Mutex(S())
        let destination: URL
        let declared: Int
        let progress: @Sendable (Int64, Int64?) -> Void

        init(destination: URL, declared: Int, progress: @escaping @Sendable (Int64, Int64?) -> Void) {
            self.destination = destination; self.declared = declared; self.progress = progress
        }

        func wait(_ k: CheckedContinuation<Void, Error>) { s.withLock { $0.waiting = k } }

        private func fail(_ e: Error) { s.withLock { if $0.failure == nil { $0.failure = e } } }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
            let expected = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : nil
            if InboxItem.fileTooLarge(declared: declared, expected: expected, received: totalBytesWritten) {
                fail(InboxFileLoader.Problem.tooLarge)
                downloadTask.cancel()
                return
            }
            progress(totalBytesWritten, expected)
        }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
            let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { fail(status >= 300 && status < 400 ? DaemonError.redirected(status: status) : InboxFileLoader.Problem.http(status)); return }
            let size = (try? FileManager.default.attributesOfItem(atPath: location.path)[.size] as? Int) ?? 0
            guard !InboxItem.fileTooLarge(declared: declared, expected: nil, received: Int64(size)) else { fail(InboxFileLoader.Problem.tooLarge); return }
            do { try FileManager.default.moveItem(at: location, to: destination) } catch { fail(error) }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let (k, failure) = s.withLock { s -> (CheckedContinuation<Void, Error>?, Error?) in
                guard !s.done else { return (nil, nil) }
                s.done = true
                defer { s.waiting = nil }
                return (s.waiting, s.failure ?? error.map { e in (e as? URLError).map { DaemonError.unreachable($0.code) } ?? e })
            }
            if let failure { k?.resume(throwing: failure) } else { k?.resume() }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}

/// A scene (DEBUG): the fixture transport answers the file; its bytes go to the file with the same limits.
struct SceneInboxDownloader: InboxDownloader {
    let box: ClientBox

    func download(_ request: URLRequest, plan: RoutePlan?, to destination: URL, declared: Int, progress: @escaping @Sendable (Int64, Int64?) -> Void) async throws {
        let (data, response) = try await box.client().call("GET", request.url?.path ?? "/")
        guard response.statusCode == 200 else { throw InboxFileLoader.Problem.http(response.statusCode) }
        guard !InboxItem.fileTooLarge(declared: declared, expected: nil, received: Int64(data.count)) else { throw InboxFileLoader.Problem.tooLarge }
        progress(Int64(data.count), Int64(data.count))
        try data.write(to: destination, options: [.atomic, .completeFileProtection])
    }
}

extension AppModel {
    /// The download of an Inbox file: the fixture's in a scene, else a download task on the plan of the client that
    /// made the request.
    var inboxDownloader: InboxDownloader {
        if environment.transport != nil { return SceneInboxDownloader(box: side.api) }
        return URLSessionInboxDownloader()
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
