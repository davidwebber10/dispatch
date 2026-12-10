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
    /// What an image of the composer becomes: the data to send and its type, or why it is refused.
    enum Prepared: Equatable, Sendable { case image(Data, mediaType: String), refused(String) }
    /// The longest side of a sent image (the web client names none).
    static let maxSide = 4096
    /// An image of more pixels is refused from its properties, before a decode.
    static let maxPixels = 100_000_000
    static let tooManyPixelsText = "An image can be 100 megapixels at most."
    static let unreadableText = "This image cannot be read."

    /// Each image that the app sends, whatever its format: no location data (GPS) and no maker notes, and at most
    /// `maxSide` pixels on its long side. The pixel size comes from the image's properties, so an image of more than
    /// `maxPixels` is refused with no decode. A GIF (it has no place for location data) is sent as it is; a PNG, or an
    /// image with transparency, becomes a PNG when it fits; every other image becomes a JPEG (`jpeg(from:maxBytes:)`).
    /// Only a new image is written (from a downsampled decode), so no metadata of the original goes with it.
    static func prepare(_ data: Data, mediaType: String, maxBytes: Int, maxPixels: Int = maxPixels) -> Prepared {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int, w > 0, h > 0
        else { return .refused(unreadableText) }
        if w * h > maxPixels { return .refused(tooManyPixelsText) }
        if mediaType.lowercased() == "image/gif" { return .image(data, mediaType: "image/gif") }
        let lossless = mediaType.lowercased() == "image/png" || props[kCGImagePropertyHasAlpha] as? Bool == true
        if lossless, let image = downsampled(source, side: min(max(w, h), maxSide)),
           let png = encode(image, type: .png, quality: 1), png.count <= maxBytes {
            return .image(png, mediaType: "image/png")
        }
        guard let jpeg = jpeg(from: source, side: min(max(w, h), maxSide), maxBytes: maxBytes) else { return .refused(AttachmentRules.imageTooBigText) }
        return .image(jpeg, mediaType: "image/jpeg")
    }

    /// A JPEG of at most `maxBytes`: quality 0.85, then 0.7, then half the pixel size, until it fits.
    /// Nil when the data is not an image, or when it does not fit at any size.
    static func jpeg(from data: Data, maxBytes: Int) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return nil }
        let w = props[kCGImagePropertyPixelWidth] as? Int ?? 0, h = props[kCGImagePropertyPixelHeight] as? Int ?? 0
        return jpeg(from: source, side: max(w, h), maxBytes: maxBytes)
    }

    private static func jpeg(from source: CGImageSource, side start: Int, maxBytes: Int) -> Data? {
        var side = start
        guard side > 0 else { return nil }
        while side >= 64 {
            guard let image = downsampled(source, side: side) else { return nil }
            for quality in [0.85, 0.7] {
                if let out = encode(image, type: .jpeg, quality: quality), out.count <= maxBytes { return out }
            }
            side /= 2
        }
        return nil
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

    /// The image at most `side` pixels on its long side, decoded at that size. The thumbnail applies the orientation
    /// of the photo, so the result is upright with no EXIF turn.
    private static func downsampled(_ source: CGImageSource, side: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: side,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    /// A new file of the image with no metadata (no GPS, no EXIF, no maker notes).
    private static func encode(_ image: CGImage, type: UTType, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }
}
