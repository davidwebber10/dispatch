import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// Records each wait. A duration in `hang` waits until its task is cancelled (the other side of a race wins);
/// each other duration, and each of the first `free` waits, returns at once.
final class Sleeper: Sendable {
    private let state: Mutex<(log: [Duration], hang: Set<Duration>, free: Int)>
    init(hang: Set<Duration> = [ReconnectPolicy.connectTimeout, ReconnectPolicy.aliveTimeout], free: Int = 0) { state = Mutex(([], hang, free)) }
    var log: [Duration] { state.withLock { $0.log } }
    func setHang(_ hang: Set<Duration>) { state.withLock { $0.hang = hang } }
    var function: @Sendable (Duration) async -> Void {
        { [self] d in
            let hangs = state.withLock { s in
                s.log.append(d)
                if s.free > 0 { s.free -= 1; return false }
                return s.hang.contains(d)
            }
            if hangs { try? await Task.sleep(for: .seconds(3600)) }
        }
    }
}

/// A connection that the test drives: `push` gives a frame, `close` ends `receive` with an error.
final class FakeConnection: SocketConnection {
    let queue = FrameQueue()
    private let state = Mutex<(sent: [String], answersPing: Bool, cancelled: Bool)>(([], false, false))
    init(answersPing: Bool = false) { state.withLock { $0.answersPing = answersPing } }
    var sent: [String] { state.withLock { $0.sent } }
    var cancelled: Bool { state.withLock { $0.cancelled } }
    func push(_ text: String) async { await queue.push(Data(text.utf8)) }
    func close() { let q = queue; Task { await q.finish() } }
    func send(text: String) async throws {
        let answers = state.withLock { s in s.sent.append(text); return s.answersPing }
        if answers && text == "ping" { await queue.push(Data(#"{"type":"pong"}"#.utf8)) }
    }
    func receive() async throws -> Data { try await queue.next() }
    func cancel() { state.withLock { $0.cancelled = true }; let q = queue; Task { await q.finish() } }
}

/// Gives the connections of `script` in order: nil never answers (until cancelled), an error fails.
final class FakeConnector: SocketConnector {
    enum Step: Sendable { case hang, fail, open(FakeConnection) }
    private let state: Mutex<(script: [Step], requests: [URLRequest])>
    init(_ script: [Step]) { state = Mutex((script, [])) }
    var requests: [URLRequest] { state.withLock { $0.requests } }
    var connects: Int { requests.count }
    func connect(_ request: URLRequest) async throws -> SocketConnection {
        let step: Step = state.withLock { s in s.requests.append(request); return s.script.isEmpty ? .hang : s.script.removeFirst() }
        switch step {
        case .hang: try await Task.sleep(for: .seconds(3600)); throw CancellationError()
        case .fail: throw URLError(.cannotConnectToHost)
        case .open(let c): return c
        }
    }
}

/// Collects a stream in the background.
final class Collector<T: Sendable>: Sendable {
    private let items = Mutex<[T]>([])
    init(_ stream: AsyncStream<T>) { Task { for await x in stream { self.append(x) } } }
    private func append(_ x: T) { items.withLock { $0.append(x) } }
    var all: [T] { items.withLock { $0 } }
    /// Waits (at most 2 s) until the items fit.
    @discardableResult func wait(_ fit: @Sendable ([T]) -> Bool) async -> [T] {
        for _ in 0..<400 { if fit(all) { break }; try? await Task.sleep(for: .milliseconds(5)) }
        return all
    }
}

/// Waits (at most 2 s) until the condition is true.
func waitUntil(isolation: isolated (any Actor)? = #isolation, _ condition: () -> Bool) async {
    for _ in 0..<400 { if condition() { return }; try? await Task.sleep(for: .milliseconds(5)) }
}

let socketAddress = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!
/// The upgrade of a client on the built-in Tailscale route (no proof: these tests are of the socket; the gate's are in
/// AddressProofTests).
@Sendable func socketRequest() async throws -> URLRequest {
    try await DaemonClient(address: socketAddress, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: RecordingTransport(), appVersion: "1.0",
                           route: .tailscale).eventsRequest()
}

@Suite struct EventsSocketTests {
    @Test func theWaitGoesFrom500msTo5sAndAnOpenSetsItBack() {
        var p = ReconnectPolicy()
        #expect((0..<6).map { _ in p.nextDelay() } == [.milliseconds(500), .seconds(1), .seconds(2), .seconds(4), .seconds(5), .seconds(5)])
        p.opened();  #expect(p.nextDelay() == .milliseconds(500))
        #expect(ReconnectPolicy.connectTimeout == .seconds(8) && ReconnectPolicy.aliveTimeout == .seconds(4))
    }

    @Test func aConnectThatIsNotOpenAfter8sIsDroppedAndTheNextStartsAtOnce() async {
        let sleeper = Sleeper(free: 1)                                   // the first 8 s timeout fires at once
        let second = FakeConnection()
        let connector = FakeConnector([.hang, .open(second)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.count >= 4 }
        #expect(connector.connects == 2)
        #expect(sleeper.log == [.seconds(8), .seconds(8)])               // the two connect timeouts; no back-off wait before connect number 2
        #expect(states.all == [.connecting, .closed, .connecting, .open])
        await s.stop()
    }

    @Test func aConnectThatOpensInTimeIsLeftAlone() async {
        let sleeper = Sleeper()
        let conn = FakeConnection()
        let connector = FakeConnector([.open(conn)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        try? await Task.sleep(for: .milliseconds(50))
        #expect(states.all == [.connecting, .open]);  #expect(connector.connects == 1);  #expect(!conn.cancelled)
        await s.stop()
    }

    @Test func aCloseWaitsBeforeTheNextConnect() async {
        let sleeper = Sleeper()
        let first = FakeConnection()
        let connector = FakeConnector([.open(first), .hang])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        first.close()
        let seen = await states.wait { $0.count >= 4 }
        await waitUntil { connector.connects == 2 }
        #expect(sleeper.log.contains(.milliseconds(500)))
        #expect(Array(seen.suffix(3)) == [.open, .closed, .connecting])
        #expect(connector.connects == 2)
        await s.stop()
    }

    @Test func aFailedConnectWaitsLongerEachTimeAndAnOpenSetsTheWaitBack() async {
        let sleeper = Sleeper()
        let conn = FakeConnection()
        let connector = FakeConnector([.fail, .fail, .fail, .open(conn), .hang])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        conn.close()
        await states.wait { $0.filter { $0 == .connecting }.count >= 5 }
        #expect(sleeper.log.filter { $0 != ReconnectPolicy.connectTimeout } == [.milliseconds(500), .seconds(1), .seconds(2), .milliseconds(500)])
        await s.stop()
    }

    @Test func aPingWithNoFrameIn4sReconnects() async {
        let sleeper = Sleeper(hang: [ReconnectPolicy.connectTimeout])  // the 4 s wait returns at once: no frame came
        let silent = FakeConnection()
        let connector = FakeConnector([.open(silent), .hang])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        let alive = await s.checkAlive()
        #expect(!alive)
        #expect(silent.sent == ["ping"]);  #expect(sleeper.log.contains(.seconds(4)))
        await states.wait { $0.count >= 4 }
        await waitUntil { connector.connects == 2 }
        #expect(connector.connects == 2);  #expect(silent.cancelled)
        #expect(Array(states.all.suffix(2)) == [.closed, .connecting])
        await s.stop()
    }

    @Test func aPongKeepsTheConnection() async {
        let sleeper = Sleeper()                                          // the 4 s wait hangs: the pong wins
        let conn = FakeConnection(answersPing: true)
        let connector = FakeConnector([.open(conn)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        let events = Collector(s.events)
        await s.start()
        await states.wait { $0.contains(.open) }
        #expect(await s.checkAlive())
        try? await Task.sleep(for: .milliseconds(50))
        #expect(connector.connects == 1);  #expect(conn.sent == ["ping"]);  #expect(!conn.cancelled)
        #expect(events.all.isEmpty)                                      // the pong is not passed on
        await s.stop()
    }

    /// Review C6: the phone wakes; one old frame waits in the buffer; the socket is dead and never answers the ping.
    /// Only the pong ends the wait (as in the web client): the old frame does not, and the 4 s wait ends it.
    @Test func anOldFrameIsNotAPong() async {
        let conn = FakeConnection(answersPing: false)
        let aliveWait = Mutex<[CheckedContinuation<Void, Never>]>([])
        let sleep: @Sendable (Duration) async -> Void = { d in
            if d == ReconnectPolicy.aliveTimeout { await withCheckedContinuation { c in aliveWait.withLock { $0.append(c) } } }
            else if d == ReconnectPolicy.connectTimeout { try? await Task.sleep(for: .seconds(3600)) }
        }
        let socket = EventsSocket(request: socketRequest, connector: FakeConnector([.open(conn), .hang]), sleep: sleep)
        let states = Collector(socket.states)
        await socket.start()
        await states.wait { $0.contains(.open) }
        async let alive = socket.checkAlive()
        await waitUntil { conn.sent == ["ping"] }
        await conn.push(#"{"type":"endless:delta","kind":"text","text":"old"}"#)   // a frame from before the sleep
        try? await Task.sleep(for: .milliseconds(50))
        aliveWait.withLock { w in w.forEach { $0.resume() }; w = [] }                 // the 4 s are over
        let result = await alive
        #expect(result == false, "checkAlive said alive with no pong")
        await socket.stop()
    }

    @Test func checkAliveOnASocketThatIsNotOpenReconnectsAtOnce() async {
        let sleeper = Sleeper(hang: [ReconnectPolicy.connectTimeout, .milliseconds(500)])
        let connector = FakeConnector([.fail, .hang])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.count >= 2 }                              // connecting, closed; the 500 ms wait hangs
        #expect(await s.checkAlive() == false)
        await states.wait { $0.count >= 3 }
        await waitUntil { connector.connects == 2 }
        #expect(connector.connects == 2)
        #expect(Array(states.all.prefix(3)) == [.connecting, .closed, .connecting])
        await s.stop()
    }

    @Test func framesBecomeEventsInOrder() async {
        let conn = FakeConnection()
        let s = EventsSocket(request: socketRequest, connector: FakeConnector([.open(conn)]), sleep: Sleeper().function)
        let events = Collector(s.events)
        await s.start()
        await conn.push(#"{"type":"endless:turn","status":"running"}"#)
        await conn.push(#"{"type":"endless:delta","kind":"text","text":"Hel"}"#)
        await conn.push(#"{"type":"endless:message","message":{"i":7,"kind":"unii","text":"Hello","size":5,"project":null,"ref":null,"media":[],"createdAt":5}}"#)
        let got = await events.wait { $0.count >= 3 }
        #expect(got.count == 3)
        guard got.count == 3 else { return }
        #expect(got[0] == .turn(TurnState(status: .running, error: nil)))
        #expect(got[1] == .delta(.text, "Hel"))
        if case .message(let r) = got[2] { #expect(r.i == 7) } else { Issue.record("not a message") }
        await s.stop()
    }

    @Test func reconnectReportsClosedAndConnectsAtOnce() async {
        let sleeper = Sleeper()
        let first = FakeConnection(), second = FakeConnection()
        let connector = FakeConnector([.open(first), .open(second)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: sleeper.function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        await s.reconnect()
        await states.wait { $0.count >= 5 }
        #expect(states.all == [.connecting, .open, .closed, .connecting, .open])
        #expect(first.cancelled);  #expect(!sleeper.log.contains(.milliseconds(500)))
        // The old connection's late end starts no third connect.
        try? await Task.sleep(for: .milliseconds(50))
        #expect(connector.connects == 2)
        await s.stop()
    }

    /// Review C3: the frames and the link changes come in one stream, in the order in which they happened.
    @Test func signalsKeepTheOrderOfFramesAndLinkChanges() async {
        let first = FakeConnection(), second = FakeConnection()
        let connector = FakeConnector([.open(first), .open(second)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: Sleeper(hang: [ReconnectPolicy.connectTimeout]).function)
        let signals = Collector(s.signals)
        await s.start()
        await signals.wait { $0.contains(.link(.open)) }
        await first.push(#"{"type":"endless:delta","kind":"text","text":"old"}"#)
        await signals.wait { $0.count >= 3 }
        first.close()
        await signals.wait { $0.filter { $0 == .link(.open) }.count >= 2 }
        await second.push(#"{"type":"endless:delta","kind":"text","text":"new"}"#)
        let got = await signals.wait { $0.count >= 7 }
        #expect(got == [.link(.connecting), .link(.open), .event(.delta(.text, "old")), .link(.closed), .link(.connecting), .link(.open),
                        .event(.delta(.text, "new"))])
        await s.stop()
    }

    @Test func stopEndsTheSocketAndNothingConnectsAgain() async {
        let conn = FakeConnection()
        let connector = FakeConnector([.open(conn)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: Sleeper(hang: [ReconnectPolicy.connectTimeout]).function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        await s.stop()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(conn.cancelled);  #expect(connector.connects == 1)
    }

    @Test func theUpgradeHasTheCookie() async {
        let conn = FakeConnection()
        let connector = FakeConnector([.open(conn)])
        let s = EventsSocket(request: socketRequest, connector: connector, sleep: Sleeper().function)
        let states = Collector(s.states)
        await s.start()
        await states.wait { $0.contains(.open) }
        let r = connector.requests[0]
        #expect(r.url?.absoluteString == "ws://mini.tail1a2b.ts.net:3456/api/events")
        #expect(r.value(forHTTPHeaderField: "Cookie") == "dispatch_access=v2.device-01.sig")
        #expect(r.value(forHTTPHeaderField: "User-Agent") == "Dispatch-iOS/1.0 (iPhone)")
        #expect(r.value(forHTTPHeaderField: "Origin") == nil)
        await s.stop()
    }

    @Test func theFixtureSocketPlaysItsFramesAndAnswersPing() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("fixture-socket-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data((#"{"type":"endless:turn","status":"running"}"# + "\n" + #"{"_afterMs":10,"type":"endless:delta","kind":"text","text":"Hi"}"# + "\n").utf8)
            .write(to: dir.appendingPathComponent("events.jsonl"))
        let conn = try await FixtureSocket(directory: dir).connect(try await socketRequest())
        #expect(ServerEvent.decode(try await conn.receive()) == .turn(TurnState(status: .running, error: nil)))
        #expect(ServerEvent.decode(try await conn.receive()) == .delta(.text, "Hi"))
        try await conn.send(text: "ping")
        #expect(ServerEvent.decode(try await conn.receive()) == .pong)
        conn.cancel()
    }
}
