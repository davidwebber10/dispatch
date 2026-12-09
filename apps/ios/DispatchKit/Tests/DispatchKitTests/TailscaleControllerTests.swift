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
    func signOut() async { signOuts += 1; out?.finish(); out = nil }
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
