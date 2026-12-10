import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// `unii` rows with those numbers.
func appRows(_ r: ClosedRange<Int>) -> [ChatRow] {
    r.map { ChatRow(i: $0, kind: .unii, text: "old reply \($0)", size: 12, project: nil, ref: nil, media: [], createdAt: 1_796_794_787_329, isError: nil, projectName: nil, clientId: nil) }
}

/// A transport that throws one URL error for each request, or holds each request until `release()`.
final class StuckTransport: HTTPTransport {
    private let state = Mutex<(code: URLError.Code?, waiting: [CheckedContinuation<Void, Never>], held: Bool)>((nil, [], false))
    init(failing code: URLError.Code) { state.withLock { $0.code = code } }
    init(holding: Bool) { state.withLock { $0.held = holding } }
    func release() { let w = state.withLock { s in defer { s.waiting = []; s.held = false }; return s.waiting }; w.forEach { $0.resume() } }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if state.withLock({ $0.held }) { await withCheckedContinuation { c in state.withLock { $0.waiting.append(c) } } }
        throw URLError(state.withLock { $0.code } ?? .timedOut)
    }
}

/// A scene's transport that counts each path and can hold the requests of chosen paths (until `release()`),
/// never answer them (`never`), fail them, or answer them with another body.
final class GateTransport: HTTPTransport {
    private let inner: HTTPTransport
    private struct State {
        var counts: [String: Int] = [:]; var held: Set<String> = []; var never: Set<String> = []; var waiting: [CheckedContinuation<Void, Never>] = []
        var failing: [String: URLError.Code] = [:]; var bodies: [String: String] = [:]
    }
    private let state = Mutex(State())
    init(scene: String, never: Set<String> = []) {
        inner = FixtureTransport(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true))
        state.withLock { $0.never = never }
    }
    func count(_ path: String) -> Int { state.withLock { $0.counts[path] ?? 0 } }
    func hold(_ path: String) { state.withLock { _ = $0.held.insert(path) } }
    func never(_ path: String) { state.withLock { _ = $0.never.insert(path) } }
    func fail(_ path: String, _ code: URLError.Code) { state.withLock { $0.failing[path] = code } }
    /// The path answers again (after `fail`).
    func pass(_ path: String) { state.withLock { $0.failing[path] = nil } }
    func answer(_ path: String, _ body: String) { state.withLock { $0.bodies[path] = body } }
    func release() { let w = state.withLock { s in defer { s.waiting = []; s.held = [] }; return s.waiting }; w.forEach { $0.resume() } }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        let (held, never, code, body) = state.withLock { s in
            s.counts[path, default: 0] += 1
            return (s.held.contains(path), s.never.contains(path), s.failing[path], s.bodies[path])
        }
        if never { try await Task.sleep(for: .seconds(3600)); throw CancellationError() }
        if held { await withCheckedContinuation { c in state.withLock { $0.waiting.append(c) } } }
        if let code { throw URLError(code) }
        if let body { return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!) }
        return try await inner.send(request)
    }
}

/// A socket that opens and then never sends a frame: a ping gets no pong (a dead link after a sleep).
final class SilentConnector: SocketConnector {
    final class Silent: SocketConnection {
        func send(text: String) async throws {}
        func receive() async throws -> Data { try await Task.sleep(for: .seconds(3600)); throw CancellationError() }
        func cancel() {}
    }
    func connect(_ request: URLRequest) async throws -> SocketConnection { Silent() }
}

/// Waits (at most `limit`) until the condition is true.
@MainActor func waitFor(_ limit: Duration = .seconds(1), _ condition: () -> Bool) async {
    let end = ContinuousClock.now + limit
    while !condition() && ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(5)) }
}

/// A credential store whose read throws (a locked Keychain) while it is locked. It starts locked.
final class AppLockedCredentialStore: CredentialStore {
    private let state: Mutex<(value: String?, locked: Bool)>
    init(_ value: String?) { state = Mutex((value, true)) }
    func lock() { state.withLock { $0.locked = true } }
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

/// The media of a call with no WebRTC: it counts its closes.
@MainActor final class StandInVoiceMedia: VoiceMedia {
    var onConnection: ((Bool) -> Void)?
    private(set) var closed = 0
    func makeOffer() async throws -> String { "v=0 offer" }
    func setAnswer(_ sdp: String) async throws {}
    func setMuted(_ muted: Bool) {}
    func setVoiceSilenced(_ on: Bool) {}
    func close() { closed += 1 }
}

/// The audio session of a call: on or off. `onDeactivate` runs at the moment it goes off.
@MainActor final class StandInVoiceAudio: VoiceAudio {
    private(set) var active = false
    var onDeactivate: (() -> Void)?
    func microphoneAllowed() async -> Bool { true }
    func activate() throws { active = true }
    func deactivate() { active = false; onDeactivate?() }
}

@MainActor
final class AppModelTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("app-model-\(UUID().uuidString).sqlite")

    /// A model on a scene of the app bundle, with its own cache (seeded with `cached`).
    private func model(scene: String, cached: [ChatRow] = [], transport: HTTPTransport? = nil, connector: SocketConnector? = nil,
                       credentials: CredentialStore? = nil, voice: VoiceModel? = nil) throws -> AppModel {
        var env = try XCTUnwrap(AppEnvironment.scene(named: scene))
        env.cacheURL = cacheURL
        if let credentials { env.credentials = credentials }
        if let transport { env.transport = transport }
        if let connector { env.connector = connector }
        try ChatCache(url: cacheURL).upsert(cached)
        return voice.map { AppModel(environment: env, voice: $0) } ?? AppModel(environment: env)
    }

    private var cache: ChatCache { try! ChatCache(url: cacheURL) }

    /// Review Focus 4: the Mac revoked this iPhone while the app was in the background.
    func testARevokedPhoneGoesToPairingWithTheAddressKeptAndNoOldRows() async throws {
        let m = try model(scene: "revoked", cached: appRows(1...60))            // whoami answers {"kind":"owner"}
        await m.start()
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"));  XCTAssertTrue(m.chat.rows.isEmpty)
        XCTAssertTrue(cache.tail(limit: 60).isEmpty)
        XCTAssertNil(try m.environment.credentials.read())
        XCTAssertNil(m.facts)
    }

    func testAnUnreachableMacKeepsTheCachedRows() async throws {
        let m = try model(scene: "chat", cached: appRows(1...60), transport: StuckTransport(failing: .timedOut))
        await m.start()
        XCTAssertEqual(m.phase, .ready);  XCTAssertEqual(m.chat.rows.count, 60)
        XCTAssertEqual(m.lastUnreachable, .timedOut)
        XCTAssertNotNil(try m.environment.credentials.read())
    }

    func testStartDrawsTheCacheBeforeAnyAnswer() async throws {
        let held = StuckTransport(holding: true)
        let m = try model(scene: "chat", cached: appRows(1...80), transport: held)
        let started = Task { await m.start() }
        for _ in 0..<200 where m.chat.rows.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(m.chat.rows.map(\.i), Array(21...80))                     // no answer yet
        held.release()
        await started.value
    }

    func testAPairedSceneIsReadyWithItsFactsAndRows() async throws {
        let m = try model(scene: "chat")
        await m.start()
        XCTAssertEqual(m.phase, .ready)
        await waitFor { m.facts != nil }                                          // the facts come after whoami
        XCTAssertEqual(m.facts?.deviceId, "dev-scene")
        XCTAssertFalse(m.chat.rows.isEmpty)
        XCTAssertNotNil(m.client)
    }

    func testPairingKeepsTheCredentialInTheStoreAndTheAddressInTheDefaults() async throws {
        let m = try model(scene: "pairing")
        await m.start()
        XCTAssertEqual(m.phase, .pairing(address: nil))
        try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(try m.environment.credentials.read(), "v2.dev-scene.sig")
        XCTAssertEqual(m.environment.defaults.string(forKey: AppModel.addressKey), "http://mini.tail1a2b.ts.net:3456")
        // The credential is never in the defaults or the cache.
        for (_, value) in m.environment.defaults.dictionaryRepresentation() { XCTAssertFalse("\(value)".contains("v2.dev-scene.sig")) }
        XCTAssertFalse(try Data(contentsOf: cacheURL).range(of: Data("v2.dev-scene.sig".utf8)) != nil)
    }

    func testAWrongCodeThrowsAndStaysOnPairing() async throws {
        let m = try model(scene: "pairing")
        await m.start()
        do {
            try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ZZZZ2222")
            XCTFail("no error")
        } catch {
            XCTAssertEqual(AppModel.pairingMessage(for: error, address: DaemonAddress("mini.tail1a2b.ts.net:3456")!),
                           "That code is not correct, or it is too old. Make a new code on the Mac.")
        }
        XCTAssertEqual(m.phase, .pairing(address: nil))
        XCTAssertNil(try m.environment.credentials.read())
    }

    /// Review C8: a 4.21 daemon signs the phone in, but its whoami names no device. The pairing throws the update
    /// text, the phone removes the device that the sign-in made, and keeps no credential.
    func testA4_21DaemonSaysUpdateAndRemovesTheNewDevice() async throws {
        let gate = GateTransport(scene: "pairing-421")
        let m = try model(scene: "pairing-421", transport: gate)
        await m.start()
        XCTAssertEqual(m.phase, .pairing(address: nil))
        let address = DaemonAddress("mini.tail1a2b.ts.net:3456")!
        do {
            try await m.pair(address: address, code: "ABCD2345")
            XCTFail("no error")
        } catch {
            XCTAssertEqual(AppModel.pairingMessage(for: error, address: address), "Update Dispatch on the Mac to 4.22.0 or later")
        }
        XCTAssertEqual(m.phase, .pairing(address: nil))
        XCTAssertNil(try m.environment.credentials.read())
        XCTAssertEqual(gate.count("/api/access/devices/dev-old"), 1)
    }

    /// Review C10: plain HTTP to an address that is not private sends nothing until the owner confirms.
    func testAPublicPlainHTTPAddressSendsNothingBeforeTheConfirm() async throws {
        let gate = GateTransport(scene: "pairing")
        let m = try model(scene: "pairing", transport: gate)
        await m.start()
        let address = DaemonAddress("http://203.0.113.9:3456")!
        do {
            try await m.pair(address: address, code: "ABCD2345")
            XCTFail("no error")
        } catch {
            XCTAssertEqual(error as? AppModel.PairingProblem, .plainHTTPNotConfirmed)
        }
        XCTAssertEqual(gate.count("/api/access/login"), 0);  XCTAssertEqual(gate.count("/api/whoami"), 0)
        XCTAssertEqual(m.phase, .pairing(address: nil))
        try await m.pair(address: address, code: "ABCD2345", plainHTTPConfirmed: true)
        XCTAssertEqual(gate.count("/api/access/login"), 1)
        XCTAssertEqual(m.phase, .ready)
        XCTAssertEqual(AppModel.plainHTTPQuestion, "This address is not encrypted and is not on your tailnet or your Wi-Fi network. The code and your messages could be read on the way. Pair anyway?")
    }

    func testThePairingMessages() {
        let a = DaemonAddress("mini.tail1a2b.ts.net:3456")!
        XCTAssertEqual(AppModel.pairingMessage(for: DaemonError.http(status: 429, error: "too_many_tries"), address: a), "Too many tries. Wait one minute.")
        XCTAssertEqual(AppModel.pairingMessage(for: DaemonError.unreachable(.cannotConnectToHost), address: a), "Cannot reach mini.tail1a2b.ts.net.")
        XCTAssertEqual(AppModel.pairingMessage(for: PairingInput.Problem.badCode, address: a), "That code is not correct, or it is too old. Make a new code on the Mac.")
        XCTAssertEqual(AppModel.pairingMessage(for: DaemonError.redirected(status: 302), address: a), "The Mac's address sent the app to another address.")
        XCTAssertEqual(AppModel.pairingMessage(for: PairingInput.Problem.address(.hasPath), address: a), "Use the address only, with no path.")
        XCTAssertEqual(AppModel.plainHTTPWarning(DaemonAddress("http://203.0.113.9:3456")!), "This address uses plain HTTP on a public network. Other people can read the traffic.")
        XCTAssertNil(AppModel.plainHTTPWarning(a))
    }

    /// Review C3: a check runs in its own task, one at a time. Ten `.closed` in a row while one runs give no other.
    func testTenClosedLinksInARowGiveOneCheck() async throws {
        let gate = GateTransport(scene: "chat")
        let m = try model(scene: "chat", transport: gate)
        await m.start()
        let before = gate.count("/api/whoami")
        gate.hold("/api/whoami")
        for _ in 0..<10 { m.linkChanged(.closed) }
        for _ in 0..<200 where gate.count("/api/whoami") == before { try await Task.sleep(for: .milliseconds(5)) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(gate.count("/api/whoami"), before + 1)
        gate.release()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(gate.count("/api/whoami"), before + 1)
        XCTAssertEqual(m.phase, .ready)
    }

    /// Review C7: at start, whoami alone decides. A Mac whose tailscale route never answers still sends a revoked
    /// phone to the pairing screen at once, with an empty screen and an empty cache.
    func testARevokeAtStartWaitsForNoOtherAnswer() async throws {
        let gate = GateTransport(scene: "revoked", never: ["/api/state/tailscale"])
        let m = try model(scene: "revoked", cached: appRows(1...60), transport: gate)
        let started = Task { await m.start() }
        await waitFor { m.phase != .ready }
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertTrue(m.chat.rows.isEmpty);  XCTAssertTrue(cache.tail(limit: 60).isEmpty);  XCTAssertNil(try m.environment.credentials.read())
        started.cancel()
    }

    /// Review C7: at a return to the foreground, whoami is asked at once (with the socket ping, not after it).
    func testARevokeAtTheForegroundWaitsForNoOtherAnswer() async throws {
        let gate = GateTransport(scene: "chat")
        let m = try model(scene: "chat", transport: gate, connector: SilentConnector())     // the ping waits 4 s
        await m.start()
        XCTAssertFalse(m.chat.rows.isEmpty)
        gate.never("/api/state/tailscale");  gate.never("/api/host-context");  gate.never("/api/state/update")
        gate.answer("/api/whoami", #"{"kind":"owner"}"#)
        let active = Task { await m.sceneBecameActive() }
        await waitFor { m.phase != .ready }
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertTrue(m.chat.rows.isEmpty);  XCTAssertTrue(cache.tail(limit: 60).isEmpty)
        active.cancel()
    }

    /// Review C17: the cache belongs to one pairing (the device id of whoami). Another device id wipes it before
    /// the rows of the tail are drawn; the same one keeps it.
    func testAnotherDeviceIdWipesTheCacheBeforeTheTail() async throws {
        let m = try model(scene: "chat", cached: appRows(1...12))
        cache.set(AppModel.pairKey, "dev-old");  cache.set("draft", "old")
        await m.start()
        XCTAssertEqual(m.phase, .ready)
        XCTAssertNil(cache.value("draft"))
        XCTAssertEqual(cache.value(AppModel.pairKey), "dev-scene")
        XCTAssertFalse(m.chat.rows.contains { $0.text.hasPrefix("old reply") })
    }

    func testTheSameDeviceIdKeepsTheCache() async throws {
        let m = try model(scene: "chat", cached: appRows(1...12))
        cache.set(AppModel.pairKey, "dev-scene");  cache.set("draft", "mine")
        await m.start()
        XCTAssertEqual(cache.value("draft"), "mine")
    }

    /// Review C18: a locked Keychain at start keeps everything (no pairing screen, the cached rows) and reads again
    /// when the protected data becomes available.
    func testALockedKeychainKeepsEverythingAndReadsAgainAtTheUnlock() async throws {
        let locked = AppLockedCredentialStore("v2.dev-scene.sig")
        let m = try model(scene: "chat", cached: appRows(1...12), credentials: locked)
        await m.start()
        XCTAssertEqual(m.phase, .ready);  XCTAssertEqual(m.chat.rows.map(\.i), Array(1...12));  XCTAssertNil(m.client)
        locked.unlock()
        await m.protectedDataBecameAvailable()
        XCTAssertEqual(m.phase, .ready);  XCTAssertNotNil(m.client)
        await waitFor { m.facts != nil }
        XCTAssertEqual(try locked.read(), "v2.dev-scene.sig")
    }

    /// Review C18: a locked Keychain at a foreground check is not a revoke.
    func testALockedKeychainAtTheForegroundIsNotARevoke() async throws {
        let locked = AppLockedCredentialStore("v2.dev-scene.sig")
        locked.unlock()
        let m = try model(scene: "chat", credentials: locked)
        await m.start()
        let shown = m.chat.rows
        locked.lock()
        await m.sceneBecameActive()
        XCTAssertEqual(m.phase, .ready);  XCTAssertEqual(m.chat.rows, shown)
        locked.unlock()
        XCTAssertEqual(try locked.read(), "v2.dev-scene.sig")
    }

    /// Review C7: a whoami that cannot be reached keeps the rows on screen.
    func testAWhoamiThatCannotBeReachedKeepsTheRows() async throws {
        let gate = GateTransport(scene: "chat")
        let m = try model(scene: "chat", transport: gate)
        await m.start()
        let shown = m.chat.rows
        gate.fail("/api/whoami", .timedOut);  gate.never("/api/state/tailscale")
        await m.sceneBecameActive()
        XCTAssertEqual(m.phase, .ready);  XCTAssertEqual(m.chat.rows, shown);  XCTAssertEqual(m.lastUnreachable, .timedOut)
    }

    /// Review F6: "Disconnect this iPhone" when the Mac does not answer (and no whoami answered in this launch): the
    /// app asks with the kept device id, tells the owner, and forgets the pairing.
    func testADisconnectWithNoAnswerTellsTheOwner() async throws {
        let gate = GateTransport(scene: "chat")
        let m = try model(scene: "chat", cached: appRows(1...3), transport: gate)
        cache.set(AppModel.pairKey, "dev-scene")
        gate.fail("/api/whoami", .timedOut)
        gate.fail("/api/access/devices/dev-scene", .timedOut)
        await m.start()
        XCTAssertNil(m.deviceId)
        await m.disconnectThisIPhone()
        XCTAssertEqual(gate.count("/api/access/devices/dev-scene"), 1)
        XCTAssertEqual(m.disconnectNotice, "The Mac did not answer. Remove this iPhone on the Mac: Dispatch › Settings › Devices & access.")
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertNil(try m.environment.credentials.read())
    }

    /// The pairing screen names the web client's real place for a code (packages/web/src/components/settings:
    /// the section "Devices & access", its button "Make a code"). Found by the end-to-end run (Task 36).
    func testThePairingTextsNameTheRealMenuPath() {
        XCTAssertEqual(AppModel.pairingCodePath, ["Settings", "Devices & access", "Make a code"])
        XCTAssertTrue(AppModel.disconnectNoAnswerText.hasSuffix("Settings › Devices & access."))
    }

    func testDisconnectWipesTheCacheAndKeepsTheAddress() async throws {
        let m = try model(scene: "chat")
        await m.start()
        XCTAssertFalse(cache.tail(limit: 60).isEmpty)
        await m.disconnect()
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertTrue(m.chat.rows.isEmpty);  XCTAssertTrue(cache.tail(limit: 60).isEmpty)
        XCTAssertNil(try m.environment.credentials.read());  XCTAssertNil(m.client)
    }

    // MARK: - Review E2: a disconnect or a revoke ends the call first

    /// A model on the scene `voice` with a call that runs, on stand-in media and audio.
    private func modelInACall(transport: HTTPTransport? = nil, connector: SocketConnector? = nil) async throws
        -> (AppModel, StandInVoiceMedia, StandInVoiceAudio) {
        let media = StandInVoiceMedia(), audio = StandInVoiceAudio()
        let m = try model(scene: "voice", transport: transport, connector: connector, voice: VoiceModel(media: media, audio: audio))
        await m.start()
        m.voice.api.set(m.client)
        await m.voice.session.start(project: nil)
        XCTAssertTrue(m.voice.session.isLive);  XCTAssertTrue(audio.active)
        return (m, media, audio)
    }

    func testDisconnectThisIPhoneEndsTheCallFirst() async throws {
        let (m, media, audio) = try await modelInACall()
        var credentialAtTheEnd: String??
        audio.onDeactivate = { credentialAtTheEnd = try? m.environment.credentials.read() }
        await m.disconnectThisIPhone()
        XCTAssertEqual(media.closed, 1);  XCTAssertFalse(audio.active);  XCTAssertFalse(m.voice.session.isLive)
        XCTAssertNotNil(credentialAtTheEnd ?? nil)                                // the call ended before the pairing went
        XCTAssertFalse(m.voice.showScreen)
    }

    func testARevokeEndsTheCall() async throws {
        let gate = GateTransport(scene: "voice")
        let (m, media, audio) = try await modelInACall(transport: gate, connector: SilentConnector())
        gate.never("/api/state/tailscale");  gate.never("/api/host-context");  gate.never("/api/state/update")
        gate.answer("/api/whoami", #"{"kind":"owner"}"#)
        let active = Task { await m.sceneBecameActive() }
        await waitFor { m.phase != .ready }
        XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"))
        XCTAssertEqual(media.closed, 1, "the microphone and the WebRTC stream stay on after the revoke")
        XCTAssertFalse(audio.active);  XCTAssertFalse(m.voice.session.isLive)
        active.cancel()
    }

    // MARK: Dictation
    /// The composer's microphone waits while a voice call has the microphone, and comes back at the call's end.
    func testTheMicrophoneButtonWaitsForTheCall() async throws {
        let (m, _, _) = try await modelInACall()
        let composer = ComposerModel(model: m)
        XCTAssertTrue(composer.showsMic)
        XCTAssertFalse(composer.micEnabled)
        composer.tapMic()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(composer.dictation.phase, .idle, "a tap during the call recorded")
        await m.voice.session.end()
        XCTAssertFalse(m.voice.session.isLive)
        XCTAssertTrue(composer.micEnabled)
    }
}

// MARK: - The built-in Tailscale route (review F2)

/// A built-in node for a test: `start` reports Running at once (or nothing with `runs: false`); `send` gives an event.
actor TestTailscaleNode: TailscaleNodeDriver {
    private(set) var starts = 0, stops = 0
    private var out: AsyncStream<TailscaleNodeEvent>.Continuation?
    private let runs: Bool
    init(runs: Bool = true) { self.runs = runs }
    func start() async throws -> AsyncStream<TailscaleNodeEvent> {
        starts += 1
        let (s, c) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
        out = c
        if runs { c.yield(.running(tailnet: "example.ts.net", address: "100.64.0.9")) }
        return s
    }
    func stop() async { stops += 1; out?.finish(); out = nil }
    private(set) var signOuts = 0
    private var holdsSignOut = false
    private var held: CheckedContinuation<Void, Never>?
    /// The next sign-out gets no answer until `releaseSignOut` (a control server that does not answer).
    func holdSignOut() { holdsSignOut = true }
    func releaseSignOut() { holdsSignOut = false; held?.resume(); held = nil }
    func signOut() async -> Bool {
        signOuts += 1
        if holdsSignOut { await withCheckedContinuation { held = $0 } }
        out?.finish(); out = nil
        return true
    }
    func send(_ e: TailscaleNodeEvent) { out?.yield(e) }
}

/// A sleep that returns when the test calls `tick()`.
final class AppTicker: Sendable {
    private let waiting = Mutex<[CheckedContinuation<Void, Never>]>([])
    let slept = Mutex<[Duration]>([])
    var sleep: @Sendable (Duration) async -> Void {
        { [self] d in slept.withLock { $0.append(d) }; await withCheckedContinuation { c in waiting.withLock { $0.append(c) } } }
    }
    var sleepers: Int { waiting.withLock { $0.count } }
    func tick() { let w = waiting.withLock { w in defer { w = [] }; return w }; w.forEach { $0.resume() } }
}

@MainActor
final class AppModelTailscaleTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("app-ts-\(UUID().uuidString).sqlite")

    /// A paired scene whose built-in node is `node` (the switch on, signed in before).
    private func model(_ node: TestTailscaleNode, transport: HTTPTransport) throws -> AppModel {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = cacheURL
        env.transport = transport
        env.defaults.set(true, forKey: TailscaleController.wantedKey)
        env.defaults.set(true, forKey: TailscaleController.signedInKey)
        let m = AppModel(environment: env)
        let defaults = env.defaults
        m.makeTailscale = { (TailscaleController(node: node, defaults: defaults), StandInTailscaleRoute()) }
        return m
    }

    func testTwoFailuresThenTheBuiltInRouteIsTriedAgain() async throws {
        let node = TestTailscaleNode(), gate = GateTransport(scene: "chat"), ticker = AppTicker()
        let m = try model(node, transport: gate)
        m.sleep = ticker.sleep
        await m.start()
        await waitFor(.seconds(3)) { m.clientRouteKind == .tailscale }
        XCTAssertEqual(m.route.kind, .tailscale)
        gate.fail("/api/whoami", .timedOut)
        await m.check()
        await m.check()
        await waitFor(.seconds(3)) { m.clientRouteKind == .direct && ticker.sleepers == 1 }
        XCTAssertEqual(m.route.kind, .direct)
        XCTAssertEqual(ticker.slept.withLock { $0 }, [.seconds(30)])
        gate.pass("/api/whoami")                         // the node's route works again; the direct route gave no answer
        ticker.tick()
        await waitFor(.seconds(3)) { m.clientRouteKind == .tailscale && m.lastUnreachable == nil }
        XCTAssertEqual(m.route.kind, .tailscale)
        XCTAssertEqual(m.clientRouteKind, .tailscale)
        XCTAssertNil(m.lastUnreachable)
    }

    func testAFailureOfADirectClientDoesNotCount() async throws {
        let node = TestTailscaleNode(runs: false), gate = GateTransport(scene: "chat")
        let m = try model(node, transport: gate)
        await m.start()
        XCTAssertEqual(m.clientRouteKind, .direct)
        m.route = StandInTailscaleRoute()                // the route changed; the client of now is still direct
        gate.fail("/api/whoami", .timedOut)
        await m.check()
        await m.check()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(m.route.kind, .tailscale)         // two failures of the direct client: no fall back
    }

    func testTenLinkClosesGiveOneCheckForEachClient() async throws {
        let node = TestTailscaleNode(runs: false), gate = GateTransport(scene: "chat")
        let m = try model(node, transport: gate)
        await m.start()
        let before = gate.count("/api/whoami")
        gate.hold("/api/whoami")
        for _ in 0..<10 { m.linkChanged(.closed) }
        await waitFor { gate.count("/api/whoami") == before + 1 }
        await node.send(.running(tailnet: "example.ts.net", address: "100.64.0.9"))     // a new client on the node's route
        await waitFor { m.clientRouteKind == .tailscale }
        for _ in 0..<10 { m.linkChanged(.closed) }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(gate.count("/api/whoami"), before + 1)        // the new client's check waits for the old one
        gate.release()
        await waitFor(.seconds(3)) { gate.count("/api/whoami") == before + 2 }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(gate.count("/api/whoami"), before + 2)        // one check for each client
        await waitFor { m.facts != nil }
        XCTAssertEqual(m.facts?.deviceId, "dev-scene")
    }

    /// Review F9: after the first pairing the built-in node is there (Settings does not say "This build has no
    /// built-in Tailscale"), and the route is picked.
    func testTheFirstPairingSetsUpTheNode() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "pairing"))
        env.cacheURL = cacheURL
        env.defaults.set(true, forKey: TailscaleController.wantedKey)
        env.defaults.set(true, forKey: TailscaleController.signedInKey)
        let m = AppModel(environment: env)
        let node = TestTailscaleNode(), defaults = env.defaults
        m.makeTailscale = { (TailscaleController(node: node, defaults: defaults), StandInTailscaleRoute()) }
        await m.start()
        XCTAssertNil(m.tailscale)
        try await m.pair(address: DaemonAddress("mini.tail1a2b.ts.net:3456")!, code: "ABCD2345")
        XCTAssertNotNil(m.tailscale)
        await waitFor(.seconds(3)) { m.route.kind == .tailscale }
        XCTAssertEqual(m.route.kind, .tailscale)
    }

    /// Review question 2: iOS can take the loopback listener back while the app is suspended. At the foreground a
    /// whoami with a limit of 3 s finds it, and the node starts again.
    func testADeadLoopbackAtTheForegroundRestartsTheNode() async throws {
        let node = TestTailscaleNode(), gate = GateTransport(scene: "chat")
        let m = try model(node, transport: gate)
        await m.start()
        await waitFor(.seconds(3)) { m.clientRouteKind == .tailscale }
        let first = await node.starts
        XCTAssertEqual(first, 1)
        gate.fail("/api/whoami", .cannotConnectToHost)
        await m.sceneBecameActive()
        let starts = await node.starts
        XCTAssertEqual(starts, 2)
    }
}

