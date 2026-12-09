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

    /// Caches/media: the files of the paired Mac. A Disconnect or a revoke removes it (`removeAll`, security A5).
    nonisolated static let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("media", isDirectory: true)

    init(client: DaemonClient) {
        self.client = client
        folder = Self.folder
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    /// The media of the Mac, gone (a load that ends later writes its file again only for a client that is still there).
    nonisolated static func removeAll() { try? FileManager.default.removeItem(at: folder) }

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
