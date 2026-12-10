import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// A transport with a closure: status and body for each request (the reviewer's hostile machine or a limiter).
final class ScriptTransport: HTTPTransport {
    let seen = Mutex<[URLRequest]>([])
    let script: @Sendable (URLRequest) async throws -> (Int, String)
    init(_ script: @escaping @Sendable (URLRequest) async throws -> (Int, String)) { self.script = script }
    var requests: [URLRequest] { seen.withLock { $0 } }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        seen.withLock { $0.append(request) }
        let (status, body) = try await script(request)
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: [:])!)
    }
}

/// Security A1: on plain http over the direct route, no cookie leaves the phone before the address proved that it
/// is the Mac (`POST /api/access/prove`, an HMAC of a fresh nonce with a key from the cookie value).
@Suite struct AddressProofTests {
    static let cookie = "v2.iphone-0001.SIGNATUREsignature_-0123"
    static let forms = ["http://192.168.1.20:3456", "http://10.0.0.5:3456", "http://mac.local:3456", "http://100.101.102.103:3456",
                        "http://mac.tail1234.ts.net:3456", "http://127.0.0.1:3456"]

    /// A clock that a test moves.
    final class Clock: Sendable {
        private let t = Mutex<Duration>(.zero)
        var now: Duration { t.withLock { $0 } }
        func advance(_ d: Duration) { t.withLock { $0 += d } }
    }

    static func options(_ clock: Clock = Clock(), nonce: UInt8 = 7) -> ProofGate.Options {
        ProofGate.Options(random: { Array(repeating: nonce, count: 32) }, now: { clock.now })
    }

    static func hostile(_ answer: RecordingTransport.Answer = .json(401, #"{"error":"auth_required"}"#)) -> RecordingTransport {
        RecordingTransport(byPath: [:], fallback: answer, mac: nil)
    }

    // MARK: - The formula

    @Test func theDaemonsVectorVerifies() throws {
        // The daemon fixer's vector (scratchpad r422-sec-daemon/prove-vector.json, 2026-12-09).
        let cookie = "v2.iphone-vector-01.YgzFTxpAreVjrIqZ-yHLbHEwZwlCXqyTHErrG34eVM0"
        let nonce = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        let proof = "8e02da6afa759815eda7d1137d1aa900b989052d1dec3a6a3c582232292302df"
        #expect(AddressProof.deviceId(cookieValue: cookie) == "iphone-vector-01")
        #expect(AddressProof.proofHex(cookieValue: cookie, nonce: nonce) == proof)
        #expect(AddressProof.verify(proofHex: proof, cookieValue: cookie, nonce: nonce))
        #expect(!AddressProof.verify(proofHex: String(proof.dropLast()) + "e", cookieValue: cookie, nonce: nonce))
        #expect(!AddressProof.verify(proofHex: proof.uppercased(), cookieValue: cookie, nonce: nonce))
    }

    @Test func onlyAV2CookieWithADeviceIdCanBeProven() {
        #expect(AddressProof.deviceId(cookieValue: "v2.abcdefgh.x") == "abcdefgh")
        for bad in ["v", "v2.dev-1.sig", "v1.abcdefgh.x", "v2.abcdefgh", "v2.abcdefgh.", "v2.abc defgh.x", "v2.\(String(repeating: "a", count: 65)).x", "v2.abcdefgh.x.y"] {
            #expect(AddressProof.deviceId(cookieValue: bad) == nil, "\(bad)")
        }
    }

    // MARK: - A hostile machine at the address gets no cookie

    @Test func aHostileMachineAtEachPlainHTTPFormGetsNoCookie() async throws {
        for text in Self.forms {
            let address = try #require(DaemonAddress(text))
            let t = Self.hostile()
            let store = MemoryCredentialStore(Self.cookie)
            let c = DaemonClient(address: address, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
            _ = await c.check()
            let _: WhoAmI? = try? await c.get("/api/whoami")
            _ = try? await c.call("POST", "/api/endless/send", body: Data(#"{"text":"x"}"#.utf8))
            _ = try? await c.eventsRequest()
            _ = try? await c.call("GET", "/api/endless/media/a.png")
            _ = await c.checkFallback(knownDeviceId: "iphone-0001")
            #expect(!t.requests.isEmpty)
            for r in t.requests {
                #expect(r.value(forHTTPHeaderField: "Cookie") == nil, "\(text): \(r.httpMethod ?? "") \(r.url?.path ?? "")")
                #expect(r.url?.path == AddressProof.path, "\(text): only proofs leave the phone, got \(r.url?.path ?? "")")
            }
            #expect(store.read() == Self.cookie, "\(text): a 401 to everything cleared the credential")
        }
    }

    @Test func theSocketDoesNotConnectBeforeAProof() async throws {
        let t = Self.hostile()
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0", proofOptions: Self.options())
        let connector = FakeConnector([])
        let s = EventsSocket(request: { try await c.eventsRequest() }, connector: connector, sleep: Sleeper().function)
        await s.start()
        try await Task.sleep(for: .milliseconds(100))
        await s.stop()
        #expect(connector.connects == 0)
        #expect(t.requests.allSatisfy { $0.url?.path == AddressProof.path })
    }

    @Test func theProofHasNoCookieAndTheRightBody() async throws {
        let t = Self.hostile(.json(404, "{}"))
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0", proofOptions: Self.options())
        await #expect(throws: DaemonError.notProven(.oldDaemon)) { let _: WhoAmI = try await c.get("/api/whoami") }
        let r = try #require(t.requests.first)
        #expect(r.httpMethod == "POST")
        #expect(r.url?.absoluteString == "http://mini.tail1a2b.ts.net:3456/api/access/prove")
        #expect(r.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(r.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(r.timeoutInterval == 3)
        let body = try JSONSerialization.jsonObject(with: try #require(r.httpBody)) as? [String: String]
        #expect(body == ["deviceId": "iphone-0001", "nonce": String(repeating: "07", count: 32)])
    }

    // MARK: - The answers

    @Test func aGoodProofLetsTheCookieGo() async throws {
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
        let _: WhoAmI = try await c.get("/api/whoami")
        let _: WhoAmI = try await c.get("/api/whoami")
        #expect(t.proves.count == 1)
        #expect(t.requests.count == 2)
        #expect(t.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == "dispatch_access=\(Self.cookie)" })
        #expect(await c.proofIsGood)
        #expect(try await c.eventsRequest().value(forHTTPHeaderField: "Cookie") == "dispatch_access=\(Self.cookie)")
    }

    @Test func aProofThatDoesNotVerifyIsNotMyMac() async throws {
        let bad = #"{"proof":"\#(String(repeating: "ab", count: 32))"}"#
        for answer: RecordingTransport.Answer in [.json(200, bad), .json(200, "{}"), .json(200, #"{"proof":"zz"}"#), .json(401, "{}"), .json(500, "{}"),
                                                  .json(302, "", headers: ["Location": "http://evil.example/"])] {
            let store = MemoryCredentialStore(Self.cookie)
            let t = Self.hostile(answer)
            let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
            #expect(await c.checkWhoami() == .notProven(.notMyMac))
            #expect(store.read() == Self.cookie)
            #expect(t.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == nil })
        }
    }

    @Test func noAnswerIsUnreachableAndAnOldDaemonIsNamed() async throws {
        let store = MemoryCredentialStore(Self.cookie)
        let none = DaemonClient(address: A, credentials: store, transport: Self.hostile(.fail(.cannotConnectToHost)), appVersion: "1.0", proofOptions: Self.options())
        #expect(await none.checkWhoami() == .notProven(.unreachable(.cannotConnectToHost)))
        let old = DaemonClient(address: A, credentials: store, transport: Self.hostile(.json(404, #"{"error":"not_found"}"#)), appVersion: "1.0", proofOptions: Self.options())
        #expect(await old.check() == .notProven(.oldDaemon))
        #expect(store.read() == Self.cookie)
    }

    @Test func aProofThatHangsEndsAfter3Seconds() async throws {
        var o = Self.options()
        o.sleep = { _ in }                                  // the 3 s limit fires at once
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: Self.hostile(.hang), appVersion: "1.0", proofOptions: o)
        #expect(await c.checkWhoami() == .notProven(.unreachable(.timedOut)))
        #expect(AddressProof.timeout == .seconds(3))
    }

    @Test func anOldPairingFormCannotBeProvenAndIsKept() async throws {
        let store = MemoryCredentialStore("v2.dev-1.sig")
        let t = Self.hostile()
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
        #expect(await c.checkWhoami() == .notProven(.oldPairing))
        #expect(t.requests.isEmpty)
        #expect(store.read() == "v2.dev-1.sig")
    }

    /// The revoke path: after a good proof, a 401 of whoami still means "pair again".
    @Test func a401AfterAGoodProofStillMeansPairAgain() async throws {
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(401, "{}")], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
        #expect(await c.checkWhoami() == .mustPair)
        #expect(store.read() == nil)
    }

    // MARK: - One attempt at a time

    @Test func twoRequestsAtOnceMakeOneProof() async throws {
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store, proveDelay: .milliseconds(50))
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
        async let a: WhoAmI = c.get("/api/whoami")
        async let b: WhoAmI = c.get("/api/whoami")
        _ = try await (a, b)
        #expect(t.proves.count == 1)
        #expect(t.requests.count == 2)
    }

    // MARK: - The daemon's limiter (10 proofs a minute from one address)

    @Test func twentyFailingRequestsInOneSecondMakeOneProof() async throws {
        let clock = Clock()
        let t = Self.hostile(.json(200, #"{"proof":"\#(String(repeating: "ab", count: 32))"}"#))
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0", proofOptions: Self.options(clock))
        for _ in 0..<20 {
            _ = try? await c.call("GET", "/api/endless/media/a.png")
            clock.advance(.milliseconds(50))
        }
        #expect(t.requests.count == 1)
        #expect(t.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == nil })
        // After the wait, one new attempt.
        clock.advance(AddressProof.retryAfter)
        _ = try? await c.call("GET", "/api/endless/media/a.png")
        #expect(t.requests.count == 2)
        // The owner's "Try again" (or a foreground, a path change) tries at once.
        await c.forgetProof()
        _ = try? await c.call("GET", "/api/endless/media/a.png")
        #expect(t.requests.count == 3)
    }

    @Test func a429IsNotReachableNowAndTheNextAttemptWaits15Seconds() async throws {
        let clock = Clock()
        let store = MemoryCredentialStore(Self.cookie)
        let t = Self.hostile(.json(429, #"{"error":"too_many_tries"}"#))
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options(clock))
        #expect(await c.checkWhoami() == .notProven(.unreachable(AddressProof.tooManyTriesCode)))
        #expect(classify(AddressProof.tooManyTriesCode, address: A, route: .direct, vpnUp: true) == .other(""))   // "<Mac> does not answer"
        #expect(UnreachableReason(proof: .unreachable(AddressProof.tooManyTriesCode)) == nil)
        await c.forgetProof()                               // not even a drop event shortens the wait of a 429
        clock.advance(.seconds(14))
        #expect(await c.checkWhoami() == .notProven(.unreachable(AddressProof.tooManyTriesCode)))
        #expect(t.requests.count == 1)
        clock.advance(.seconds(1))
        _ = await c.checkWhoami()
        #expect(t.requests.count == 2)
        #expect(AddressProof.tooManyTriesWait == .seconds(15))
        #expect(store.read() == Self.cookie)
    }

    @Test func noOriginHeaderGoesWithAProof() async throws {
        let t = Self.hostile(.json(404, "{}"))
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0", proofOptions: Self.options())
        _ = await c.checkWhoami()
        #expect(t.requests.first?.value(forHTTPHeaderField: "Origin") == nil)
    }

    // MARK: - The drop events

    @Test func eachDropEventForcesANewProof() async throws {
        let store = MemoryCredentialStore(Self.cookie)
        let clock = Clock()
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#), "/api/down": .fail(.networkConnectionLost)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options(clock))
        let get: () async throws -> Void = { let _: WhoAmI = try await c.get("/api/whoami") }
        try await get(); #expect(t.proves.count == 1)
        try await get(); #expect(t.proves.count == 1)
        // A transport error.
        _ = try? await c.call("GET", "/api/down")
        #expect(await !c.proofIsGood)
        try await get(); #expect(t.proves.count == 2)
        // The app's events (a foreground, a path change): `forgetProof`.
        await c.forgetProof()
        try await get(); #expect(t.proves.count == 3)
        // 10 minutes.
        clock.advance(.seconds(599)); try await get(); #expect(t.proves.count == 3)
        clock.advance(.seconds(1)); try await get(); #expect(t.proves.count == 4)
        #expect(AddressProof.maxAge == .seconds(600))
    }

    /// Security review 2, B3 (the reviewer's K1): after the 10 minutes ONE new proof is enough; the new proof is good
    /// for 10 minutes again.
    @Test func afterTenMinutesOneNewProofIsEnough() async throws {
        let clock = Clock()
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options(clock))
        for _ in 0..<5 { let _: WhoAmI = try await c.get("/api/whoami") }
        #expect(t.proves.count == 1)
        clock.advance(.seconds(601))
        for _ in 0..<12 { let _: WhoAmI = try await c.get("/api/whoami") }
        #expect(t.proves.count - 1 == 1, "12 requests after minute 10 made \(t.proves.count - 1) proofs")
        clock.advance(.seconds(599))
        let _: WhoAmI = try await c.get("/api/whoami")
        #expect(t.proves.count == 2)
    }

    /// Security review 2, B3 (the reviewer's K1b): the daemon's limiter (10 proofs a minute from one address, then a
    /// 429) does not stop the app after minute 10.
    @Test func afterTenMinutesTheDaemonsLimiterDoesNotStopTheApp() async throws {
        let clock = Clock()
        let proofs = Mutex(0)
        let mac = ScriptTransport { r in
            if r.url?.path == AddressProof.path {
                struct Body: Decodable { var nonce: String }
                let b = try JSONDecoder().decode(Body.self, from: r.httpBody ?? Data())
                let n = proofs.withLock { $0 += 1; return $0 }
                if n > 10 { return (429, #"{"error":"too_many_tries"}"#) }
                return (200, #"{"proof":"\#(AddressProof.proofHex(cookieValue: AddressProofTests.cookie, nonce: b.nonce)!)"}"#)
            }
            return (200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)
        }
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: mac, appVersion: "1.0",
                             proofOptions: Self.options(clock))
        let _: WhoAmI = try await c.get("/api/whoami")
        proofs.withLock { $0 = 0 }                      // a new minute of the limiter
        clock.advance(.seconds(601))
        var refused = 0
        for _ in 0..<30 {                               // 30 requests in one minute (2 s apart)
            do { let _: WhoAmI = try await c.get("/api/whoami") } catch { refused += 1 }
            clock.advance(.seconds(2))
        }
        #expect(refused == 0)
    }

    @Test func aDropWhileAProofRunsProvesAgain() async throws {
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store, proveDelay: .milliseconds(100))
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
        async let a: WhoAmI = c.get("/api/whoami")
        try await Task.sleep(for: .milliseconds(30))
        await c.forgetProof()
        _ = try await a
        #expect(t.proves.count == 2)
    }

    /// Security review 2, B1: the end of a proof's 10 minutes is a drop event too (the thread page discards its
    /// document and its cookie); a newer proof restarts the 10 minutes.
    @Test func theEndOfTheTenMinutesIsAnnounced() async throws {
        let waits = Mutex<[CheckedContinuation<Void, Never>]>([])
        var o = Self.options()
        o.sleep = { d in
            if d == AddressProof.maxAge { await withCheckedContinuation { c in waits.withLock { $0.append(c) } } }
            else { try? await Task.sleep(for: d) }
        }
        let store = MemoryCredentialStore(Self.cookie)
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: store)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: o)
        let drops = Collector(await c.proofDrops())
        let resumeOne: () -> Bool = { waits.withLock { w in w.isEmpty ? false : { w.removeFirst().resume(); return true }() } }
        let _: WhoAmI = try await c.get("/api/whoami")
        await waitUntil { waits.withLock { $0.count } == 1 }
        #expect(waits.withLock { $0.count } == 1, "a good proof starts no wait of its 10 minutes")
        #expect(await c.proofIsGood)
        #expect(resumeOne())                                       // the 10 minutes end
        await drops.wait { $0.count == 1 }
        #expect(drops.all.count == 1)
        #expect(await !c.proofIsGood)
        // The wait of a proof that a drop already ended announces nothing.
        let _: WhoAmI = try await c.get("/api/whoami")
        await waitUntil { waits.withLock { $0.count } == 1 }
        await c.forgetProof()
        await drops.wait { $0.count == 2 }
        #expect(resumeOne())
        try await Task.sleep(for: .milliseconds(50))
        #expect(drops.all.count == 2)
    }

    @Test func theDropsAreAnnounced() async throws {
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(Self.cookie), transport: RecordingTransport(), appVersion: "1.0")
        let drops = Collector(await c.proofDrops())
        await c.forgetProof()
        await drops.wait { $0.count == 1 }
        #expect(drops.all.count == 1)
    }

    /// A connect that fails and a connection that ends are transport errors of the client: the socket says so (the
    /// app drops the proof); a connect that the gate refused is not one.
    @Test func theSocketReportsItsTransportErrors() async throws {
        let failures = Mutex(0)
        let conn = FakeConnection()
        let connector = FakeConnector([.fail, .open(conn)])
        let s = EventsSocket(request: { URLRequest(url: socketAddress.eventsURL) }, connector: connector, sleep: Sleeper().function,
                             transportFailed: { failures.withLock { $0 += 1 } })
        await s.start()
        await waitUntil { connector.connects == 2 }
        try await Task.sleep(for: .milliseconds(20))
        #expect(failures.withLock { $0 } == 1)
        conn.close()
        await waitUntil { failures.withLock { $0 } == 2 }
        #expect(failures.withLock { $0 } == 2)
        await s.stop()

        let refused = Mutex(0)
        let gated = EventsSocket(request: { throw DaemonError.notProven(.notMyMac) }, connector: FakeConnector([]), sleep: Sleeper().function,
                                 transportFailed: { refused.withLock { $0 += 1 } })
        await gated.start()
        try await Task.sleep(for: .milliseconds(50))
        await gated.stop()
        #expect(refused.withLock { $0 } == 0)
    }

    @Test func aPathWithOtherGatewaysOrInterfacesIsAnotherPath() {
        let home = PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["192.168.1.1:0"])
        #expect(home == PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["192.168.1.1:0"]))
        #expect(home != PathSignature(status: "satisfied", interfaces: ["en0:wifi"], gateways: ["10.0.0.1:0"]))
        #expect(home != PathSignature(status: "satisfied", interfaces: ["pdp_ip0:cellular"], gateways: ["192.168.1.1:0"]))
        #expect(home != PathSignature(status: "unsatisfied", interfaces: ["en0:wifi"], gateways: ["192.168.1.1:0"]))
    }

    // MARK: - Where no proof is needed

    @Test func httpsMakesNoProof() async throws {
        for (text, route) in [("https://mac.example.com", RouteKind.direct), ("https://mac.tail1234.ts.net", .direct),
                              ("https://mac.tail1234.ts.net", .tailscale)] {
            let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: nil)
            let c = DaemonClient(address: DaemonAddress(text)!, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0", route: route)
            let _: WhoAmI = try await c.get("/api/whoami")
            #expect(t.requests.count == 1, "\(text)")
            #expect(t.requests.allSatisfy { $0.url?.path != AddressProof.path })
            #expect(t.requests[0].value(forHTTPHeaderField: "Cookie") == "dispatch_access=\(Self.cookie)")
        }
    }

    /// Multi-server review A9: one tailnet holds other machines, so plain http proves on the built-in route too.
    @Test func plainHTTPOnTheBuiltInRouteProvesFirst() async throws {
        for text in ["http://mac.tail1234.ts.net:3456", "http://100.101.102.103:3456"] {
            let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: nil)
            let c = DaemonClient(address: DaemonAddress(text)!, credentials: MemoryCredentialStore(Self.cookie), transport: t, appVersion: "1.0", route: .tailscale)
            #expect(c.proofNeeded, "\(text)")
            await #expect(throws: DaemonError.self) { let _: WhoAmI = try await c.get("/api/whoami") }
            #expect(t.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == nil }, "\(text): the cookie went with no proof")
        }
    }

    /// Multi-server review A8: a client of a fallback address proves before the cookie goes, also on https.
    @Test func aFallbackClientProvesAlsoOnHTTPS() async throws {
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: nil)
        let c = DaemonClient(address: DaemonAddress("https://other.example.com")!, credentials: MemoryCredentialStore(Self.cookie), transport: t,
                             appVersion: "1.0", alwaysProve: true)
        #expect(c.proofNeeded)
        await #expect(throws: DaemonError.self) { let _: WhoAmI = try await c.get("/api/whoami") }
        #expect(t.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == nil })
        #expect(t.requests.first?.url?.path == AddressProof.path)
    }

    @Test func theClientThatSignedInCountsAsProven() async throws {
        let store = MemoryCredentialStore()
        let t = RecordingTransport([.json(200, #"{"ok":true}"#, headers: ["Set-Cookie": "dispatch_access=\(Self.cookie); Path=/"]),
                                    .json(200, #"{"kind":"owner","deviceId":"iphone-0001"}"#)], mac: nil)
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0", proofOptions: Self.options())
        try await c.login(code: "ABCD2345")
        #expect(t.requests[0].value(forHTTPHeaderField: "Cookie") == nil)
        let _: WhoAmI = try await c.get("/api/whoami")
        #expect(t.requests.count == 2)
        #expect(t.requests[1].value(forHTTPHeaderField: "Cookie") == "dispatch_access=\(Self.cookie)")
        // Until the first drop event.
        await c.forgetProof()
        await #expect(throws: DaemonError.notProven(.unreachable(.cannotConnectToHost))) { let _: WhoAmI = try await c.get("/api/whoami") }
    }

    // MARK: - The reviewer's probes, in the corrected sense

    /// P4: a LAN address gets no cookie with no proof.
    @Test func p4APrivateAddressGetsNoCookieWithNoProof() async throws {
        for text in ["http://192.168.1.20:3456", "http://mac-mini.local:3456", "http://10.0.0.5:3456", "http://mini:3456"] {
            let address = try #require(DaemonAddress(text))
            let hostile = RecordingTransport([.json(401, #"{"error":"auth_required"}"#)], mac: nil)
            let store = MemoryCredentialStore("v2.device-01.sig")
            let c = DaemonClient(address: address, credentials: store, transport: hostile, appVersion: "1.0")
            _ = await c.checkWhoami()
            #expect(hostile.requests.count == 1)
            #expect(hostile.requests[0].url?.path == AddressProof.path)
            #expect(hostile.requests[0].value(forHTTPHeaderField: "Cookie") == nil)
            #expect(store.read() == "v2.device-01.sig")
        }
    }

    /// P6: a plain-http tailnet fallback is accepted, but its check sends no cookie before a proof.
    @Test func p6APlainHTTPFallbackSendsNoCookieBeforeAProof() async throws {
        let fallback = try DaemonAddress.parseFallback("http://mini.tail1a2b.ts.net:3456").get()
        let store = MemoryCredentialStore("v2.device-01.sig")
        for answer in [RecordingTransport.Answer.json(401, "{}"), .json(200, #"{"kind":"owner","deviceId":"device-01"}"#), .json(200, #"{"proof":"00"}"#)] {
            let t = RecordingTransport(byPath: [:], fallback: answer, mac: nil)
            let c = DaemonClient(address: fallback, credentials: store, transport: t, appVersion: "1.0")
            #expect(await c.checkFallback(knownDeviceId: "device-01") == .notMyMac)
            #expect(t.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == nil })
            #expect(store.read() == "v2.device-01.sig")
        }
        let none = DaemonClient(address: fallback, credentials: store, transport: RecordingTransport(mac: nil), appVersion: "1.0")
        #expect(await none.checkFallback(knownDeviceId: "device-01") == .unreachable(.cannotConnectToHost))
        // A Mac that proves itself is the same Mac.
        let mac = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"device-01"}"#)], mac: store)
        let good = DaemonClient(address: fallback, credentials: store, transport: mac, appVersion: "1.0")
        if case .sameMac = await good.checkFallback(knownDeviceId: "device-01") {} else { Issue.record("the Mac was refused") }
        #expect(mac.requests.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == "dispatch_access=v2.device-01.sig" })
    }
}
