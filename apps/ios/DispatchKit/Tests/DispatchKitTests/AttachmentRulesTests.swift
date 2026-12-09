import Foundation
import Testing
@testable import DispatchKit

@Suite struct AttachmentRulesTests {
    @Test func verdicts() {
        #expect(AttachmentRules.check(mediaType: "image/png", bytes: 1) == .image)
        #expect(AttachmentRules.check(mediaType: "image/heic", bytes: 3_000_000) == .convertToJPEG)
        #expect(AttachmentRules.check(mediaType: "image/png", bytes: 10 * 1024 * 1024 + 1) == .refused("An image can be 10 MB at most."))
        #expect(AttachmentRules.check(mediaType: "application/pdf", bytes: 20 * 1024 * 1024) == .file)
        #expect(AttachmentRules.check(mediaType: "application/pdf", bytes: 20 * 1024 * 1024 + 1) == .refused("A file can be 20 MB at most."))
        #expect(AttachmentRules.check(mediaType: "application/zip", bytes: 10) == .refused("Chat takes PDF, TXT, MD, CSV and JSON files."))
        #expect(AttachmentRules.check(mediaType: "image/png", bytes: 0) == .refused("This file is empty."))
        #expect(AttachmentRules.mediaType(forExtension: "MD") == "text/markdown");  #expect(AttachmentRules.sizeText(1_258_291) == "1.2 MB")
    }

    @Test func aBigImageToConvertIsNotRefusedBeforeTheConversion() {
        #expect(AttachmentRules.check(mediaType: "image/heic", bytes: 30 * 1024 * 1024) == .convertToJPEG)
        #expect(AttachmentRules.check(mediaType: "image/tiff", bytes: 5) == .convertToJPEG)
        #expect(AttachmentRules.check(mediaType: "IMAGE/JPEG", bytes: 5) == .image)
    }

    @Test func extensionsAndSizes() {
        #expect(AttachmentRules.mediaType(forExtension: "pdf") == "application/pdf")
        #expect(AttachmentRules.mediaType(forExtension: "txt") == "text/plain")
        #expect(AttachmentRules.mediaType(forExtension: "markdown") == "text/markdown")
        #expect(AttachmentRules.mediaType(forExtension: "csv") == "text/csv")
        #expect(AttachmentRules.mediaType(forExtension: "json") == "application/json")
        #expect(AttachmentRules.mediaType(forExtension: "jpg") == "image/jpeg")
        #expect(AttachmentRules.mediaType(forExtension: "HEIC") == "image/heic")
        #expect(AttachmentRules.mediaType(forExtension: "zip") == nil)
        #expect(AttachmentRules.sizeText(640 * 1024) == "640 KB")
        #expect(AttachmentRules.sizeText(300) == "300 B")
        #expect(AttachmentRules.sizeText(20 * 1024 * 1024) == "20 MB")
    }

    @Test func theTotal() {
        #expect(AttachmentRules.totalRefusal(current: 19 * 1024 * 1024, adding: 19 * 1024 * 1024) == "Attachments can be 36 MB in total.")
        #expect(AttachmentRules.totalRefusal(current: 18 * 1024 * 1024, adding: 18 * 1024 * 1024) == nil)
    }
}
