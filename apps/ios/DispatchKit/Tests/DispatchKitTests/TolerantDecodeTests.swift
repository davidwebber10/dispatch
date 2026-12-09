import Foundation
import Testing
@testable import DispatchKit

/// A newer daemon can add a row kind, a turn status or an Inbox kind. An unknown value must
/// never throw away the rows, drops or hits beside it (a page that fails to decode blanks the app).
@Suite struct TolerantDecodeTests {
    static func row(_ i: Int, _ kind: String) -> String {
        #"{"i":\#(i),"kind":"\#(kind)","text":"t\#(i)","size":2,"project":null,"ref":null,"media":[],"createdAt":1796794787329}"#
    }

    @Test func aPageWithAnUnknownRowKindKeepsAllThreeRows() throws {
        let json = #"{"messages":[\#(Self.row(1, "user")),\#(Self.row(2, "hologram")),\#(Self.row(3, "unii"))],"hasMore":false,"hasMoreAfter":false}"#
        let page = try JSONDecoder().decode(MessagesPage.self, from: Data(json.utf8))
        #expect(page.messages.map(\.i) == [1, 2, 3])
        #expect(page.messages.map(\.kind) == [.user, .unknown("hologram"), .unii])
        #expect(page.messages[1].kind.rawValue == "hologram")
    }

    @Test func anUnknownRowKindKeepsItsRawKindThroughTheCache() throws {
        let row = try JSONDecoder().decode(ChatRow.self, from: Data(Self.row(9, "hologram").utf8))
        let again = try JSONDecoder().decode(ChatRow.self, from: JSONEncoder().encode(row))
        #expect(again == row && again.kind == .unknown("hologram"))
        #expect(String(decoding: try JSONEncoder().encode(row), as: UTF8.self).contains(#""kind":"hologram""#))
        // A known kind written as text decodes to its own case, not to .unknown.
        #expect(RowKind("tool") == .tool && RowKind("echo").rawValue == "echo")
    }

    @Test func aMessageFrameWithAnUnknownKindIsAMessage() {
        let frame = #"{"type":"endless:message","message":\#(Self.row(4, "hologram"))}"#
        guard case .message(let r) = ServerEvent.decode(Data(frame.utf8)) else { Issue.record("not a message"); return }
        #expect(r.kind == .unknown("hologram"))
    }

    @Test func aRowThatDoesNotDecodeIsLeftOutAndItsNeighboursStay() throws {
        let broken = #"{"i":2,"kind":"unii"}"#
        let json = #"{"messages":[\#(Self.row(1, "user")),\#(broken),\#(Self.row(3, "unii"))],"hasMore":true,"hasMoreAfter":false}"#
        let page = try JSONDecoder().decode(MessagesPage.self, from: Data(json.utf8))
        #expect(page.messages.map(\.i) == [1, 3]);  #expect(page.hasMore)
        let odd = #"{"messages":[\#(Self.row(1, "user")),5,null,"x",\#(Self.row(3, "unii"))],"hasMore":false,"hasMoreAfter":false}"#
        #expect(try JSONDecoder().decode(MessagesPage.self, from: Data(odd.utf8)).messages.map(\.i) == [1, 3])
    }

    @Test func anUnknownTurnStatusDecodesInTheStateAndInAFrame() throws {
        let state = try JSONDecoder().decode(ChatState.self, from: Data(#"{"turn":{"status":"paused","error":null},"total":3}"#.utf8))
        #expect(state.turn.status == .unknown("paused"));  #expect(state.total == 3)
        #expect(ServerEvent.decode(Data(#"{"type":"endless:turn","status":"paused"}"#.utf8)) == .turn(TurnState(status: .unknown("paused"), error: nil)))
        #expect(ServerEvent.decode(Data(#"{"type":"endless:turn","status":"running"}"#.utf8)) == .turn(TurnState(status: .running, error: nil)))
        #expect(TurnStatus("failed") == .failed && TurnStatus.unknown("paused").rawValue == "paused")
    }

    @Test func theStateCarriesTheSignedOutEntries() throws {
        let s = try Fixture.decode(ChatState.self, "state.json")
        #expect(s.signedOut == [])
        let one = try JSONDecoder().decode(ChatState.self, from: Data(#"{"turn":{"status":"idle"},"total":0,"signedOut":[{"provider":"claude","accountId":"cli","signedOut":true,"at":5}]}"#.utf8))
        #expect(one.signedOut?.first?.signedOut == true)
        #expect(try JSONDecoder().decode(ChatState.self, from: Data(#"{"turn":{"status":"idle"},"total":0}"#.utf8)).signedOut == nil)
    }

    @Test func aSearchHitWithAnUnknownKindKeepsTheOtherHits() throws {
        let json = #"{"results":[{"i":1,"kind":"hologram","project":null,"createdAt":5,"snippet":"a","projectName":null},{"i":2,"kind":"unii","project":null,"createdAt":6,"snippet":"b","projectName":null}]}"#
        let hits = try JSONDecoder().decode(SearchPage.self, from: Data(json.utf8)).results
        #expect(hits.map(\.kind) == [.unknown("hologram"), .unii])
    }

    @Test func anInboxPageWithAnUnknownKindKeepsEachDrop() throws {
        var page = try JSONSerialization.jsonObject(with: Fixture.data("inbox.json")) as! [String: Any]
        var drops = page["drops"] as! [[String: Any]]
        let count = drops.count
        drops[1]["kind"] = "hologram"
        page["drops"] = drops
        let decoded = try JSONDecoder().decode(InboxPage.self, from: JSONSerialization.data(withJSONObject: page))
        #expect(decoded.drops.count == count);  #expect(decoded.drops[1].kind == .unknown)
    }

    /// Review C9: a drop of the old tool has `kind: null` (routes/inbox.ts: `kind: string | null`), or no kind.
    /// It decodes to the unknown kind and stays in the list. The other null fields of the daemon's type decode too.
    @Test func aDropWithNoKindStaysInTheList() throws {
        let json = #"""
        {"drops":[{"id":"d1","threadId":null,"threadTitle":null,"projectId":null,"projectName":null,"title":"Notes","note":null,"kind":null,
        "createdAt":"2026-12-08T10:00:00.000Z","read":false,"readAt":null,"files":[],"text":null},
        {"id":"d2","threadId":null,"threadTitle":null,"projectId":null,"projectName":null,"title":"Old","note":null,
        "createdAt":"2026-12-08T10:00:00.000Z","read":true,"readAt":"2026-12-08T11:00:00.000Z","files":[],"text":"hello","steps":[{"text":"a"}]}],"hasMore":false,"unread":1}
        """#
        let page = try JSONDecoder().decode(InboxPage.self, from: Data(json.utf8))
        #expect(page.drops.map(\.id) == ["d1", "d2"], "drops: \(page.drops.count), unread: \(page.unread)")
        #expect(page.drops.map(\.kind) == [.unknown, .unknown])
        #expect(page.drops.last?.steps == [InboxStep(text: "a", command: nil)])
    }

    @Test func aDropThatDoesNotDecodeIsLeftOutAndItsNeighboursStay() throws {
        var page = try JSONSerialization.jsonObject(with: Fixture.data("inbox.json")) as! [String: Any]
        var drops = page["drops"] as! [[String: Any]]
        let count = drops.count
        drops[1]["title"] = 42
        page["drops"] = drops
        let decoded = try JSONDecoder().decode(InboxPage.self, from: JSONSerialization.data(withJSONObject: page))
        #expect(decoded.drops.count == count - 1)
    }

    @Test func aThreadWithAnUnknownStateIsKeptInItsPage() throws {
        let json = #"{"projects":[],"threads":[{"id":"t","project":"p","label":"x","harness":"claude-code","state":"daydreaming","startedBy":"chat","startedAt":"2026-12-09T00:00:00Z","structured":true}],"truncated":false}"#
        #expect(try JSONDecoder().decode(ProjectsPage.self, from: Data(json.utf8)).threads.count == 1)
    }
}
