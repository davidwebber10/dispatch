import XCTest
import UIKit
import Synchronization
import ImageIO
import UniformTypeIdentifiers
import DispatchKit
@testable import DispatchApp

final class ImageConverterTests: XCTestCase {
    /// A HEIC image made in the test (noise, so that it does not compress to nothing).
    private func heic(width: Int, height: Int) throws -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { ctx in
            var g = SystemRandomNumberGenerator()
            for y in stride(from: 0, to: height, by: 25) {
                for x in stride(from: 0, to: width, by: 25) {
                    UIColor(red: .random(in: 0...1, using: &g), green: .random(in: 0...1, using: &g), blue: .random(in: 0...1, using: &g), alpha: 1).setFill()
                    ctx.fill(CGRect(x: x, y: y, width: 25, height: 25))
                }
            }
        }
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out, UTType.heic.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, try XCTUnwrap(image.cgImage), [kCGImageDestinationLossyCompressionQuality: 1.0] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    func testAHEICImageBecomesAJPEGUnderTheLimit() throws {
        let data = try heic(width: 4000, height: 3000)
        let jpeg = try XCTUnwrap(ImageConverter.jpeg(from: data, maxBytes: AttachmentRules.maxImageBytes))
        XCTAssertEqual(Array(jpeg.prefix(2)), [0xFF, 0xD8])
        XCTAssertLessThanOrEqual(jpeg.count, 10 * 1024 * 1024)
    }

    func testATightLimitMakesTheImageSmaller() throws {
        let data = try heic(width: 2000, height: 1500)
        let jpeg = try XCTUnwrap(ImageConverter.jpeg(from: data, maxBytes: 200 * 1024))
        XCTAssertLessThanOrEqual(jpeg.count, 200 * 1024)
    }

    func testDataThatIsNotAnImageGivesNil() {
        XCTAssertNil(ImageConverter.jpeg(from: Data("not an image".utf8), maxBytes: 1024))
    }

    // MARK: - Review E8: no location data, a pixel limit before the decode, one conversion at a time

    /// A small image of one colour, in a type, with GPS and Apple maker notes when `located`.
    private func photo(_ type: UTType, width: Int = 64, height: Int = 48, located: Bool = true) throws -> Data {
        let ctx = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        ctx.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.7, alpha: 1));  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil))
        var props: [CFString: Any] = [kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: "kept or not"]]
        if located {
            props[kCGImagePropertyGPSDictionary] = [kCGImagePropertyGPSLatitude: 39.77, kCGImagePropertyGPSLatitudeRef: "N",
                                                    kCGImagePropertyGPSLongitude: 86.16, kCGImagePropertyGPSLongitudeRef: "W"]
            props[kCGImagePropertyMakerAppleDictionary] = ["8": [0.1, 0.2, 0.3]]
        }
        CGImageDestinationAddImage(dest, try XCTUnwrap(ctx.makeImage()), props as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    private func properties(_ data: Data) -> [CFString: Any] {
        guard let s = CGImageSourceCreateWithData(data as CFData, nil) else { return [:] }
        return CGImageSourceCopyPropertiesAtIndex(s, 0, nil) as? [CFString: Any] ?? [:]
    }

    /// The XMP tags of an image whose name has "GPS".
    private func gpsTags(_ data: Data) -> [String] {
        guard let s = CGImageSourceCreateWithData(data as CFData, nil), let m = CGImageSourceCopyMetadataAtIndex(s, 0, nil),
              let tags = CGImageMetadataCopyTags(m) as? [CGImageMetadataTag] else { return [] }
        return tags.compactMap { CGImageMetadataTagCopyName($0) as String? }.filter { $0.contains("GPS") }
    }

    private func prepared(_ out: ImageConverter.Prepared) throws -> (data: Data, mediaType: String) {
        guard case .image(let data, let media) = out else { XCTFail("refused: \(out)"); throw CancellationError() }
        return (data, media)
    }

    func testAPhotoWithALocationComesOutWithNone() throws {
        for (type, media) in [(UTType.jpeg, "image/jpeg"), (UTType.png, "image/png"), (UTType.heic, "image/heic"), (UTType.tiff, "image/tiff")] {
            let data = try photo(type)
            XCTAssertNotNil(properties(data)[kCGImagePropertyGPSDictionary], "the test photo has GPS (\(media))")
            let out = try prepared(ImageConverter.prepare(data, mediaType: media, maxBytes: AttachmentRules.maxImageBytes))
            let p = properties(out.data)
            XCTAssertNil(p[kCGImagePropertyGPSDictionary], "\(media) keeps its GPS")
            XCTAssertNil(p[kCGImagePropertyMakerAppleDictionary], "\(media) keeps its maker notes")
            XCTAssertEqual(gpsTags(out.data), [], "\(media) keeps GPS in XMP")
            XCTAssertTrue(AttachmentRules.imageTypes.contains(out.mediaType))
        }
    }

    func testAPNGStaysAPNGAndAJPEGStaysAJPEG() throws {
        XCTAssertEqual(try prepared(ImageConverter.prepare(try photo(.png), mediaType: "image/png", maxBytes: AttachmentRules.maxImageBytes)).mediaType, "image/png")
        XCTAssertEqual(try prepared(ImageConverter.prepare(try photo(.jpeg), mediaType: "image/jpeg", maxBytes: AttachmentRules.maxImageBytes)).mediaType, "image/jpeg")
    }

    /// An image over the pixel limit is refused from its properties (the limit is 100 megapixels; this test lowers it
    /// to 4 so that its image is small). ImageIO itself gives no properties for a header that claims 12,000 x 12,000
    /// pixels over too little data, so a real image of that size would cost the test 576 MB.
    func testAnImageOverThePixelLimitIsRefusedBeforeTheDecode() throws {
        let big = try photo(.jpeg, width: 3000, height: 2000, located: false)
        XCTAssertEqual(ImageConverter.prepare(big, mediaType: "image/jpeg", maxBytes: AttachmentRules.maxImageBytes, maxPixels: 4_000_000),
                       .refused(ImageConverter.tooManyPixelsText))
        XCTAssertEqual(ImageConverter.maxPixels, 100_000_000)
        XCTAssertEqual(ImageConverter.prepare(Data("not an image".utf8), mediaType: "image/png", maxBytes: AttachmentRules.maxImageBytes),
                       .refused(ImageConverter.unreadableText))
    }

    /// An image wider than 4096 pixels comes out 4096 pixels on its long side.
    func testAWideImageIsDownsampledTo4096() throws {
        let out = try prepared(ImageConverter.prepare(try photo(.jpeg, width: 12_000, height: 300, located: false), mediaType: "image/jpeg", maxBytes: AttachmentRules.maxImageBytes))
        XCTAssertEqual(properties(out.data)[kCGImagePropertyPixelWidth] as? Int, ImageConverter.maxSide)
    }

    /// Ten photos at once: one conversion at a time, in the order of the picks.
    @MainActor func testTenConversionsRunOneAfterTheOther() async throws {
        let counts = Mutex((now: 0, most: 0))
        let api = ComposerFakeAPI()
        let cache = try ChatCache(url: composerCacheURL())
        let m = ComposerModel(chat: ChatStore(api: api, cache: cache), api: api, cache: cache, convert: { data, media in
            counts.withLock { $0.now += 1; $0.most = max($0.most, $0.now) }
            Thread.sleep(forTimeInterval: 0.02)
            counts.withLock { $0.now -= 1 }
            return .image(data, mediaType: media)
        })
        let jpeg = try photo(.jpeg, located: false)
        for k in 0..<10 { m.add(data: jpeg, name: "photo-\(k).jpg", mediaType: "image/jpeg") }
        await m.conversionsDone()
        XCTAssertEqual(counts.withLock { $0.most }, 1, "the conversions ran at the same time")
        XCTAssertEqual(m.attachments.map(\.name), (0..<10).map { "photo-\($0).jpg" })
    }
}
