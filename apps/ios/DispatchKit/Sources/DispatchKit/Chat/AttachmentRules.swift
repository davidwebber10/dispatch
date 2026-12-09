import Foundation

/// What Chat takes as an attachment (packages/web/src/lib/image-attach.ts and the daemon's send route).
/// The check runs when the owner adds an item, before any upload.
public enum AttachmentRules {
    public static let imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"]
    public static let fileTypes = ["application/pdf", "text/plain", "text/markdown", "text/csv", "application/json"]
    public static let maxImageBytes = 10 * 1024 * 1024, maxFileBytes = 20 * 1024 * 1024, maxTotalBytes = 36 * 1024 * 1024

    public enum Verdict: Sendable, Equatable { case image, file, convertToJPEG, refused(String) }

    public static let emptyText = "This file is empty."
    public static let imageTooBigText = "An image can be 10 MB at most."
    public static let fileTooBigText = "A file can be 20 MB at most."
    public static let wrongTypeText = "Chat takes PDF, TXT, MD, CSV and JSON files."
    /// The daemon's JSON body limit is 50 MiB and base64 adds one third (G21).
    public static let totalText = "Attachments can be 36 MB in total."

    /// An image of the list is `.image`; another `image/*` type (HEIC, TIFF, BMP) is `.convertToJPEG` (its size is
    /// checked after the conversion); a file type of the list is `.file`.
    public static func check(mediaType: String, bytes: Int) -> Verdict {
        let type = mediaType.lowercased()
        if bytes <= 0 { return .refused(emptyText) }
        if imageTypes.contains(type) { return bytes > maxImageBytes ? .refused(imageTooBigText) : .image }
        if type.hasPrefix("image/") { return .convertToJPEG }
        if fileTypes.contains(type) { return bytes > maxFileBytes ? .refused(fileTooBigText) : .file }
        return .refused(wrongTypeText)
    }

    /// The text that refuses an item that would take the message past `maxTotalBytes`, or nil.
    public static func totalRefusal(current: Int, adding: Int) -> String? {
        current + adding > maxTotalBytes ? totalText : nil
    }

    private static let byExtension: [String: String] = [
        "pdf": "application/pdf", "txt": "text/plain", "md": "text/markdown", "markdown": "text/markdown", "csv": "text/csv", "json": "application/json",
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
        "heic": "image/heic", "heif": "image/heif", "tif": "image/tiff", "tiff": "image/tiff", "bmp": "image/bmp",
    ]

    public static func mediaType(forExtension ext: String) -> String? { byExtension[ext.lowercased()] }

    /// "1.2 MB", "640 KB", "300 B" (binary units, one decimal under 10, as the mockup's "1.2 MB").
    public static func sizeText(_ bytes: Int) -> String {
        let kb = 1024.0, mb = kb * 1024
        let b = Double(bytes)
        func short(_ v: Double) -> String {
            v < 10 ? String(format: "%.1f", v).replacingOccurrences(of: ".0", with: "") : String(Int(v.rounded()))
        }
        if b >= mb { return "\(short(b / mb)) MB" }
        if b >= kb { return "\(short(b / kb)) KB" }
        return "\(bytes) B"
    }
}
