import Foundation
import Testing
@testable import DispatchKit

// activityFold.test.tsx (the counts, the clock), foldRowPhone.test.tsx (the text of the two lines) and
// toolLook.test.tsx ("one failed step reads in proportion": the badge), on the fold's pure rules.

fileprivate func call(_ name: String, _ args: KeyValuePairs<String, Any> = [:], i: Int = 1) -> ToolCall { ToolTestKit.call(name, args, i: i) }
fileprivate let t0 = Date(timeIntervalSince1970: 1000)

@Suite struct FoldStatsTests {
    @Test func theSpecLines() {
        let s = FoldStats(steps: 7, running: 0, filesRead: 2, filesEdited: 2, diff: DiffStat(add: 16, del: 4), errors: 1, live: nil)
        #expect(settledLine(s, seconds: 48) == "Worked 48s · 7 steps · 2 read · 2 edited")
        #expect(liveMeta(FoldStats(steps: 6, running: 1, filesRead: 0, filesEdited: 0, diff: nil, errors: 0, live: "Reading SearchSelect.tsx"), seconds: 34) == "34s · 6 steps")
        #expect(failedBadge(s) == "1 failed");  #expect(diffText(s.diff!) == ("+16", "−4"))
        #expect(diffText(s.diff!).del.unicodeScalars.first == "\u{2212}")
        #expect(settledLine(FoldStats(steps: 1, running: 0, filesRead: 1, filesEdited: 0, diff: nil, errors: 0, live: nil), seconds: 6) == "Worked 6s · 1 step · 1 read")
        #expect(liveMeta(FoldStats(steps: 6, running: 1, filesRead: 0, filesEdited: 0, diff: nil, errors: 0, live: nil), seconds: nil) == "6 steps")
        #expect(failedBadge(FoldStats(steps: 1, running: 0, filesRead: 0, filesEdited: 0, diff: nil, errors: 0, live: nil)) == nil)
    }

    @Test func theWebTestLines() {
        #expect(fmtSecs(48) == "48s");  #expect(fmtSecs(64) == "1m 04s");  #expect(fmtSecs(143) == "2m 23s");  #expect(fmtSecs(264) == "4m 24s")
        #expect(fmtSecs(0) == "0s");  #expect(fmtSecs(3600) == "60m 00s")
        let a = call("Read", ["file_path": "/x.ts"]).with("ok", error: false), b = call("Edit", ["file_path": "/x.ts", "old_string": "a", "new_string": "b\nc"], i: 2).with("ok", error: false)
        let s = foldStats([a, b]);  #expect(settledLine(s, seconds: nil) == "2 steps · 1 read · 1 edited");  #expect(s.diff == DiffStat(add: 2, del: 1))
        // A Codex ApplyPatch gives no figure: the strip then shows none, not a sum of half the edits.
        #expect(foldStats([b, call("ApplyPatch", ["patch": "..."], i: 3).with("ok", error: false)]).diff == nil)
        // The time shows only from 1 second.
        #expect(settledLine(s, seconds: 0) == "2 steps · 1 read · 1 edited")
    }

    @Test func countsOnlyWhatTheDataHas() {
        // The same file read twice is one file; a read with no file is a step and no file; an edit with no file is not "edited".
        let s = foldStats([call("Read", ["file_path": "/a.ts"]).with("x", error: false), call("Read", ["file_path": "/a.ts"], i: 2).with("x", error: false),
                           call("Read", [:], i: 3).with("x", error: false), call("Write", ["content": "a"], i: 4).with("ok", error: false)])
        #expect(s.steps == 4);  #expect(s.filesRead == 1);  #expect(s.filesEdited == 0);  #expect(s.diff == DiffStat(add: 1, del: 0));  #expect(s.running == 0)
        #expect(foldStats([call("Read", [:])]).diff == nil)                                    // no edit: no figure
    }

    @Test func aFailureIsCountedOnTheFoldRow() {
        // "folds the strip, never the prose, and counts a failure": Read ok, Bash failed with the flag.
        let s = foldStats([call("Read", ["file_path": "/x.ts"]).with("ok", error: false), call("Bash", ["command": "tsc", "description": "Typecheck"], i: 2).with("boom", error: true)])
        #expect(settledLine(s, seconds: nil) == "2 steps · 1 read");  #expect(failedBadge(s) == "1 failed")
        // "a failed Chat result counts on the fold row": no flag, "Exit code 1" on the first line.
        let c = foldStats([call("Bash", ["command": "false", "description": "Fail on purpose"]).with("Exit code 1\nx\ny", error: false), call("Read", ["file_path": "/r/a.ts"], i: 2).with("a\nb", error: false)])
        #expect(failedBadge(c) == "1 failed")
        // "every direction draws the same calls": GA ok, Bash ok, Grep failed.
        let d = foldStats([call("mcp__GoogleAnalytics__ga_run_report", ["property": "p/1"]).with(#"{"rowCount":3}"#, error: false),
                           call("Bash", ["command": "ls"], i: 2).with("x", error: false), call("Grep", ["pattern": "x"], i: 3).with("boom", error: true)])
        #expect(failedBadge(d) == "1 failed")
    }

    @Test func oneFailedStepReadsInProportion() {
        let steps = [call("Read", ["file_path": "/r/a.ts"]).with("a", error: false),
                     call("Bash", ["command": "grep -rn family-doc tests/pdp", "description": "Find family-doc PDP tests"], i: 2).with("Exit code 1\ngrep: tests/pdp: No such file or directory", error: true),
                     call("Read", ["file_path": "/r/c.ts"], i: 3).with("c", error: false)]
        #expect(failedBadge(foldStats(steps)) == "1 failed")
        // A running fold with one failed step shows the badge too.
        let running = foldStats(steps + [call("Bash", ["command": "sed -i '' s/a/b/ x.ts"], i: 4)])
        #expect(running.running == 1);  #expect(failedBadge(running) == "1 failed");  #expect(running.live == "Running sed -i '' s/a/b/ x.ts")
    }

    @Test func aSearchWithNoMatchIsNotCounted() {
        #expect(foldStats([call("Bash", ["command": "rg needle"]).with("Exit code 1", error: true)]).errors == 0)
        #expect(foldStats([call("Read", ["file_path": "/r/z.ts"]).with("z", error: false), call("Bash", ["command": "rg needle"], i: 2).with("Exit code 1", error: true)]).errors == 0)
    }

    @Test func aRunningStripShowsTheLiveStepAndTheCountAndNoTimeItDidNotSeeStart() {
        let a = call("Read", ["file_path": "/x.ts"]).with("ok", error: false)
        let b = call("Bash", ["command": "npx vitest run", "description": "Run the chat tests"], i: 2)
        let s = foldStats([a, b])
        #expect(s.running == 1);  #expect(s.live == "Run the chat tests");  #expect(foldLiveStep([a, b]) == "Run the chat tests")
        var clock = SeenClock()
        clock.observe(foldID: "f", steps: 2, running: true, now: t0)
        #expect(liveMeta(s, seconds: clock.seconds(foldID: "f", now: t0 + 9)) == "2 steps")
        #expect(foldAccessibilityLabel(s, seconds: nil, liveStep: foldLiveStep([a, b]), running: true) == "Working: Run the chat tests, 2 steps")
        // Settled: the last step in done words; the label is the settled line.
        #expect(foldLiveStep([a]) == "Read x.ts");  #expect(foldLiveStep([]) == "")
        #expect(foldAccessibilityLabel(foldStats([a]), seconds: nil, liveStep: "Read x.ts", running: false) == "1 step · 1 read")
    }

    @Test func aStripSeenFromItsFirstCallCountsItsTimeAndKeepsIt() {
        var c = SeenClock()
        c.observe(foldID: "f1", steps: 1, running: true, now: t0)
        #expect(liveMeta(FoldStats(steps: 1, running: 1, filesRead: 0, filesEdited: 0, diff: nil, errors: 0, live: "Wait"), seconds: c.seconds(foldID: "f1", now: t0 + 5)) == "5s · 1 step")
        c.observe(foldID: "f1", steps: 1, running: false, now: t0 + 5)
        #expect(settledLine(FoldStats(steps: 1, running: 0, filesRead: 0, filesEdited: 0, diff: nil, errors: 0, live: nil), seconds: c.seconds(foldID: "f1", now: t0 + 60)) == "Worked 5s · 1 step")
    }

    @Test func theClockStartsOnlyWhenTheAppSawTheFirstCall() {
        var c = SeenClock()
        c.observe(foldID: "f1", steps: 1, running: true, now: t0);  #expect(c.seconds(foldID: "f1", now: t0 + 34) == 34)
        c.observe(foldID: "f1", steps: 7, running: false, now: t0 + 48);  #expect(c.seconds(foldID: "f1", now: t0 + 300) == 48)     // kept when it settles
        c.observe(foldID: "f2", steps: 3, running: true, now: t0);  #expect(c.seconds(foldID: "f2", now: t0 + 10) == nil)            // not seen from its start
        #expect(c.seconds(foldID: "never", now: t0) == nil)
        // A later look at a settled fold keeps its time; the time rounds as Math.round does.
        c.observe(foldID: "f1", steps: 7, running: false, now: t0 + 400);  #expect(c.seconds(foldID: "f1", now: t0 + 500) == 48)
        c.observe(foldID: "f3", steps: 1, running: true, now: t0);  #expect(c.seconds(foldID: "f3", now: t0 + 2.5) == 3);  #expect(c.seconds(foldID: "f3", now: t0 + 2.49) == 2)
    }

    @Test func betweenTwoCallsOfARunningTurnTheLastStripStaysLive() {
        let a = call("Bash", ["command": "ls", "description": "List the files"])
        var c = SeenClock()
        let id = "fold:\(a.id)"
        c.observe(foldID: id, steps: 1, running: foldIsRunning(foldStats([a]), isTail: true, turnRunning: true), now: t0)
        // The call ends; the model picks the next step. Nothing runs, but the turn does: the tail strip is live.
        let done = [a.with("x", error: false)]
        let live = foldIsRunning(foldStats(done), isTail: true, turnRunning: true)
        #expect(live)
        c.observe(foldID: id, steps: 1, running: live, now: t0 + 3)
        #expect(foldLiveStep(done) == "List the files")
        #expect(liveMeta(foldStats(done), seconds: c.seconds(foldID: id, now: t0 + 7)) == "7s · 1 step")
        // A strip that prose follows is done, whatever the turn does.
        let after = foldIsRunning(foldStats(done), isTail: false, turnRunning: true)
        #expect(!after)
        c.observe(foldID: id, steps: 1, running: after, now: t0 + 7)
        #expect(settledLine(foldStats(done), seconds: c.seconds(foldID: id, now: t0 + 30)) == "Worked 7s · 1 step")
        #expect(foldIsRunning(foldStats([a]), isTail: false, turnRunning: false))                       // a call with no result runs
    }

    @Test func theFoldRowOnAPhone() {
        // foldRowPhone.test.tsx: running, the badge and "2m 23s · 52 steps" go to the second line.
        let running = FoldStats(steps: 52, running: 1, filesRead: 3, filesEdited: 2, diff: nil, errors: 1, live: "Running npx playwright test for the window measurements")
        #expect(failedBadge(running) == "1 failed");  #expect(liveMeta(running, seconds: 143) == "2m 23s · 52 steps")
        // Done: the whole summary on the first line; the figure on the second, with no "6 edited" there.
        let done = FoldStats(steps: 31, running: 0, filesRead: 2, filesEdited: 6, diff: DiffStat(add: 280, del: 8), errors: 0, live: nil)
        #expect(settledLine(done, seconds: 264) == "Worked 4m 24s · 31 steps · 2 read · 6 edited")
        let fig = diffText(done.diff!);  #expect("\(fig.add) \(fig.del)" == "+280 −8")
        #expect(failedBadge(done) == nil)
    }

    @Test func upTo5KindIcons() {
        let calls = ["Read", "Grep", "Edit", "Bash", "WebFetch", "Task", "Read"].enumerated().map { call($0.element, [:], i: $0.offset + 1) }
        #expect(kindStack(calls) == [.fileText, .magnifyingGlass, .pencilSimple, .terminalWindow, .globe])
        // One icon for each tool server: two Google Analytics calls give one icon, Gmail another.
        let mcp = [call("mcp__GoogleAnalytics__ga_run_report"), call("mcp__GoogleAnalytics__ga_get_metadata", i: 2), call("mcp__claude_ai_Gmail__search", i: 3), call("Read", i: 4)]
        #expect(kindStack(mcp) == [.chartLine, .envelopeSimple, .fileText])
        #expect(kindStack([]) == [])
    }

    @Test(.timeLimit(.minutes(1))) func aFoldOf200CallsWith1MBOutputsIsFast() {
        let big = String(repeating: "line of output\n", count: 70_000)
        let calls = (1...200).map { call($0 % 2 == 0 ? "Bash" : "Read", ["command": "cat x", "file_path": "/f\($0).ts"], i: $0).with(big, error: $0 % 50 == 0) }
        let took = ContinuousClock().measure {
            let s = foldStats(calls)
            #expect(s.steps == 200);  #expect(s.errors == 4)
            _ = kindStack(calls)
        }
        #expect(took < .seconds(20), "foldStats of 200 calls of 1 MB took \(took)")
    }
}
