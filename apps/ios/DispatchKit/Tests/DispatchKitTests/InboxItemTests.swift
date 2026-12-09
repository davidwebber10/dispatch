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
        #expect(InboxItem.parseCSV(csv) == [["name", "note", "n"], ["Smith, Ann", "She said \"hi\"", "1"], ["Bob", "", "2"], ["two\nlines", "x", ""]])
        #expect(InboxItem.parseCSV("a,b") == [["a", "b"]])
        #expect(InboxItem.parseCSV("") == [])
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
}
