import XCTest
import DispatchKit
@testable import DispatchApp

/// Save of a picture (review G9c): "Saved" only when Photos took it; otherwise the reason.
@MainActor
final class PictureSaveTests: XCTestCase {
    struct Failed: Error {}
    private let file = URL(fileURLWithPath: "/tmp/p.png")

    func testSavedShowsOnlyWhenPhotosTookThePicture() async {
        let s = PictureSave()
        await s.save(load: { self.file }, allowed: { true }, write: { _ in })
        XCTAssertEqual(s.state, .saved)
    }

    func testAWriteThatFailsShowsTheReason() async {
        let s = PictureSave()
        await s.save(load: { self.file }, allowed: { true }, write: { _ in throw Failed() })
        XCTAssertEqual(s.state, .failed(PictureSave.writeFailed))
    }

    func testNoAccessToPhotosShowsTheReason() async {
        let s = PictureSave()
        var wrote = false
        await s.save(load: { self.file }, allowed: { false }, write: { _ in wrote = true })
        XCTAssertEqual(s.state, .failed(PictureSave.notAllowed))
        XCTAssertFalse(wrote)
    }

    func testAFileThatDoesNotLoadShowsTheReason() async {
        let s = PictureSave()
        await s.save(load: { throw InboxFileLoader.Problem.tooLarge }, allowed: { true }, write: { _ in })
        XCTAssertEqual(s.state, .failed(InboxItem.fileTooLargeText))
        await s.save(load: { throw Failed() }, allowed: { true }, write: { _ in })
        XCTAssertEqual(s.state, .failed(PictureSave.loadFailed))
    }

    func testAnotherPictureStartsWithoutAState() async {
        let s = PictureSave()
        await s.save(load: { self.file }, allowed: { true }, write: { _ in })
        s.reset()
        XCTAssertEqual(s.state, .idle)
    }
}
