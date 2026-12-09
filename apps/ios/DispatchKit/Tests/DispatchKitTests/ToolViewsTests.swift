import Foundation
import Testing
@testable import DispatchKit

fileprivate func call(_ name: String, _ args: KeyValuePairs<String, Any> = [:]) -> ToolCall { ToolTestKit.call(name, args) }
fileprivate func isDiff(_ c: ShelfContent) -> Bool { if case .diff = c { true } else { false } }
fileprivate func isWeb(_ c: ShelfContent) -> Bool { if case .web = c { true } else { false } }
fileprivate func isQuery(_ c: ShelfContent) -> Bool { if case .query = c { true } else { false } }

/// The views of the shelf: a port of toolViews/registry.tsx, diff.ts and tableParse.ts (and their tests).
struct ToolViewsTests {
    @Test func whichViewACallGets() {
        #expect(isDiff(shelfContent(for: call("Edit", ["file_path": "/a/SearchSelect.tsx", "old_string": "a", "new_string": "b"]))))
        #expect(isDiff(shelfContent(for: call("Write", ["file_path": "/a/x.ts", "content": "one\ntwo"]))))
        #expect(isDiff(shelfContent(for: call("MultiEdit", ["file_path": "/a/x.ts", "edits": [["old_string": "a", "new_string": "b"]]]))))
        #expect(shelfContent(for: call("TodoWrite", ["todos": [["content": "Port the tests", "status": "in_progress"]]])) == .todo([TodoEntry(text: "Port the tests", status: .in_progress)]))
        #expect(isWeb(shelfContent(for: call("WebSearch", ["query": "swift markdown"]))))                       // a web call wins over the query view
        #expect(isQuery(shelfContent(for: call("mcp__db__run", ["sql": "select 1"]))))
        #expect(isQuery(shelfContent(for: call("mcp__db__run", ["statement": "select 1"]))))
        #expect(!isQuery(shelfContent(for: call("mcp__db__run", ["query": 3]))))                               // a query that is not text
        #expect(shelfContent(for: call("Bash", ["command": "ls"]).with("a\nb", error: false)) == .plain(input: "{\n  \"command\" : \"ls\"\n}", output: "a\nb"))
        #expect(shelfContent(for: call("Bash", ["command": "ls"])) == .plain(input: "{\n  \"command\" : \"ls\"\n}", output: nil))
    }

    @Test func theInputKeepsItsKeyOrderAndNesting() {
        let c = call("mcp__x__y", ["b": 1, "a": ["k": [true, NSNull()]], "s": "q\"t"])
        #expect(shelfContent(for: c) == .plain(input: "{\n  \"b\" : 1,\n  \"a\" : {\n    \"k\" : [\n      true,\n      null\n    ]\n  },\n  \"s\" : \"q\\\"t\"\n}", output: nil))
    }

    @Test func anInputThatIsNotJSONIsShownAsItIs() {
        for input in ["not json", #"{"file_path":"/a/b/lea"#, ""] {
            let c = ToolCall(id: "chat:t1", i: 1, name: "Bash", input: input, result: nil, project: nil)
            #expect(shelfContent(for: c) == .plain(input: input, output: nil))
        }
        // An edit whose input is cut is not a diff: the plain view shows the text.
        let cut = ToolCall(id: "chat:t1", i: 1, name: "Edit", input: #"{"file_path":"/a.ts","old_str"#, result: nil, project: nil)
        #expect(shelfContent(for: cut) == .plain(input: cut.input, output: nil))
    }

    @Test func aWriteIsAllAddLines() {
        guard case .diff(let file, let lines) = shelfContent(for: call("Write", ["file_path": "/a/x.ts", "content": "one\ntwo"])) else { Issue.record("not a diff"); return }
        #expect(file == "/a/x.ts")
        #expect(lines == [DiffLine(kind: .add, text: "one"), DiffLine(kind: .add, text: "two")])
    }

    @Test func anEditKeepsItsContextLines() {
        #expect(lineDiff(old: "a\nb\nc", new: "a\nB\nc") == [DiffLine(kind: .ctx, text: "a"), DiffLine(kind: .del, text: "b"), DiffLine(kind: .add, text: "B"), DiffLine(kind: .ctx, text: "c")])
    }

    // diff.test.ts
    @Test func theDiffCasesOfTheWebClient() {
        #expect(lineDiff(old: "a\nb", new: "a\nb") == [DiffLine(kind: .ctx, text: "a"), DiffLine(kind: .ctx, text: "b")])
        #expect(lineDiff(old: "a", new: "a\nb") == [DiffLine(kind: .ctx, text: "a"), DiffLine(kind: .add, text: "b")])
        #expect(lineDiff(old: "a\nb", new: "b") == [DiffLine(kind: .del, text: "a"), DiffLine(kind: .ctx, text: "b")])
        #expect(lineDiff(old: "", new: "x") == [DiffLine(kind: .del, text: ""), DiffLine(kind: .add, text: "x")])
    }

    /// A very large edit does not run the LCS table (n × m) on its lines: it shows the old lines, then the new.
    @Test func aHugeEditDoesNotTakeLong() {
        let old = (0..<5_000).map { "old \($0)" }.joined(separator: "\n"), new = (0..<5_000).map { "new \($0)" }.joined(separator: "\n")
        let t0 = Date()
        let d = lineDiff(old: old, new: new)
        #expect(Date().timeIntervalSince(t0) < 0.5)
        #expect(d.count == 10_000)
        #expect(d.first == DiffLine(kind: .del, text: "old 0"));  #expect(d.last == DiffLine(kind: .add, text: "new 4999"))
    }

    @Test func hugeOutputIsClipped() {
        let big = String(repeating: "x", count: 1_000_000);  let c = clipForShelf(big)
        #expect(c.text.count == 200_000);  #expect(c.more == 800_000);  #expect(clipForShelf("short").more == 0)
        #expect(clipForShelf("short").text == "short")
    }

    /// Review Focus 3: an output of 1 MB and an input of 1 MB that is not JSON give their view at once.
    @Test func aHugeCallGivesItsViewFast() {
        let big = String(repeating: "word ", count: 200_000)
        let t0 = Date()
        let c = ToolCall(id: "chat:t1", i: 1, name: "Bash", input: big, result: ToolResult(text: big, isError: false), project: nil)
        guard case .plain(let input, let output) = shelfContent(for: c) else { Issue.record("not plain"); return }
        _ = clipForShelf(input);  _ = clipForShelf(output ?? "")
        #expect(Date().timeIntervalSince(t0) < 0.5)
    }

    // tableParse.test.ts
    @Test func tablesFromJSONMarkdownAndTabs() {
        #expect(parseTable(#"[{"a":1,"b":"x"},{"a":2,"c":true}]"#) == TableData(headers: ["a", "b", "c"], rows: [["1", "x", ""], ["2", "", "true"]], more: 0))
        #expect(parseTable("| a | b |\n|---|---|\n| 1 | 2 |") == TableData(headers: ["a", "b"], rows: [["1", "2"]], more: 0))
        #expect(parseTable("a\tb\n1\t2") == TableData(headers: ["a", "b"], rows: [["1", "2"]], more: 0))
        #expect(parseTable(#"[{"a":{"n":1}}]"#) == TableData(headers: ["a"], rows: [[#"{"n":1}"#]], more: 0))
        #expect(parseTable("just text") == nil)
        #expect(parseTable("[1,2]") == nil)
        #expect(parseTable("") == nil)
    }

    @Test func aTableHasAtMost200Rows() {
        let rows = (1...250).map { #"{"n":\#($0)}"# }.joined(separator: ",")
        let t = parseTable("[\(rows)]")
        #expect(t?.rows.count == 200);  #expect(t?.more == 50);  #expect(t?.rows.last == ["200"])
    }

    @Test func aQueryCallGetsItsTable() {
        let c = call("mcp__db__run", ["sql": "select n"]).with(#"[{"n":1}]"#, error: false)
        #expect(shelfContent(for: c) == .query(sql: "select n", table: TableData(headers: ["n"], rows: [["1"]], more: 0), raw: #"[{"n":1}]"#))
    }

    @Test func aWebCallGetsItsFields() {
        let c = call("WebFetch", ["url": "https://example.com/a", "prompt": "Find the price"]).with("The price is **4**.", error: false)
        #expect(shelfContent(for: c) == .web(url: "https://example.com/a", query: nil, prompt: "Find the price", output: "The price is **4**."))
    }

    @Test func anEmptyPlanSaysSo() {
        #expect(shelfContent(for: call("TodoWrite", ["todos": [Any]()])) == .todo([]))
        let c = call("TodoWrite", ["todos": [["content": "A", "status": "completed"], ["content": "B", "status": "pending"], ["content": "C", "status": "in_progress", "activeForm": "Doing C"]]])
        #expect(shelfContent(for: c) == .todo([TodoEntry(text: "A", status: .completed), TodoEntry(text: "B", status: .pending), TodoEntry(text: "Doing C", status: .in_progress)]))
    }
}
