import Foundation
import Testing
@testable import DispatchKit

// toolLook.test.tsx (the failed-call cases, "no match", the G rows' words), convItems.test.ts ("a failed
// result row"), and the rules of describeCall in toolLookViews.tsx.

fileprivate func call(_ name: String, _ args: KeyValuePairs<String, Any> = [:]) -> ToolCall { ToolTestKit.call(name, args) }
fileprivate func bash(_ cmd: String, _ desc: String? = nil) -> ToolCall {
    desc.map { call("Bash", ["command": cmd, "description": $0]) } ?? call("Bash", ["command": cmd])
}

@Suite struct CallViewTests {
    @Test func describesAFailedShellCallWithItsErrorAndExitCode() {
        let v = describeCall(bash("pnpm test", "Run the tests").with("Exit code 2\nFAIL x", error: true))
        #expect(v.title == "Run the tests");  #expect(v.state == .error);  #expect(v.chips.map(\.text) == ["exit 2"]);  #expect(v.error == "FAIL x")
        #expect(v.chips.first?.tone == .warn)
    }

    @Test func aFailedCallWithNoErrorFlagShowsFailedAndItsExitCode() {
        let w = describeCall(bash("pnpm test", "Run the tests").with("Exit code 1\nFAIL a\nFAIL b", error: false))            // a Chat result has no error flag
        #expect(w.state == .error);  #expect(w.chips.map(\.text) == ["exit 1"])
        let r = describeCall(call("Read", ["file_path": "/r/missing.ts"]).with("<tool_use_error>File does not exist.</tool_use_error>", error: false))
        #expect(r.state == .error);  #expect(r.chips.map(\.text) == ["Failed"]);  #expect(r.error == "File does not exist.")
    }

    @Test func aCallThatWorkedKeepsItsLineCount() {
        let t = bash("cat log", "Read the log")
        let v = describeCall(t.with("step one\nsaw Exit code 1 in the old run\nstep three", error: false))
        #expect(v.state == .ok);  #expect(v.chips.map(\.text) == ["3 lines out"])
        #expect(describeCall(t.with("Exit code 0\nall good", error: false)).state == .ok)
    }

    @Test func aResultPairedByAdjacencyReadsOneLineOut() {
        #expect(describeCall(bash("tsc").with("ok", error: false)).chips.map(\.text) == ["1 line out"])
    }

    @Test func aFailedResultRowOfAToolServerReadsFailed() {
        // convItems.test.ts: the flag rides on the echo row; the call reads Failed with no line count.
        let ga = "mcp__GoogleAnalytics__ga_run_report"
        let rows = [ToolTestKit.row(0, .tool, #"\#(ga) {"property":"p/1"}"#, ref: "tu_a"),
                    ToolTestKit.row(1, .echo, "Permission denied for property p/1\nsee the admin\nretry", ref: "tu_a", isError: true)]
        guard case .tool(let c) = ConvItems.build(rows).first, let result = c.result else { Issue.record("no call"); return }
        #expect(resultFailed(result))
        let v = describeCall(c)
        #expect(v.state == .error);  #expect(v.chips.map(\.text) == ["Failed"]);  #expect(v.error == "Permission denied for property p/1")
        let ok = [rows[0], ToolTestKit.row(1, .echo, #"{"rowCount":3,"rows":[]}"#, ref: "tu_a")]
        guard case .tool(let d) = ConvItems.build(ok).first else { Issue.record("no call"); return }
        #expect(describeCall(d).chips.map(\.text) == ["3 rows"])
    }

    @Test func theFailedStepHasOneChipAndNoExitLine() {
        // "G: inside the open fold, the failed step has one chip": the exit chip says it; the error is the stderr line.
        let v = describeCall(bash("grep -rn family-doc tests/pdp", "Find family-doc PDP tests").with("Exit code 1\ngrep: tests/pdp: No such file or directory", error: true))
        #expect(v.state == .error);  #expect(v.chips.map(\.text) == ["exit 1"])
        #expect(v.error == "grep: tests/pdp: No such file or directory");  #expect(v.title == "Find family-doc PDP tests")
    }

    @Test(arguments: ["grep -rn needle src", "rg needle", "cd /repo && rg -l needle src", "find . -name x | grep y", "[ -f x ]", "test -d build"])
    func aSearchWithNoMatchIsNotAFailure(cmd: String) {
        let v = describeCall(bash(cmd).with("Exit code 1", error: true))
        #expect(v.state == .ok);  #expect(v.chips == [Chip(text: "no match", tone: .muted)])
    }

    @Test func differsAndRealFailures() {
        #expect(describeCall(bash("diff a.txt b.txt").with("Exit code 1\n1c1\n< a\n---\n> b", error: true)).chips.map(\.text) == ["differs"])
        #expect(describeCall(bash("grep -rn needle missing/").with("Exit code 2\ngrep: missing/: No such file or directory", error: true)).state == .error)
        #expect(describeCall(bash("grep -rn needle missing/").with("Exit code 1\ngrep: missing/: No such file or directory", error: true)).state == .error)
        #expect(describeCall(bash("pnpm test").with("Exit code 1", error: true)).state == .error)
    }

    /// From the code of quietExit (no web test): the program that decides is the last stage of the last command.
    @Test func quietExitRules() {
        let q = { (cmd: String, out: String) in quietExit(bash(cmd).with(out, error: true)) }
        #expect(q("git diff --quiet", "Exit code 1") == .differs)
        #expect(q("cmp a b", "Exit code 1\na b differ") == .differs)
        #expect(q("git grep x", "Exit code 1") == .noMatch)
        #expect(q("bash -lc 'rg x'", "Exit code 1") == .noMatch)
        #expect(q("FOO=1 sudo /usr/bin/grep x f", "Exit code 1") == .noMatch)
        #expect(q("grep x f || true; rg y", "Exit code 1") == .noMatch)
        #expect(q("rg x && pnpm test", "Exit code 1") == nil)
        #expect(q("rg x\nrg y", "Exit code 1") == nil)                                  // two lines: not one command
        #expect(q("rg x", "Exit code 2") == nil)
        #expect(quietExit(bash("rg x")) == nil)                                          // no result yet
        #expect(quietExit(call("Bash", ["command": ["rg", "x"]]).with("Exit code 1", error: true)) == .noMatch)
    }

    @Test func aRunningCall() {
        let v = describeCall(bash("pnpm vitest run", "Run the menu tests"))
        #expect(v.state == .running);  #expect(v.chips.isEmpty);  #expect(v.error == nil);  #expect(v.title == "Run the menu tests")
        #expect(describeCall(bash("ls")).title == "Running a command")
        #expect(describeCall(bash("ls").with("a", error: false)).title == "Ran a command")
    }

    /// From the code of describeCall (no web test): the title, the summary and the chips of each kind.
    @Test func eachKindsRow() {
        let read = describeCall(call("Read", ["file_path": "/Users/me/src/components/common/SearchSelect.tsx"]).with(String(repeating: "x\n", count: 228) + "x", error: false))
        #expect(read.kind == .read);  #expect(read.icon == .fileText);  #expect(read.title == "Read SearchSelect.tsx")
        #expect(read.summary == "src/components/common");  #expect(read.summaryIsMono);  #expect(read.chips.map(\.text) == ["229 lines"])
        #expect(read.file == "/Users/me/src/components/common/SearchSelect.tsx")

        let edit = describeCall(call("Edit", ["file_path": "/a/SearchSelect.tsx", "old_string": "a\nb\nc", "new_string": String(repeating: "n\n", count: 11) + "n"]).with("ok", error: false))
        #expect(edit.title == "Edited SearchSelect.tsx");  #expect(edit.summary == "a");  #expect(edit.chips == [Chip(text: "+12", tone: .add), Chip(text: "−3", tone: .del)])
        let added = describeCall(call("Edit", ["file_path": "/a.ts", "old_string": "", "new_string": "x"]).with("ok", error: false))
        #expect(added.chips == [Chip(text: "+1", tone: .add)]);  #expect(added.summary == nil)                   // no "−0"; no folder

        let write = describeCall(call("Write", ["file_path": "/w/new.ts", "content": "a"]))
        #expect(write.title == "Writing new.ts");  #expect(write.state == .running)

        let grep = describeCall(call("Grep", ["pattern": "useUsageLimits", "path": "src", "glob": "*.tsx"]).with(String(repeating: "m\n", count: 13) + "m", error: false))
        #expect(grep.title == "Searched for useUsageLimits");  #expect(grep.summary == "src · *.tsx");  #expect(grep.chips.map(\.text) == ["14 matches"])

        let run = describeCall(bash("bash -lc cd /repo && pnpm vitest run", "Run the menu tests").with(String(repeating: "o\n", count: 61) + "o", error: false))
        #expect(run.title == "Run the menu tests");  #expect(run.summary == "pnpm vitest run");  #expect(run.summaryIsMono);  #expect(run.chips.map(\.text) == ["62 lines out"])
        #expect(describeCall(bash("").with("", error: false)).chips.map(\.text) == ["No output"])

        let web = describeCall(call("WebFetch", ["url": "https://Example.com:8080/docs/a?x=1", "prompt": "p"]).with("page", error: false))
        #expect(web.kind == .web);  #expect(web.title == "Fetched example.com:8080");  #expect(web.summary == "/docs/a?x=1")
        let badURL = describeCall(call("WebFetch", ["url": "not a url"]))
        #expect(badURL.title == "Fetching a page");  #expect(badURL.summary == nil)

        let agent = describeCall(call("Task", ["description": "Review the diff", "subagent_type": "reviewer"]))
        #expect(agent.kind == .agent);  #expect(agent.icon == .robot);  #expect(agent.title == "Review the diff");  #expect(agent.summary == "reviewer");  #expect(!agent.summaryIsMono)

        let mcp = describeCall(call("mcp__GoogleAnalytics__ga_run_report", ["property": "properties/1", "dateRanges": [["startDate": "7daysAgo", "endDate": "today"]]]).with(#"{"rowCount":7}"#, error: false))
        #expect(mcp.server == "Google Analytics");  #expect(mcp.title == "Run report");  #expect(mcp.icon == .chartLine)
        #expect(mcp.summary == "Property properties/1 · Date ranges 7daysAgo to today");  #expect(!mcp.summaryIsMono)
        #expect(mcp.summaryPairs == [ArgPair(key: "Property", value: "properties/1"), ArgPair(key: "Date ranges", value: "7daysAgo to today")])
        #expect(mcp.chips.map(\.text) == ["7 rows"])
        #expect(describeCall(call("mcp__mossad__find_meetings", [:])).icon == .plugsConnected)

        let todo = describeCall(call("TodoWrite", ["todos": [["content": "a", "status": "pending"]]]))
        #expect(todo.title == "Updated the to-do list");  #expect(todo.summary == nil);  #expect(todo.icon == .wrench)
        let other = describeCall(call("AskUserQuestion", ["question": "Ship?"]))
        #expect(other.title == "AskUserQuestion");  #expect(other.summary == "Question Ship?")
    }

    /// Review Focus 3: input that is not JSON or cut, and an output of 1 MB, stay fast and give a row.
    @Test func brokenAndHugeInputGiveARow() {
        for input in ["", "not json", #"{"command":"pnpm te"#, "[1,2]"] {
            let v = describeCall(ToolCall(id: "chat:t1", i: 1, name: "Bash", input: input, result: nil, project: nil))
            #expect(v.title == "Running a command");  #expect(v.summary == nil);  #expect(v.state == .running)
        }
        let cut = describeCall(ToolCall(id: "chat:t1", i: 1, name: "mcp__dispatch__read_thread", input: #"{"id":"#, result: nil, project: nil))
        #expect(cut.title == "Read thread");  #expect(cut.server == "Dispatch");  #expect(cut.summary == nil)
    }

    @Test(.timeLimit(.minutes(1))) func aOneMegabyteOutputIsFast() {
        let lines = String(repeating: "0123456789 abcdefghij 0123456789 abcdefghij 0123456789 abcdefghij 0123456789\n", count: 13_000)   // ~1 MB
        let json = "{\"rows\":[" + Array(repeating: "{\"a\":1,\"b\":\"x\"}", count: 60_000).joined(separator: ",") + "]}"                  // ~1 MB of JSON
        let oneLine = String(repeating: "x", count: 1_000_000)
        let calls = [bash("cat big.log").with(lines, error: false), bash("cat big.log").with("Exit code 1\n" + lines, error: true),
                     call("mcp__s__t", ["q": "x"]).with(json, error: false), bash("rg x").with(oneLine, error: true),
                     ToolCall(id: "chat:t1", i: 1, name: "Bash", input: "{\"command\":\"" + oneLine + "\"}", result: ToolResult(text: oneLine, isError: false), project: nil)]
        let clock = ContinuousClock()
        let took = clock.measure {
            for c in calls {
                let v = describeCall(c)
                #expect(!v.title.isEmpty)
                _ = stepPhrase(c, live: false);  _ = argPairs(c.input)
            }
        }
        #expect(describeCall(calls[0]).chips.map(\.text) == ["13000 lines out"])
        #expect(describeCall(calls[1]).chips.map(\.text) == ["exit 1"])
        #expect(describeCall(calls[2]).chips.map(\.text) == ["60000 rows"])
        #expect(describeCall(calls[3]).state == .error)
        // Generous for a debug build on a busy Mac; a quadratic rule on 1 MB takes minutes.
        #expect(took < .seconds(5), "describeCall of 1 MB took \(took)")
    }

    /// The same words and figures as the web client, case by case: Fixtures/tool-words.json holds what the
    /// web code itself gave for 1,904 calls (scripts/record-tool-words.py runs the functions of packages/web).
    /// Review D11h: a host that is not ASCII shows as punycode, as the web client's `new URL(url).host`.
    @Test func aHostThatIsNotASCIIShowsAsPunycode() {
        for (url, host) in [("https://Bücher.example/x", "xn--bcher-kva.example"), ("https://münchen.de/", "xn--mnchen-3ya.de"),
                            ("https://例え.jp/a", "xn--r8jz45g.jp"), ("https://xn--bcher-kva.example/", "xn--bcher-kva.example"),
                            ("https://example.com/ü", "example.com"), ("https://[::1]:8080/a", "[::1]:8080")] {
            #expect(describeCall(call("WebFetch", ["url": url])).title == "Fetching \(host)", "\(url)")
        }
        #expect(Punycode.encode("bücher") == "bcher-kva")
        #expect(Punycode.encode("例え") == "r8jz45g")
    }

    @Test func webClientAgrees() throws {
        struct Pair: Decodable, Equatable { let key: String; let value: String }
        struct WebChip: Decodable { let text: String; let tone: String }
        struct View: Decodable { let kind: String; let icon: String; let server: String?; let title: String; let summary: String?; let mono: Bool
                                 let pairs: [Pair]; let chips: [WebChip]; let state: String; let error: String? }
        struct Mcp: Decodable { let server: String; let action: String }
        struct Diff: Decodable { let add: Int; let del: Int }
        struct Result: Decodable { let text: String; let isError: Bool }
        struct Case: Decodable { let name: String; let input: String; let result: Result?; let kind: String; let live: String; let done: String
                                 let view: View; let argPairs: [Pair]; let mcp: Mcp?; let diff: Diff? }
        let cases = try JSONDecoder().decode([Case].self, from: Fixture.data("tool-words.json"))
        #expect(cases.count > 1_800)
        let tone: [ChipTone: String] = [.muted: "muted", .ok: "ok", .err: "err", .add: "add", .del: "del", .warn: "warn"]
        let state: [CallState: String] = [.running: "running", .ok: "ok", .error: "error"]
        var misses: [String] = []
        for c in cases {
            let call = ToolCall(id: "chat:t1", i: 1, name: c.name, input: c.input, result: c.result.map { ToolResult(text: $0.text, isError: $0.isError) }, project: nil)
            let v = describeCall(call)
            let mine: [String: String] = [
                "kind": stepKind(c.name).rawValue, "live": stepPhrase(call, live: true), "done": stepPhrase(call, live: false),
                "view.kind": v.kind.rawValue, "view.icon": v.icon.swiftName, "view.server": v.server ?? "nil", "view.title": v.title,
                "view.summary": v.summary ?? "nil", "view.mono": "\(v.summary != nil && v.summaryIsMono)",
                "view.pairs": v.summaryPairs.map { "\($0.key)=\($0.value)" }.joined(separator: "|"),
                "view.chips": v.chips.map { "\($0.text)/\(tone[$0.tone]!)" }.joined(separator: "|"), "view.state": state[v.state]!, "view.error": v.error ?? "nil",
                "argPairs": argPairs(c.input).map { "\($0.key)=\($0.value)" }.joined(separator: "|"),
                "mcp": mcpParts(c.name).map { "\($0.server)/\($0.action)" } ?? "nil",
                "diff": editDiffStat(toolName: c.name, input: c.input).map { "\($0.add)/\($0.del)" } ?? "nil",
            ]
            let web: [String: String] = [
                "kind": c.kind, "live": c.live, "done": c.done,
                "view.kind": c.view.kind, "view.icon": c.view.icon, "view.server": c.view.server ?? "nil", "view.title": c.view.title,
                "view.summary": c.view.summary ?? "nil", "view.mono": "\(c.view.summary != nil && c.view.mono)",
                "view.pairs": c.view.pairs.map { "\($0.key)=\($0.value)" }.joined(separator: "|"),
                "view.chips": c.view.chips.map { "\($0.text)/\($0.tone)" }.joined(separator: "|"), "view.state": c.view.state, "view.error": c.view.error ?? "nil",
                "argPairs": c.argPairs.map { "\($0.key)=\($0.value)" }.joined(separator: "|"),
                "mcp": c.mcp.map { "\($0.server)/\($0.action)" } ?? "nil",
                "diff": c.diff.map { "\($0.add)/\($0.del)" } ?? "nil",
            ]
            for (k, w) in web where mine[k] != w {
                misses.append("\(c.name) \(c.input.prefix(60)) \(c.result.map { "→ \($0.text.prefix(30))" } ?? ""): \(k) web «\(w)» app «\(mine[k] ?? "")»")
            }
        }
        #expect(misses.isEmpty, "\(misses.count) differences, the first: \(misses.prefix(15).joined(separator: "\n"))")
    }
}

extension IconName {
    /// The Swift case name ("fileText"), as the web code names its Phosphor component in lower camel case.
    var swiftName: String {
        let parts = rawValue.split(separator: "-")
        return parts.enumerated().map { $0.offset == 0 ? String($0.element) : $0.element.prefix(1).uppercased() + $0.element.dropFirst() }.joined()
    }
}
