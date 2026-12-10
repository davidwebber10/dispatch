import Foundation
import Testing
@testable import DispatchKit

// The fold of a report card (EndlessMessageRow.tsx `WorkCard`: FOLD_CHARS 240, FOLD_LINES 3, the preview line) and
// the in-app thread link `/p/<project>/t/<thread>`.

@Suite struct ReportCardTests {
    private func row(_ i: Int, _ text: String) -> ChatRow {
        ToolTestKit.row(i, .work, text, ref: "t1")
    }

    private func work(_ text: String) -> WorkItem? {
        guard case .work(let w)? = ConvItems.build([row(1, text)]).first else { return nil }
        return w
    }

    @Test func theFoldRuleCountsTheCharactersOfTheWholeText() {
        #expect(ReportFold.isShort(String(repeating: "a", count: 240)))
        #expect(!ReportFold.isShort(String(repeating: "a", count: 241)))
        // JavaScript counts UTF-16 units: one emoji outside the BMP is 2.
        #expect(ReportFold.isShort(String(repeating: "a", count: 238) + "\u{1F600}"))
        #expect(!ReportFold.isShort(String(repeating: "a", count: 239) + "\u{1F600}"))
        #expect(ReportFold.isShort(""))
    }

    @Test func theFoldRuleCountsTheLines() {
        #expect(ReportFold.isShort("a\nb\nc"))
        #expect(!ReportFold.isShort("a\nb\nc\nd"))
        #expect(!ReportFold.isShort("a\n\n\n"))            // split('\n') gives 4 parts
        #expect(ReportFold.isShort("a\r\nb\r\nc"))         // a CR does not count, as in split('\n')
    }

    @Test func theHeadOfTheRowCountsAsTheWebCountsIt() throws {
        // The web measures `m.text` with its "[<name>] report: " head: 20 characters of head here.
        let head = "[Fix login] report: "
        #expect(head.count == 20)
        let fits = try #require(work(head + String(repeating: "x", count: 220)))
        #expect(fits.short);  #expect(fits.body.count == 220)
        let over = try #require(work(head + String(repeating: "x", count: 221)))
        #expect(!over.short)
        // The head is on the first line: the body has 3 lines, the text too.
        #expect(try #require(work(head + "a\nb\nc")).short)
        #expect(!(try #require(work(head + "a\nb\nc\nd")).short))
        // A notice counts the same way.
        #expect(!(try #require(work("[Build] notice: " + String(repeating: "y", count: 225)))).short)
        #expect(try #require(work("[Build] notice: " + String(repeating: "y", count: 224))).short)
        // A row with no head: its text is the body.
        #expect(try #require(work(String(repeating: "z", count: 240))).short)
        #expect(!(try #require(work(String(repeating: "z", count: 241))).short))
    }

    @Test func aLongReportCarriesItsOpenStateInItsNode() {
        let long = "[Fix login] report: " + String(repeating: "x", count: 300)
        let items = ConvItems.build([row(1, long), row(2, "[Short] report: ok")])
        let nodes = items.map { TimelineNode.item($0) }
        var open = OpenState()
        let closed = rowNodes(nodes, open: open, focus: nil)
        open.toggleReport(1)
        let opened = rowNodes(nodes, open: open, focus: nil)
        guard case .item(.work(let a)) = closed[0], case .item(.work(let b)) = opened[0] else { Issue.record("not work rows"); return }
        #expect(!a.open);  #expect(b.open);  #expect(closed[0] != opened[0]);  #expect(closed[0].id == opened[0].id)
        #expect(closed[1] == opened[1])                                     // a short card has no open state
        // A new mode of the tool calls does not close a report.
        open.setMode(.shown);  #expect(open.isReportOpen(1))
        open.toggleReport(1);  #expect(!open.isReportOpen(1))
    }

    @Test func thePreviewIsTheFirstLineThatIsNotBlankAsPlainText() {
        #expect(ReportFold.preview("\n  \nFirst line\nSecond") == "First line")
        #expect(ReportFold.preview("Chat started (`startedBy === 'chat'`).") == "Chat started (startedBy === 'chat').")
        #expect(ReportFold.preview("**Done.** See [the PR](https://example.com/pr/1) and ![chart](a.png).") == "Done. See the PR and chart.")
        #expect(ReportFold.preview("## Summary") == "Summary")
        #expect(ReportFold.preview("- one item") == "one item")
        #expect(ReportFold.preview("> quoted __bold__ ~~old~~") == "quoted bold old")
        #expect(ReportFold.preview("snake_case and a*b stay") == "snake_case and a*b stay")
        #expect(ReportFold.preview("a [bracket] with no target") == "a [bracket] with no target")
        #expect(ReportFold.preview("\r\n\r\nWindows line\r\nnext") == "Windows line")
        #expect(ReportFold.preview("") == "")
        #expect(ReportFold.preview("\n \n") == "")
        // A long line is cut before the marks come off (the preview shows 2 lines).
        #expect(ReportFold.preview(String(repeating: "w", count: 5_000)).count == 400)
    }

    @Test func aThreadLinkIsTheExactRoute() {
        let p = "6f688d86-a381-4fcb-adef-a62e219df460", t = "d282bc9e-7cd8-44c9-bfea-2bf60aa5df47"
        #expect(ThreadLink(target: "/p/\(p)/t/\(t)") == ThreadLink(project: p, thread: t))
        #expect(ThreadLink(target: "/p/abcdefgh/t/" + String(repeating: "A", count: 64)) != nil)
        let bad = [
            "/p/\(p)/t/\(t)/", "/p/\(p)/t/\(t)/x", "/p/\(p)/t/\(t)?a=1", "/p/\(p)/t/\(t)#top", "x/p/\(p)/t/\(t)", "p/\(p)/t/\(t)",
            "/p/../t/\(t)", "/p/\(p)/t/..", "/p/\(p)/../t/\(t)", "https://example.com/p/\(p)/t/\(t)", "//example.com/p/\(p)/t/\(t)",
            "dispatch:/p/\(p)/t/\(t)", "/p//t/\(t)", "/p/\(p)/t/", "/p/a/b/t/\(t)", "/p/\(p)%2F..%2F/t/\(t)", "/p/\(p)/t/abc%2Fdefgh",
            "/p/short/t/\(t)", "/p/" + String(repeating: "a", count: 65) + "/t/\(t)", "/p/abc_defgh/t/\(t)", " /p/\(p)/t/\(t)",
            "/p/\(p)/t/\(t) ", "/P/\(p)/t/\(t)", "/p/\(p)/T/\(t)", "/p/\(p)/thread/\(t)", "/p/\u{0430}bcdefgh/t/\(t)",
        ]
        for target in bad { #expect(ThreadLink(target: target) == nil, "\(target)") }
        // A URL: only one with no scheme and no host.
        #expect(ThreadLink(url: URL(string: "/p/\(p)/t/\(t)")!) == ThreadLink(project: p, thread: t))
        #expect(ThreadLink(url: URL(string: "https://mini/p/\(p)/t/\(t)")!) == nil)
        #expect(ThreadLink(url: URL(string: "/p/\(p)/t/\(t)", relativeTo: URL(string: "https://evil.example"))!) == nil)
    }

    @Test func aDaemonIDCannotChangeTheRoute() {
        for ok in ["t-grok", "agent-scene-1", "d282bc9e-7cd8-44c9-bfea-2bf60aa5df47", "a:b.c_d"] { #expect(DaemonID.isSafe(ok), "\(ok)") }
        for bad in ["", ".", "..", "a/b", "a%2Fb", "a b", "a?b", String(repeating: "a", count: 129)] { #expect(!DaemonID.isSafe(bad), "\(bad)") }
    }
}
