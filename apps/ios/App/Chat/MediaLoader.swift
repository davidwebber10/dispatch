import Foundation
import ImageIO
import UIKit
import DispatchKit

/// The media files of Chat (`GET /api/endless/media/<name>`), kept in the Caches folder. One download for
/// each name, also when two rows ask at once.
actor MediaLoader {
    private let client: DaemonClient
    private let folder: URL
    private var loading: [String: Task<URL, Error>] = [:]

    /// The folder of ONE server (`AppEnvironment.mediaURL`: Caches/media for the first server, Caches/media-<id> for an
    /// added one). The loader is made for one client, whose server owns `folder`: a download of one server lands only
    /// in that server's folder, also when it ends after a switch. A Disconnect or a revoke removes it (security A5).
    init(client: DaemonClient, folder: URL) {
        self.client = client
        self.folder = folder
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    /// The media of one server, gone. A load that ends later finds no folder and writes nothing (`write` does not make it).
    nonisolated static func removeAll(in folder: URL) { try? FileManager.default.removeItem(at: folder) }

    enum Problem: Error { case badName, http(Int) }

    func file(named name: String) async throws -> URL {
        // A saved name has no slash; anything else is not a media name.
        guard !name.isEmpty, !name.contains("/"), name != ".", name != ".." else { throw Problem.badName }
        let url = folder.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: url.path) { return url }
        if let t = loading[name] { return try await t.value }
        let client = client
        let t = Task<URL, Error> {
            let (data, response) = try await client.call("GET", "/api/endless/media/\(name)")
            guard response.statusCode == 200 else { throw Problem.http(response.statusCode) }
            try data.write(to: url, options: .atomic)
            return url
        }
        loading[name] = t
        defer { loading[name] = nil }
        return try await t.value
    }

    /// A small image of a file, made off the main thread (ImageIO decodes only the size it needs).
    nonisolated static func thumbnail(of url: URL, side: CGFloat, scale: CGFloat) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: side * scale * 2,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image, scale: scale, orientation: .up)
    }
}
