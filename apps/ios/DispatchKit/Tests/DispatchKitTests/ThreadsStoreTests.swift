import Foundation
import Testing
import Synchronization
@testable import DispatchKit

/// A threads API that answers from its fields and records each call.
final class FakeThreadsAPI: ThreadsAPI {
    struct State {
        var threads: [PaneThread]; var bellsOn: Set<String>
        var projectsCalls = 0; var bellCalls: [String] = []; var bellSets: [(String, Bool)] = []; var archived: [String] = []
        var failSet = false
    }
    let box: Mutex<State>
    init(threads: [PaneThread] = [], bellsOn: Set<String> = []) { box = Mutex(State(threads: threads, bellsOn: bellsOn)) }
    func set(_ change: (inout State) -> Void) { box.withLock { change(&$0) } }
    var projectsCalls: Int { box.withLock { $0.projectsCalls } }
    var bellCalls: [String] { box.withLock { $0.bellCalls } }

    func projects() async throws -> ProjectsPage { box.withLock { s in s.projectsCalls += 1; return ProjectsPage(projects: [], threads: s.threads, truncated: false) } }
    func bell(_ id: String) async throws -> Bool { box.withLock { s in s.bellCalls.append(id); return s.bellsOn.contains(id) } }
    func setBell(_ id: String, on: Bool) async throws {
        try box.withLock { s in
            s.bellSets.append((id, on))
            if s.failSet { throw DaemonError.unreachable(.timedOut) }
            if on { s.bellsOn.insert(id) } else { s.bellsOn.remove(id) }
        }
    }
    func archive(_ id: String) async throws { box.withLock { s in s.archived.append(id); s.threads.removeAll { $0.id == id } } }
}

/// The sleeps that a store asked for.
final class Sleeps: Sendable {
    let box = Mutex<[Duration]>([])
    var all: [Duration] { box.withLock { $0 } }
    var sleep: @Sendable (Duration) async -> Void { { d in self.box.withLock { $0.append(d) } } }
}

@MainActor @Suite struct ThreadsStoreTests {
    @Test func loadReadsTheBellOfEachThreadOnceAndGroups() async {
        let api = FakeThreadsAPI(threads: [thread("a", .needs_you, by: "chat"), thread("c", .working, by: "user"), thread("d", .done, by: "user")], bellsOn: ["d"])
        let s = ThreadsStore(api: api, sleep: Sleeps().sleep)
        await s.load()
        #expect(s.groups.map(\.title) == ["Needs you", "Finished"]);  #expect(s.bells == ["d"]);  #expect(s.needsYou == 1)
        #expect(Set(api.bellCalls) == ["a", "c", "d"])
        await s.load()
        #expect(api.bellCalls.count == 3)                                   // kept by id
    }

    @Test func aBurstOfTerminalEventsGivesOneReload() async {
        let api = FakeThreadsAPI(threads: [thread("b", .working, by: "chat")])
        let sleeps = Sleeps()
        let s = ThreadsStore(api: api, sleep: sleeps.sleep)
        await s.load()
        let before = api.projectsCalls
        for k in 0..<5 { s.apply(.terminal(.status(id: "b\(k)"))) }
        await s.reloadTask?.value
        #expect(api.projectsCalls == before + 1);  #expect(sleeps.all == [.milliseconds(600)])
    }

    @Test func aStreamOfEventsReloadsAfterThreeSecondsAtMost() async {
        let api = FakeThreadsAPI(threads: [thread("b", .working, by: "chat")])
        let box = Mutex<Int>(0)
        let s0 = Mutex<ThreadsStore?>(nil)
        // Each sleep lets one more event in: the events never stop, so the cap ends the wait.
        let s = ThreadsStore(api: api, sleep: { _ in
            box.withLock { $0 += 1 }
            await MainActor.run { s0.withLock { $0 }?.apply(.terminal(.status(id: "b"))) }
        })
        s0.withLock { $0 = s }
        s.apply(.terminal(.created(id: "b")))
        await s.reloadTask?.value
        #expect(box.withLock { $0 } == 5);  #expect(api.projectsCalls == 1)                // 5 × 600 ms = 3 s
    }

    @Test func otherEventsAreIgnored() async {
        let api = FakeThreadsAPI()
        let s = ThreadsStore(api: api, sleep: Sleeps().sleep)
        s.apply(.pluginData(id: "previews", key: "preview:x", deleted: false))
        #expect(s.reloadTask == nil);  #expect(api.projectsCalls == 0)
    }

    @Test func theBellCallsThePatch() async {
        let api = FakeThreadsAPI(threads: [thread("b", .working, by: "chat")])
        let s = ThreadsStore(api: api, sleep: Sleeps().sleep)
        await s.load()
        await s.setBell("b", on: true)
        #expect(api.box.withLock { $0.bellSets.map { "\($0.0) \($0.1)" } } == ["b true"]);  #expect(s.bells.contains("b"))
    }

    @Test func aBellThatFailsGoesBack() async {
        let api = FakeThreadsAPI(threads: [thread("b", .working, by: "chat")])
        api.set { $0.failSet = true }
        let s = ThreadsStore(api: api, sleep: Sleeps().sleep)
        await s.load()
        await s.setBell("b", on: true)
        #expect(!s.bells.contains("b"))
    }

    @Test func aBellTurnedOffKeepsTheRowUntilTheSheetCloses() async {
        let api = FakeThreadsAPI(threads: [thread("d", .done, by: "user")], bellsOn: ["d"])
        let s = ThreadsStore(api: api, sleep: Sleeps().sleep)
        await s.load()
        await s.setBell("d", on: false)
        await s.load()
        #expect(s.groups.flatMap(\.threads).map(\.id) == ["d"])
        s.sheetClosed()
        #expect(s.groups.isEmpty)
    }

    @Test func archiveRemovesTheRow() async {
        let api = FakeThreadsAPI(threads: [thread("b", .working, by: "chat"), thread("e", .error, by: "chat")])
        let s = ThreadsStore(api: api, sleep: Sleeps().sleep)
        await s.load()
        await s.archive("b")
        #expect(api.box.withLock { $0.archived } == ["b"]);  #expect(s.groups.flatMap(\.threads).map(\.id) == ["e"])
    }
}
