import Foundation
import Testing
@testable import DispatchKit

@Suite struct ScrollRuleTests {
    @Test func scrollRules() {
        #expect(ScrollRule.isAtBottom(offsetY: 1160, viewHeight: 800, contentHeight: 2000));  #expect(!ScrollRule.isAtBottom(offsetY: 1100, viewHeight: 800, contentHeight: 2000))
        #expect(ScrollRule.offsetAfterPrepend(offsetY: 120, oldContentHeight: 2000, newContentHeight: 5400) == 3520)
        #expect(ScrollRule.shouldLoadOlder(offsetY: 599));  #expect(!ScrollRule.shouldLoadOlder(offsetY: 601))
        #expect(ScrollRule.pageLead(speed: 0) == 2500);  #expect(ScrollRule.pageLead(speed: 3000) == 2500)
        #expect(ScrollRule.pageLead(speed: 5000) == 4000);  #expect(ScrollRule.pageLead(speed: -10_000) == 8000)
    }

    @Test func aShortListIsAlwaysAtTheBottom() {
        #expect(ScrollRule.isAtBottom(offsetY: 0, viewHeight: 800, contentHeight: 300))
    }

    @Test func theSlackIsAParameter() {
        #expect(ScrollRule.isAtBottom(offsetY: 1100, viewHeight: 800, contentHeight: 2000, slack: 100))
        #expect(!ScrollRule.isAtBottom(offsetY: 1199, viewHeight: 800, contentHeight: 2000, slack: 0))
    }
}

@Suite struct LiveRevisionTests {
    @Test @MainActor func eachDeltaAndEachClearCounts() throws {
        let s = ChatStore(api: NeverChatAPI(), cache: try ChatCache(url: FileManager.default.temporaryDirectory.appendingPathComponent("rev-\(UUID().uuidString).sqlite")))
        let r0 = s.liveRevision
        s.apply(.delta(.text, "a"));  s.apply(.delta(.thinking, "b"))
        #expect(s.liveRevision == r0 + 2)
        s.apply(.message(ChatRow(i: 1, kind: .unii, text: "a", size: 1, project: nil, ref: nil, media: [], createdAt: 0, isError: nil, projectName: nil, clientId: nil)))
        #expect(s.liveRevision > r0 + 2)                               // the reply row cleared the live text
        let r1 = s.liveRevision
        s.apply(.turn(TurnState(status: .idle, error: nil)))
        #expect(s.liveRevision == r1)                                  // nothing to clear: no change
    }
}

/// An API that never answers (the tests here make no request).
private struct NeverChatAPI: ChatAPI {
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { throw URLError(.timedOut) }
    func state() async throws -> ChatState { throw URLError(.timedOut) }
    func settings() async throws -> ChatSettings { throw URLError(.timedOut) }
    func putSettings(_ patch: SettingsPatch) async throws { throw URLError(.timedOut) }
    func send(_ body: SendBody) async throws -> SendAnswer { throw URLError(.timedOut) }
    func retry() async throws { throw URLError(.timedOut) }
    func stop() async throws { throw URLError(.timedOut) }
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { throw URLError(.timedOut) }
    func projects() async throws -> ProjectsPage { throw URLError(.timedOut) }
}
