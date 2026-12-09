import Foundation
import Testing
@testable import DispatchKit

/// A stand-in node: the test sends the events, and it counts the calls.
actor StubNode: TailscaleNodeDriver {
    private(set) var starts = 0, stops = 0, signOuts = 0
    private var out: AsyncStream<TailscaleNodeEvent>.Continuation?
    private var failure: String?
    /// A start that waits until `release()` (a slow start).
    private var gate: CheckedContinuation<Void, Never>?
    private var holdStart = false

    func failNextStart(_ reason: String) { failure = reason }
    func holdNextStart() { holdStart = true }
    func release() { gate?.resume(); gate = nil }

    func start() async throws -> AsyncStream<TailscaleNodeEvent> {
        starts += 1
        if holdStart { holdStart = false; await withCheckedContinuation { gate = $0 } }
        if let failure { self.failure = nil; throw StubError(text: failure) }
        let (stream, c) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        out = c
        return stream
    }

    func stop() async { stops += 1; out?.finish(); out = nil }
    private var logoutTaken = true
    func failNextLogout() { logoutTaken = false }
    func signOut() async -> Bool { signOuts += 1; out?.finish(); out = nil; defer { logoutTaken = true }; return logoutTaken }
    func send(_ e: TailscaleNodeEvent) { out?.yield(e) }
    func end() { out?.finish(); out = nil }
}

struct StubError: Error, LocalizedError { let text: String; var errorDescription: String? { text } }

@MainActor
@Suite struct TailscaleControllerTests {
    let login = URL(string: "https://login.tailscale.com/a/one")!
    let login2 = URL(string: "https://login.tailscale.com/a/two")!

    func make() -> (TailscaleController, StubNode, UserDefaults) {
        let suite = "ts.test.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: suite)!
        let node = StubNode()
        return (TailscaleController(node: node, defaults: d), node, d)
    }

    /// Waits (at most 2 s) until the condition holds; the events go through a task.
    func until(_ ok: @MainActor () -> Bool) async {
        for _ in 0..<200 where !ok() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func offUntilTheOwnerTurnsItOn() async {
        let (c, node, _) = make()
        #expect(c.state == .notSignedIn)
        #expect(!c.wanted && !c.signedIn && !c.isConnected)
        await c.startIfWanted()
        #expect(await node.starts == 0)
    }

    @Test func eachStateOfASignIn() async {
        let (c, node, d) = make()
        await c.setWanted(true)
        #expect(c.state == .starting)
        #expect(d.bool(forKey: TailscaleController.wantedKey))
        await node.send(.needsLogin)
        await until { c.state == .waitingForSignIn(nil) }
        #expect(c.state == .waitingForSignIn(nil))
        await node.send(.loginURL(login))
        await until { c.state == .waitingForSignIn(login) }
        #expect(c.state == .waitingForSignIn(login))
        await node.send(.needsApproval)
        await until { c.state == .needsApproval }
        #expect(c.state == .needsApproval)
        #expect(!c.isConnected)
        await node.send(.running(tailnet: "example.ts.net", address: "100.64.0.9"))
        await until { c.isConnected }
        #expect(c.state == .connected(tailnet: "example.ts.net", address: "100.64.0.9"))
        #expect(c.signedIn)
        #expect(d.bool(forKey: TailscaleController.signedInKey))
    }

    @Test func aLoginURLThatArrivesLate() async {
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.needsLogin)
        await until { c.state == .waitingForSignIn(nil) }
        try? await Task.sleep(for: .milliseconds(50))
        #expect(c.state == .waitingForSignIn(nil))
        await node.send(.loginURL(login))
        await until { c.state == .waitingForSignIn(login) }
        #expect(c.state == .waitingForSignIn(login))
    }

    @Test func aSecondURLReplacesTheFirst() async {
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.loginURL(login))
        await until { c.state == .waitingForSignIn(login) }
        await node.send(.loginURL(login2))
        await until { c.state == .waitingForSignIn(login2) }
        #expect(c.state == .waitingForSignIn(login2))
        // A NeedsLogin after a URL keeps the URL (the bus sends the state again with no URL).
        await node.send(.needsLogin)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(c.state == .waitingForSignIn(login2))
    }

    /// Review F10d: the app opens only a sign-in page of Tailscale (https, login.tailscale.com, or the control
    /// server that the library uses). Any other address is not shown, and the state says why.
    @Test func onlyTailscaleSignInPagesAreOpened() async {
        #expect(TailscaleController.isTailscaleSignIn(URL(string: "https://login.tailscale.com/a/abc123")!))
        #expect(TailscaleController.isTailscaleSignIn(URL(string: "https://controlplane.tailscale.com/a/abc123")!))
        for bad in ["http://login.tailscale.com/a/x", "https://login.tailscale.com.evil.example/a/x", "https://evil.example/login.tailscale.com",
                    "https://login.tailscale.com:8443/a/x", "https://user@login.tailscale.com/a/x", "https://tailscale.com/a/x"] {
            #expect(!TailscaleController.isTailscaleSignIn(URL(string: bad)!), "\(bad)")
        }
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.loginURL(URL(string: "https://evil.example/a/x")!))
        await until { c.state == .badSignInAddress }
        #expect(c.state == .badSignInAddress)
        #expect(c.state.text == "The sign-in address was not Tailscale's.")
        await node.send(.loginURL(login))
        await until { c.state == .waitingForSignIn(login) }
        #expect(c.state == .waitingForSignIn(login))
    }

    @Test func signOutDuringTheSignIn() async {
        let (c, node, d) = make()
        await c.setWanted(true)
        await node.send(.loginURL(login))
        await until { c.state == .waitingForSignIn(login) }
        await c.signOut()
        #expect(c.state == .notSignedIn)
        #expect(!c.wanted && !c.signedIn)
        #expect(!d.bool(forKey: TailscaleController.wantedKey))
        #expect(await node.signOuts == 1)
        // A late event of the old run changes nothing.
        await node.send(.running(tailnet: "t", address: "100.64.0.1"))
        try? await Task.sleep(for: .milliseconds(50))
        #expect(c.state == .notSignedIn)
    }

    /// Review F10e: a logout that the control server did not take says what the owner must do.
    @Test func aSignOutThatTheControlServerDidNotTake() async {
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        await node.failNextLogout()
        await c.signOut()
        #expect(c.state == .notSignedIn)
        #expect(c.signOutNotice == "Remove dispatch-iphone in the Tailscale admin console.")
        await c.setWanted(true)
        #expect(c.signOutNotice == nil)
    }

    @Test func signOutAfterASignIn() async {
        let (c, node, d) = make()
        await c.setWanted(true)
        await node.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        await c.signOut()
        #expect(c.state == .notSignedIn && !c.signedIn && !c.isConnected)
        #expect(!d.bool(forKey: TailscaleController.signedInKey))
    }

    @Test func aStartThatThrows() async {
        let (c, node, _) = make()
        await node.failNextStart("The state folder cannot be made")
        await c.setWanted(true)
        #expect(c.state == .failed("The state folder cannot be made"))
        #expect(!c.isConnected)
        // The next start works.
        await c.start()
        #expect(c.state == .starting)
        #expect(await node.starts == 2)
    }

    @Test func aStartWhileOneRuns() async {
        let (c, node, _) = make()
        await node.holdNextStart()
        async let first: Void = c.setWanted(true)      // a slow start
        try? await Task.sleep(for: .milliseconds(30))
        await c.start()                                 // a second start while the first runs: no second node
        await node.release()
        await first
        #expect(c.state == .starting)
        await c.start()                                 // and none while the node runs
        #expect(await node.starts == 1)
    }

    @Test func theSwitchOffStopsTheNodeAndKeepsTheSignIn() async {
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        await c.setWanted(false)
        #expect(c.state == .stopped)
        #expect(c.signedIn && !c.isConnected)
        #expect(await node.stops == 1)
    }

    @Test func aNodeThatEndsByItselfFails() async {
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        await node.end()
        await until { !c.isConnected }
        #expect(c.state == .failed(TailscaleNodeState.nodeEndedText))
    }

    @Test func aFailureEvent() async {
        let (c, node, _) = make()
        await c.setWanted(true)
        await node.send(.failed("control: no answer"))
        await until { c.state == .failed("control: no answer") }
        #expect(c.state == .failed("control: no answer"))
    }

    @Test func eachStateHasText() {
        let all: [TailscaleNodeState] = [.notSignedIn, .starting, .waitingForSignIn(nil), .waitingForSignIn(login), .needsApproval,
                                     .connected(tailnet: "example.ts.net", address: "100.64.0.9"), .stopped, .failed("x")]
        for s in all { #expect(!s.text.isEmpty, "\(s)") }
        #expect(TailscaleNodeState.connected(tailnet: "example.ts.net", address: "100.64.0.9").text == "Connected to example.ts.net as 100.64.0.9")
        #expect(TailscaleNodeState.needsApproval.text.contains("admin"))
    }

    @Test func aStartAtLaunchWhenTheOwnerWantsIt() async {
        let (_, node, d) = make()
        d.set(true, forKey: TailscaleController.wantedKey)
        d.set(true, forKey: TailscaleController.signedInKey)
        let c = TailscaleController(node: node, defaults: d)
        #expect(c.state == .stopped && c.signedIn && c.wanted)
        await c.startIfWanted()
        #expect(await node.starts == 1)
    }
}

// MARK: - The watch of the bus (review F1)

/// A stand-in watch of the IPN bus: each `open()` gives a new watch that the test ends (as TailscaleKit's 60 s idle
/// limit does); `readState()` gives the node's state of now. A new watch sends nothing at first: only `readState()`
/// tells a change that came while no watch was open.
actor StubBusWatcher: TailscaleBusWatcher {
    private(set) var opens = 0, reads = 0
    private var current: AsyncStream<TailscaleNodeEvent>.Continuation?
    private var openWaiters: [(Int, CheckedContinuation<Void, Never>)] = []
    /// The node's state, as `readState()` gives it.
    var state: TailscaleNodeEvent?

    func open() async throws -> AsyncStream<TailscaleNodeEvent> {
        opens += 1
        let (s, c) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        current = c
        let ready = openWaiters.filter { $0.0 <= opens }
        openWaiters.removeAll { $0.0 <= opens }
        ready.forEach { $0.1.resume() }
        return s
    }
    func readState() async -> TailscaleNodeEvent? { reads += 1; return state }

    func send(_ e: TailscaleNodeEvent) { state = e; current?.yield(e) }
    /// The watch ends (an error, or the idle limit).
    func endWatch() { current?.finish(); current = nil }
    func set(_ e: TailscaleNodeEvent) { state = e }
    /// Returns when the watch was opened `n` times.
    func waitForOpen(_ n: Int) async {
        if opens >= n { return }
        await withCheckedContinuation { openWaiters.append((n, $0)) }
    }
}

/// A node whose events come from `keepWatching` over a stand-in watch (the rule that the app's route uses).
actor WatchedStubNode: TailscaleNodeDriver {
    let watcher: StubBusWatcher
    init(watcher: StubBusWatcher) { self.watcher = watcher }
    func start() async throws -> AsyncStream<TailscaleNodeEvent> {
        keepWatching(watcher, sleep: { _ in await Task.yield() })
    }
    func stop() async {}
    func signOut() async -> Bool { true }
}

@MainActor
@Suite struct TailscaleBusWatchTests {
    func make() -> (TailscaleController, StubBusWatcher) {
        let d = UserDefaults(suiteName: "ts.watch.\(UUID().uuidString)")!
        let w = StubBusWatcher()
        return (TailscaleController(node: WatchedStubNode(watcher: w), defaults: d), w)
    }

    func until(_ ok: @MainActor () -> Bool) async {
        for _ in 0..<200 where !ok() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func aWatchThatEndsThreeTimesIsNoFailure() async {
        let (c, w) = make()
        await c.setWanted(true)
        await w.waitForOpen(1)
        await w.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        for n in 2...4 {
            await w.endWatch()
            await w.waitForOpen(n)
        }
        try? await Task.sleep(for: .milliseconds(50))
        #expect(c.state == .connected(tailnet: "t", address: "100.64.0.1"))
        #expect(await w.opens == 4)
    }

    @Test func aChangeInTheGapIsSeenAfterTheRestart() async {
        let (c, w) = make()
        await c.setWanted(true)
        await w.waitForOpen(1)
        await w.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        await w.set(.needsLogin)                          // the key expired while no watch was open
        await w.endWatch()
        await w.waitForOpen(2)
        await until { c.state == .waitingForSignIn(nil) }
        #expect(c.state == .waitingForSignIn(nil))
        #expect(!c.signedIn)
        #expect(await w.reads >= 1)
    }

    @Test func aSignInThatWaitsSurvivesARestart() async {
        let (c, w) = make()
        let login = URL(string: "https://login.tailscale.com/a/one")!
        await c.setWanted(true)
        await w.waitForOpen(1)
        await w.send(.needsLogin)
        await w.send(.loginURL(login))
        await until { c.state == .waitingForSignIn(login) }
        await w.endWatch()
        await w.waitForOpen(2)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(c.state == .waitingForSignIn(login))      // the page stays open
        await w.send(.running(tailnet: "t", address: "100.64.0.1"))
        await until { c.isConnected }
        #expect(c.isConnected)
    }

    @Test func theDelaysOfTheRestarts() {
        var b = BusWatchBackoff()
        #expect([b.next(gotEvents: false), b.next(gotEvents: false), b.next(gotEvents: false), b.next(gotEvents: false), b.next(gotEvents: false)]
                == [.milliseconds(500), .seconds(1), .seconds(2), .seconds(4), .seconds(5)])
        #expect(b.next(gotEvents: false) == .seconds(5))
        #expect(b.next(gotEvents: true) == .milliseconds(500))
    }
}
