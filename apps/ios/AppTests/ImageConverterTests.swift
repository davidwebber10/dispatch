import XCTest
import UIKit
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
}
