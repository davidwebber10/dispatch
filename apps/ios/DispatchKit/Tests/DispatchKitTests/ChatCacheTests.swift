import Foundation
import Testing
@testable import DispatchKit

@Suite struct ChatCacheTests {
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
