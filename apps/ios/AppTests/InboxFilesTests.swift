import XCTest
import DispatchKit
@testable import DispatchApp

/// The files of an item's page on the phone: Quick Look's name (review G4).
final class InboxFilesTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-files-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: dir) }

    func testAMarkdownFileGoesToQuickLookAsText() throws {
        let url = dir.appendingPathComponent("notes.md")
        try Data("# Title".utf8).write(to: url)
        let f = InboxFile(id: "f1", name: "notes.md", size: 7, type: "text/markdown", url: "")
        let name = try XCTUnwrap(InboxItem.quickLookName(f))
        let shown = try InboxFileLoader.quickLookCopy(of: url, named: name)
        XCTAssertEqual(shown.lastPathComponent, "notes.md.txt")
        XCTAssertEqual(try Data(contentsOf: shown), Data("# Title".utf8))
        XCTAssertEqual(try InboxFileLoader.quickLookCopy(of: url, named: name), shown, "a second open uses the same link")
    }

    func testAPictureKeepsItsOwnFile() throws {
        let url = dir.appendingPathComponent("a.png")
        try Data([0x89]).write(to: url)
        XCTAssertEqual(try InboxFileLoader.quickLookCopy(of: url, named: "a.png"), url)
    }
}
