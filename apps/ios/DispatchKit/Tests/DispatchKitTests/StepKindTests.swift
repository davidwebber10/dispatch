import Foundation
import Testing
@testable import DispatchKit

// activityFold.test.tsx, "the words and the counts": the kind of a call and the call in plain words.

fileprivate func call(_ name: String, _ args: KeyValuePairs<String, Any> = [:]) -> ToolCall { ToolTestKit.call(name, args) }

@Suite struct StepKindTests {
    @Test(arguments: [("Bash", StepKind.run), ("Shell", .run), ("bash", .run), ("run_terminal_command", .run), ("run_command", .run),
                      ("Read", .read), ("read_file", .read), ("Edit", .edit), ("ApplyPatch", .edit), ("Write", .edit),
                      ("Grep", .search), ("ToolSearch", .search), ("WebSearch", .search), ("mcp__dispatch__read_thread", .mcp), ("mcp:dispatch/read_thread", .mcp)])
    func kindOfATool(name: String, kind: StepKind) { #expect(stepKind(name) == kind) }

    /// Each name of the lists of `stepKind` (the web code's regular expressions), in two cases.
    @Test func everyNameOfTheWebLists() {
        let lists: [(StepKind, [String])] = [
            (.read, ["read", "read_file", "view", "view_file", "notebookread", "readfile"]),
            (.edit, ["edit", "write", "multiedit", "notebookedit", "apply_patch", "applypatch", "patch", "str_replace", "search_replace", "create_file", "write_file", "edit_file", "filechange"]),
            (.run, ["bash", "exec", "exec_command", "command", "commandexecution", "terminal", "run", "execute", "run_command", "run_terminal_command", "localshell", "shell"]),
            (.search, ["grep", "glob", "ls", "toolsearch", "find", "list", "list_dir", "codebase_search", "grep_search", "file_search", "searchweb"]),
            (.web, ["webfetch", "fetch", "web_fetch", "browse"]),
            (.agent, ["task", "agent"]),
            (.mcp, ["mcp__a__b", "mcp:a/b", "MCP__A__B", "mcp__"]),
        ]
        for (kind, names) in lists {
            for n in names {
                #expect(stepKind(n) == kind, "\(n)")
                #expect(stepKind(n.uppercased()) == kind, "\(n.uppercased())")
            }
        }
        // The lists are whole names: a part of a name is not enough.
        for n in ["reader", "edits", "bash2", "runner", "agents", "fetcher", "", "TodoWrite", "mcp_a_b"] { #expect(stepKind(n) == .other, "\(n)") }
        // search_replace is an edit (the edit list comes before the `search` part rule); "shell" wins over "search".
        #expect(stepKind("search_replace") == .edit);  #expect(stepKind("searchshell") == .run)
    }

    @Test func aCallInPlainWords() {
        #expect(stepPhrase(call("Read", ["file_path": "/a/b/leaves.tsx"]), live: true) == "Reading leaves.tsx")
        #expect(stepPhrase(call("Bash", ["command": "npx vitest run", "description": "Run the chat tests"]), live: false) == "Run the chat tests")
        #expect(stepPhrase(call("Shell", ["command": "cd /x && git status --short"]), live: true) == "Running git status --short")
        #expect(stepPhrase(call("mcp__dispatch__read_thread", ["id": "x"]), live: false) == "dispatch: read thread")
        #expect(stepPhrase(call("mcp:dispatch/read_thread", ["id": "x"]), live: false) == "dispatch: read thread")
        #expect(stepPhrase(call("Read", [:]), live: true) == "Reading a file")
        // A long plain-words step is whole: the fold row scrolls it to its end, so no text cut and no ellipsis.
        let long = "Check the current date and the latest release tag on origin before the cut"
        #expect(stepPhrase(call("Bash", ["command": "date", "description": long]), live: true) == long)
    }

    @Test func keepsTheWholeFirstLineOfACommand() {
        let cmd = #"NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); echo "$NOW" > /tmp/stamp && git log --oneline -5"#
        #expect(stepPhrase(call("Bash", ["command": cmd]), live: true) == "Running \(cmd)")
        #expect(stepPhrase(call("Bash", ["command": "cd /repo && \(cmd)"]), live: false) == "Ran \(cmd)")
        // A multi-line command shows its first line only.
        #expect(stepPhrase(call("Bash", ["command": "python3 - <<EOF\nprint(1)\nEOF"]), live: true) == "Running python3 - <<EOF")
        #expect(stepPhrase(call("Bash", ["command": "\n  ls -la\n"]), live: true) == "Running ls -la")
        let q = "describeCall|stepPhrase|settledLine|foldStats"
        #expect(stepPhrase(call("Grep", ["pattern": q]), live: true) == "Searching for \(q)")
        #expect(stepPhrase(call("Grep", ["pattern": "describeCall|stepPhrase"]), live: true) == "Searching for describeCall|stepPhrase")
    }

    /// From the code of `stepPhrase` (no web test): each kind's words, live and done.
    @Test func eachKindsWords() {
        #expect(stepPhrase(call("Edit", ["file_path": "/x/SearchSelect.tsx"]), live: false) == "Edited SearchSelect.tsx")
        #expect(stepPhrase(call("Edit", [:]), live: true) == "Editing a file")
        #expect(stepPhrase(call("read_file", ["path": "src/a.ts"]), live: false) == "Read a.ts")                 // `path` when there is no file_path
        #expect(stepPhrase(call("Bash", ["command": ["git", "status"]]), live: true) == "Running git status")      // a command as a list
        #expect(stepPhrase(call("Bash", [:]), live: false) == "Ran a command")
        #expect(stepPhrase(call("Bash", ["command": "ls", "description": "   "]), live: false) == "Ran ls")            // a blank description is not used
        #expect(stepPhrase(call("WebSearch", ["query": "swift regex"]), live: false) == "Searched for swift regex")
        #expect(stepPhrase(call("Glob", [:]), live: true) == "Searching")
        #expect(stepPhrase(call("WebFetch", ["url": "https://a.b/c"]), live: true) == "Fetching a page")
        #expect(stepPhrase(call("Task", ["description": "x"]), live: false) == "Ran a helper agent")
        #expect(stepPhrase(call("TodoWrite", ["todos": []]), live: false) == "TodoWrite")
        #expect(stepPhrase(call("mcp__plugin-previews__preview", [:]), live: false) == "plugin-previews: preview")
        #expect(stepPhrase(call("MCP__A__B", [:]), live: false) == "_A__B:")                                      // the split is case-sensitive, as in the web code
        #expect(stepPhrase(call("mcp:dispatch", [:]), live: false) == "dispatch:")
    }

    /// Review Focus 3: an input that is not JSON, cut in the middle, or 1 MB long still gives words.
    @Test func brokenInputStillGivesAPhrase() {
        #expect(stepPhrase(ToolCall(id: "chat:t1", i: 1, name: "Read", input: #"{"file_path":"/a/b/lea"#, result: nil, project: nil), live: true) == "Reading a file")
        for input in ["", "not json", "[1,2]", "null", "\"a string\"", #"{"command":"#, String(repeating: "x", count: 1_000_000), String(repeating: "[", count: 100_000)] {
            let c = ToolCall(id: "chat:t1", i: 1, name: "Bash", input: input, result: nil, project: nil)
            #expect(stepPhrase(c, live: false) == "Ran a command");  #expect(!describeCall(c).title.isEmpty);  #expect(argPairs(input).count <= 3)
        }
        #expect(stepPhrase(ToolCall(id: "chat:t1", i: 1, name: "", input: "", result: nil, project: nil), live: false) == "")
    }
}
