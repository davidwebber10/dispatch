import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// A clock that a test moves, with the waits of the gate on it. A wait of a few seconds (the 3 s limit of one
/// proof) is a real wait: only the long waits (the 9 and 10 minutes) follow this clock.
final class ManualClock: Sendable {
    private struct Sleeper { let until: Duration; let go: CheckedContinuation<Void, Never> }
    private let state = Mutex<(now: Duration, sleepers: [UUID: Sleeper])>((.zero, [:]))

    var now: Duration { state.withLock { $0.now } }

    func sleep(_ d: Duration) async {
        if d < .seconds(30) { try? await Task.sleep(for: d); return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                let due: Bool = state.withLock { s in
                    if Task.isCancelled { return true }
                    s.sleepers[id] = Sleeper(until: s.now + d, go: c)
                    return false
                }
                if due { c.resume() }
            }
        } onCancel: {
            state.withLock { $0.sleepers.removeValue(forKey: id) }?.go.resume()
        }
    }

    /// Moves the time and wakes each wait that is due.
    func advance(_ d: Duration) {
        let due: [Sleeper] = state.withLock { s in
            s.now += d
            let ready = s.sleepers.filter { $0.value.until <= s.now }
            for k in ready.keys { s.sleepers.removeValue(forKey: k) }
            return Array(ready.values)
        }
        for s in due { s.go.resume() }
    }

    var options: ProofGate.Options {
        ProofGate.Options(now: { self.now }, sleep: { await self.sleep($0) })
    }
}

/// Security review 2, B6: an open thread page holds the proof; the gate renews it at minute 9 with no drop.
@Suite(.serialized) struct ProofRenewalTests {
    static let cookie = "v2.iphone-0001.SIGNATUREsignature_-0123"

    /// 25 minutes in steps of 30 s, with a short real pause in each step for the tasks of the gate.
    static func run(_ clock: ManualClock, minutes: Int = 25) async {
        for _ in 0..<(minutes * 2) {
            clock.advance(.seconds(30))
            try? await Task.sleep(for: .milliseconds(15))
        }
    }

    static func whoami(_ c: DaemonClient) async throws { let _: WhoAmI = try await c.get("/api/whoami") }

    @Test func aHeldProofIsRenewedWithNoDrop() async throws {
        let clock = ManualClock()
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: clock.options)
        let drops = Collector(await c.proofDrops())
        try await Self.whoami(c)
        let hold = await c.holdProof()
        await Self.run(clock)
        #expect(drops.all.isEmpty, "a held proof dropped \(drops.all.count) times")
        #expect(await c.proofIsGood)
        #expect(t.proves.count - 1 <= 3, "\(t.proves.count - 1) renewals in 25 minutes")
        #expect(t.proves.count - 1 >= 2)
        await c.releaseProof(hold)
    }

    @Test func aRenewalThatFailsDropsAtMinute10() async throws {
        let clock = ManualClock()
        let store = MemoryCredentialStore(Self.cookie)
        let mac = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: mac)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: clock.options)
        let drops = Collector(await c.proofDrops())
        try await Self.whoami(c)
        let hold = await c.holdProof()
        try mac.write("v2.iphone-0001.another-mac")                    // the machine at the address cannot prove any more
        for _ in 0..<19 { clock.advance(.seconds(30)); try? await Task.sleep(for: .milliseconds(15)) }   // 9:30
        #expect(drops.all.isEmpty)
        #expect(t.proves.count == 2, "no renewal at minute 9")
        clock.advance(.seconds(30)); try? await Task.sleep(for: .milliseconds(30))                     // 10:00
        await drops.wait { $0.count == 1 }
        #expect(drops.all.count == 1, "no drop at minute 10 after a failed renewal")
        await c.releaseProof(hold)
    }

    @Test func noHoldMakesNoRenewal() async throws {
        let clock = ManualClock()
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: clock.options)
        try await Self.whoami(c)
        await Self.run(clock)
        #expect(t.proves.count == 1, "a renewal with no page open")
    }

    @Test func httpsAndTheBuiltInRouteSendNoDropAndNoProof() async throws {
        for (text, route) in [("https://mac.example.com", RouteKind.direct), ("http://100.101.102.103:3456", .tailscale)] {
            let clock = ManualClock()
            let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: nil)
            let c = DaemonClient(address: DaemonAddress(text)!, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0",
                                 route: route, proofOptions: clock.options)
            let drops = Collector(await c.proofDrops())
            try await Self.whoami(c)
            let hold = await c.holdProof()
            await Self.run(clock)
            await c.forgetProof()                                   // a foreground or a path change
            _ = try? await c.call("GET", "/api/down")               // a transport error (no answer for this path)
            try await Task.sleep(for: .milliseconds(50))
            #expect(drops.all.isEmpty, "\(text): \(drops.all.count) drops")
            #expect(t.requests.allSatisfy { $0.url?.path != AddressProof.path }, "\(text): a proof")
            await c.releaseProof(hold)
        }
    }

    /// The daemon allows 10 proofs a minute from one address: a held page makes about one in 9 minutes.
    @Test func renewalsStayFarUnderTheLimiter() async throws {
        let clock = ManualClock()
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: clock.options)
        try await Self.whoami(c)
        let a = await c.holdProof(), b = await c.holdProof()       // two holders: still one renewal
        for _ in 0..<50 { clock.advance(.seconds(30)); try await Self.whoami(c); try? await Task.sleep(for: .milliseconds(15)) }
        #expect(t.proves.count <= 4, "\(t.proves.count) proofs in 25 minutes with requests each 30 s")
        await c.releaseProof(a); await c.releaseProof(b)
    }
}
