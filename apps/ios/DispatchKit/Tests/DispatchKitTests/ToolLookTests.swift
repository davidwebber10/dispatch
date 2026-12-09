import Foundation
import Testing
@testable import DispatchKit

// toolLook.test.tsx, "names and summaries in words" and "the Inbox card direction" (the rules with no DOM),
// and the helpers of toolLook.ts under describeCall.

@Suite struct ToolLookTests {
    @Test func namesAnMcpCallByItsServerAndAction() {
        #expect(mcpParts("mcp__GoogleAnalytics__ga_run_report") == McpParts(server: "Google Analytics", action: "Run report"))
        #expect(mcpParts("mcp:GoogleTagManager/gtm_list_tags") == McpParts(server: "Google Tag Manager", action: "List tags"))
        #expect(friendlyServer("claude_ai_Gmail") == "Gmail")
        #expect(mcpParts("mcp__plugin-previews__preview") == McpParts(server: "Inbox", action: "Send a card"))
        // "business preview: a readable name": the action of a Shopify call.
        #expect(mcpParts("mcp__shopify__get_order")?.action == "Get order")
    }

    /// From the doc comments of friendlyServer and friendlyAction, and the other branches of mcpParts.
    @Test func theNameRulesOfTheirDocComments() {
        #expect(friendlyServer("GoogleAnalytics") == "Google Analytics")
        #expect(friendlyServer("plugin_playwright_playwright") == "Playwright")
        #expect(friendlyServer("plugin_Playwright_playwright") == "Playwright")
        #expect(friendlyServer("plugin_foo_bar") == "Foo Bar")
        #expect(friendlyServer("dispatch") == "Dispatch")
        #expect(friendlyServer("GA4") == "GA4")                                // 3 characters or fewer in capitals stay
        #expect(friendlyServer("") == "")
        #expect(friendlyAction("ga_run_report", "Google Analytics") == "Run report")
        #expect(friendlyAction("acumatica_get_order", "Acumatica") == "Get order")
        #expect(friendlyAction("ga", "Google Analytics") == "Ga")              // one word is kept
        #expect(friendlyAction("listItems", "Shop") == "List items")
        #expect(friendlyAction("__", "Shop") == "__")
        #expect(mcpParts("mcp__plugin_previews__inbox_secret") == McpParts(server: "Inbox", action: "Use a secret"))
        #expect(mcpParts("mcp__dispatch__read_thread") == McpParts(server: "Dispatch", action: "Read thread"))
        #expect(mcpParts("mcp__srv") == McpParts(server: "Srv", action: "Srv"))  // no tool part: the server name
        #expect(mcpParts("mcp:a/b/c") == McpParts(server: "A", action: "B/c"))
        #expect(mcpParts("mcp__") == nil);  #expect(mcpParts("Read") == nil);  #expect(mcpParts("") == nil)
    }

    @Test func putsArgsAsWordsADateRangeAsOne() {
        #expect(argPairs(#"{"property":"properties/1","dateRanges":[{"startDate":"7daysAgo","endDate":"today"}]}"#) == [ArgPair(key: "Property", value: "properties/1"), ArgPair(key: "Date ranges", value: "7daysAgo to today")])
    }

    /// From the code of argPairs (no web test): the order, the limit, and the values it skips.
    @Test func argPairsRules() {
        #expect(argPairs(#"{"limit":5,"zeta":"z","q":"term","url":"https://a"}"#).map(\.key) == ["Q", "Url", "Limit"])      // salient first, then the text order
        #expect(argPairs(#"{"a":"1","b":"2","c":"3","d":"4"}"#).count == 3)
        #expect(argPairs(#"{"a":"  ","b":null,"c":{},"d":[],"e":true}"#) == [ArgPair(key: "E", value: "true")])
        #expect(argPairs(#"{"ids":[1,2,3,4,5]}"#) == [ArgPair(key: "Ids", value: "1, 2, 3 +2")])
        #expect(argPairs(#"{"filter":{"name":"Orders"}}"#) == [ArgPair(key: "Filter", value: "Orders")])
        #expect(argPairs(#"{"text":"a\n  b"}"#) == [ArgPair(key: "Text", value: "a b")])
        #expect(argPairs(#"{"rate":0.5,"big":1e21,"tiny":1e-7}"#) == [ArgPair(key: "Rate", value: "0.5"), ArgPair(key: "Big", value: "1e+21"), ArgPair(key: "Tiny", value: "1e-7")])
        #expect(argPairs(#"{"camelCase_key-x":"v"}"#) == [ArgPair(key: "Camel case key x", value: "v")])
        #expect(argPairs(#"{"2":"two","1":"one"}"#).map(\.key) == ["1", "2"])          // Object.entries puts index keys first, in order
        #expect(argPairs("[1]") == []);  #expect(argPairs("not json") == [])
    }

    @Test func sizesAResultInItsOwnUnit() {
        #expect(resultSize(.mcp, #"{"rowCount":7,"rows":[]}"#) == "7 rows")
        #expect(resultSize(.mcp, #"{"threads":[1,2,3]}"#) == "3 threads")
        #expect(resultSize(.search, "a\nb") == "2 matches")
        #expect(resultSize(.run, "") == "No output")
    }

    /// From the code of resultSize (no web test).
    @Test func resultSizeRules() {
        #expect(resultSize(.read, "") == nil);  #expect(resultSize(.read, "  \n") == nil)
        #expect(resultSize(.mcp, "[1,2]") == "2 items");  #expect(resultSize(.mcp, "[1]") == "1 item")
        #expect(resultSize(.mcp, #"{"rowCount":1}"#) == "1 row")
        #expect(resultSize(.mcp, #"{"items":[1]}"#) == "1 item");  #expect(resultSize(.mcp, #"{"data":[1,2]}"#) == "2 items")
        #expect(resultSize(.mcp, #"{"files":[1]}"#) == "1 file");  #expect(resultSize(.mcp, #"{"messages":[1,2]}"#) == "2 messages")
        #expect(resultSize(.mcp, #"{"openTickets":[1]}"#) == "1 open ticket")
        #expect(resultSize(.mcp, #"{"a":[1],"b":[2]}"#) == "2 fields");  #expect(resultSize(.mcp, #"{"a":1}"#) == "1 field")
        #expect(resultSize(.read, "one\ntwo\nthree") == "3 lines");  #expect(resultSize(.run, "x") == "1 line out")
        #expect(resultSize(.run, "42") == "1 line out")                                    // JSON, but not a list or an object
        #expect(resultSize(.read, "a\r\nb") == "2 lines")
    }

    @Test func theExitCodeAndAFailedResult() {
        #expect(exitCode("Exit code 2\nFAIL x") == 2);  #expect(exitCode("exit status: 3") == 3);  #expect(exitCode("EXIT CODE  12") == 12)
        #expect(exitCode("all good") == nil);  #expect(exitCode("exit code x") == nil)
        #expect(resultFailed(ToolResult(text: "ok", isError: true)))
        #expect(resultFailed(ToolResult(text: "  <tool_use_error>x</tool_use_error>", isError: false)))
        #expect(resultFailed(ToolResult(text: "Exit code 1\nFAIL", isError: false)))
        #expect(resultFailed(ToolResult(text: "Error: Exit code 127", isError: false)))
        #expect(!resultFailed(ToolResult(text: "Exit code 0", isError: false)))
        #expect(!resultFailed(ToolResult(text: "exit code 1", isError: false)))           // the flag-less rule is case-sensitive
        #expect(!resultFailed(ToolResult(text: "Exit code 12abc", isError: false)))       // `\b` after the number
        #expect(resultFailed(ToolResult(text: "Exit code 12.", isError: false)))
        #expect(!resultFailed(ToolResult(text: "step one\nsaw Exit code 1 in the old run", isError: false)))
    }

    @Test func theErrorLine() {
        #expect(errorLine("Exit code 2\nFAIL x") == "FAIL x")
        #expect(errorLine("<tool_use_error>File does not exist.</tool_use_error>") == "File does not exist.")
        #expect(errorLine("<tool_use_error>\n  The file is gone.\n</tool_use_error>") == "The file is gone.")
        #expect(errorLine("Exit code 1") == nil);  #expect(errorLine("") == nil)
        #expect(errorLine(String(repeating: "a", count: 300))?.count == 160)
        // The cut is 160 UTF-16 units, but never in the middle of a pair: an emoji at units 159 and 160 is left out whole.
        let cut = errorLine(String(repeating: "a", count: 159) + "\u{1F600}" + "b")
        #expect(cut == String(repeating: "a", count: 159))
    }

    @Test func knowsTheInboxPostUnderEachHarnessName() {
        for nm in ["mcp__plugin-previews__preview", "mcp:plugin-previews/preview", "plugin-previews_preview", "plugin-previews/preview"] { #expect(isInboxSend(nm), "\(nm)") }
        #expect(isInboxSend("x", title: "Put in Inbox"))
        #expect(!isInboxSend("mcp__plugin-previews__inbox_secret"))
    }

    @Test func theEditFigure() {
        #expect(editDiffStat(toolName: "Edit", input: #"{"file_path":"/x.ts","old_string":"a","new_string":"b\nc"}"#) == DiffStat(add: 2, del: 1))
        #expect(editDiffStat(toolName: "ApplyPatch", input: #"{"patch":"..."}"#) == nil)
        // From the code of editDiffStat (ToolCall.tsx).
        #expect(editDiffStat(toolName: "Write", input: #"{"file_path":"/x","content":"a\nb\nc"}"#) == DiffStat(add: 3, del: 0))
        #expect(editDiffStat(toolName: "Write", input: #"{"file_path":"/x"}"#) == nil)
        #expect(editDiffStat(toolName: "MultiEdit", input: #"{"edits":[{"old_string":"a","new_string":"b"},{"old_string":"","new_string":"x\ny"}]}"#) == DiffStat(add: 3, del: 1))
        #expect(editDiffStat(toolName: "MultiEdit", input: #"{"edits":[{"old_string":"a"},{}]}"#) == nil)
        #expect(editDiffStat(toolName: "edit", input: #"{"old_string":null,"new_string":"b"}"#) == DiffStat(add: 1, del: 0))
        #expect(editDiffStat(toolName: "Edit", input: #"{"old_string":5,"new_string":"b"}"#) == nil)
        #expect(editDiffStat(toolName: "Edit", input: #"{"old_string":"a","new_string":"b"#) == nil)            // cut
        #expect(editDiffStat(toolName: "Edit", input: "") == nil);  #expect(editDiffStat(toolName: "Bash", input: #"{"old_string":"a"}"#) == nil)
    }

    @Test func theIconOfAKindAndOfAServer() {
        let kinds: [StepKind: IconName] = [.read: .fileText, .edit: .pencilSimple, .run: .terminalWindow, .search: .magnifyingGlass, .web: .globe, .agent: .robot, .mcp: .plugsConnected, .other: .wrench]
        for (k, icon) in kinds { #expect(kindIcon(k) == icon) }
        let servers: [(String, IconName)] = [
            ("Google Analytics", .chartLine), ("Supermetrics", .chartLine), ("DebugBear", .chartLine), ("Debug Bear", .plugsConnected) /* friendlyServer gives "Debug Bear": the web table misses it too */,
            ("Gmail", .envelopeSimple), ("Calendar", .calendarBlank), ("Google Drive", .googleDriveLogo), ("Docs", .googleDriveLogo),
            ("Github", .githubLogo), ("Databricks", .database), ("Acumatica", .database), ("Shopify", .shoppingBag), ("Replo", .shoppingBag),
            ("Playwright", .browser), ("Chrome Devtools", .browser), ("Google Tag Manager", .tagSimple), ("Gtm", .tagSimple),
            ("Chat", .chatsCircle), ("Slack", .chatsCircle), ("Atlassian", .listChecks), ("Linear", .listChecks),
            ("Dispatch", .chartBar), ("Ledger", .chartBar), ("Inbox", .plugsConnected), ("Mossad", .plugsConnected),
        ]
        for (s, icon) in servers { #expect(serverIcon(s) == icon, "\(s)") }
    }
}
