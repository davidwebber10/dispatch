import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// A transport that answers from a list (in order) or by path, and keeps each request.
final class RecordingTransport: HTTPTransport {
    enum Answer: Sendable {
        case json(Int, String, headers: [String: String] = [:])
        case fail(URLError.Code)
        /// Never answers (until the task is cancelled).
        case hang
    }
    private let state: Mutex<(queue: [Answer], byPath: [String: Answer], requests: [URLRequest], proves: [URLRequest])>
    /// The answer of each request that no path and no queue answers (a hostile machine that answers everything).
    private let fallback: Answer?
    /// The Mac: `POST /api/access/prove` gets a correct proof from this credential (recorded in `proves`, not in
    /// `requests`). The default is the Mac of `testCookie`; nil: a machine that is not the Mac (the prove is recorded
    /// and answered like any request).
    private let mac: CredentialStore?
    private let proveDelay: Duration?

    init(_ answers: [Answer] = [], byPath: [String: Answer] = [:], fallback: Answer? = nil, mac: CredentialStore? = MemoryCredentialStore(testCookie), proveDelay: Duration? = nil) {
        state = Mutex((answers, byPath, [], []))
        self.fallback = fallback
        self.mac = mac
        self.proveDelay = proveDelay
    }

    var requests: [URLRequest] { state.withLock { $0.requests } }
    var proves: [URLRequest] { state.withLock { $0.proves } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if let mac, request.url?.path == AddressProof.path {
            state.withLock { $0.proves.append(request) }
            if let proveDelay { try await Task.sleep(for: proveDelay) }
            struct Body: Decodable { var deviceId: String; var nonce: String }
            let body = try JSONDecoder().decode(Body.self, from: request.httpBody ?? Data())
            let proof = (try? mac.read()).flatMap { $0 }.flatMap { AddressProof.proofHex(cookieValue: $0, nonce: body.nonce) } ?? ""
            let r = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
            return (Data(#"{"proof":"\#(proof)"}"#.utf8), r)
        }
        let answer: Answer? = state.withLock { s in
            s.requests.append(request)
            if let a = s.byPath[request.url?.path ?? ""] { return a }
            return s.queue.isEmpty ? fallback : s.queue.removeFirst()
        }
        switch answer {
        case .json(let status, let body, let headers)?:
            let r = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"].merging(headers) { $1 })!
            return (Data(body.utf8), r)
        case .fail(let code)?: throw URLError(code)
        case .hang?: try await Task.sleep(for: .seconds(3600)); throw CancellationError()
        case nil: throw URLError(.cannotConnectToHost)
        }
    }
}

let A = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!
/// The cookie of the tests: a value that the Mac of `RecordingTransport` proves (`v2.<deviceId>.<MAC>`).
let testCookie = "v2.device-01.sig"

/// A client whose whoami answers dev-1 and whose other routes answer from the recorded fixtures, except `answers`.
func client(_ store: CredentialStore, answers: [String: String] = [:]) -> DaemonClient {
    var byPath: [String: RecordingTransport.Answer] = ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"dev-1"}"#)]
    for (path, file) in ["/api/host-context": "host-context.json", "/api/state/update": "update.json", "/api/state/tailscale": "tailscale.json"] {
        byPath[path] = .json(200, String(decoding: (try? Fixture.data(file)) ?? Data(), as: UTF8.self))
    }
    for (path, body) in answers { byPath[path] = .json(200, body) }
    return DaemonClient(address: A, credentials: store, transport: RecordingTransport(byPath: byPath), appVersion: "1.0")
}

@Suite struct ClientTests {
    @Test func eachRequestHasTheCookieAndTheUserAgentAndNoOrigin() async throws {
        let t = RecordingTransport([.json(200, #"{"kind":"owner","deviceId":"dev-1"}"#)])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        let _: WhoAmI = try await c.get("/api/whoami")
        #expect(t.requests[0].value(forHTTPHeaderField: "Cookie") == "dispatch_access=v2.device-01.sig")
        #expect(t.requests[0].value(forHTTPHeaderField: "User-Agent") == "Dispatch-iOS/1.0 (iPhone)")
        #expect(t.requests[0].value(forHTTPHeaderField: "Origin") == nil)
    }

    @Test func theRequestHasTheAddressThePathAndTheQuery() async throws {
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(), transport: RecordingTransport(), appVersion: "1.0")
        let r = try await c.request("GET", "/api/endless/messages", query: ["limit": "60", "before": "12"])
        #expect(r.url?.absoluteString == "http://mini.tail1a2b.ts.net:3456/api/endless/messages?before=12&limit=60")
        #expect(r.httpMethod == "GET")
        #expect(r.value(forHTTPHeaderField: "Cookie") == nil)          // no credential, no cookie
    }

    @Test func loginKeepsTheCookieAndNamesTheErrors() async throws {
        let store = MemoryCredentialStore()
        let ok = RecordingTransport([.json(200, #"{"ok":true}"#, headers: ["Set-Cookie": "dispatch_access=v2.dev-9.abc; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax"])])
        try await DaemonClient(address: A, credentials: store, transport: ok, appVersion: "1.0").login(code: "ABCD2345")
        #expect(store.read() == "v2.dev-9.abc")
        #expect(String(decoding: ok.requests[0].httpBody ?? Data(), as: UTF8.self) == #"{"code":"ABCD2345"}"#)
        #expect(ok.requests[0].httpMethod == "POST" && ok.requests[0].url?.path == "/api/access/login")
        let bad = RecordingTransport([.json(401, #"{"error":"bad_code"}"#)])
        await #expect(throws: DaemonError.http(status: 401, error: "bad_code")) { try await DaemonClient(address: A, credentials: store, transport: bad, appVersion: "1.0").login(code: "ZZZZ2222") }
    }

    @Test func aLoginWithNoCookieIsABadAnswerAndTooManyTriesIsNamed() async {
        let store = MemoryCredentialStore()
        let none = RecordingTransport([.json(200, #"{"ok":true}"#)])
        await #expect(throws: DaemonError.badAnswer("the sign-in gave no dispatch_access cookie")) { try await DaemonClient(address: A, credentials: store, transport: none, appVersion: "1.0").login(code: "ABCD2345") }
        #expect(store.read() == nil)
        let many = RecordingTransport([.json(429, #"{"error":"too_many_tries"}"#)])
        await #expect(throws: DaemonError.http(status: 429, error: "too_many_tries")) { try await DaemonClient(address: A, credentials: store, transport: many, appVersion: "1.0").login(code: "ABCD2345") }
    }

    @Test func anErrorWithNoJSONBodyNamesTheStatus() async {
        let t = RecordingTransport([.json(502, "Bad Gateway")])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        await #expect(throws: DaemonError.http(status: 502, error: "502")) { _ = try await c.call("GET", "/api/whoami") }
    }

    /// Review E10: the `code` of an error body is kept (the voice start's `key_refused`).
    @Test func anErrorKeepsTheCodeOfItsBody() async {
        let t = RecordingTransport([.json(502, #"{"error":"The voice key was refused by the provider.","code":"key_refused","provider":"realtime"}"#)])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        await #expect(throws: DaemonError.http(status: 502, error: "The voice key was refused by the provider.", code: "key_refused")) {
            _ = try await c.call("POST", "/api/voice/session")
        }
    }

    @Test func aBodyThatDoesNotDecodeIsABadAnswerAndNoRouteIsUnreachable() async {
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: RecordingTransport([.json(200, "[]"), .fail(.cannotConnectToHost)]), appVersion: "1.0")
        await #expect { let _: WhoAmI = try await c.get("/api/whoami") } throws: { e in if case DaemonError.badAnswer = e { return true } else { return false } }
        await #expect(throws: DaemonError.unreachable(.cannotConnectToHost)) { let _: WhoAmI = try await c.get("/api/whoami") }
    }

    @Test func sendEncodesTheBodyAsJSON() async throws {
        struct Body: Encodable, Sendable { var text: String }
        struct Ok: Decodable, Sendable { var ok: Bool }
        let t = RecordingTransport([.json(202, #"{"ok":true}"#)])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        let ok: Ok = try await c.send("POST", "/api/endless/send", body: Body(text: "hi"))
        #expect(ok.ok)
        #expect(t.requests[0].value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(String(decoding: t.requests[0].httpBody ?? Data(), as: UTF8.self) == #"{"text":"hi"}"#)
    }

    @Test func whoamiWithNoDeviceIdMeansPairAgain() async {
        let store = MemoryCredentialStore("v2.device-01.sig")
        let c = client(store, answers: ["/api/whoami": #"{"kind":"owner"}"#])            // the other three routes answer from the fixtures
        #expect(await c.check() == .mustPair);  #expect(store.read() == nil)
    }

    @Test func noCredentialOrA401MeansPairAgain() async {
        #expect(await client(MemoryCredentialStore()).check() == .mustPair)
        let store = MemoryCredentialStore("v2.device-01.sig")
        let t = RecordingTransport(byPath: ["/api/whoami": .json(401, #"{"error":"auth_required"}"#)])
        #expect(await DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0").check() == .mustPair)
        #expect(store.read() == nil)
    }

    /// Review F3: an answer from the fallback address never clears the credential. A 401 or another device id:
    /// not this owner's Mac.
    @Test func theFallbackCheckNeverClearsTheCredential() async {
        let fallback = DaemonAddress("https://mac.example.com")!
        func check(_ answer: RecordingTransport.Answer, known: String = "dev-1") async -> (FallbackCheck, String?) {
            let store = MemoryCredentialStore("v2.device-01.sig")
            let c = DaemonClient(address: fallback, credentials: store, transport: RecordingTransport(byPath: ["/api/whoami": answer]), appVersion: "1.0")
            let r = await c.checkFallback(knownDeviceId: known)
            return (r, store.read())
        }
        let same = await check(.json(200, #"{"kind":"owner","deviceId":"dev-1"}"#))
        guard case .sameMac = same.0 else { Issue.record("\(same.0)"); return }
        #expect(same.1 == "v2.device-01.sig")
        for a in [RecordingTransport.Answer.json(401, #"{"error":"auth_required"}"#), .json(200, #"{"kind":"owner","deviceId":"dev-9"}"#),
                  .json(200, #"{"kind":"owner"}"#), .json(200, #"{"kind":"guest"}"#)] {
            let (r, kept) = await check(a)
            #expect(r == .notMyMac)
            #expect(kept == "v2.device-01.sig")
        }
        let (r, kept) = await check(.fail(.timedOut))
        #expect(r == .unreachable(.timedOut));  #expect(kept == "v2.device-01.sig")
    }

    @Test func aDaemonOf4_21IsPairedWithItsMissingCapabilitiesNamed() async {
        let c = client(MemoryCredentialStore("v2.device-01.sig"), answers: ["/api/host-context": #"{"capabilities":["inbox-v1"]}"#])
        guard case .paired(let f) = await c.check() else { Issue.record("not paired"); return }
        #expect(f.missing == [.apns, .notify, .chatClientId]);  #expect(f.deviceId == "dev-1")
    }

    @Test func aDaemonOf4_22HasEachCapabilityAndTheMacName() async {
        guard case .paired(let f) = await client(MemoryCredentialStore("v2.device-01.sig")).check() else { Issue.record("not paired"); return }
        #expect(f.missing.isEmpty);  #expect(f.has(.apns));  #expect(f.macName == "mini")
        #expect(f.version == (try? Fixture.decode(UpdateState.self, "update.json").currentVersion))
    }

    @Test func noTailscaleNameGivesTheFirstLabelOfTheAddress() async {
        let c = client(MemoryCredentialStore("v2.device-01.sig"), answers: ["/api/state/tailscale": #"{"ip":null,"hostname":null,"online":false}"#])
        guard case .paired(let f) = await c.check() else { Issue.record("not paired"); return }
        #expect(f.macName == "mini")
        let broken = DaemonClient(address: DaemonAddress("http://studio.tail1a2b.ts.net:3456")!, credentials: MemoryCredentialStore("v2.device-01.sig"),
                                  transport: RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"d"}"#),
                                                                         "/api/host-context": .json(200, #"{"capabilities":[]}"#),
                                                                         "/api/state/update": .json(200, #"{"currentVersion":"4.22.0"}"#),
                                                                         "/api/state/tailscale": .json(500, #"{"error":"x"}"#)]), appVersion: "1.0")
        guard case .paired(let g) = await broken.check() else { Issue.record("not paired"); return }
        #expect(g.macName == "studio")
    }

    @Test func noNetworkIsUnreachableAndKeepsTheCredential() async {
        let store = MemoryCredentialStore("v2.device-01.sig")
        let t = RecordingTransport(byPath: ["/api/whoami": .fail(.timedOut), "/api/host-context": .fail(.timedOut), "/api/state/update": .fail(.timedOut), "/api/state/tailscale": .fail(.timedOut)])
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0")
        #expect(await c.check() == .unreachable(.timedOut));  #expect(store.read() != nil)
    }

    @Test func theCheckAsksTheFourRoutes() async {
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"d"}"#), "/api/host-context": .json(200, #"{"capabilities":[]}"#),
                                            "/api/state/update": .json(200, #"{"currentVersion":"4.22.0"}"#), "/api/state/tailscale": .json(200, #"{"hostname":"mini"}"#)])
        _ = await DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0").check()
        #expect(Set(t.requests.compactMap { $0.url?.path }) == ["/api/whoami", "/api/host-context", "/api/state/update", "/api/state/tailscale"])
        #expect(updateText == "Update Dispatch on the Mac to 4.22.0 or later")
    }

    /// Review C7: whoami is asked alone and first. A Mac whose tailscale route never answers still gives the
    /// pairing decision at once, and a failure of one of the three facts never changes it.
    @Test func whoamiDecidesAloneAndFirst() async throws {
        let store = MemoryCredentialStore("v2.device-01.sig")
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner"}"#), "/api/state/tailscale": .hang, "/api/host-context": .hang, "/api/state/update": .hang])
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0")
        let decided = Task { await c.check() }
        let timer = Task { try? await Task.sleep(for: .seconds(1)); decided.cancel() }
        #expect(await decided.value == .mustPair);  timer.cancel()
        #expect(store.read() == nil)
        #expect(t.requests.compactMap { $0.url?.path } == ["/api/whoami"])

        let paired = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"dev-1"}"#), "/api/state/tailscale": .hang])
        let p = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: paired, appVersion: "1.0")
        let who = Task { await p.checkWhoami() }
        let timer2 = Task { try? await Task.sleep(for: .seconds(1)); who.cancel() }
        guard case .paired(let id, _) = await who.value else { Issue.record("not paired"); return }
        timer2.cancel()
        #expect(id == "dev-1")
        #expect(paired.requests.compactMap { $0.url?.path } == ["/api/whoami"])
    }

    @Test func aFactThatFailsDoesNotChangeThePairing() async {
        let store = MemoryCredentialStore("v2.device-01.sig")
        let t = RecordingTransport(byPath: ["/api/whoami": .json(200, #"{"kind":"owner","deviceId":"dev-1"}"#), "/api/host-context": .json(401, #"{"error":"auth_required"}"#),
                                            "/api/state/update": .fail(.timedOut), "/api/state/tailscale": .json(500, "{}")])
        guard case .paired(let f) = await DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0").check() else { Issue.record("not paired"); return }
        #expect(f.deviceId == "dev-1");  #expect(f.capabilities.isEmpty);  #expect(store.read() != nil)
    }

    @Test func theFixtureTransportAnswersItsRoutesAnd404() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("fixture-transport-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data(#"{"kind":"owner","deviceId":"scene"}"#.utf8).write(to: dir.appendingPathComponent("whoami.json"))
        try Data(#"{"error":"bad_code"}"#.utf8).write(to: dir.appendingPathComponent("bad.json"))
        try Data(#"{"GET /api/whoami":"whoami.json","POST /api/access/login":{"status":401,"file":"bad.json"},"GET /api/endless/messages?limit=2":{"status":200,"body":{"messages":[],"hasMore":false,"hasMoreAfter":false}}}"#.utf8)
            .write(to: dir.appendingPathComponent("routes.json"))
        let store = MemoryCredentialStore("v2.device-01.sig")
        let c = DaemonClient(address: A, credentials: store, transport: FixtureTransport(directory: dir, mac: store), appVersion: "1.0")
        let who: WhoAmI = try await c.get("/api/whoami")
        #expect(who.deviceId == "scene")
        await #expect(throws: DaemonError.http(status: 401, error: "bad_code")) { try await c.login(code: "ZZZZ2222") }
        let page: MessagesPage = try await c.get("/api/endless/messages", query: ["limit": "2"])
        #expect(page.messages.isEmpty)
        await #expect(throws: DaemonError.http(status: 404, error: "not_found")) { _ = try await c.call("GET", "/api/nope") }
    }

    /// Review C18: a Keychain that cannot be read (locked) is not "no credential": nothing is sent, nothing is cleared.
    @Test func aLockedCredentialIsNotPairAgain() async throws {
        let store = LockedCredentialStore("v2.device-01.sig")
        let t = RecordingTransport(byPath: [:])
        let c = DaemonClient(address: A, credentials: store, transport: t, appVersion: "1.0")
        #expect(await c.checkWhoami() == .credentialLocked)
        #expect(await c.check() == .credentialLocked)
        #expect(t.requests.isEmpty)
        store.unlock()
        #expect(try store.read() == "v2.device-01.sig")
    }

    @Test func theMemoryStoreKeepsAndClears() throws {
        let s = MemoryCredentialStore()
        #expect(s.read() == nil);  try s.write("x");  #expect(s.read() == "x");  s.clear();  #expect(s.read() == nil)
    }
}

/// A credential store whose read throws (a locked Keychain) until `unlock()`.
final class LockedCredentialStore: CredentialStore {
    private let state: Mutex<(value: String?, locked: Bool)>
    init(_ value: String?) { state = Mutex((value, true)) }
    func unlock() { state.withLock { $0.locked = false } }
    func read() throws -> String? {
        try state.withLock { s in
            if s.locked { throw KeychainError(status: -25308) }            // errSecInteractionNotAllowed
            return s.value
        }
    }
    func write(_ value: String) throws { state.withLock { $0.value = value } }
    func clear() { state.withLock { $0.value = nil } }
}

/// A URL protocol that never answers, and counts the loads that URLSession stopped.
final class NeverAnswers: URLProtocol {
    static let started = Mutex(0), stopped = Mutex(0)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.started.withLock { $0 += 1 } }
    override func stopLoading() { Self.stopped.withLock { $0 += 1 } }
}

@Suite struct TransportCancelTests {
    /// Review F5: a cancelled send (the Reply's limit) reaches the URL session task: it cannot complete later.
    @Test func aCancelReachesTheURLSessionTask() async throws {
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [NeverAnswers.self]
        let t = URLSessionTransport(configuration: c)
        let send = Task { try await t.send(URLRequest(url: URL(string: "http://mini.tail1a2b.ts.net:3456/api/endless/send")!)) }
        #expect(await eventually { NeverAnswers.started.withLock { $0 } == 1 })
        send.cancel()
        let result = await send.result
        #expect(await eventually { NeverAnswers.stopped.withLock { $0 } == 1 })
        guard case .failure(let e) = result else { Issue.record("it answered"); return }
        #expect((e as? URLError)?.code == .cancelled)
    }
}
