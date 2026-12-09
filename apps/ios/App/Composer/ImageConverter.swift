import Foundation
import ImageIO
import UniformTypeIdentifiers
import DispatchKit

/// An attachment of the next message. `data` is what is sent (base64 in the send body).
struct Attachment: Identifiable, Equatable {
    let id: UUID
    var name: String
    var mediaType: String
    var data: Data
    var isImage: Bool
}

/// The daemon takes png, jpeg, gif and webp only: another image (HEIC, TIFF, BMP) becomes a JPEG.
/// Pure ImageIO, with no UIKit: it runs off the main thread.
enum ImageConverter {
    /// A JPEG of at most `maxBytes`: quality 0.85, then 0.7, then half the pixel size, until it fits.
    /// Nil when the data is not an image, or when it does not fit at any size.
    static func jpeg(from data: Data, maxBytes: Int) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return nil }
        let w = props[kCGImagePropertyPixelWidth] as? Int ?? 0, h = props[kCGImagePropertyPixelHeight] as? Int ?? 0
        var side = max(w, h)
        guard side > 0 else { return nil }
        while side >= 64 {
            // The thumbnail applies the orientation of the photo, so the JPEG is upright with no EXIF turn.
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: side,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
            for quality in [0.85, 0.7] {
                if let out = encode(image, quality: quality), out.count <= maxBytes { return out }
            }
            side /= 2
        }
        return nil
    }

    /// True when ImageIO can read the data as an image.
    static func canRead(_ data: Data) -> Bool {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return false }
        return CGImageSourceGetCount(source) > 0 && CGImageSourceGetType(source) != nil
    }

    /// A small image for a tile, at most `maxPixels` on its long side.
    static func thumbnail(from data: Data, maxPixels: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    /// The media type of image data, from its first bytes (ImageIO's own type).
    static func mediaType(of data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), let uti = CGImageSourceGetType(source) as String? else { return nil }
        return UTType(uti)?.preferredMIMEType
    }

    private static func encode(_ image: CGImage, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }
}
