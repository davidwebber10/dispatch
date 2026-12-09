import Foundation
import Testing
@testable import DispatchKit

/// A thread of the pane, by state and by who started it.
func thread(_ id: String, _ state: PaneState, by: String, question: String? = nil, harness: String = "claude-code", project: String = "s1",
            startedAt: String = "2026-12-09T14:39:00.000Z", lastActivityAt: String? = nil) -> PaneThread {
    PaneThread(id: id, project: project, label: "Thread \(id)", harness: harness, state: state, startedBy: by, startedAt: startedAt,
               lastActivityAt: lastActivityAt, question: question, structured: true)
}

@Suite struct ThreadGroupsTests {
    @Test func groupsAndFilter() {
        let ts = [thread("a", .needs_you, by: "chat", question: "Which Grok account do I sign in?"), thread("b", .working, by: "chat"), thread("c", .working, by: "user"), thread("d", .done, by: "user"), thread("e", .error, by: "chat")]
        let g = ThreadGroups.build(ts, bells: ["d"])
        #expect(g.map(\.title) == ["Needs you", "Running", "Finished"]);  #expect(g[1].threads.map(\.id) == ["b"]);  #expect(g[2].threads.map(\.id) == ["d", "e"])
        #expect(ThreadGroups.subline(ts[0], now: .now) == "Which Grok account do I sign in?");  #expect(ThreadGroups.subline(ts[4], now: .now) == "Stopped with an error")
    }

    @Test func theOrderOfTheGroups() {
        let ts = [thread("f", .idle, by: "chat"), thread("q", .queued, by: "chat"), thread("w", .working, by: "chat"), thread("n", .needs_you, by: "chat")]
        #expect(ThreadGroups.build(ts, bells: []).map(\.title) == ["Needs you", "Running", "Queued", "Finished"])
        #expect(ThreadGroups.build([], bells: []).isEmpty)
    }

    /// The daemon of 4.22.0 names the model a thread runs (`model`); the row shows it, as screen 8 does. An older
    /// answer has no `model`, and the row shows the harness.
    @Test func aRunningRowShowsTheModelWhenTheMacNamesIt() throws {
        let now = try #require(InboxPreview.parse("2026-12-09T14:41:30Z"))
        var t = thread("w", .working, by: "chat", startedAt: "2026-12-09T14:39:00.000Z")
        t.model = "claude-opus-5-5";  #expect(ThreadGroups.subline(t, now: now) == "Opus 5.5 · 2 min")
        t.model = "opus";             #expect(ThreadGroups.subline(t, now: now) == "Opus · 2 min")
        t.model = "gpt-6.1-sol";      #expect(ThreadGroups.subline(t, now: now) == "GPT-6.1 Sol · 2 min")
        t.model = "  ";               #expect(ThreadGroups.subline(t, now: now) == "Claude Code · 2 min")
        t.model = nil;                #expect(ThreadGroups.subline(t, now: now) == "Claude Code · 2 min")
        let json = #"{"id":"a","project":"s1","label":"L","harness":"codex","state":"working","startedBy":"chat","startedAt":"2026-12-09T14:39:00.000Z","lastActivityAt":null,"question":null,"structured":true"#
        #expect(try JSONDecoder().decode(PaneThread.self, from: Data((json + "}").utf8)).model == nil)
        #expect(try JSONDecoder().decode(PaneThread.self, from: Data((json + #","model":null}"#).utf8)).model == nil)
        #expect(try JSONDecoder().decode(PaneThread.self, from: Data((json + #","model":"gpt-6.1"}"#).utf8)).model == "gpt-6.1")
    }

    @Test func sublines() throws {
        let now = try #require(InboxPreview.parse("2026-12-09T14:41:30Z"))
        #expect(ThreadGroups.subline(thread("w", .working, by: "chat", startedAt: "2026-12-09T14:39:00.000Z"), now: now) == "Claude Code · 2 min")
        #expect(ThreadGroups.subline(thread("w", .working, by: "chat", harness: "codex", startedAt: "2026-12-09T14:41:00.000Z"), now: now) == "Codex · 0 min")
        #expect(ThreadGroups.subline(thread("w", .working, by: "chat", startedAt: "2026-12-09T12:11:00.000Z"), now: now) == "Claude Code · 2 h 30 min")
        #expect(ThreadGroups.subline(thread("q", .queued, by: "chat"), now: now) == "Queued")
        #expect(ThreadGroups.subline(thread("n", .needs_you, by: "chat"), now: now) == "Needs you")
        let done = thread("d", .done, by: "chat", lastActivityAt: "2026-12-09T14:12:00.000Z")
        let local = ThreadGroups.subline(done, now: now)
        #expect(local.hasPrefix("Finished "));  #expect(local == "Finished " + InboxPreview.time("2026-12-09T14:12:00.000Z", now: now, calendar: .current))
        #expect(ThreadGroups.subline(thread("d", .idle, by: "chat"), now: now) == "Finished")
    }

    // The web client's thread address is /p/<project>/t/<thread> (packages/web/src/lib/routes.ts).
    @Test func thePageURL() {
        #expect(ThreadGroups.pageURL(address: DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, sessionId: "s1", terminalId: "t1").absoluteString == "http://mini.tail1a2b.ts.net:3456/p/s1/t/t1")
        #expect(ThreadGroups.pageURL(address: DaemonAddress("https://mini.tail1a2b.ts.net")!, sessionId: "a/b", terminalId: "t?1").absoluteString == "https://mini.tail1a2b.ts.net/p/a%2Fb/t/t%3F1")
    }

    /// Final review R8b: each thread type of the daemon (`THREAD_TYPES` in packages/core/src/providers/agent-types.ts:
    /// claude-code, codex, grok, opencode, antigravity, shell) and the CLI names (claude, agy) have a name for a person.
    @Test func everyHarnessOfTheDaemonHasItsName() {
        let names = ["claude-code": "Claude Code", "claude": "Claude Code", "codex": "Codex", "grok": "Grok",
                     "opencode": "OpenCode", "antigravity": "Antigravity", "agy": "Antigravity", "gemini": "Gemini", "shell": "Shell"]
        for (id, name) in names { #expect(ThreadGroups.harnessName(id) == name, "\(id)") }
        #expect(ThreadGroups.harnessName("next-cli") == "next-cli", "a harness of a newer Mac shows its id")
    }
}
