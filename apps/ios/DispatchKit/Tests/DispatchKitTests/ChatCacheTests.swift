import Foundation
import SQLite3
import Testing
@testable import DispatchKit

@Suite struct ChatCacheTests {
    /// Review 3, openCache: with `removeOnFailure` false a file that does not open throws and stays on the disk.
    @Test func aFileThatDoesNotOpenStaysWhenItMustNotBeRemoved() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("cc-keep-\(UUID().uuidString).sqlite")
        defer { try? FileManager.default.removeItem(at: url) }
        let junk = Data(repeating: 0x5A, count: 4096)
        try junk.write(to: url)
        #expect(throws: (any Error).self) { try ChatCache(url: url, removeOnFailure: false) }
        #expect(try Data(contentsOf: url) == junk)
    }

    /// A cache in memory works, and writes no file.
    @Test func aCacheInMemoryWorks() throws {
        let c = try ChatCache.inMemory()
        c.set("k", "v")
        #expect(c.value("k") == "v")
        c.wipe()
        #expect(c.value("k") == nil)
    }

    @Test func theCacheGivesTheLast60InOrderAndKeeps2000() throws {
        let c = try ChatCache(url: tmp());  c.upsert(rows(1...2100))
        #expect(c.tail(limit: 60).map(\.i) == Array(2041...2100));  #expect(c.tail(limit: 5000).count == 2000)
        c.wipe();  #expect(c.tail(limit: 60).isEmpty)
    }

    @Test func aRowIsKeptWithEachField() throws {
        let c = try ChatCache(url: tmp())
        let r = ChatRow(i: 5, kind: .unknown("hologram"), text: "x", size: 1, project: "p", ref: "r", media: ["1-0-abcdef12-a.png"], createdAt: 9,
                        isError: true, projectName: "P", clientId: "c1")
        c.upsert([r, r])
        #expect(c.tail(limit: 10) == [r])
    }

    @Test func replaceAllDropsTheOldRows() throws {
        let c = try ChatCache(url: tmp())
        c.upsert(rows(1...60));  c.replaceAll(with: rows(200...210))
        #expect(c.tail(limit: 100).map(\.i) == Array(200...210))
    }

    /// Review C1: the cache is one run with no gap, like the rows on screen.
    @Test func extendAndPrependKeepOneRun() throws {
        let c = try ChatCache(url: tmp())
        c.extend(with: rows(1...60));  c.extend(with: rows(41...70));  #expect(c.tail(limit: 100).map(\.i) == Array(1...70))
        c.extend(with: [row(30, .unii, "again")]);  #expect(c.tail(limit: 100).map(\.i) == Array(1...70))
        c.extend(with: rows(200...210));  #expect(c.tail(limit: 100).map(\.i) == Array(200...210))      // a gap: replaced
        c.extend(with: rows(0...4));  #expect(c.tail(limit: 100).map(\.i) == Array(0...4))              // a log that started again
        c.prepend(rows(-10 ... -3));  #expect(c.tail(limit: 100).map(\.i) == Array(0...4))             // a gap before: left out
    }

    /// Review C11: a file of another build with another `rows` table (another `user_version`) is started again.
    @Test func aFileWithAnotherSchema() throws {
        let url = tmp()
        var db: OpaquePointer?
        sqlite3_open(url.path, &db)
        sqlite3_exec(db, "CREATE TABLE rows (i INTEGER PRIMARY KEY, body TEXT NOT NULL, v INTEGER NOT NULL); INSERT INTO rows VALUES (1, 'x', 2); PRAGMA user_version = 2;", nil, nil, nil)
        sqlite3_close(db)
        let c = try ChatCache(url: url)
        c.upsert(rows(1...3));  c.set("draft", "d")
        #expect(c.tail(limit: 10).map(\.i) == [1, 2, 3]);  #expect(c.value("draft") == "d")
    }

    /// Review C11: a file of this build's first form (no `user_version`, tables there) and a file that is not
    /// SQLite are started again too; a file of this version keeps its rows.
    @Test func aFileWithNoVersionOrNotSQLiteStartsAgain() throws {
        let old = tmp()
        var db: OpaquePointer?
        sqlite3_open(old.path, &db)
        sqlite3_exec(db, "CREATE TABLE rows (i INTEGER PRIMARY KEY, json BLOB NOT NULL); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO kv VALUES ('draft', 'old');", nil, nil, nil)
        sqlite3_close(db)
        let c = try ChatCache(url: old)
        #expect(c.value("draft") == nil);  c.upsert(rows(1...2));  #expect(c.tail(limit: 10).count == 2)

        let junk = tmp()
        try Data(repeating: 0x41, count: 8192).write(to: junk)
        let j = try ChatCache(url: junk)
        j.upsert(rows(1...3));  #expect(j.tail(limit: 10).count == 3)
    }

    /// Review C12: a write does not wait for the disk (the caller is the main thread); a read waits for the writes
    /// before it, so it sees them.
    @Test func aWriteReturnsBeforeTheDiskAndAReadSeesIt() throws {
        let c = try ChatCache(url: tmp())
        let big = (1...ChatCache.keep).map { row($0, .echo, String(repeating: "x", count: 4000)) }
        let clock = ContinuousClock()
        let start = clock.now
        c.upsert(big)
        let returned = clock.now
        let seen = c.tail(limit: 1)
        let written = clock.now
        #expect(seen.map(\.i) == [ChatCache.keep])
        #expect(returned - start < written - returned, "the write took \(returned - start) on the caller, then \(written - returned)")
    }

    /// Review C12: a wipe waits for the writes before it and then removes the files: no row and no text stays.
    @Test func aWipeRightAfter500WritesLeavesNothing() throws {
        let url = tmp()
        let c = try ChatCache(url: url)
        let marker = "ZEBRA-MARKER-7731"
        for i in 1...500 { c.upsert([row(i, .unii, "\(marker) row \(i) " + String(repeating: "lorem ipsum ", count: 20))]) }
        c.set("draft", "\(marker) draft")
        c.wipe()
        #expect(c.tail(limit: 10).isEmpty);  #expect(c.value("draft") == nil)
        for suffix in ["", "-wal", "-shm"] {
            guard let bytes = try? Data(contentsOf: URL(fileURLWithPath: url.path + suffix)) else { continue }
            #expect(bytes.range(of: Data(marker.utf8)) == nil, "the marker is in chat-cache\(suffix)")
        }
        // The cache works after the wipe.
        c.upsert(rows(1...2));  #expect(c.tail(limit: 10).map(\.i) == [1, 2])
    }

    @Test func theRowsAndTheValuesOutliveTheCacheObject() throws {
        let url = tmp()
        do { let c = try ChatCache(url: url);  c.upsert(rows(1...3));  c.set("draft", "hello") }
        let again = try ChatCache(url: url)
        #expect(again.tail(limit: 10).map(\.i) == [1, 2, 3]);  #expect(again.value("draft") == "hello")
        again.set("draft", nil);  #expect(again.value("draft") == nil)
    }

    @Test func wipeClearsTheValuesAndLeavesNoRowTextInTheFile() throws {
        let url = tmp()
        let c = try ChatCache(url: url)
        c.upsert([row(1, .unii, "a very private reply")]);  c.set("draft", "a private draft")
        c.wipe()
        #expect(c.value("draft") == nil);  #expect(c.tail(limit: 10).isEmpty)
        // secure_delete overwrites the freed pages: the old text is not in the file or its journal.
        for path in [url.path, url.path + "-wal"] where FileManager.default.fileExists(atPath: path) {
            let bytes = try Data(contentsOf: URL(fileURLWithPath: path))
            #expect(bytes.range(of: Data("a very private reply".utf8)) == nil, "\(path)")
            #expect(bytes.range(of: Data("a private draft".utf8)) == nil, "\(path)")
        }
    }
}
