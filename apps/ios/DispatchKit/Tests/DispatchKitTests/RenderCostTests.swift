import Foundation
import Testing
@testable import DispatchKit

// Review D4: the cost of the work of one render on the main thread.

fileprivate let utc: Calendar = {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: "UTC")!
    return c
}()
/// 2026-12-09 12:00 UTC.
fileprivate let now = Date(timeIntervalSince1970: 1_796_817_600)
fileprivate let nowMs: Int64 = 1_796_817_600_000
fileprivate let day: Int64 = 86_400_000

fileprivate func ms(_ block: () -> Void) -> Double {
    let t = DispatchTime.now().uptimeNanoseconds
    block()
    return Double(DispatchTime.now().uptimeNanoseconds - t) / 1_000_000
}

@Suite struct RenderCostTests {
    // MARK: 3. The cost of one render

    /// `TranscriptController.render` runs, on the main thread and for ALL rows of the store: ConvItems.build, Timeline.build,
    /// rowNodes, and (updateFolds) foldStats of each fold. A turn with tools gives one render for each row that arrives.
    /// CORRECT: with 2,000 rows of real sizes (an Edit of 4 KB, a Write of 30 KB, a Read result of 20 KB) this work fits in
    /// half a frame at 60 Hz (8 ms in a release build) when the rows before it are known. `swift test -c release` for the figure.
    @Test func oneRenderOfTwoThousandRowsFitsInHalfAFrame() {
        var rows: [ChatRow] = []
        var i = 1
        func add(_ kind: RowKind, _ text: String, ref: String? = nil) {
            rows.append(ToolTestKit.row(i, kind, text, ref: ref, createdAt: nowMs + Int64(i)));  i += 1
        }
        let body = String(repeating: "    const value = compute(input, options) // a line of code\n", count: 70)     // 4 KB
        let big = String(repeating: body, count: 7)                                                                  // 30 KB
        let esc = { (s: String) in String(decoding: try! JSONSerialization.data(withJSONObject: s, options: [.fragmentsAllowed]), as: UTF8.self) }
        while rows.count < 2000 {
            let n = rows.count
            add(.user, "Do the change \(n).")
            add(.tool, #"Read {"file_path":"/Users/owner/Sites/app/src/file\#(n).ts"}"#, ref: "r\(n)")
            add(.echo, big, ref: "r\(n)")
            add(.tool, "Edit {\"file_path\":\"/Users/owner/Sites/app/src/file\(n).ts\",\"old_string\":\(esc(body)),\"new_string\":\(esc(body + "x\n"))}", ref: "e\(n)")
            add(.echo, "The file was updated.", ref: "e\(n)")
            add(.tool, "Write {\"file_path\":\"/Users/owner/Sites/app/src/new\(n).ts\",\"content\":\(esc(big))}", ref: "w\(n)")
            add(.echo, "File created.", ref: "w\(n)")
            add(.tool, #"Bash {"command":"pnpm vitest run src/file.test.ts","description":"Run the tests"}"#, ref: "b\(n)")
            add(.echo, "Exit code 1\nFAIL one\n" + body, ref: "b\(n)")
            add(.unii, "Done.")
        }
        // The renders while a turn adds rows: the caches know 1,999 rows, then 1 row comes.
        var items = ConvItemCache(), stats = FoldStatsCache()
        var nodes: [RowNode] = []
        func render(_ rows: [ChatRow]) -> (build: Double, stats: Double) {
            let build = ms {
                var created: [Int: Int64] = [:]
                for r in rows { created[r.i] = r.createdAt }
                let t = Timeline.build(ConvItems.build(rows, cache: &items), liveText: "", liveThinking: "", calendar: utc, now: now, createdAt: { created[$0] })
                nodes = rowNodes(t, open: OpenState(), focus: nil)
            }
            var running = 0
            let s = ms {
                for node in nodes { if case .fold(let f, _) = node, foldIsRunning(stats.stats(f), isTail: f.isTail, turnRunning: true) { running += 1 } }
            }
            return (build, s)
        }
        let cold = render(Array(rows.dropLast()))
        var best = Double.infinity, bestBuild = Double.infinity, bestStats = Double.infinity
        for _ in 0..<5 {
            let warm = render(rows)
            best = min(best, warm.build + warm.stats);  bestBuild = min(bestBuild, warm.build);  bestStats = min(bestStats, warm.stats)
            _ = render(Array(rows.dropLast()))
        }
        // The same items and figures as with no cache.
        _ = render(rows)
        let plain = rowNodes(Timeline.build(ConvItems.build(rows), liveText: "", liveThinking: "", calendar: utc, now: now,
                                            createdAt: { k in rows.first { $0.i == k }?.createdAt }), open: OpenState(), focus: nil)
        #expect(nodes == plain)
        for node in nodes { if case .fold(let f, _) = node { #expect(stats.stats(f) == foldStats(f.calls)) } }
        print(String(format: "RENDER-COST rows=%d nodes=%d cold %.1f ms (build %.1f, stats %.1f); one new row: build=%.1f ms foldStats=%.1f ms total=%.1f ms",
                     rows.count, nodes.count, cold.build + cold.stats, cold.build, cold.stats, bestBuild, bestStats, best))
        #if DEBUG
        #expect(best < 40, "one render costs \(best) ms before a row is measured or drawn (a debug build)")
        #else
        #expect(best < 8, "one render costs \(best) ms before a row is measured or drawn")
        #endif
    }

}
