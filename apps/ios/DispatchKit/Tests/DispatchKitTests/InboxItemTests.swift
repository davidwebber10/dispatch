import Foundation
import Testing
@testable import DispatchKit

/// The rules of an Inbox item's page, ported from packages/plugins/previews/web.js.
@Suite struct InboxItemTests {
    private func file(_ name: String, _ type: String) -> InboxFile { InboxFile(id: name, name: name, size: 1, type: type, url: "/api/inbox/drops/d1/files/\(name)") }

    @Test func aKindThatTheAppKnowsIsKept() {
        for k in [InboxKind.command, .link, .code, .secret, .steps, .diff, .table, .doc, .text, .images, .files, .card] {
            #expect(InboxItem.kind(of: drop(k)) == k)
        }
    }

    @Test func anUnknownOrNullKindIsInferredAsTheWebDoes() {
        var d = drop(.unknown, text: "https://example.com/a")
        #expect(InboxItem.kind(of: d) == .link)
        d = drop(.unknown, text: "# Title\n\n- one\n- two\n")
        #expect(InboxItem.kind(of: d) == .doc)
        d = drop(.unknown, text: "just words")
        #expect(InboxItem.kind(of: d) == .text)
        d = drop(.unknown, files: 2)                      // image/png files only
        #expect(InboxItem.kind(of: d) == .images)
        d.files.append(file("a.zip", "application/zip"))
        #expect(InboxItem.kind(of: d) == .files)
        #expect(InboxItem.kind(of: drop(.unknown)) == .text)
        #expect(InboxItem.kind(of: drop(.unknown, text: "javascript:alert(1)")) == .text)
        #expect(InboxItem.kind(of: drop(.unknown, text: "plain", title: "notes.md")) == .doc)
    }

    @Test func onlyHttpAndHttpsAreLinks() {
        #expect(InboxItem.httpURL(" https://github.com/releases/v4.21.0 ")?.absoluteString == "https://github.com/releases/v4.21.0")
        #expect(InboxItem.httpURL("http://192.168.1.2:3000/x") != nil)
        for bad in ["javascript:alert(1)", "file:///etc/hosts", "data:text/html,hi", "ftp://x.y", "github.com", "", "https://"] {
            #expect(InboxItem.httpURL(bad) == nil, "\(bad)")
        }
        #expect(InboxItem.host(of: URL(string: "https://user@evil.example.com:8443/a")!) == "evil.example.com:8443")
    }

    @Test func theCommandsOfADrop() {
        #expect(InboxItem.commands(drop(.command, commands: ["a", "b"], text: "c")) == ["a", "b"])
        #expect(InboxItem.commands(drop(.command, commands: [], text: "one\r\n\n  \ntwo")) == ["one", "two"])
        #expect(InboxItem.commands(drop(.command)) == [])
    }

    @Test func csvWithQuotesCommasAndEmptyCells() {
        let csv = "name,note,n\r\n\"Smith, Ann\",\"She said \"\"hi\"\"\",1\nBob,,2\n\"two\nlines\",x,\n"
        let t = InboxItem.table(csv: csv)
        #expect(t?.headers == ["name", "note", "n"])
        #expect(t?.rows == [["Smith, Ann", "She said \"hi\"", "1"], ["Bob", "", "2"], ["two\nlines", "x", ""]])
        #expect(InboxItem.table(csv: "a,b")?.headers == ["a", "b"])
        #expect(InboxItem.table(csv: "a,b")?.rows == [])
    }

    @Test func aTableShowsFiftyRowsAndCountsTheRest() throws {
        var csv = "id,value\n"
        for k in 0..<1_000 { csv += "\(k),\"v,\(k)\"\n" }
        let t = try #require(InboxItem.table(csv: csv))
        #expect(t.headers == ["id", "value"])
        #expect(t.rows.count == 50)
        #expect(t.rows[0] == ["0", "v,0"])
        #expect(t.more == 950)
        #expect(InboxItem.table(csv: "") == nil)
        // A short row is padded to the header's width; a JSON list of objects is a table too.
        #expect(InboxItem.table(csv: "a,b\n1\n")?.rows == [["1", ""]])
        let j = try #require(InboxItem.table(json: Data(#"[{"a":1,"b":"x"},{"a":null,"c":[1]}]"#.utf8)))
        #expect(j.headers == ["a", "b", "c"])
        #expect(j.rows == [["1", "x", ""], ["", "", "[1]"]])
    }

    @Test func diffLines() {
        let lines = InboxItem.diffLines("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same\n")
        #expect(lines == [DiffLine(kind: .ctx, text: "--- a/x"), DiffLine(kind: .ctx, text: "+++ b/x"), DiffLine(kind: .ctx, text: "@@ -1 +1 @@"),
                          DiffLine(kind: .del, text: "old"), DiffLine(kind: .add, text: "new"), DiffLine(kind: .ctx, text: "same")])
    }

    @Test func fileSizesAndQuickLook() {
        #expect(InboxItem.size(512) == "512 B")
        #expect(InboxItem.size(48_213) == "47 KB")
        #expect(InboxItem.size(1_572_864) == "1.5 MB")
        #expect(InboxItem.canQuickLook(file("a.png", "image/png")))
        #expect(InboxItem.canQuickLook(file("a.pdf", "application/pdf")))
        #expect(InboxItem.canQuickLook(file("a.csv", "text/csv")))
        // Markup a thread made never runs as a page: no Quick Look for HTML, SVG or XML.
        #expect(!InboxItem.canQuickLook(file("a.html", "text/html")))
        #expect(!InboxItem.canQuickLook(file("a.svg", "image/svg+xml")))
        #expect(!InboxItem.canQuickLook(file("a.bin", "application/octet-stream")))
        #expect(InboxItem.isImage(file("a.jpg", "image/jpeg")) && !InboxItem.isImage(file("a.svg", "image/svg+xml")))
    }

    /// Quick Look picks its renderer from the EXTENSION of the file on disk; the name and the type both come from a
    /// thread. A markup name with a harmless type never goes to Quick Look (review G4).
    @Test(arguments: [
        ("report.html", "text/plain"), ("report.htm", "application/pdf"), ("page.xhtml", "text/markdown"),
        ("logo.svg", "image/png"), ("go.webloc", "text/plain"), ("wifi.mobileconfig", "application/json"),
        ("run.shortcut", "text/plain"), ("model.usdz", "image/png"), ("feed.xml", "text/csv"), ("a.js", "text/plain"),
    ])
    func aMarkupNameWithAHarmlessTypeNeverGoesToQuickLook(name: String, type: String) {
        #expect(InboxItem.canQuickLook(file(name, type)) == false, "\(name) as \(type) opens in Quick Look")
        #expect(InboxItem.quickLookName(file(name, type)) == nil)
    }

    /// The allow list: a passive extension AND a type that agrees with it. Text kinds go to disk as `.txt`.
    @Test func quickLookTakesOnlyPassiveFilesWhoseTypeAgrees() {
        #expect(InboxItem.quickLookName(file("a.pdf", "application/pdf")) == "a.pdf")
        #expect(InboxItem.quickLookName(file("A.JPG", "image/jpeg")) == "A.JPG")
        #expect(InboxItem.quickLookName(file("p.heic", "image/heic")) == "p.heic")
        #expect(InboxItem.quickLookName(file("n.txt", "text/plain; charset=utf-8")) == "n.txt")
        #expect(InboxItem.quickLookName(file("notes.md", "text/markdown")) == "notes.md.txt")
        #expect(InboxItem.quickLookName(file("t.csv", "text/csv")) == "t.csv.txt")
        #expect(InboxItem.quickLookName(file("d.json", "application/json")) == "d.json.txt")
        #expect(InboxItem.quickLookName(file("run.log", "text/plain")) == "run.log.txt")
        #expect(InboxItem.quickLookName(file("a.png", "image/jpeg")) == nil, "the type does not agree")
        #expect(InboxItem.quickLookName(file("a.pdf", "text/plain")) == nil)
        #expect(InboxItem.quickLookName(file("clip.mp4", "video/mp4")) == nil)
        #expect(InboxItem.quickLookName(file("noext", "text/plain")) == nil)
    }

    @Test func aFileNameIsSafeOnDisk() {
        #expect(InboxItem.diskName("../../etc/passwd") == "passwd")
        #expect(InboxItem.diskName("a/b c.png") == "b c.png")
        #expect(InboxItem.diskName("") == "file")
        #expect(InboxItem.diskName("..") == "file")
    }

    @Test func theFilePathIsMadeFromTheIdsNotTheURL() {
        let f = InboxFile(id: "f 1/..", name: "a.png", size: 1, type: "image/png", url: "https://evil.example.com/x")
        #expect(InboxItem.filePath(dropId: "d/1", file: f) == "/api/inbox/drops/d%2F1/files/f%201%2F..")
    }

    @Test func theTextToShare() {
        #expect(InboxItem.shareText(drop(.command, commands: ["a", "b"])) == "A drop\n\na\nb")
        #expect(InboxItem.shareText(drop(.link, url: "https://x.y/z")) == "A drop\n\nhttps://x.y/z")
        #expect(InboxItem.shareText(drop(.secret, note: "n")) == nil)
    }

    // MARK: The kind's time (review G5)

    private func seconds(_ body: () -> Void) -> Double {
        let t = ContinuousClock.now
        body()
        let d = ContinuousClock.now - t
        return Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18
    }

    /// The time of `kind(of:)` must not grow with the square of the blank lines (`^\\s*` of the two list patterns).
    @Test(arguments: [2_000, 4_000, 8_000])
    func theKindOfBlankLinesGrowsInALine(count: Int) {
        let d = drop(.unknown, text: String(repeating: "\n", count: count) + "x")
        let s = seconds { _ = InboxItem.kind(of: d) }
        #expect(s < 0.016, "\(count) blank lines: \(s) s")
    }

    @Test func theKindOfATextOfLineBreaksIsFast() {
        let d = drop(.unknown, text: String(repeating: "\n", count: 60_000) + "x")
        var k = InboxKind.unknown
        let s = seconds { k = InboxItem.kind(of: d) }
        #expect(s < 0.05, "kind(of:) took \(s) s")
        #expect(k == .text)
    }

    /// Each Markdown mark with a long input made against it (about 100,000 characters): no pattern takes long.
    static let hostile: [String] = [
        String(repeating: "[", count: 99_000),
        String(repeating: "[a](", count: 24_000),
        String(repeating: "**a*", count: 24_000),
        String(repeating: "|", count: 99_000) + "x",
        String(repeating: "| a ", count: 24_000) + "\n",
        String(repeating: "#", count: 6) + String(repeating: " ", count: 99_000),
        String(repeating: "- \n", count: 33_000),
        String(repeating: " ", count: 99_000) + "-",
        String(repeating: "1.\t\n", count: 24_000),
        String(repeating: "- a\n\n", count: 20_000),
    ]

    @Test(arguments: hostile)
    func noMarkdownMarkIsSlow(text: String) {
        let s = seconds { _ = InboxItem.looksLikeMarkdown(text, title: "t") }
        #expect(s < 0.1, "\(text.prefix(8).debugDescription)…: \(s) s")
    }

    /// Above 100,000 characters a text with no kind is `text`, with no detection.
    @Test func aLongTextWithNoKindIsText() {
        let md = "# Title\n\n- one\n- two\n"
        #expect(InboxItem.kind(of: drop(.unknown, text: md)) == .doc)
        let long = md + String(repeating: "a", count: 100_001)
        #expect(InboxItem.kind(of: drop(.unknown, text: long)) == .text)
    }

    /// The marks still find what the web finds.
    @Test func theMarksStillFindMarkdown() {
        #expect(InboxItem.looksLikeMarkdown("  - one\n\t- two\n**b**", title: ""))
        #expect(InboxItem.looksLikeMarkdown("1. a\n2) b\n[x](https://a.b/c)", title: ""))
        #expect(InboxItem.looksLikeMarkdown("| a | b |\n```\ncode\n```", title: ""))
        #expect(!InboxItem.looksLikeMarkdown("just one **bold** word", title: ""))
    }

    // MARK: Tables (review G6)

    /// 3,000 objects with 4 keys that no other object has: the table is there in well under a second, with 50 columns.
    @Test func aSparseJSONTableIsFast() {
        var parts: [String] = []
        for i in 0..<3_000 { parts.append("{\"k\(i)a\":1,\"k\(i)b\":2,\"k\(i)c\":3,\"k\(i)d\":4}") }
        let json = Data(("[" + parts.joined(separator: ",") + "]").utf8)
        var out: TableData?
        let s = seconds { out = InboxItem.table(json: json) }
        #expect(s < 1.0, "table(json:) took \(s) s for \(json.count) bytes")
        #expect(out?.headers.count == InboxItem.tableColumns + 1)
        #expect(out?.headers.last == "+11,950 more")
    }

    /// The columns are in the order of the keys of the objects (the web: JSON.parse keeps it).
    @Test func theColumnsKeepTheOrderOfTheKeys() {
        let t = InboxItem.table(json: Data(#"[{"a":"b","c":1,"b":2},{"d":true,"a":null,"e":{"z":1,"y":[1,"x"]}}]"#.utf8))
        #expect(t?.headers == ["a", "c", "b", "d", "e"])
        #expect(t?.rows == [["b", "1", "2", "", ""], ["", "", "", "true", #"{"z":1,"y":[1,"x"]}"#]])
    }

    @Test func aJSONListOfListsAndNumbersReadAsTheWebReadsThem() {
        let t = InboxItem.table(json: Data(#"[["n","x"],[1.50,-2e3],[1e21,"\u00e9\n"]]"#.utf8))
        #expect(t?.headers == ["n", "x"])
        #expect(t?.rows == [["1.5", "-2000"], ["1e+21", "\u{E9}\n"]])
        #expect(InboxItem.table(json: Data("[1,2]".utf8)) == nil)
        #expect(InboxItem.table(json: Data("{\"a\":1}".utf8)) == nil)
        #expect(InboxItem.table(json: Data("[{\"a\":1}".utf8)) == nil, "a broken document is no table")
    }

    /// A nesting deeper than the parser takes is no table (and no crash).
    @Test func aDeepJSONIsNoTable() {
        let deep = "[{\"a\":" + String(repeating: "[", count: 100_000) + String(repeating: "]", count: 100_000) + "}]"
        #expect(InboxItem.table(json: Data(deep.utf8)) == nil)
    }

    /// A header of 100,000 columns gives 50 columns and a last column "+N more".
    @Test func aWideTableIsCut() {
        let csv = String(repeating: "a,", count: 100_000) + "a\n" + "1,2\n"
        let t = InboxItem.table(csv: csv)
        #expect(t?.headers.count == InboxItem.tableColumns + 1)
        #expect(t?.headers.last == "+99,951 more")
        #expect(t?.rows == [["1", "2"] + Array(repeating: "", count: 49)])
    }

    /// A quote that never closes makes the rest of the text ONE cell: it is cut at 500 characters with "…".
    @Test func aHugeCellIsCut() {
        let csv = "name,value\nx,\"" + String(repeating: "y", count: 250_000)
        let t = InboxItem.table(csv: csv)
        let longest = t?.rows.flatMap { $0 }.map(\.count).max() ?? 0
        #expect(longest == InboxItem.tableCellMax + 1)
        #expect(t?.rows.first?.last?.hasSuffix("…") == true)
    }

    @Test func aTableCountsEveryRowButKeepsFifty() {
        let csv = "a\n" + (0..<10_000).map(String.init).joined(separator: "\n")
        let t = InboxItem.table(csv: csv)
        #expect(t?.rows.count == 50 && t?.more == 9_950)
    }

    /// The source file of a table item (web.js TableBlock), the size limit and the text that Copy gives.
    @Test func theSourceTheLimitAndCopy() {
        var d = drop(.table)
        d.files = [file("a.png", "image/png"), file("Usage.JSON", "text/plain"), file("b.csv", "text/csv")]
        #expect(InboxItem.tableSource(d)?.name == "Usage.JSON")
        #expect(InboxItem.tableTooLarge(bytes: 2 * 1024 * 1024) == false)
        #expect(InboxItem.tableTooLarge(bytes: 2 * 1024 * 1024 + 1))
        #expect(InboxItem.tableCopyText("a,b") == "a,b")
        #expect(InboxItem.tableCopyText(String(repeating: "a", count: 1024 * 1024 + 1)) == nil)
    }

    // MARK: Files and pictures (review G7)

    @Test func aFileAbove200MBIsNotLoaded() {
        let mb = 1024 * 1024
        #expect(InboxItem.fileLimit == 200 * mb)
        #expect(!InboxItem.fileTooLarge(declared: 200 * mb, expected: nil, received: 0))
        #expect(InboxItem.fileTooLarge(declared: 200 * mb + 1, expected: nil, received: 0), "the size of the list")
        #expect(InboxItem.fileTooLarge(declared: 10, expected: Int64(200 * mb + 1), received: 0), "Content-Length")
        #expect(InboxItem.fileTooLarge(declared: 10, expected: 10, received: Int64(200 * mb + 1)), "the bytes that came")
        #expect(!InboxItem.fileTooLarge(declared: 10, expected: -1, received: 5), "no Content-Length")
        #expect(InboxItem.fileTooLargeText == "This file is too large to open on the iPhone.")
    }

    @Test func theProgressLine() {
        #expect(InboxItem.progressText(received: 1_258_291, expected: 20_971_520) == "Loading… 1.2 MB of 20.0 MB")
        #expect(InboxItem.progressText(received: 2_048, expected: nil) == "Loading… 2 KB")
        #expect(InboxItem.progressText(received: 0, expected: -1) == "Loading…")
    }

    @Test func aPictureDecodesAt4096PixelsAtMost() {
        #expect(InboxItem.imageDecodeSide(width: 20_000, height: 20_000) == 4_096)
        #expect(InboxItem.imageDecodeSide(width: 1_200, height: 800) == 1_200)
        #expect(InboxItem.imageDecodeSide(width: 0, height: 0) == 1)
    }

    @Test func thePagerKeepsThreePictures() {
        #expect((0..<10).filter { InboxItem.pagerKeeps($0, current: 4) } == [3, 4, 5])
        #expect((0..<10).filter { InboxItem.pagerKeeps($0, current: 0) } == [0, 1])
    }
}
