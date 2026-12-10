import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// The files of an item's page on the phone: Quick Look's name (review G4), the download to disk, its limit and a
/// completion after the page closed (review G7).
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

    // MARK: The download (review G7)

    /// A download that waits for the test, then writes the bytes it was given (or says the file is too large).
    final class FakeDownloader: InboxDownloader {
        private struct S { var calls = 0; var waiting: [CheckedContinuation<Void, Never>] = []; var open = false }
        private let s = Mutex(S())
        let bytes: Data
        let gated: Bool
        init(_ bytes: Data, gated: Bool = false) { self.bytes = bytes; self.gated = gated }
        var calls: Int { s.withLock { $0.calls } }
        func open() { let w = s.withLock { s in s.open = true; defer { s.waiting = [] }; return s.waiting }; w.forEach { $0.resume() } }
        func download(_ request: URLRequest, plan: RoutePlan?, to destination: URL, declared: Int, progress: @escaping @Sendable (Int64, Int64?) -> Void) async throws {
            let wait = s.withLock { s -> Bool in s.calls += 1; return gated && !s.open }
            if wait { await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                let now = s.withLock { s -> Bool in if s.open { return true }; s.waiting.append(c); return false }
                if now { c.resume() }
            } }
            if InboxItem.fileTooLarge(declared: declared, expected: nil, received: Int64(bytes.count)) { throw InboxFileLoader.Problem.tooLarge }
            progress(Int64(bytes.count), Int64(bytes.count))
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try bytes.write(to: destination)
        }
    }

    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-files/test-\(UUID().uuidString)", isDirectory: true)

    private func loader(_ d: FakeDownloader) -> InboxFileLoader {
        let box = ClientBox()
        box.set(DaemonClient(address: try! DaemonAddress.parse("http://127.0.0.1:9").get(), credentials: MemoryCredentialStore(), transport: URLSessionTransport(configuration: .ephemeral), appVersion: "1"))
        return InboxFileLoader(pageId: "page-\(UUID().uuidString)", root: root, box: box, downloader: d)
    }

    private let file = InboxFile(id: "f1", name: "notes.txt", size: 5, type: "text/plain", url: "")

    func testAFileGoesToDiskInThePageFolder() async throws {
        let d = FakeDownloader(Data("hello".utf8))
        let l = loader(d)
        let url = try await l.file(dropId: "d1", file)
        XCTAssertEqual(try Data(contentsOf: url), Data("hello".utf8))
        XCTAssertTrue(url.path.hasPrefix(l.folder.path))
        _ = try await l.file(dropId: "d1", file)
        XCTAssertEqual(d.calls, 1, "a file loads one time")
        await l.close()
        XCTAssertFalse(FileManager.default.fileExists(atPath: l.folder.path))
    }

    /// The page closes while the download runs; the download ends after: nothing is written, the folder stays gone.
    func testADownloadThatEndsAfterTheCloseWritesNothing() async throws {
        let d = FakeDownloader(Data("hello".utf8), gated: true)
        let l = loader(d)
        let f = file
        let t = Task { try await l.file(dropId: "d1", f) }
        for _ in 0..<200 where d.calls == 0 { try await Task.sleep(for: .milliseconds(5)) }
        await l.close()
        d.open()
        do { _ = try await t.value; XCTFail("a closed page got its file") } catch {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: l.folder.path), "the late download wrote the folder again")
    }

    func testAFileAbove200MBIsNotLoaded() async {
        let d = FakeDownloader(Data("x".utf8))
        let l = loader(d)
        let big = InboxFile(id: "f2", name: "disk.img", size: 2_000_000_000, type: "application/octet-stream", url: "")
        do { _ = try await l.file(dropId: "d1", big); XCTFail("loaded") }
        catch { XCTAssertEqual(error as? InboxFileLoader.Problem, .tooLarge) }
        XCTAssertEqual(d.calls, 0, "the size of the list is enough to refuse")
    }

    func testTheFolderOfThePagesIsProtected() throws {
        try InboxFileLoader.makeFolder(dir.appendingPathComponent("p"))
        let a = try FileManager.default.attributesOfItem(atPath: dir.appendingPathComponent("p").path)
        if let p = a[.protectionKey] as? FileProtectionType { XCTAssertEqual(p, .complete) }
    }

    /// Each app start removes the folders that an earlier run left.
    @MainActor func testTheAppStartRemovesOldFiles() throws {
        let old = InboxFileLoader.folder(for: "left-by-an-old-run", in: root)
        try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
        _ = SideStores(inboxRoot: root)
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
    }
}
