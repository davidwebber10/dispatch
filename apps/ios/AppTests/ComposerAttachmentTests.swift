import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

@MainActor
final class ComposerAttachmentTests: XCTestCase {
    private let api = ComposerFakeAPI()

    /// A real PNG (an image goes through the converter: data that is not an image is refused).
    private let png = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).pngData { ctx in ctx.fill(CGRect(x: 0, y: 0, width: 4, height: 4)) }

    private func composer() -> ComposerModel {
        let cache = try! ChatCache(url: composerCacheURL())
        return ComposerModel(chat: ChatStore(api: api, cache: cache), api: api, cache: cache)
    }

    func testTheTotalLimit() {
        let m = composer()
        let mb19 = Data(count: 19 * 1024 * 1024)
        m.add(data: mb19, name: "a.pdf", mediaType: "application/pdf")
        m.add(data: mb19, name: "b.pdf", mediaType: "application/pdf")
        XCTAssertEqual(m.notice, "Attachments can be 36 MB in total.")
        XCTAssertEqual(m.attachments.count, 1)
    }

    func testARefusedItemSaysWhyAndIsNotAdded() {
        let m = composer()
        m.add(data: Data(count: 10), name: "x.zip", mediaType: "application/zip")
        XCTAssertEqual(m.notice, "Chat takes PDF, TXT, MD, CSV and JSON files.");  XCTAssertTrue(m.attachments.isEmpty)
        m.add(data: Data(), name: "e.txt", mediaType: "text/plain")
        XCTAssertEqual(m.notice, "This file is empty.")
    }

    func testDataThatIsNotAnImageIsRefused() async {
        let m = composer()
        m.add(data: Data([1, 2, 3]), name: "shot.png", mediaType: "image/png")
        await m.conversionsDone()
        XCTAssertEqual(m.notice, "This image cannot be read.");  XCTAssertTrue(m.attachments.isEmpty)
    }

    func testAnAttachmentMakesTheSendButtonAndRemoveTakesItAway() async {
        let m = composer()
        XCTAssertEqual(m.rightButton, .voice)
        m.add(data: png, name: "shot.png", mediaType: "image/png")
        await m.conversionsDone()
        XCTAssertEqual(m.rightButton, .send);  XCTAssertTrue(m.attachments[0].isImage)
        m.remove(m.attachments[0].id)
        XCTAssertTrue(m.attachments.isEmpty);  XCTAssertEqual(m.rightButton, .voice)
    }

    func testTheBodyHasTheImagesAndTheFilesInBase64() async {
        let m = composer()
        m.add(data: png, name: "shot.png", mediaType: "image/png")
        m.add(data: Data("a,b".utf8), name: "t.csv", mediaType: "text/csv")
        await m.conversionsDone()
        let image = try! XCTUnwrap(m.attachments.first(where: \.isImage))
        m.text = "/model sonnet"                                            // with an attachment, a command is a message
        await m.submit()
        let body = try! XCTUnwrap(api.sent.first)
        XCTAssertEqual(body.text, "/model sonnet")
        XCTAssertEqual(body.images, [SendImage(media_type: "image/png", data: image.data.base64EncodedString())])
        XCTAssertEqual(body.files, [SendFile(name: "t.csv", media_type: "text/csv", data: "YSxi")])
        XCTAssertTrue(m.attachments.isEmpty)
        XCTAssertTrue(api.puts.isEmpty)
    }

    func testAnAttachmentAloneIsSent() async {
        let m = composer()
        m.add(data: png, name: "shot.png", mediaType: "image/png")
        await m.conversionsDone()
        await m.submit()
        XCTAssertEqual(api.sent.first?.text, "")
        XCTAssertEqual(api.sent.first?.images.count, 1)
    }

    // MARK: - Review E4: the Files picker checks the type and the size before any read

    func testAFileOfTheFilesPickerIsCheckedBeforeTheRead() {
        // A file of a file provider that is not on the iPhone has no known size: refused, with no read.
        XCTAssertEqual(Pickers.fileVerdict(name: "q4.pdf", type: .pdf, size: nil), .refuse(Pickers.unknownSizeText))
        XCTAssertEqual(Pickers.fileVerdict(name: "q4.pdf", type: .pdf, size: 21 * 1024 * 1024), .refuse(AttachmentRules.fileTooBigText))
        XCTAssertEqual(Pickers.fileVerdict(name: "big.png", type: .png, size: 11 * 1024 * 1024), .refuse(AttachmentRules.imageTooBigText))
        XCTAssertEqual(Pickers.fileVerdict(name: "q4.pdf", type: .pdf, size: 2 * 1024 * 1024), .read(mediaType: "application/pdf"))
        XCTAssertEqual(Pickers.fileVerdict(name: "a.zip", type: .zip, size: 10), .refuse(AttachmentRules.wrongTypeText))
        XCTAssertEqual(Pickers.fileVerdict(name: "e.txt", type: .plainText, size: 0), .refuse(AttachmentRules.emptyText))
    }

    // MARK: - Review E11 (c): a paste of an image and a text keeps both

    func testAPasteOfAnImageAndATextKeepsBoth() {
        let board = UIPasteboard.withUniqueName()
        defer { UIPasteboard.remove(withName: board.name) }
        board.items = [["public.png": png], ["public.utf8-plain-text": "look at this"]]
        let v = ComposerTextView()
        v.pasteboard = board
        var pasted: [NSItemProvider] = []
        v.onPasteItems = { pasted = $0 }
        v.paste(nil)
        XCTAssertFalse(pasted.isEmpty, "the image was not attached")
        XCTAssertEqual(v.text, "look at this", "the text of the paste was dropped")
    }
}
