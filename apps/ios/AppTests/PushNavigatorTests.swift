import XCTest
import DispatchKit
@testable import DispatchApp

/// The places of the app, as a test sees them.
@MainActor final class FakePlaces: PushPlaces {
    var pushPaired = true
    var threads: [String: PaneThread] = [:]
    var drops: Set<String> = []
    var chatAt: [Int?] = []
    var presented: [PushTarget] = []
    func showChat(at i: Int?) async { chatAt.append(i) }
    func threadPage(terminalId: String, sessionId: String?) async -> PaneThread? { threads[terminalId] }
    func dropExists(_ id: String) async -> Bool { drops.contains(id) }
    func present(_ target: PushTarget) { presented.append(target) }
    func replyHandler() async -> ReplyHandler? { nil }
}

func pane(_ id: String, session: String = "s1", label: String = "Release note 4.22.0") -> PaneThread {
    PaneThread(id: id, project: session, label: label, harness: "claude", state: .idle, startedBy: "", startedAt: "", lastActivityAt: nil, question: nil, structured: false)
}

@MainActor
final class PushNavigatorTests: XCTestCase {
    private func navigator(_ places: FakePlaces, ready: Bool = true) async -> PushNavigator {
        let n = PushNavigator()
        n.places = places
        if ready { await n.becameReady() }
        return n
    }

    func testEachKindOpensItsPlace() async {
        let places = FakePlaces()
        places.threads = ["t1": pane("t1"), "t2": pane("t2")]
        places.drops = ["d1"]
        let n = await navigator(places)

        await n.tapped(PushPayload(kind: .chat, i: 412))
        XCTAssertEqual(places.presented.last, .chat);  XCTAssertEqual(places.chatAt.last, 412)
        await n.tapped(PushPayload(kind: .notify, i: 413, terminalId: "t1", sessionId: "s1"))
        XCTAssertEqual(places.presented.last, .thread(pane("t1")))
        await n.tapped(PushPayload(kind: .thread, terminalId: "t2", sessionId: "s1"))
        XCTAssertEqual(places.presented.last, .thread(pane("t2")))
        await n.tapped(PushPayload(kind: .role, terminalId: "t1"))
        XCTAssertEqual(places.presented.last, .thread(pane("t1")))
        await n.tapped(PushPayload(kind: .share, terminalId: "t2", sessionId: "s1"))
        XCTAssertEqual(places.presented.last, .thread(pane("t2")))
        await n.tapped(PushPayload(kind: .inbox, dropId: "d1"))
        XCTAssertEqual(places.presented.last, .inbox(item: "d1"))
        await n.tapped(PushPayload(kind: .inbox))
        XCTAssertEqual(places.presented.last, .inbox(item: nil))
        for k in [PushKind.account, .plugin, .unknown] {
            places.chatAt = []
            await n.tapped(PushPayload(kind: k))
            XCTAssertEqual(places.presented.last, .chat, "\(k)")
            XCTAssertEqual(places.chatAt, [nil], "\(k)")
        }
    }

    /// An id that no longer exists: the Chat tail, never an empty screen.
    func testAGoneIdGoesToTheChatTail() async {
        let places = FakePlaces()
        let n = await navigator(places)
        await n.tapped(PushPayload(kind: .thread, terminalId: "gone", sessionId: "s1"))
        XCTAssertEqual(places.presented, [.chat]);  XCTAssertEqual(places.chatAt, [nil])
        await n.tapped(PushPayload(kind: .inbox, dropId: "gone"))
        XCTAssertEqual(places.presented, [.chat, .chat]);  XCTAssertEqual(places.chatAt, [nil, nil])
        await n.tapped(PushPayload(kind: .notify, i: 9, terminalId: "gone"))
        XCTAssertEqual(places.presented.last, .chat);  XCTAssertEqual(places.chatAt, [nil, nil, nil])
        await n.tapped(PushPayload(kind: .thread))
        XCTAssertEqual(places.presented.last, .chat)
    }

    /// A cold start: the tap arrives before the pairing check and before the cache is drawn. It waits, then opens.
    func testAColdStartWaitsForTheApp() async {
        let places = FakePlaces()
        places.threads = ["t1": pane("t1")]
        let n = await navigator(places, ready: false)
        await n.tapped(PushPayload(kind: .thread, terminalId: "t1", sessionId: "s1"))
        XCTAssertEqual(places.presented, [])
        XCTAssertNotNil(n.pending)
        await n.becameReady()
        XCTAssertEqual(places.presented, [.thread(pane("t1"))])
        XCTAssertNil(n.pending)
        // A second ready (a reconnect) opens nothing again.
        await n.becameReady()
        XCTAssertEqual(places.presented.count, 1)
    }

    /// Each kind from a cold start.
    func testEachKindFromAColdStart() async {
        let cases: [(PushPayload, PushTarget, [Int?])] = [
            (PushPayload(kind: .chat, i: 412), .chat, [412]),
            (PushPayload(kind: .chat), .chat, [nil]),
            (PushPayload(kind: .notify, i: 3, terminalId: "t1", sessionId: "s1"), .thread(pane("t1")), []),
            (PushPayload(kind: .thread, terminalId: "t1", sessionId: "s1"), .thread(pane("t1")), []),
            (PushPayload(kind: .inbox, dropId: "d1"), .inbox(item: "d1"), []),
            (PushPayload(kind: .inbox), .inbox(item: nil), []),
            (PushPayload(kind: .account), .chat, [nil]),
            (PushPayload(kind: .unknown), .chat, [nil]),
            (PushPayload(kind: .inbox, dropId: "gone"), .chat, [nil]),
        ]
        for (p, target, chatAt) in cases {
            let places = FakePlaces()
            places.threads = ["t1": pane("t1")]
            places.drops = ["d1"]
            let n = await navigator(places, ready: false)
            await n.tapped(p)
            XCTAssertEqual(places.presented, [], "\(p)")
            await n.becameReady()
            XCTAssertEqual(places.presented, [target], "\(p)")
            XCTAssertEqual(places.chatAt, chatAt, "\(p)")
        }
    }

    /// Not paired: nothing opens, and nothing of the payload is kept.
    func testNotPairedOpensNothingAndKeepsNothing() async {
        let places = FakePlaces()
        places.pushPaired = false
        let n = await navigator(places, ready: false)
        await n.tapped(PushPayload(kind: .chat, i: 412))
        XCTAssertNil(n.pending)
        await n.becameReady()
        XCTAssertEqual(places.presented, [])
        // Also when the app is ready but the pairing ended.
        await n.tapped(PushPayload(kind: .chat, i: 412))
        XCTAssertEqual(places.presented, [])
        XCTAssertNil(n.pending)
    }

    /// The Mac revoked this iPhone before the tap was opened: the tap goes with the pairing.
    func testForgetDropsTheTap() async {
        let places = FakePlaces()
        let n = await navigator(places, ready: false)
        await n.tapped(PushPayload(kind: .chat, i: 412))
        n.forget()
        XCTAssertNil(n.pending)
        await n.becameReady()
        XCTAssertEqual(places.presented, [])
    }
}
