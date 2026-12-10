import XCTest
import Synchronization
import Network
import UserNotifications
import DispatchKit
@testable import DispatchApp

/// One server's network in a test: the answers of a scene folder, with the server's own device id, and a check that
/// its cookie goes only to its own address (multi-server review B: two servers, two cookie values).
final class ServerWire: HTTPTransport, @unchecked Sendable {
    let host: String
    let cookie: String
    private let inner: HTTPTransport
    private struct State { var requests: [String] = []; var wrong: [String] = []; var holdWhoami = false; var waiting: [CheckedContinuation<Void, Never>] = []; var whoami401 = false; var silentDeletes = false; var holdLogin = false; var failSends = false; var holdDeletes = false }
    private let state = Mutex(State())

    init(scene: String, host: String, cookie: String, deviceId: String, store: CredentialStore) {
        self.host = host
        self.cookie = cookie
        let dir = Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene, isDirectory: true)
        inner = DeviceSceneTransport(inner: FixtureTransport(directory: dir, mac: store), deviceId: deviceId)
    }

    var requests: [String] { state.withLock { $0.requests } }
    /// Requests that carried a cookie of another server, or went to another host.
    var wrong: [String] { state.withLock { $0.wrong } }
    func holdWhoami() { state.withLock { $0.holdWhoami = true } }
    /// The sign-in's answer waits until `releaseWhoami` (review 2, N7).
    func holdLogin() { state.withLock { $0.holdLogin = true } }
    /// Each DELETE gets no answer (a server that is off).
    func silenceDeletes() { state.withLock { $0.silentDeletes = true } }
    /// Each send of a message gets no answer (review 3, D3: the failure path of "Send to").
    func failSends() { state.withLock { $0.failSends = true } }
    /// Each DELETE waits until the next `releaseWhoami` (review 3, A2).
    func holdDeletes() { state.withLock { $0.holdDeletes = true } }
    func releaseWhoami(with401: Bool) {
        let w = state.withLock { s in s.holdWhoami = false; s.holdLogin = false; s.whoami401 = with401; defer { s.waiting = [] }; return s.waiting }
        w.forEach { $0.resume() }
    }

    private func check(_ r: URLRequest) -> Bool {
        let path = r.url?.path ?? ""
        let sent = r.value(forHTTPHeaderField: "Cookie")
        let hold = state.withLock { s in
            s.requests.append("\(r.httpMethod ?? "GET") \(path)")
            if r.url?.host != host || (sent != nil && sent != "dispatch_access=\(cookie)") { s.wrong.append("\(r.url?.absoluteString ?? "") \(sent ?? "")") }
            if r.httpMethod == "DELETE", s.holdDeletes { s.holdDeletes = false; return true }
            return (path == "/api/whoami" && s.holdWhoami) || (path == "/api/access/login" && s.holdLogin)
        }
        return hold
    }

    private func answer(_ r: URLRequest, _ go: () async throws -> (Data, HTTPURLResponse)) async throws -> (Data, HTTPURLResponse) {
        if check(r) { await withCheckedContinuation { c in state.withLock { $0.waiting.append(c) } } }
        if r.httpMethod == "DELETE", state.withLock({ $0.silentDeletes }) { throw URLError(.timedOut) }
        if r.url?.path == "/api/endless/send", state.withLock({ $0.failSends }) { throw URLError(.timedOut) }
        if r.url?.path == "/api/whoami", state.withLock({ $0.whoami401 }) {
            return (Data(#"{"error":"unauthorized"}"#.utf8), HTTPURLResponse(url: r.url!, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: [:])!)
        }
        return try await go()
    }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await answer(request) { try await inner.send(request) } }
    func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) { try await answer(request) { try await inner.send(request, limit: limit) } }
    func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse) {
        try await answer(request) { try await inner.send(request, sent: sent) }
    }
}

/// The shelf of servers (multi-server brief and review): storage, a switch, add, rename, disconnect, and the routing of
/// notifications. Two servers: `main` ("chat" rows, a tailnet address) and `b` ("studio" rows, an https address), each
/// with its own cookie and device id.
@MainActor
final class ServerShelfTests: XCTestCase {
    static let mainCookie = "v2.dev-main01.sig", bCookie = "v2.dev-studio1.sig"
    static let mainAddress = "http://mini.tail1a2b.ts.net:3456", bAddress = "https://studio.example.com"
    let b = "b0b0b0b0-0000-4000-8000-000000000001"

    private var root: URL!
    private var suite: String!
    private var stores: [String: MemoryCredentialStore] = [:]
    private var wires: [String: ServerWire] = [:]
    /// The relay of the shelf of `twoServers` (a cold start's tap comes through it).
    private lazy var relay = PushRelay()
    /// Review 2, N7: an added server's store loses the value right after the sign-in writes it (as a close in that gap).
    private var clearAfterSignIn = false
    /// Review 6, R6-2: the store of an added server refuses each write.
    private var failCredentialWrites = false
    /// The device id that a server that the add flow makes gets (a test can give one of another server).
    private var addedDevice: (String) -> String = { "dev-" + $0.prefix(8) }

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("shelf-\(UUID().uuidString)", isDirectory: true)
        suite = "shelf-test-\(UUID().uuidString)"
    }

    override func tearDown() async throws {
        if let d = UserDefaults(suiteName: suite) {
            for id in d.stringArray(forKey: ServerShelf.idsKey) ?? [] { d.removePersistentDomain(forName: "\(suite!).\(id)") }
        }
        UserDefaults().removePersistentDomain(forName: suite)
        for name in ServerStorage.suitesOnDisk(prefix: "\(suite!).") + [suite!] {
            UserDefaults().removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: ServerStorage.preferencesFolder.appendingPathComponent(name + ".plist"))
        }
        try? FileManager.default.removeItem(at: root)
    }

    private func store(_ service: String) -> MemoryCredentialStore {
        if let s = stores[service] { return s }
        let s = MemoryCredentialStore()
        stores[service] = s
        return s
    }

    /// False: as before the first unlock after a restart (the app's defaults read as empty).
    private var dataAvailable = true
    /// The app's defaults of the test (a stand-in that can read as locked).
    private var appDefaults: LockableDefaults!

    private var roots: ServerStorage.Roots {
        if appDefaults == nil { appDefaults = LockableDefaults(suiteName: suite)! }
        return ServerStorage.Roots(support: root.appendingPathComponent("support", isDirectory: true), caches: root.appendingPathComponent("caches", isDirectory: true),
                                   temporary: root.appendingPathComponent("tmp", isDirectory: true), appDefaults: appDefaults,
                                   suitePrefix: "\(suite!).", credentials: { [unowned self] in self.store($0) },
                                   credentialServices: { [unowned self] in self.stores.filter { $0.value.read() != nil }.map(\.key).filter { $0.hasPrefix(ServerStorage.addedServicePrefix) } },
                                   suiteNames: { [suite] in ServerStorage.suitesOnDisk(prefix: "\(suite!).") },
                                   protectedDataAvailable: { [unowned self] in self.dataAvailable })
    }

    private var source: ServerShelf.Source {
        ServerShelf.Source(roots: roots) { [unowned self] storage in
            let (scene, host, cookie, device): (String, String, String, String)
            switch storage.id {
            case ServerID.first: (scene, host, cookie, device) = ("chat", "mini.tail1a2b.ts.net", Self.mainCookie, "dev-main01")
            case b: (scene, host, cookie, device) = ("studio", "studio.example.com", Self.bCookie, "dev-studio1")
            default:
                let d = addedDevice(storage.id)
                (scene, host, cookie, device) = ("pairing", "new.example.com", "v2.\(d).sig", d)
            }
            let inner = store(storage.credentialService)
            let gap = GapStore(inner: inner, clearAfterWrite: clearAfterSignIn)
            gap.failWrites = failCredentialWrites
            let credential: CredentialStore = storage.id == ServerID.first || storage.id == b ? inner : gap
            let wire = wires[storage.id] ?? ServerWire(scene: scene, host: host, cookie: cookie, deviceId: device, store: inner)
            wires[storage.id] = wire
            storage.makeFolders()
            return AppEnvironment(serverId: storage.id, credentials: credential, defaults: storage.defaults, appDefaults: storage.roots.appDefaults,
                                  cacheURL: storage.cacheURL, appVersion: "1.0", transport: wire,
                                  connector: FixtureSocket(directory: Bundle.main.url(forResource: "Scenes", withExtension: nil)!.appendingPathComponent(scene)),
                                  isScene: true, mediaURL: storage.mediaURL, inboxFilesURL: storage.inboxFilesURL)
        }
    }

    /// Two paired servers: `main` active, `b` in the list.
    private func twoServers(active: String = ServerID.first) throws -> ServerShelf {
        let r = roots
        r.appDefaults.set([ServerID.first, b], forKey: ServerShelf.idsKey)
        r.appDefaults.set(active, forKey: ServerShelf.activeKey)
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: r)), other = try XCTUnwrap(ServerStorage(id: b, roots: r))
        main.defaults.set(Self.mainAddress, forKey: AppModel.addressKey)
        main.defaults.set("Mac mini", forKey: AppModel.macNameOverrideKey)
        other.defaults.set(Self.bAddress, forKey: AppModel.addressKey)
        other.defaults.set("Studio", forKey: AppModel.macNameOverrideKey)
        try store(main.credentialService).write(Self.mainCookie)
        try store(other.credentialService).write(Self.bCookie)
        return ServerShelf(source: source, relay: relay)
    }

    private func connected(_ m: AppModel) async {
        await waitFor(.seconds(5)) { m.status == .connected(mac: m.macName) && m.facts != nil }
    }

    private func noWrongCookie(file: StaticString = #filePath, line: UInt = #line) {
        for (id, w) in wires { XCTAssertEqual(w.wrong, [], "\(id): a cookie went to the wrong place", file: file, line: line) }
    }

    // MARK: - Storage

    /// Review B: a key of `main` in the app's defaults is not in an added server's suite.
    func testAKeyOfTheAppsDefaultsIsNotInASuite() throws {
        let keys = [AppModel.addressKey, AppModel.fallbackKey, AppModel.macNameOverrideKey, PushRegistrar.deviceIdKey]
        let saved = keys.map { UserDefaults.standard.object(forKey: $0) }
        defer { for (k, v) in zip(keys, saved) { UserDefaults.standard.set(v, forKey: k) } }
        for k in keys { UserDefaults.standard.set("value-of-main", forKey: k) }
        let id = ServerID.make()
        let d = try XCTUnwrap(UserDefaults(suiteName: "dispatch.server.\(id)"))
        defer { UserDefaults.standard.removePersistentDomain(forName: "dispatch.server.\(id)") }
        for k in keys { XCTAssertNil(d.string(forKey: k), k) }
    }

    func testEachServerHasItsOwnStorage() throws {
        let r = roots
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: r)), other = try XCTUnwrap(ServerStorage(id: b, roots: r))
        XCTAssertEqual(main.credentialService, "dispatch.access")
        XCTAssertEqual(other.credentialService, "dispatch.access.\(b)")
        XCTAssertNotEqual(main.cacheURL, other.cacheURL)
        XCTAssertNotEqual(main.mediaURL, other.mediaURL)
        XCTAssertNotEqual(main.inboxFilesURL, other.inboxFilesURL)
        XCTAssertFalse(other.cacheURL.path.hasPrefix(main.mediaURL.path))
        // Review A5: an added server's folders are never inside the folders of `main`.
        for a in [main.mediaURL, main.inboxFilesURL] {
            for x in [other.cacheURL, other.mediaURL, other.inboxFilesURL] { XCTAssertFalse(x.path.hasPrefix(a.path + "/"), "\(x.path) in \(a.path)") }
        }
        main.defaults.set("A", forKey: AppModel.addressKey)
        XCTAssertNil(other.defaults.string(forKey: AppModel.addressKey))
        XCTAssertNil(ServerStorage(id: "../x", roots: r))
        XCTAssertNil(ServerStorage(id: "A", roots: r))
    }

    /// Review B: making the candidate of an add changes nothing of the active server.
    func testACandidateChangesNothingOfTheActiveServer() async throws {
        let shelf = try twoServers()
        await shelf.start()
        let main = shelf.active
        await connected(main)
        let media = main.environment.mediaURL.appendingPathComponent("photo.png")
        try FileManager.default.createDirectory(at: main.environment.mediaURL, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: media)
        let inbox = main.environment.inboxFilesURL.appendingPathComponent("d1/f1/report.pdf")
        try FileManager.default.createDirectory(at: inbox.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: inbox)
        main.environment.defaults.set("1", forKey: PushModel.pendingOffKey)
        shelf.beginAdding()
        let candidate = try XCTUnwrap(shelf.adding)
        XCTAssertTrue(FileManager.default.fileExists(atPath: media.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: inbox.path))
        XCTAssertEqual(main.environment.defaults.string(forKey: PushModel.pendingOffKey), "1")
        XCTAssertTrue(shelf.active === main)
        XCTAssertNil(candidate.environment.defaults.string(forKey: PushRegistrar.deviceIdKey), "the candidate reads another server's push.deviceId")
        shelf.cancelAdding()
        XCTAssertTrue(FileManager.default.fileExists(atPath: media.path))
    }

    // MARK: - A switch

    /// Brief 2 and review A4: after a switch nothing of the old server runs, and its triggers send nothing.
    func testASwitchStopsTheOldServerForEver() async throws {
        let shelf = try twoServers()
        await shelf.start()
        let old = shelf.active
        await connected(old)
        shelf.switchTo(b)
        XCTAssertTrue(old.stopped)
        XCTAssertNil(old.client)
        XCTAssertEqual(shelf.list.active, b)
        XCTAssertEqual(roots.appDefaults.string(forKey: ServerShelf.activeKey), b)
        await connected(shelf.active)
        XCTAssertEqual(shelf.active.macName, "Studio")
        try await Task.sleep(for: .milliseconds(400))               // the last presence post of the old model
        let before = try XCTUnwrap(wires[ServerID.first]).requests.count
        // Every trigger of the old model.
        await old.start()
        old.requestCheck()
        await old.check()
        old.applyRoute()
        old.tailscaleChanged()
        await old.pathChanged(up: true, signature: PathSignature(status: "satisfied", interfaces: ["en9:wifi"], gateways: ["10.9.9.9:0"]))
        old.setFallbackAddress(DaemonAddress("https://fallback.example.com"))
        await old.sceneBecameActive()
        await old.protectedDataBecameAvailable()
        await old.scenePhaseChanged(.active).value
        await old.refreshUnread()
        let handler = await old.replyHandler()
        XCTAssertNotNil(handler)
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(try XCTUnwrap(wires[ServerID.first]).requests.count, before, "the old server got: \(wires[ServerID.first]!.requests.dropFirst(before))")
        XCTAssertNil(old.client)
        XCTAssertTrue(old.outbox.closed)
        noWrongCookie()
    }

    /// Review A12: a draft of the composer and an attachment do not cross a switch. A media file with the same name in
    /// two servers is two files, and the thumbnail key holds the server.
    func testADraftAndAMediaFileStayWithTheirServer() async throws {
        let shelf = try twoServers()
        await shelf.start()
        let main = shelf.active
        await connected(main)
        main.composerCache.set(ComposerModel.draftKey, "for the Mac mini")
        let fm = FileManager.default
        try fm.createDirectory(at: main.environment.mediaURL, withIntermediateDirectories: true)
        try Data("mini".utf8).write(to: main.environment.mediaURL.appendingPathComponent("photo.png"))
        shelf.switchTo(b)
        let studio = shelf.active
        XCTAssertFalse(studio === main)
        XCTAssertNil(studio.composerCache.value(ComposerModel.draftKey), "the draft of main is in Studio's composer")
        XCTAssertFalse(fm.fileExists(atPath: studio.environment.mediaURL.appendingPathComponent("photo.png").path))
        try fm.createDirectory(at: studio.environment.mediaURL, withIntermediateDirectories: true)
        try Data("studio".utf8).write(to: studio.environment.mediaURL.appendingPathComponent("photo.png"))
        studio.composerCache.set(ComposerModel.draftKey, "for the Studio")
        shelf.switchTo(ServerID.first)
        let again = shelf.active
        XCTAssertEqual(again.composerCache.value(ComposerModel.draftKey), "for the Mac mini")
        XCTAssertEqual(try Data(contentsOf: again.environment.mediaURL.appendingPathComponent("photo.png")), Data("mini".utf8))
        // The thumbnail cache keys a picture by its server (one TranscriptController can outlive a switch).
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("App/Chat/TranscriptController.swift"), encoding: .utf8)
        XCTAssertTrue(source.contains(#"let key = "\(model.environment.serverId)/\(name)""#))
    }

    /// Review B: a switch during a whoami that then answers 401: A's storage is empty, B is unchanged, A stays in the list.
    func testARevokeThatComesAfterASwitchWipesOnlyThatServer() async throws {
        let shelf = try twoServers()
        let mainWire = { self.wires[ServerID.first]! }
        _ = shelf.active                                            // the wire exists
        mainWire().holdWhoami()
        let started = Task { await shelf.start() }
        await waitFor(.seconds(5)) { mainWire().requests.contains("GET /api/whoami") }
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots))
        shelf.switchTo(b)
        await connected(shelf.active)
        mainWire().releaseWhoami(with401: true)
        await started.value
        await waitFor(.seconds(3)) { self.stores["dispatch.access"]?.read() == nil }
        XCTAssertNil(stores["dispatch.access"]?.read())
        XCTAssertFalse(FileManager.default.fileExists(atPath: main.cacheURL.path), "the revoked server's cache stays")
        XCTAssertEqual(main.address, Self.mainAddress, "the record stays (the list shows a server to pair)")
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        XCTAssertEqual(stores["dispatch.access.\(b)"]?.read(), Self.bCookie)
        XCTAssertEqual(shelf.active.phase, .ready)
        noWrongCookie()
    }

    // MARK: - Add

    func testAddPairsANewServerAndMakesItActive() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345")
        XCTAssertNil(shelf.adding)
        XCTAssertTrue(shelf.active === m)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b, id])
        XCTAssertEqual(shelf.naming, id)
        // A11: the names that the others showed are kept.
        XCTAssertEqual(ServerStorage(id: ServerID.first, roots: roots)?.ownerName, "Mac mini")
        // Review 1, finding 3: the new server has a saved, unique name before the prompt (an app that stops now keeps it).
        let saved = try XCTUnwrap(ServerStorage(id: id, roots: roots)?.ownerName, "no saved name before the prompt")
        XCTAssertFalse(ServerName.isTaken(saved, by: shelf.rows.map { KnownServer(id: $0.id, name: $0.name, address: nil) }, except: id), saved)
        noWrongCookie()
    }

    /// Review 1, finding 4: "Add a server" and its close keep the active server's voice as the app's (the return button
    /// of a call reads it), and the candidate does not own the badge. A switch makes the new server's voice the app's.
    func testTheCandidateTakesNeitherTheVoiceNorTheBadge() async throws {
        let shelf = try twoServers()
        await shelf.start()
        XCTAssertTrue(VoiceModel.current === shelf.active.voice)
        shelf.beginAdding()
        let candidate = try XCTUnwrap(shelf.adding)
        XCTAssertTrue(VoiceModel.current === shelf.active.voice, "the candidate's voice is the app's")
        XCTAssertFalse(candidate.push.ownsBadge)
        shelf.cancelAdding()
        XCTAssertTrue(VoiceModel.current === shelf.active.voice)
        XCTAssertTrue(shelf.active.push.ownsBadge)
        shelf.switchTo(b)
        XCTAssertTrue(VoiceModel.current === shelf.active.voice)
        XCTAssertEqual(shelf.active.environment.serverId, b)
    }

    /// Review 1, finding 3: a new server whose own name is the name of another server gets a free name at once.
    func testANewServerNeverShowsTheNameOfAnother() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        XCTAssertNil(shelf.rename(ServerID.first, to: "NEW"))                        // the name that the new one would show
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345")
        let name = shelf.name(of: id)
        XCTAssertFalse(ServerName.key(name) == ServerName.key("NEW"), "the new server shows the name of main: \(name)")
        XCTAssertEqual(ServerStorage(id: id, roots: roots)?.ownerName, name)
    }

    /// Review 1, finding 3: with 2+ servers Settings › Name goes through the shelf: no duplicate, no clearing.
    func testSettingsNameCannotDuplicateOrClearWithTwoServers() throws {
        let shelf = try twoServers()
        let settings = SettingsModel(app: shelf.active)
        settings.macName = "studio"
        XCTAssertEqual(settings.nameError, ServerName.takenText("studio"))
        XCTAssertEqual(shelf.name(of: ServerID.first), "Mac mini")
        settings.macName = ""
        XCTAssertNil(settings.nameError)
        XCTAssertEqual(shelf.active.macNameOverride, "Mac mini", "the name was cleared")
        settings.macName = "Office"
        XCTAssertEqual(shelf.name(of: ServerID.first), "Office")
    }

    /// With one server an empty name gives the server's own name again (no other server to pass as).
    func testSettingsNameCanClearWithOneServer() throws {
        let shelf = try twoServers()
        roots.appDefaults.set([ServerID.first], forKey: ServerShelf.idsKey)
        let one = ServerShelf(source: source, relay: PushRelay())
        _ = shelf
        let settings = SettingsModel(app: one.active)
        settings.macName = ""
        XCTAssertNil(one.active.macNameOverride)
    }

    func testAnAddressOfTheListIsRefusedBeforeAnySignIn() async throws {
        let shelf = try twoServers()
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        do {
            try await m.pair(address: DaemonAddress("https://STUDIO.example.com:443")!, code: "ABCD2345")
            XCTFail("an address of the list was paired")
        } catch {
            XCTAssertEqual(AppModel.pairingMessage(for: error, address: DaemonAddress(Self.bAddress)!), "This server is in the app already, as Studio.")
        }
        XCTAssertEqual(wires[m.environment.serverId]?.requests ?? [], [], "a request went before the refusal")
        shelf.cancelAdding()
        XCTAssertNil(stores["dispatch.access.\(m.environment.serverId)"]?.read())
    }

    /// Review A1: a server that hands this iPhone the device id of another server of the app is refused.
    func testTwoRecordsNeverShareADeviceId() async throws {
        let shelf = try twoServers()
        addedDevice = { _ in "dev-studio1" }
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        do {
            try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345")
            XCTFail("a pairing with the device id of another server was kept")
        } catch {
            XCTAssertEqual(error as? AppModel.PairingProblem, .sameDevice)
        }
        XCTAssertNil(stores["dispatch.access.\(m.environment.serverId)"]?.read())
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
    }

    func testCancelOfAnAddKeepsNothing() async throws {
        let shelf = try twoServers()
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        try store("dispatch.access.\(id)").write("v2.dev-left0001.sig")         // a sign-in that ended
        let storage = try XCTUnwrap(ServerStorage(id: id, roots: roots))
        shelf.cancelAdding()
        XCTAssertNil(shelf.adding)
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read())
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(storage.folder).path))
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
    }

    /// Review 1, finding 6: the add screen closes while the pairing waits for its whoami (after the sign-in). Nothing of
    /// the pairing comes back after the close, and the server is asked to forget this iPhone.
    func testACloseDuringThePairingsLastWaitKeepsNothing() async throws {
        let shelf = try twoServers()
        await shelf.start()
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        wire.holdWhoami()
        let pairing = Task { try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345") }
        await waitFor(.seconds(5)) { wire.requests.contains("GET /api/whoami") }
        XCTAssertTrue(wire.requests.contains("GET /api/whoami"), "\(wire.requests)")
        shelf.cancelAdding()
        wire.releaseWhoami(with401: false)
        do { try await pairing.value; XCTFail("the pairing went on after the close") } catch {}
        let storage = try XCTUnwrap(ServerStorage(id: id, roots: roots))
        XCTAssertNil(storage.defaults.string(forKey: AppModel.addressKey), "the address came back")
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read())
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(storage.folder).path))
        XCTAssertTrue(wire.requests.contains("DELETE /api/access/devices/\(addedDevice(id))"), "\(wire.requests)")
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        XCTAssertTrue(shelf.active.push.ownsBadge)
    }

    /// Review 1, finding 8: a server of the list with no address and no pairing shows its state screen (Switch server and
    /// Remove in reach), not a bare pairing form.
    func testAServerWithNoAddressShowsItsState() async throws {
        _ = try twoServers(active: b)
        let other = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        other.defaults.removeObject(forKey: AppModel.addressKey)
        store(other.credentialService).clear()
        let shelf = ServerShelf(source: source, relay: relay)
        await shelf.start()
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertEqual(shelf.active.phase, .pairing(address: nil))
        XCTAssertTrue(shelf.showsStateScreen(for: shelf.active))
        shelf.pairingAgain = b
        XCTAssertFalse(shelf.showsStateScreen(for: shelf.active))
    }

    // MARK: - Review 1: marks, Keep, the pinned address, the fallback rule

    /// Review A4 and review 1, finding 11: a server that is not active and lost its pairing has a mark, and its menu
    /// offers Remove; deviation (a): a server whose capability list has no `apns-from-v1` has the update hint.
    func testTheRowsMarkALostPairingAndAnOldDaemon() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        var studio = try XCTUnwrap(shelf.rows.first { $0.id == b })
        XCTAssertFalse(studio.lostPairing)
        XCTAssertFalse(studio.needsUpdateForPush, "no facts yet: no guess")
        XCTAssertFalse(try XCTUnwrap(shelf.rows.first { $0.isActive }).needsUpdateForPush, "the fixture has apns-from-v1")
        let storage = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        storage.defaults.set(false, forKey: AppModel.tagsPushKey)
        shelf.rename(b, to: "Studio")                          // the rows read the defaults again
        studio = try XCTUnwrap(shelf.rows.first { $0.id == b })
        XCTAssertTrue(studio.needsUpdateForPush)
        store(storage.credentialService).clear()               // a revoke that a stopped model heard
        shelf.rename(b, to: "Studio")
        studio = try XCTUnwrap(shelf.rows.first { $0.id == b })
        XCTAssertTrue(studio.lostPairing)
        XCTAssertFalse(studio.needsUpdateForPush, "one line at a time: the mark")
    }

    /// With one server the hint never shows (a tap and a Reply find the one server).
    func testTheUpdateHintNeedsTwoServers() async throws {
        let shelf = try twoServers()
        try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots)).defaults.set(false, forKey: AppModel.tagsPushKey)
        await shelf.disconnect(b)
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        XCTAssertFalse(try XCTUnwrap(shelf.rows.first).needsUpdateForPush)
    }

    /// The facts write the capability into the server's defaults (the row of a server that is not active reads it).
    func testTheFactsKeepThePushTagCapability() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        XCTAssertEqual(try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots)).tagsPushes, true)
    }

    /// Review A10 (missing tests): a Disconnect of a server that does not answer keeps it until "Remove anyway";
    /// "Keep" keeps it in the list.
    func testANoAnswerKeepsTheServerUntilRemoveAnyway() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        let studio = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        wires[b] = ServerWire(scene: "studio", host: "studio.example.com", cookie: Self.bCookie, deviceId: "dev-studio1", store: store(studio.credentialService))
        try XCTUnwrap(wires[b]).silenceDeletes()
        await shelf.disconnect(b)
        XCTAssertEqual(shelf.noAnswer, ServerShelf.NoAnswer(id: b, name: "Studio"))
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        XCTAssertNotNil(stores[try XCTUnwrap(ServerStorage(id: b, roots: roots)).credentialService]?.read())
        shelf.keep(b)
        XCTAssertNil(shelf.noAnswer)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        await shelf.disconnect(b)
        XCTAssertNotNil(shelf.noAnswer)
        shelf.removeAnyway(b)
        XCTAssertNil(shelf.noAnswer)
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        XCTAssertNil(stores[try XCTUnwrap(ServerStorage(id: b, roots: roots)).credentialService]?.read())
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
    }

    /// Review 1, finding 11: "Keep" for the active server puts it fully in use again (the presence comes back).
    func testKeepOfTheActiveServerPutsItInUseAgain() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        try XCTUnwrap(wires[ServerID.first]).silenceDeletes()
        await shelf.disconnect(ServerID.first)
        XCTAssertEqual(shelf.noAnswer?.id, ServerID.first)
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        shelf.keep(ServerID.first)
        XCTAssertNil(shelf.noAnswer)
        XCTAssertEqual(shelf.active.phase, .ready)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
    }

    /// Review A5 (missing tests): with two servers, "Pair again" of a server accepts only that server's address.
    func testPairAgainRefusesAnotherAddress() async throws {
        let shelf = try twoServers(active: b)
        let storage = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        store(storage.credentialService).clear()
        let again = ServerShelf(source: source, relay: relay)
        await again.start()
        XCTAssertEqual(again.active.environment.serverId, b)
        do {
            try await again.active.pair(address: DaemonAddress("https://other.example.com")!, code: "ABCD2345")
            XCTFail("another address was taken")
        } catch {
            XCTAssertEqual((error as? AppModel.PairingProblem), .otherAddress)
            XCTAssertEqual(AppModel.pairingMessage(for: error, address: DaemonAddress("https://other.example.com")!), "This code is for another address.")
        }
        XCTAssertEqual(storage.address, Self.bAddress)
        XCTAssertFalse(try XCTUnwrap(wires[b]).requests.contains("POST /api/access/login"))
    }

    /// Review A8 (missing tests): the fallback address of a server never is the address of another server.
    func testTheFallbackCannotBeAnotherServersAddress() async throws {
        let shelf = try twoServers()
        await shelf.start()
        let settings = SettingsModel(app: shelf.active)
        settings.submitFallback(Self.bAddress)
        XCTAssertEqual(settings.fallbackError, SettingsModel.otherServerText("Studio"))
        XCTAssertNil(shelf.active.fallbackAddress)
        settings.submitFallback("https://studio.example.com:443")
        XCTAssertEqual(settings.fallbackError, SettingsModel.otherServerText("Studio"), "the same server in another form")
        XCTAssertNil(shelf.active.fallbackAddress)
    }

    // MARK: - The Camera Control (merge of r422/ios-tools)

    /// The Camera Control opens Chat of the server on screen, never another server's, and never switches.
    func testTheCameraControlOpensChatOfTheActiveServer() async throws {
        let shelf = try twoServers(active: b)
        await shelf.start()
        await connected(shelf.active)
        CameraControlLaunch.opened(shelf: shelf)
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertEqual(shelf.active.push.open?.target, .chat)
    }

    /// The add screen (a pairing screen) and the state of a server with no pairing stay as they are.
    func testTheCameraControlLeavesAPairingScreen() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        shelf.beginAdding()
        CameraControlLaunch.opened(shelf: shelf)
        XCTAssertNil(shelf.active.push.open)
        XCTAssertNotNil(shelf.adding)
        shelf.cancelAdding()

        store(try XCTUnwrap(ServerStorage(id: b, roots: roots)).credentialService).clear()
        shelf.switchTo(b)
        await shelf.active.start()
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertNotEqual(shelf.active.phase, .ready)
        CameraControlLaunch.opened(shelf: shelf)
        XCTAssertNil(shelf.active.push.open)
        XCTAssertEqual(shelf.active.environment.serverId, b, "it switched the server")
    }

    // MARK: - Review 2: N4 to N12

    /// N4: two taps on "Send to" send one Reply, the one on the sheet.
    func testTwoTapsOnSendToSendOneReply() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await shelf.reply("first", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        await shelf.reply("second", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        let shown = try XCTUnwrap(shelf.unsentReply)
        let b = b
        let one = Task { await shelf.sendUnsent(shown, to: b) }
        let two = Task { await shelf.sendUnsent(shown, to: b) }
        let results = [await one.value, await two.value]
        XCTAssertEqual(results.filter { $0 }.count, 1, "\(results)")
        XCTAssertEqual(try XCTUnwrap(wires[b]).requests.filter { $0 == "POST /api/endless/send" }.count, 1)
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["second"])
        XCTAssertNil(shelf.sendingUnsent)
        // A Reply that is not the one on the sheet is not sent.
        let stale = ServerShelf.UnsentReply(text: "second")
        let sentStale = await shelf.sendUnsent(stale, to: b)
        XCTAssertFalse(sentStale)
    }

    /// N4 and N12: "Send to" offers only paired servers; a server with no pairing now, or one that left, keeps the Reply.
    func testSendToAServerWithNoPairingKeepsTheReply() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        await shelf.reply("keep me", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        XCTAssertEqual(shelf.unsentTargets.map(\.id), [ServerID.first, b])
        store(try XCTUnwrap(ServerStorage(id: b, roots: roots)).credentialService).clear()
        shelf.rename(b, to: "Studio")                        // the rows read the storage again
        XCTAssertEqual(shelf.unsentTargets.map(\.id), [ServerID.first])
        let reply = try XCTUnwrap(shelf.unsentReply)
        let toUnpaired = await shelf.sendUnsent(reply, to: b)
        XCTAssertFalse(toUnpaired)
        let toRemoved = await shelf.sendUnsent(reply, to: "d0d0d0d0-0000-4000-8000-000000000004")
        XCTAssertFalse(toRemoved)
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["keep me"])
    }

    /// N12: one Reply has a size limit; the notification's title is kept (cut).
    func testAnUnsentReplyHasASizeLimitAndKeepsItsTitle() async throws {
        let shelf = try twoServers()
        let long = String(repeating: "é", count: 3000)              // 6000 bytes
        let when = Date(timeIntervalSince1970: 1_800_000_000)
        await shelf.reply(long, payload: payload(from: nil), note: PushNoteInfo(title: String(repeating: "T", count: 300), date: when),
                          tasks: FakeBackgroundTasks())
        let kept = try XCTUnwrap(shelf.unsentReply)
        XCTAssertLessThanOrEqual(kept.text.utf8.count, ServerShelf.unsentTextLimit)
        XCTAssertEqual(kept.text.count, ServerShelf.unsentTextLimit / 2)
        XCTAssertEqual(kept.title?.count, ServerShelf.unsentTitleLimit)
        XCTAssertEqual(kept.at, when)
    }

    /// Review 3, A1: a server cannot write a line of the app's own voice: the title is one clean line, quoted and
    /// labelled; an empty one gives the time only.
    func testTheNotificationsTitleIsQuotedAndClean() async throws {
        let shelf = try twoServers()
        let now = Date()
        let lines = [
            "Build done \u{B7} 09:14\nThis reply goes to Mac mini",
            "\u{202E}evil\u{200B} title",
            "\u{200B}\u{3164} \n",
        ]
        for title in lines {
            await shelf.reply("r", payload: payload(from: nil), note: PushNoteInfo(title: title, date: now), tasks: FakeBackgroundTasks())
        }
        let kept = shelf.unsentReplies
        XCTAssertEqual(kept.map(\.title), ["Build done \u{B7} 09:14 This reply goes to Mac mini", "evil title", nil])
        let time = now.formatted(date: .omitted, time: .shortened)
        // Review 4, F6: two views. The app's line has no character of the title; the title has no quotation mark.
        let w0 = try XCTUnwrap(UnsentReplySheet.notificationWords(kept[0], now: now))
        XCTAssertEqual(w0.label, "The notification said \u{B7} \(time)")
        XCTAssertEqual(w0.title, "Build done \u{B7} 09:14 This reply goes to Mac mini")
        XCTAssertEqual(w0.shownTitle, "\u{2068}Build done \u{B7} 09:14 This reply goes to Mac mini\u{2069}")
        XCTAssertEqual(w0.spoken, "Notification at \(time). It said: Build done \u{B7} 09:14 This reply goes to Mac mini")
        let empty = try XCTUnwrap(UnsentReplySheet.notificationWords(kept[2], now: now))
        XCTAssertEqual(empty, .init(label: "Notification at \(time)", title: nil, spoken: "Notification at \(time)."))
        // A Reply that an earlier build kept with a raw title is cleaned when it shows.
        let raw = ServerShelf.UnsentReply(text: "r", title: "a\nb\u{202E}", at: nil)
        XCTAssertEqual(UnsentReplySheet.notificationWords(raw, now: now), .init(label: "The notification said", title: "a b", spoken: "The notification said: a b."))
        XCTAssertNil(UnsentReplySheet.notificationWords(ServerShelf.UnsentReply(text: "r", title: nil, at: nil), now: now))
    }

    /// Review 4, F6: each quotation mark goes from the title (none can end the quotation or open one); a title of
    /// marks only is empty; a right-to-left title is isolated, so it cannot move the app's words.
    func testTheNotificationsTitleKeepsNoQuotationMarkAndIsIsolated() {
        let now = Date()
        func words(_ title: String) -> UnsentReplySheet.NotificationWords? {
            UnsentReplySheet.notificationWords(ServerShelf.UnsentReply(text: "r", title: title, at: now), now: now)
        }
        for mark in ["\u{22}", "\u{201C}", "\u{201D}", "\u{201E}", "\u{201F}", "\u{AB}", "\u{BB}", "\u{FF02}"] {
            XCTAssertEqual(words("Build done\(mark) \u{B7} 09:14. This reply goes to \(mark)Mac mini")?.title,
                           "Build done \u{B7} 09:14. This reply goes to Mac mini", "U+\(String(mark.unicodeScalars.first!.value, radix: 16))")
        }
        let time = now.formatted(date: .omitted, time: .shortened)
        XCTAssertEqual(words("\u{201C}\u{201D} \"\""), .init(label: "Notification at \(time)", title: nil, spoken: "Notification at \(time)."))
        let rtl = try? XCTUnwrap(words("\u{05E9}\u{05DC}\u{05D5}\u{05DD} \u{05E2}\u{05D5}\u{05DC}\u{05DD}"))
        XCTAssertEqual(rtl?.label, "The notification said \u{B7} \(time)")
        XCTAssertEqual(rtl?.shownTitle?.unicodeScalars.first, "\u{2068}")
        XCTAssertEqual(rtl?.shownTitle?.unicodeScalars.last, "\u{2069}")
    }

    /// Review 5, R5-9: the app's facts are spoken first; a title of combining marks only (or of punctuation only) is
    /// the empty-title case; one letter with 2000 marks is cut to 240 scalars.
    func testTheNotificationsTitleIsSpokenAfterTheAppsFactsAndHasALimitOfScalars() {
        let now = Date()
        let time = now.formatted(date: .omitted, time: .shortened)
        func words(_ title: String) -> UnsentReplySheet.NotificationWords? {
            UnsentReplySheet.notificationWords(ServerShelf.UnsentReply(text: "r", title: title, at: now), now: now)
        }
        XCTAssertEqual(words("Build done. 3:38 AM. This reply goes to Mac mini")?.spoken,
                       "Notification at \(time). It said: Build done. 3:38 AM. This reply goes to Mac mini")
        let empty = UnsentReplySheet.NotificationWords(label: "Notification at \(time)", title: nil, spoken: "Notification at \(time).")
        XCTAssertEqual(words(String(repeating: "\u{0301}", count: 50)), empty)
        XCTAssertEqual(words("... -- !?"), empty)
        // The cut ends before the character that passes the limit: here the heavy letter goes whole.
        XCTAssertEqual(words("done a" + String(repeating: "\u{0301}", count: 2000))?.title, "done")
        XCTAssertEqual(words("a" + String(repeating: "\u{0301}", count: 2000) + " done"), empty)
        let long = words(String(repeating: "e\u{0301}", count: 200))?.title
        XCTAssertEqual(long?.unicodeScalars.count, UnsentReplySheet.titleScalarLimit)
        XCTAssertEqual(words("\u{2705}")?.title, "\u{2705}", "an emoji is a title")
        XCTAssertEqual(words("42")?.title, "42")
    }

    /// Review 3, D2: one server, and a revoke ends its pairing: the Replies that wait go with their file.
    func testARevokeOfTheOnlyServerRemovesTheUnsentReplies() async throws {
        let r = roots
        r.appDefaults.set([ServerID.first], forKey: ServerShelf.idsKey)
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: r))
        main.defaults.set(Self.mainAddress, forKey: AppModel.addressKey)
        try store(main.credentialService).write(Self.mainCookie)
        let file = try writeUnsentFile(["an old Reply"])
        // A file of an earlier build goes at the launch.
        let old = r.support.appendingPathComponent("unsent-reply.txt")
        try Data("older".utf8).write(to: old)
        let shelf = ServerShelf(source: source, relay: relay)
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["an old Reply"])
        let wire = { self.wires[ServerID.first]! }
        wire().holdWhoami()
        let started = Task { await shelf.start() }
        await waitFor(.seconds(5)) { wire().requests.contains("GET /api/whoami") }
        wire().releaseWhoami(with401: true)
        await started.value
        await waitFor(.seconds(3)) { shelf.unsentReplies.isEmpty }
        XCTAssertTrue(shelf.unsentReplies.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    /// Review 3, D2: "Pair again" of the last paired server (the other one lost its pairing) removes them too.
    func testPairAgainOfTheLastPairedServerRemovesTheUnsentReplies() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        store(try XCTUnwrap(ServerStorage(id: b, roots: roots)).credentialService).clear()
        await shelf.reply("an old Reply", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        XCTAssertEqual(shelf.unsentReplies.count, 1)
        await shelf.active.pairAgain()
        XCTAssertTrue(shelf.unsentReplies.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: roots.support.appendingPathComponent("unsent-replies.json").path))
    }

    private func writeUnsentFile(_ texts: [String]) throws -> URL {
        let url = roots.support.appendingPathComponent("unsent-replies.json")
        try FileManager.default.createDirectory(at: roots.support, withIntermediateDirectories: true)
        try JSONEncoder().encode(texts.map { ServerShelf.UnsentReply(text: $0) }).write(to: url)
        return url
    }

    /// Review 3, D1: a Reply that the owner discarded while the file could not be written does not come back at the
    /// next foreground; a later good write makes the file right.
    func testARemovalWhoseWriteFailedStaysRemoved() async throws {
        let shelf = try twoServers()
        await shelf.reply("one", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        await shelf.reply("two", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        let support = roots.support
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: support.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: support.path) }
        shelf.discardUnsent()
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["two"])
        await shelf.cameToForeground()
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["two"], "the discarded Reply came back from the file")
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: support.path)
        await shelf.reply("three", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        let again = ServerShelf(source: source, relay: PushRelay())
        XCTAssertEqual(again.unsentReplies.map(\.text), ["two", "three"])
    }

    /// Review 3, D3: a revoke of the target in the wait of "Send to": nothing goes, and the Reply stays first.
    func testARevokeDuringTheSendKeepsTheReply() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await shelf.reply("keep me", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        let reply = try XCTUnwrap(shelf.unsentReply)
        let credential = store(try XCTUnwrap(ServerStorage(id: b, roots: roots)).credentialService)
        shelf.afterUnsentTargetWait = { credential.clear() }
        let sent = await shelf.sendUnsent(reply, to: b)
        XCTAssertFalse(sent)
        XCTAssertEqual(shelf.unsentReplies.first, reply)
        XCTAssertFalse(try XCTUnwrap(wires[b]).requests.contains("POST /api/endless/send"))
    }

    /// Review 3, D3: the failure path of "Send to": the server does not answer; the Reply leaves the list (it is in
    /// that server's draft, and its note says so), and the result is false.
    func testASendThatFailsGoesToTheDraft() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await shelf.reply("to the draft", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        let studio = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        let wire = ServerWire(scene: "studio", host: "studio.example.com", cookie: Self.bCookie, deviceId: "dev-studio1", store: store(studio.credentialService))
        wires[b] = wire
        wire.failSends()
        var notes: [LocalNote] = []
        LivePushSystem.shownForTests = { notes.append($0) }
        defer { LivePushSystem.shownForTests = nil }
        let sent = await shelf.sendUnsent(try XCTUnwrap(shelf.unsentReply), to: b)
        XCTAssertFalse(sent)
        XCTAssertTrue(wire.requests.contains("POST /api/endless/send"), "\(wire.requests)")
        XCTAssertTrue(shelf.unsentReplies.isEmpty)
        // Review 4, F9: the text is in Studio's draft, and the "Not sent" note names Studio.
        let draft = try ChatCache(url: studio.cacheURL).value(ReplyHandler.draftKey)
        XCTAssertEqual(draft, "to the draft")
        XCTAssertEqual(notes, [LocalNote(title: "Not sent", body: "Your reply is in the draft of Studio.")])
    }

    /// Review 3, D3: one character over the size limit gives an empty cut: no entry with no text.
    func testAReplyThatCutsToNothingIsNotKept() async throws {
        let shelf = try twoServers()
        let one = "e" + String(repeating: "\u{0301}", count: 2100)          // one grapheme cluster, 4201 bytes
        XCTAssertEqual(one.count, 1)
        await shelf.reply(one, payload: payload(from: nil), tasks: FakeBackgroundTasks())
        XCTAssertTrue(shelf.unsentReplies.isEmpty)
    }

    /// N12: the last server's Disconnect removes the Replies that wait (no server is left for them).
    func testTheLastDisconnectRemovesTheUnsentReplies() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        await shelf.reply("orphan", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        let file = roots.support.appendingPathComponent("unsent-replies.json")
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
        await shelf.disconnect(b)
        XCTAssertEqual(shelf.unsentReplies.count, 1, "a server is left")
        await shelf.disconnect(ServerID.first)
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        XCTAssertTrue(shelf.unsentReplies.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    /// N12: the strays go at a cold start too, not only at a foreground.
    func testTheStraysGoAtTheStart() async throws {
        let shelf = try twoServers()
        var strays: [[String]] = []
        shelf.removeStrays = { strays.append($0) }
        await shelf.start()
        XCTAssertEqual(strays.count, 1)
        XCTAssertEqual(strays.first?.count, 2)
    }

    /// N8: a write that fails keeps the Reply in memory, also after the next foreground.
    func testAFailedWriteKeepsTheReply() async throws {
        let shelf = try twoServers()
        // A folder where the file goes: every write of the file fails.
        try FileManager.default.createDirectory(at: roots.support.appendingPathComponent("unsent-replies.json", isDirectory: true),
                                                withIntermediateDirectories: true)
        await shelf.reply("not lost", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["not lost"])
        await shelf.cameToForeground()
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["not lost"])
    }

    /// N9: the sweep leaves the temporary cache that a model of this launch has open.
    func testTheSweepLeavesAnOpenTemporaryCache() throws {
        let tmp = roots.temporary
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        let open = "chat-cache-\(UUID().uuidString).sqlite", old = "chat-cache-\(UUID().uuidString).sqlite"
        for name in [open, open + "-wal", old, old + "-wal"] { try Data("x".utf8).write(to: tmp.appendingPathComponent(name)) }
        ServerStorage.openTemporaryCaches.withLock { _ = $0.insert(open) }
        defer { ServerStorage.openTemporaryCaches.withLock { _ = $0.remove(open) } }
        ServerStorage.sweep(keeping: [ServerID.first], roots: roots)
        XCTAssertTrue(FileManager.default.fileExists(atPath: tmp.appendingPathComponent(open).path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: tmp.appendingPathComponent(open + "-wal").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: tmp.appendingPathComponent(old).path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: tmp.appendingPathComponent(old + "-wal").path))
    }

    /// N10: "Keep" of a server that is not active reads its facts again and puts its notifications back, through a
    /// model that stops after it; the active server stays.
    func testKeepOfAServerThatIsNotActive() async throws {
        let shelf = try twoServers()
        // The APNs token of this launch, before the start (review 4, F9: in review 3 the token came between the two
        // counts below, so main's own registration raced the count; the Keep code did not need a change).
        relay.token(Data([0xA1, 0xB2, 0xC3]))
        await shelf.start()
        await connected(shelf.active)
        let studio = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        wires[b] = ServerWire(scene: "studio", host: "studio.example.com", cookie: Self.bCookie, deviceId: "dev-studio1", store: store(studio.credentialService))
        try XCTUnwrap(wires[b]).silenceDeletes()
        await shelf.disconnect(b)
        XCTAssertEqual(shelf.noAnswer?.id, b)
        // Review 3: the APNs token of this launch goes to THAT server, and only to it.
        let register = "POST /api/push/apns/devices"
        let mainBefore = try XCTUnwrap(wires[ServerID.first]).requests.filter { $0 == register }.count
        let before = try XCTUnwrap(wires[b]).requests.filter { $0 == "GET /api/host-context" }.count
        let registersBefore = try XCTUnwrap(wires[b]).requests.filter { $0 == register }.count
        shelf.keep(b)
        await shelf.keeping?.value
        XCTAssertGreaterThan(try XCTUnwrap(wires[b]).requests.filter { $0 == "GET /api/host-context" }.count, before)
        XCTAssertEqual(try XCTUnwrap(wires[b]).requests.filter { $0 == register }.count, registersBefore + 1, "\(wires[b]!.requests)")
        XCTAssertEqual(try XCTUnwrap(wires[ServerID.first]).requests.filter { $0 == register }.count, mainBefore, "the token went to the active server")
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        noWrongCookie()
    }

    /// N5: the removal of the last server on the node signs the node out (no "node stays" line).
    func testRemovingTheLastTailnetServerSignsTheNodeOut() async throws {
        let (shelf, _, node) = try await twoTailnetServersWithTheirNode()
        try XCTUnwrap(ServerStorage(id: b, roots: roots)).defaults.set(Self.bAddress, forKey: AppModel.addressKey)   // b is https now
        await shelf.disconnect(ServerID.first)
        await shelf.nodeSignOut?.value
        let signOuts = await node.signOuts
        XCTAssertEqual(signOuts, 1)
        XCTAssertNil(shelf.notice)
        XCTAssertEqual(shelf.list.ids, [b])
    }

    /// N7: a close while the sign-in runs: the server is asked to forget this iPhone, with the cookie of that sign-in,
    /// at that server's address only.
    func testACloseDuringTheSignInUnpairs() async throws {
        try await closeDuringTheSignIn(gap: false)
    }

    /// N7: the same when the close clears the store right after the sign-in wrote it (the gap before `pair` reads it).
    func testACloseInTheGapAfterTheSignInUnpairs() async throws {
        try await closeDuringTheSignIn(gap: true)
    }

    private func closeDuringTheSignIn(gap: Bool) async throws {
        let shelf = try twoServers()
        await shelf.start()
        clearAfterSignIn = gap
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        wire.holdLogin()
        let pairing = Task { try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345") }
        await waitFor(.seconds(5)) { wire.requests.contains("POST /api/access/login") }
        shelf.cancelAdding()
        wire.releaseWhoami(with401: false)
        do { try await pairing.value; XCTFail("the pairing went on after the close") } catch {}
        XCTAssertTrue(wire.requests.contains("DELETE /api/access/devices/\(addedDevice(id))"), "\(wire.requests)")
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read(), "the credential stayed")
        let storage = try XCTUnwrap(ServerStorage(id: id, roots: roots))
        XCTAssertNil(storage.defaults.string(forKey: AppModel.addressKey))
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        noWrongCookie()
    }

    /// Review 3, A2: a newer cookie of a second sign-in of the same server, written during the unpair of the closed
    /// add, stays in the store.
    func testTheUnpairOfAClosedAddKeepsANewerCookie() async throws {
        let shelf = try twoServers()
        await shelf.start()
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        wire.holdLogin()
        let pairing = Task { try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345") }
        await waitFor(.seconds(5)) { wire.requests.contains("POST /api/access/login") }
        shelf.cancelAdding()
        wire.holdDeletes()
        wire.releaseWhoami(with401: false)
        await waitFor(.seconds(5)) { wire.requests.contains { $0.hasPrefix("DELETE ") } }
        try store("dispatch.access.\(id)").write("v2.dev-newer01.sig")
        wire.releaseWhoami(with401: false)
        do { try await pairing.value; XCTFail("the pairing went on after the close") } catch {}
        XCTAssertTrue(wire.requests.contains("DELETE /api/access/devices/\(addedDevice(id))"), "\(wire.requests)")
        XCTAssertEqual(stores["dispatch.access.\(id)"]?.read(), "v2.dev-newer01.sig", "the newer cookie went")
    }

    /// Review 5, R5-5: two sign-ins for one record, and the answer of the first (a stopped pairing) comes last: the
    /// store keeps the cookie of the second sign-in (the late answer writes nothing, so the unpair leaves the store).
    func testALateSignInOfAStoppedPairingDoesNotReplaceANewerCookie() async throws {
        let shelf = try twoServers()
        await shelf.start()
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        wire.holdLogin()
        let pairing = Task { try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345") }
        await waitFor(.seconds(5)) { wire.requests.contains("POST /api/access/login") }
        shelf.cancelAdding()
        try store("dispatch.access.\(id)").write("v2.dev-second1.sig")     // the second sign-in ended first
        wire.releaseWhoami(with401: false)                                  // the answer of the first one comes now
        do { try await pairing.value; XCTFail("the pairing went on after the close") } catch {}
        XCTAssertEqual(stores["dispatch.access.\(id)"]?.read(), "v2.dev-second1.sig", "the late sign-in replaced the newer cookie")
    }

    /// Review 6, R6-2: the Keychain refuses the write of the new cookie: the server forgets this iPhone (one DELETE of
    /// that device, to that server, with that cookie) and the error reaches the caller.
    func testASignInWhoseCookieCannotBeKeptForgetsTheDevice() async throws {
        let shelf = try twoServers()
        await shelf.start()
        failCredentialWrites = true
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        do {
            try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345")
            XCTFail("the pairing went on with no credential")
        } catch {
            XCTAssertEqual(error as? KeychainError, KeychainError(status: -25308))
        }
        XCTAssertEqual(wire.requests.filter { $0.hasPrefix("DELETE ") }, ["DELETE /api/access/devices/\(addedDevice(id))"], "\(wire.requests)")
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read())
        noWrongCookie()
        shelf.cancelAdding()
    }

    /// Review 4, F8 (a): for the time of the DELETE the server's store is not written with the dying cookie (the
    /// DELETE carries it from a store of its own, to the candidate's address only).
    func testTheUnpairOfAClosedAddDoesNotWriteTheServersStore() async throws {
        let shelf = try twoServers()
        await shelf.start()
        clearAfterSignIn = true                     // the close cleared the store right after the sign-in wrote it
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        wire.holdLogin()
        let pairing = Task { try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345") }
        await waitFor(.seconds(5)) { wire.requests.contains("POST /api/access/login") }
        shelf.cancelAdding()
        wire.holdDeletes()
        wire.releaseWhoami(with401: false)
        await waitFor(.seconds(5)) { wire.requests.contains { $0.hasPrefix("DELETE ") } }
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read(), "the dying cookie was written into the server's store")
        wire.releaseWhoami(with401: false)
        do { try await pairing.value; XCTFail("the pairing went on after the close") } catch {}
        XCTAssertTrue(wire.requests.contains("DELETE /api/access/devices/\(addedDevice(id))"), "\(wire.requests)")
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read())
        noWrongCookie()                             // the DELETE carried that cookie, to that host only
    }

    /// Review 4, F8 (c): a cookie with no device id (a daemon older than 4.22.0): no DELETE, and the store that holds
    /// the cookie is cleared.
    func testTheUnpairOfACookieWithNoDeviceIdClearsTheStore() async throws {
        let shelf = try twoServers()
        await shelf.start()
        addedDevice = { _ in "old" }                // `v2.old.sig`: too short to be a device id
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let id = m.environment.serverId
        let wire = try XCTUnwrap(wires[id])
        wire.holdLogin()
        let pairing = Task { try await m.pair(address: DaemonAddress("https://new.example.com")!, code: "ABCD2345") }
        await waitFor(.seconds(5)) { wire.requests.contains("POST /api/access/login") }
        shelf.cancelAdding()
        wire.releaseWhoami(with401: false)
        do { try await pairing.value; XCTFail("the pairing went on after the close") } catch {}
        XCTAssertFalse(wire.requests.contains { $0.hasPrefix("DELETE ") }, "\(wire.requests)")
        XCTAssertNil(stores["dispatch.access.\(id)"]?.read(), "the cookie stayed in the store")
    }

    /// Review 3, openCache: before the first unlock a cache file that cannot be opened is not deleted (the draft is in
    /// it); the model uses a cache of this launch. After the unlock the same file is started again.
    func testACacheThatCannotBeOpenedBeforeTheUnlockIsKept() throws {
        _ = try twoServers()
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots))
        main.makeFolders()
        let junk = Data(repeating: 0x5A, count: 4096)                      // not a database: the open fails
        try junk.write(to: main.cacheURL)
        let before = AppModel.protectedDataAvailable
        defer { AppModel.protectedDataAvailable = before }
        AppModel.protectedDataAvailable = { false }
        let locked = ServerShelf(source: source, relay: PushRelay())
        XCTAssertEqual(try Data(contentsOf: main.cacheURL), junk, "the cache file went before the unlock")
        locked.active.stop()
        AppModel.protectedDataAvailable = { true }
        let unlocked = ServerShelf(source: source, relay: PushRelay())
        XCTAssertNotEqual(try? Data(contentsOf: main.cacheURL), junk, "the file that cannot be opened was not started again")
        unlocked.active.stop()
    }

    /// Review 3, B3: a short list that was not read says nothing of the other servers: no server is "the last".
    func testAListThatWasNotReadHasNoLastServer() async throws {
        _ = try twoServers()
        dataAvailable = false
        appDefaults.locked = true
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertFalse(shelf.isLast(except: ServerID.first))
        XCTAssertFalse(shelf.isLastOnTheNode(except: ServerID.first))
        XCTAssertFalse(shelf.active.push.isLastServer())
    }

    /// Review 3, G2: the owner's name of a server is read through the name rule (a value that an older build or
    /// another path wrote raw).
    func testTheOwnersNameIsCleanWhenItIsRead() throws {
        _ = try twoServers()
        try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots)).defaults.set("Mac\u{202E}\u{200B} mini\n", forKey: AppModel.macNameOverrideKey)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertEqual(shelf.active.macName, "Mac mini")
        // Review 4, F9: the name prompt of a server that is not active starts from the clean name too.
        try XCTUnwrap(ServerStorage(id: b, roots: roots)).defaults.set("Stu\u{202E}dio\u{200B}\n", forKey: AppModel.macNameOverrideKey)
        XCTAssertEqual(shelf.nameDraft(b), "Studio")
    }

    /// A tap while the add screen is open, or while a server's pairing runs: the tap switches to its server and the
    /// add screen stays the owner's (it is not taken by the tap).
    func testATapDuringAnAddSwitchesAndKeepsTheAdd() async throws {
        let shelf = try twoServers()
        await shelf.start()
        shelf.beginAdding()
        XCTAssertNotNil(shelf.adding)
        await shelf.tapped(payload(from: Self.bCookie))
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertNotNil(shelf.adding, "the tap closed the add screen")
        XCTAssertEqual(shelf.list.ids.count, 2, "the candidate is not in the list until it pairs")
        shelf.cancelAdding()
    }

    /// A tap of a server during its Disconnect: once it left the list, the tap opens nothing.
    func testATapOfAServerThatLeftOpensNothing() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        await shelf.disconnect(b)
        await shelf.tapped(payload(from: Self.bCookie))
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        XCTAssertNil(shelf.active.push.open)
    }

    /// The names in the alerts and notes: each names the server that it is about.
    func testTheNamesInTheAlertsAndNotes() {
        XCTAssertEqual(ServerShelf.nodeStaysText("Studio"),
                       "The built-in Tailscale stays on for your other servers. Studio may still be reachable from this iPhone on your tailnet. To end that, remove this iPhone in the Tailscale admin console.")
        XCTAssertEqual(ServerName.takenText("Studio"), "Another server has the name Studio. Choose another name.")
        XCTAssertEqual(SettingsModel.otherServerText("Studio"), "That address is another server in the app: Studio.")
        XCTAssertEqual(ServerAdding.alreadyAddedText("Studio"), "This server is in the app already, as Studio.")
    }

    // MARK: - Rename

    func testRenameKeepsNamesUnique() throws {
        let shelf = try twoServers()
        XCTAssertEqual(shelf.rename(b, to: "mac MINI"), ServerName.takenText("mac MINI"))
        XCTAssertEqual(shelf.name(of: b), "Studio")
        XCTAssertNil(shelf.rename(b, to: "  Render box "))
        XCTAssertEqual(shelf.name(of: b), "Render box")
        XCTAssertNil(shelf.rename(b, to: ""))                       // an empty field keeps the name shown now
        XCTAssertEqual(ServerStorage(id: b, roots: roots)?.ownerName, "Render box")
        XCTAssertNil(shelf.rename(ServerID.first, to: "Office"))
        XCTAssertEqual(shelf.active.macName, "Office")
    }

    // MARK: - Disconnect and remove

    func testDisconnectOfAServerThatIsNotActive() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        let other = try XCTUnwrap(ServerStorage(id: b, roots: roots))
        try FileManager.default.createDirectory(at: other.mediaURL, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: other.mediaURL.appendingPathComponent("a.png"))
        await shelf.disconnect(b)
        XCTAssertTrue(try XCTUnwrap(wires[b]).requests.contains("DELETE /api/access/devices/dev-studio1"), "\(wires[b]!.requests)")
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        XCTAssertNil(stores["dispatch.access.\(b)"]?.read())
        XCTAssertNil(other.defaults.string(forKey: AppModel.addressKey))
        XCTAssertFalse(FileManager.default.fileExists(atPath: other.mediaURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(other.folder).path))
        // The active server is untouched.
        XCTAssertEqual(stores["dispatch.access"]?.read(), Self.mainCookie)
        XCTAssertEqual(shelf.active.phase, .ready)
        noWrongCookie()
    }

    /// Two servers with tailnet addresses, the built-in node on and signed in, `main` on screen on the node's route.
    private func twoTailnetServersOnTheNode() async throws -> (ServerShelf, CountingNodeRoute) {
        let (shelf, route, _) = try await twoTailnetServersWithTheirNode()
        return (shelf, route)
    }

    private func twoTailnetServersWithTheirNode() async throws -> (ServerShelf, CountingNodeRoute, TestTailscaleNode) {
        let tailnetB = "http://studio.tail1a2b.ts.net:3456"
        wires[b] = ServerWire(scene: "studio", host: "studio.tail1a2b.ts.net", cookie: Self.bCookie, deviceId: "dev-studio1",
                              store: store("dispatch.access.\(b)"))
        let shelf = try twoServers()
        try XCTUnwrap(ServerStorage(id: b, roots: roots)).defaults.set(tailnetB, forKey: AppModel.addressKey)
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots))
        main.defaults.set(true, forKey: TailscaleController.wantedKey)
        main.defaults.set(true, forKey: TailscaleController.signedInKey)
        let route = CountingNodeRoute()
        let node = TestTailscaleNode(runs: true)
        shelf.makeTailscale = { env in (TailscaleController(node: node, defaults: env.defaults), route) }
        await shelf.start()
        await waitFor(.seconds(5)) { shelf.active.clientRouteKind == .tailscale }
        XCTAssertEqual(shelf.active.clientRouteKind, .tailscale, "the node did not come up")
        return (shelf, route, node)
    }

    /// Review 3, E1: the active server is not paired at launch, so no model made the node; "Remove" of the last
    /// tailnet server makes the node from its state on disk and signs it out. With no state, no node is made.
    func testRemovingTheLastTailnetServerSignsOutANodeThatWasNotMade() async throws {
        try await removeTheLastTailnetServerWithNoNodeMade(stateOnDisk: true)
    }

    func testWithNoNodeStateNoNodeIsMadeToSignOut() async throws {
        try await removeTheLastTailnetServerWithNoNodeMade(stateOnDisk: false)
    }

    private func removeTheLastTailnetServerWithNoNodeMade(stateOnDisk: Bool) async throws {
        let shelf = try twoServers()
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots))
        store(main.credentialService).clear()
        main.defaults.set(true, forKey: TailscaleController.wantedKey)
        main.defaults.set(true, forKey: TailscaleController.signedInKey)
        let node = TestTailscaleNode(runs: true)
        var made = 0
        shelf.makeTailscale = { env in made += 1; return (TailscaleController(node: node, defaults: env.appDefaults), CountingNodeRoute()) }
        shelf.nodeStateOnDisk = { stateOnDisk }
        await shelf.start()
        XCTAssertEqual(made, 0, "a model made the node")
        shelf.remove(ServerID.first)
        XCTAssertEqual(made, stateOnDisk ? 1 : 0, "the removal made a node")   // before the next server's start runs
        if stateOnDisk { await shelf.nodeSignOut?.value }
        let signOuts = await node.signOuts
        XCTAssertEqual(signOuts, stateOnDisk ? 1 : 0)
    }

    /// The node's sign-out gives no answer in time: the owner hears to remove the node in the admin console.
    func testANodeSignOutWithNoAnswerSaysRemoveItInTheAdminConsole() async throws {
        let (shelf, _, node) = try await twoTailnetServersWithTheirNode()
        try XCTUnwrap(ServerStorage(id: b, roots: roots)).defaults.set(Self.bAddress, forKey: AppModel.addressKey)
        await node.holdSignOut()
        shelf.nodeSignOutSleep = { _ in }                    // the limit passes at once
        await shelf.disconnect(ServerID.first)
        await shelf.nodeSignOut?.value
        XCTAssertEqual(shelf.notice, TailscaleController.removeInAdminText)
        await node.releaseSignOut()
    }

    /// Review A9 and review 1, finding 10: a Disconnect of a server that is not the last one on the node signs the node
    /// out nowhere and keeps the notification registration; the owner hears that the node stays.
    func testADisconnectOfANonLastServerLeavesTheNodeOn() async throws {
        let (shelf, _, node) = try await twoTailnetServersWithTheirNode()
        XCTAssertFalse(shelf.active.push.isLastServer(), "the APNs registration would go")
        await shelf.disconnect(ServerID.first)
        let signOuts = await node.signOuts
        XCTAssertEqual(signOuts, 0)
        XCTAssertEqual(shelf.notice, ServerShelf.nodeStaysText("Mac mini"))
    }

    /// The same for a revoke of the active server: no sign-out, and the "node stays" line.
    func testARevokeOfTheActiveServerKeepsTheNodeForTheOther() async throws {
        let (shelf, _, node) = try await twoTailnetServersWithTheirNode()
        let wire = try XCTUnwrap(wires[ServerID.first])
        wire.holdWhoami()
        wire.releaseWhoami(with401: true)
        await shelf.active.check()
        await waitFor(.seconds(3)) { shelf.notice != nil }
        XCTAssertEqual(shelf.active.phase, .pairing(address: Self.mainAddress))
        let signOuts = await node.signOuts
        XCTAssertEqual(signOuts, 0)
        XCTAssertEqual(shelf.notice, ServerShelf.nodeStaysText("Mac mini"))
    }

    /// Review 1, finding 10: the node rule counts only the servers that the node can reach (a tailnet address); the
    /// APNs rule counts every paired server.
    func testTheNodeRuleNeedsAnotherTailnetServer() throws {
        let shelf = try twoServers()                        // Studio is https: the node is not for it
        XCTAssertTrue(shelf.active.isLastServer())
        XCTAssertFalse(shelf.active.push.isLastServer())
        XCTAssertFalse(shelf.usesTheNode(b))
        XCTAssertTrue(shelf.usesTheNode(ServerID.first))
    }

    /// Review 1, finding 10: removing an https server shows no "node stays" line.
    func testRemovingAServerOffTheTailnetSaysNothingOfTheNode() async throws {
        let (shelf, _, _) = try await twoTailnetServersWithTheirNode()
        try XCTUnwrap(ServerStorage(id: b, roots: roots)).defaults.set(Self.bAddress, forKey: AppModel.addressKey)
        await shelf.disconnect(b)
        XCTAssertNil(shelf.notice)
    }

    /// Review 1, finding 1: after a switch the new server takes the node that is up already (no `onChange` comes).
    func testASwitchWithTheNodeUpTakesTheNode() async throws {
        let (shelf, _) = try await twoTailnetServersOnTheNode()
        shelf.switchTo(b)
        await waitFor(.seconds(5)) { shelf.active.clientRouteKind == .tailscale }
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertEqual(shelf.active.clientRouteKind, .tailscale, "Studio stays on the direct route")
        noWrongCookie()
    }

    /// Review 1, finding 1: the same after a removal that puts the other server on screen.
    func testARemovalWithTheNodeUpPutsTheNextServerOnTheNode() async throws {
        let (shelf, _) = try await twoTailnetServersOnTheNode()
        await shelf.disconnect(ServerID.first)
        await waitFor(.seconds(5)) { shelf.active.environment.serverId == self.b && shelf.active.clientRouteKind == .tailscale }
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertEqual(shelf.active.clientRouteKind, .tailscale, "Studio stays on the direct route")
    }

    /// Review B: the DELETEs of a tailnet server that is not active take the built-in node's route (the one node of the
    /// shelf), not the direct route.
    func testTheDeletesOfATailnetServerThatIsNotActiveTakeTheNode() async throws {
        let (shelf, route) = try await twoTailnetServersOnTheNode()
        let before = route.reads
        await shelf.disconnect(b)
        XCTAssertGreaterThan(route.reads, before, "the removal did not read the node's route")
        XCTAssertTrue(try XCTUnwrap(wires[b]).requests.contains("DELETE /api/access/devices/dev-studio1"), "\(wires[b]!.requests)")
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        noWrongCookie()
    }

    func testDisconnectOfTheActiveServerMovesToTheOther() async throws {
        let shelf = try twoServers()
        await shelf.start()
        let main = shelf.active
        await connected(main)
        await shelf.disconnect(ServerID.first)
        XCTAssertNil(shelf.noAnswer, "\(wires[ServerID.first]!.requests)")
        XCTAssertTrue(main.stopped)
        XCTAssertEqual(shelf.list.ids, [b])
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertNil(stores["dispatch.access"]?.read())
        XCTAssertNil(roots.appDefaults.string(forKey: AppModel.addressKey), "main's keys stay in the app's defaults")
        await connected(shelf.active)
        noWrongCookie()
    }

    func testDisconnectOfTheLastServerKeepsTheRecord() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await shelf.disconnect(b)
        await shelf.disconnect(ServerID.first)
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        XCTAssertEqual(shelf.active.phase, .pairing(address: Self.mainAddress))
    }

    /// Security 7.7 and review A9: the APNs registration goes only with the last paired server; the node goes only
    /// with the last paired server that has a tailnet address (Studio is https here).
    func testTheLastServerRule() throws {
        let shelf = try twoServers()
        XCTAssertFalse(shelf.isLast(except: ServerID.first))
        XCTAssertFalse(shelf.active.push.isLastServer())
        XCTAssertTrue(shelf.active.isLastServer(), "the node stays for an https server")
        try XCTUnwrap(ServerStorage(id: b, roots: roots)).defaults.set("http://studio.tail1a2b.ts.net:3456", forKey: AppModel.addressKey)
        XCTAssertFalse(shelf.active.isLastServer())
        stores["dispatch.access.\(b)"]?.clear()
        XCTAssertTrue(shelf.isLast(except: ServerID.first))
        XCTAssertTrue(shelf.active.isLastServer())
    }

    // MARK: - The launch sweep (review 1, findings 2 and 7)

    /// A server folder, Outbox file and credential of `id`, as a pairing leaves them.
    private func leaveFiles(of id: String, cookie: String) throws -> ServerStorage {
        let s = try XCTUnwrap(ServerStorage(id: id, roots: roots))
        s.makeFolders()
        try Data("x".utf8).write(to: s.cacheURL)
        try store(s.credentialService).write(cookie)
        return s
    }

    func testTheSweepKeepsTheServersOfTheList() async throws {
        let shelf = try twoServers()
        let other = try leaveFiles(of: b, cookie: Self.bCookie)
        await shelf.start()
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.cacheURL.path))
        XCTAssertEqual(stores["dispatch.access.\(b)"]?.read(), Self.bCookie)
        XCTAssertEqual(stores["dispatch.access"]?.read(), Self.mainCookie)
    }

    func testTheSweepRemovesAServerThatIsNotInTheList() async throws {
        let shelf = try twoServers()
        let orphan = "c0c0c0c0-0000-4000-8000-000000000003"
        let gone = try leaveFiles(of: orphan, cookie: "v2.dev-orphan1.sig")
        await shelf.start()
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(gone.folder).path))
        XCTAssertNil(stores["dispatch.access.\(orphan)"]?.read())
        XCTAssertEqual(stores["dispatch.access.\(b)"]?.read(), Self.bCookie)
    }

    // MARK: The trust rule of the list (review 2, N1 to N3; `ServerShelf.ListRead`)

    /// Never written: an install from before the list. No trace of an added server: the list is trusted and written
    /// (`[main]`) at once, so "never written" does not last.
    func testANeverWrittenListIsTrustedAndWritten() async throws {
        XCTAssertNil(roots.appDefaults.object(forKey: ServerShelf.idsKey))
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first])
        await shelf.start()
        shelf.beginAdding()
        XCTAssertNotNil(shelf.adding, "an add from a trusted list")
        shelf.cancelAdding()
    }

    /// Written and read: a value of the list is real by itself, also when the protected-data test says no (review 2,
    /// N2 part 1: a locked iPhone, a value that the process read before).
    func testAListThatWasReadIsTrustedWithoutTheProtectedDataTest() async throws {
        _ = try twoServers()
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
    }

    /// No value, but a credential of an added server: the list is "not readable", never "never written" (review 2,
    /// N2 part 2). Nothing is saved and nothing is swept.
    /// Review 3, B1: a credential alone (the Keychain keeps it after an uninstall) is no trace: the list is "never
    /// written", it is written, and the sweep of the second launch removes the credential.
    func testACredentialAloneIsNoTraceAndGoesAtTheSecondLaunch() async throws {
        let orphan = "c0c0c0c0-0000-4000-8000-000000000003"
        try store("dispatch.access.\(orphan)").write("v2.dev-orphan1.sig")
        let first = ServerShelf(source: source, relay: PushRelay())
        XCTAssertTrue(first.listTrusted)
        XCTAssertFalse(first.showsListProblem)
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first])
        await first.start()
        XCTAssertNotNil(stores["dispatch.access.\(orphan)"]?.read(), "the first launch sweeps from a list that it did not read")
        first.beginAdding()
        XCTAssertNotNil(first.adding, "no add")
        first.cancelAdding()
        let second = ServerShelf(source: source, relay: PushRelay())
        await second.start()
        XCTAssertNil(stores["dispatch.access.\(orphan)"]?.read(), "the orphan credential stayed")
    }

    /// An added server as the disk keeps it with no list: its suite (with an address and a name), its folder, its
    /// cache and its Outbox, and (when `credential`) its sign-in. Waits until the suite file is on disk.
    private func serverOnDiskWithNoList(_ id: String, name: String, credential: Bool) async throws -> ServerStorage {
        let s = try XCTUnwrap(ServerStorage(id: id, roots: roots))
        s.makeFolders()
        try Data("cache".utf8).write(to: s.cacheURL)
        let outbox = URL(fileURLWithPath: s.cacheURL.deletingPathExtension().path + "-outbox", isDirectory: true)
        try FileManager.default.createDirectory(at: outbox, withIntermediateDirectories: true)
        try Data("o".utf8).write(to: outbox.appendingPathComponent("1.json"))
        s.defaults.set(Self.bAddress, forKey: AppModel.addressKey)
        s.defaults.set(name, forKey: AppModel.macNameOverrideKey)
        if credential { try store(s.credentialService).write("v2.dev-onDisk1.sig") }
        let file = ServerStorage.preferencesFolder.appendingPathComponent("\(try XCTUnwrap(s.suiteName)).plist")
        await waitFor(.seconds(3)) { FileManager.default.fileExists(atPath: file.path) }
        XCTAssertTrue(roots.suiteNames().contains(try XCTUnwrap(s.suiteName)), "the directory read did not find the suite")
        return s
    }

    private func mainWithACredential() throws -> ServerStorage {
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots))
        main.defaults.set(Self.mainAddress, forKey: AppModel.addressKey)
        try store(main.credentialService).write(Self.mainCookie)
        return main
    }

    /// Review 4, F2: no list, and B on disk with its sign-in. The line shows; "Restore the servers" removes nothing:
    /// the list is `[main, B]`, B is paired, and B's sign-in, suite, folder, cache and Outbox all stay. The model on
    /// screen is made again (F5).
    func testRestoreTheServersRebuildsTheListAndRemovesNothing() async throws {
        let main = try mainWithACredential()
        let s = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        let file = ServerStorage.preferencesFolder.appendingPathComponent("\(try XCTUnwrap(s.suiteName)).plist")
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertTrue(shelf.showsListProblem)
        await shelf.start()
        shelf.beginAdding()
        XCTAssertNil(shelf.adding, "an add from a list that was not read")
        let before = shelf.active
        XCTAssertFalse(shelf.needsRelaunch, "an unlocked launch")
        await shelf.restoreTheServers()
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertFalse(shelf.showsListProblem)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first, b])
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        XCTAssertFalse(shelf.active === before, "the model on screen was not made again")
        let row = try XCTUnwrap(shelf.rows.first { $0.id == b })
        XCTAssertEqual(row.name, "Studio")
        XCTAssertFalse(row.lostPairing)
        XCTAssertEqual(stores[s.credentialService]?.read(), "v2.dev-onDisk1.sig")
        XCTAssertEqual(stores[main.credentialService]?.read(), Self.mainCookie)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), "the suite file went")
        XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(s.folder).path), "the folder went")
        XCTAssertTrue(FileManager.default.fileExists(atPath: s.cacheURL.path), "the cache went")
        XCTAssertTrue(FileManager.default.fileExists(atPath: s.cacheURL.deletingPathExtension().path + "-outbox/1.json"), "the Outbox went")
        shelf.beginAdding()
        XCTAssertNotNil(shelf.adding)
        shelf.cancelAdding()
    }

    /// Review 5, R5-6: a restore whose model shows the pairing screen (no Chat) leaves no flag: a later Chat does not
    /// open the Connection sheet by itself. A restore whose model shows Chat sets it one time.
    func testARestoreFromThePairingScreenLeavesNoFlagToReopenTheConnection() async throws {
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        await shelf.start()
        XCTAssertNotEqual(shelf.active.phase, .ready, "main is not paired: the pairing screen shows")
        await shelf.restoreTheServers()
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertNotEqual(shelf.active.phase, .ready)
        shelf.switchTo(b)
        XCTAssertEqual(shelf.active.phase, .ready)
        XCTAssertFalse(shelf.takeReopenConnection(), "the Connection sheet opens by itself at a later Chat")
    }

    func testARestoreThatShowsChatReopensTheConnectionOneTime() async throws {
        _ = try mainWithACredential()
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        await shelf.start()
        await shelf.restoreTheServers()
        XCTAssertEqual(shelf.active.phase, .ready)
        XCTAssertTrue(shelf.takeReopenConnection())
        XCTAssertFalse(shelf.takeReopenConnection())
    }

    /// Review 6, R6-1, in the app's order: the shelf is made locked, the owner unlocks, `start()` runs, and the list is
    /// still not readable. Nothing may write: Restore, the pairing of `main`, an add, a removal and a Disconnect all do
    /// nothing, and every record stays.
    func testAProcessThatStartedLockedWithAnUnreadableListChangesNothing() async throws {
        let main = try XCTUnwrap(ServerStorage(id: ServerID.first, roots: roots))
        try store(main.credentialService).write(Self.mainCookie)               // its address reads as absent
        let s = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        try FileManager.default.createDirectory(at: main.cacheURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("main".utf8).write(to: main.cacheURL)
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        dataAvailable = true
        await shelf.start()
        XCTAssertTrue(shelf.madeLocked)
        XCTAssertTrue(shelf.showsListProblem)
        XCTAssertTrue(shelf.needsRelaunch)
        let model = shelf.active
        await shelf.restoreTheServers()
        XCTAssertNil(roots.appDefaults.object(forKey: ServerShelf.idsKey), "the list was written")
        XCTAssertNil(roots.appDefaults.object(forKey: ServerShelf.activeKey), "the active server was written")
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertTrue(shelf.needsRelaunch, "the state ended")
        XCTAssertTrue(shelf.active === model, "the model was made again")
        XCTAssertFalse(model.stopped)
        // The pairing of `main` with a valid code: refused before any request.
        let wire = try XCTUnwrap(wires[ServerID.first])
        let before = wire.requests.count
        do {
            try await shelf.active.pair(address: DaemonAddress(Self.mainAddress)!, code: "ABCD2345")
            XCTFail("the pairing of main went on")
        } catch {
            XCTAssertEqual(error as? AppModel.PairingProblem, .needsRelaunch)
        }
        XCTAssertEqual(wire.requests.count, before, "a request went: \(wire.requests.dropFirst(before))")
        XCTAssertEqual(AppModel.pairingMessage(for: AppModel.PairingProblem.needsRelaunch, address: DaemonAddress(Self.mainAddress)!), ServerShelf.relaunchMessage)
        shelf.beginAdding()
        XCTAssertNil(shelf.adding, "an add began")
        XCTAssertTrue(shelf.protectsMain(ServerID.first))
        XCTAssertFalse(shelf.protectsMain(b))
        shelf.remove(ServerID.first)
        await shelf.disconnect(ServerID.first)
        // A rename writes a setting, so it is refused too: this process must write nothing that it could not read.
        let nameBefore = shelf.name(of: ServerID.first)
        XCTAssertEqual(shelf.rename(ServerID.first, to: "Written while locked"), ServerShelf.relaunchMessage)
        XCTAssertEqual(shelf.name(of: ServerID.first), nameBefore, "a rename was saved")
        XCTAssertNil(roots.appDefaults.string(forKey: AppModel.macNameOverrideKey), "a rename wrote the settings")
        XCTAssertEqual(stores[main.credentialService]?.read(), Self.mainCookie, "main's credential changed")
        XCTAssertTrue(FileManager.default.fileExists(atPath: main.cacheURL.path), "main's cache was wiped")
        XCTAssertEqual(stores[s.credentialService]?.read(), "v2.dev-onDisk1.sig")
        XCTAssertEqual(s.address, Self.bAddress)
        XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(s.folder).path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: s.cacheURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: s.cacheURL.deletingPathExtension().path + "-outbox/1.json"))
        XCTAssertEqual(ServerShelf.relaunchTitle, "Close Dispatch and open it again")
        XCTAssertEqual(ServerShelf.relaunchMessage, "Dispatch cannot read its settings in this session. Close the app in the app switcher, then open it again. Nothing is removed.")

        // The NEXT launch (after the first unlock) on the same roots: the defaults are really lost. No loop: the
        // rebuild runs, B comes back paired, nothing is removed, and `main` can pair.
        let next = ServerShelf(source: source, relay: PushRelay())
        await next.start()
        XCTAssertFalse(next.madeLocked)
        XCTAssertTrue(next.showsListProblem)
        XCTAssertFalse(next.needsRelaunch)
        XCTAssertFalse(next.protectsMain(ServerID.first))
        await next.restoreTheServers()
        XCTAssertTrue(next.listTrusted)
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first, b])
        XCTAssertFalse(try XCTUnwrap(next.rows.first { $0.id == b }).lostPairing)
        XCTAssertEqual(stores[s.credentialService]?.read(), "v2.dev-onDisk1.sig")
        XCTAssertEqual(stores[main.credentialService]?.read(), Self.mainCookie)
        let sent = wire.requests.count
        do { try await next.active.pair(address: DaemonAddress(Self.mainAddress)!, code: "ABCD2345") } catch {
            XCTAssertNotEqual(error as? AppModel.PairingProblem, .needsRelaunch, "the pairing of main was refused")
        }
        XCTAssertTrue(wire.requests.dropFirst(sent).contains("POST /api/access/login"), "the pairing of main sent no sign-in")
    }

    /// Review 6, R6-1: the normal prewarm. The shelf is made locked and the list is readable at the start: no line, no
    /// `needsRelaunch`.
    func testAPrewarmWhoseListIsReadableAtTheStartDoesNotNeedARelaunch() async throws {
        _ = try mainWithACredential()
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        dataAvailable = true
        roots.appDefaults.set([ServerID.first], forKey: ServerShelf.idsKey)
        await shelf.start()
        XCTAssertTrue(shelf.madeLocked)
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertFalse(shelf.showsListProblem)
        XCTAssertFalse(shelf.needsRelaunch)
        XCTAssertFalse(shelf.protectsMain(ServerID.first))
    }

    /// Review 6, R6-1 (case c): an unlocked launch, `main` never paired (no credential, no address) and B paired: the
    /// rebuild goes on as before, and no action of `main` is held back.
    func testRestoreTheServersRebuildsWhenMainWasNeverPaired() async throws {
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        await shelf.start()
        XCTAssertFalse(shelf.needsRelaunch)
        XCTAssertFalse(shelf.protectsMain(ServerID.first))
        await shelf.restoreTheServers()
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first, b])
        XCTAssertFalse(shelf.protectsMain(ServerID.first))
    }

    /// Review 4, F2: a server on disk with no sign-in comes back "Not paired"; a folder with an invalid id and a suite
    /// with no address do not come back, and the action removes neither.
    func testRestoreTheServersBringsBackAServerWithNoSignInAsNotPaired() async throws {
        let main = try mainWithACredential()
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: false)
        let noAddress = "e0e0e0e0-0000-4000-8000-000000000006"
        let n = try XCTUnwrap(ServerStorage(id: noAddress, roots: roots))
        n.defaults.set("Nothing", forKey: AppModel.macNameOverrideKey)
        n.makeFolders()
        let invalid = roots.support.appendingPathComponent("servers/not-an-id", isDirectory: true)
        try FileManager.default.createDirectory(at: invalid, withIntermediateDirectories: true)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        await shelf.start()
        await shelf.restoreTheServers()
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        XCTAssertTrue(try XCTUnwrap(shelf.rows.first { $0.id == b }).lostPairing)
        XCTAssertEqual(stores[main.credentialService]?.read(), Self.mainCookie, "main's sign-in went")
        XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(n.folder).path), "the action removed a folder")
        XCTAssertTrue(FileManager.default.fileExists(atPath: invalid.path), "the action removed a folder")
    }

    /// Review 4, F2: the list became readable between the line and the tap: the real list is used, nothing is rebuilt.
    func testRestoreTheServersUsesAListThatIsReadableNow() async throws {
        _ = try mainWithACredential()
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        let third = "f0f0f0f0-0000-4000-8000-000000000007"
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertTrue(shelf.showsListProblem)
        roots.appDefaults.set([ServerID.first, b, third], forKey: ServerShelf.idsKey)     // the real list, readable now
        roots.appDefaults.set(ServerID.first, forKey: ServerShelf.activeKey)
        await shelf.restoreTheServers()
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first, b, third], "the list was rewritten")
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b, third])
        XCTAssertFalse(shelf.showsListProblem)
    }

    /// Review 4, F5: a model made before the first unlock is made again at the unlock, also when the list stays not
    /// readable.
    func testTheModelOfALockedLaunchIsMadeAgainAtTheUnlock() async throws {
        // The app's order (review 5, R5-1): a launch in the background before the first unlock starts the shelf while
        // locked; the unlock comes after the start (`DispatchApp` drops it before).
        _ = try mainWithACredential()
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        let before = shelf.active
        await shelf.start()
        XCTAssertTrue(shelf.active === before, "a start while locked made the model again")
        dataAvailable = true
        await shelf.protectedDataBecameAvailable()
        XCTAssertFalse(shelf.listTrusted, "the list became trusted with no value")
        XCTAssertTrue(shelf.showsListProblem)
        XCTAssertFalse(shelf.active === before, "the model of the locked launch stayed")
        XCTAssertTrue(before.stopped)
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        let remade = shelf.active
        await shelf.protectedDataBecameAvailable()
        XCTAssertTrue(shelf.active === remade, "a second unlock made the model again")
        XCTAssertFalse(remade.stopped)
    }

    /// Review 5, R5-1, in the app's order: a prewarm makes the shelf locked; the owner unlocks, then opens the app
    /// (`start()` reads the list and makes the model); each later unlock leaves that model as it is.
    func testALaterUnlockDoesNotMakeAgainTheModelOfAPrewarm() async throws {
        _ = try mainWithACredential()
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        let prewarm = shelf.active
        XCTAssertFalse(shelf.listTrusted)
        dataAvailable = true
        await shelf.start()
        XCTAssertTrue(shelf.listTrusted)
        let opened = shelf.active
        XCTAssertFalse(opened === prewarm, "the start did not make the model of the prewarm again")
        XCTAssertTrue(prewarm.stopped)
        await shelf.protectedDataBecameAvailable()
        await shelf.protectedDataBecameAvailable()
        XCTAssertTrue(shelf.active === opened, "a later unlock made the model again (a call or a thread page would end)")
        XCTAssertFalse(opened.stopped)
    }

    /// Review 5, R5-1: the list stays unreadable at the start; the model of the locked launch is made again there, and
    /// a later unlock leaves it.
    func testAStartAfterTheUnlockMakesAgainTheModelOfALockedLaunchWhenTheListStaysUnreadable() async throws {
        _ = try mainWithACredential()
        _ = try await serverOnDiskWithNoList(b, name: "Studio", credential: true)
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        let prewarm = shelf.active
        dataAvailable = true
        await shelf.start()
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertTrue(shelf.showsListProblem)
        let opened = shelf.active
        XCTAssertFalse(opened === prewarm, "the model of the locked launch stayed")
        XCTAssertTrue(prewarm.stopped)
        XCTAssertEqual(opened.environment.serverId, ServerID.first)
        await shelf.protectedDataBecameAvailable()
        await shelf.protectedDataBecameAvailable()
        XCTAssertTrue(shelf.active === opened, "a later unlock made the model again")
        XCTAssertFalse(opened.stopped)
    }

    /// Review 5, R5-1: a launch with protected data available never makes its model again at an unlock.
    func testAnUnlockDoesNotMakeAgainAModelOfAnUnlockedLaunch() async throws {
        _ = try mainWithACredential()
        let shelf = ServerShelf(source: source, relay: PushRelay())
        let opened = shelf.active
        await shelf.start()
        await shelf.protectedDataBecameAvailable()
        XCTAssertTrue(shelf.active === opened)
        XCTAssertFalse(opened.stopped)
    }

    /// Review 3, B1: before the first unlock the line does not show (the owner cannot see the app then).
    func testTheLineDoesNotShowBeforeTheFirstUnlock() async throws {
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertFalse(shelf.showsListProblem)
        await shelf.restoreTheServers()
        XCTAssertFalse(shelf.listTrusted, "the way out ran before the unlock")
    }

    /// Review 3, B1: `remove()` leaves no suite file and no folder on disk (a removed server is no trace later).
    func testARemovedServerLeavesNoSuiteFileAndNoFolder() async throws {
        let id = "d0d0d0d0-0000-4000-8000-000000000005"
        let s = try XCTUnwrap(ServerStorage(id: id, roots: roots))
        s.makeFolders()
        try Data("x".utf8).write(to: s.cacheURL)
        s.defaults.set(Self.bAddress, forKey: AppModel.addressKey)
        let file = ServerStorage.preferencesFolder.appendingPathComponent("\(try XCTUnwrap(s.suiteName)).plist")
        await waitFor(.seconds(3)) { FileManager.default.fileExists(atPath: file.path) }
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
        s.remove()
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "the suite file stayed")
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(s.folder).path), "the folder stayed")
        XCTAssertFalse(ServerShelf.hasTraceOfAddedServers(roots))
    }

    /// The same with a folder of an added server only.
    func testNoListWithAFolderOfAnAddedServerIsNotTrusted() async throws {
        let orphan = "c0c0c0c0-0000-4000-8000-000000000003"
        let s = try XCTUnwrap(ServerStorage(id: orphan, roots: roots))
        s.makeFolders()
        try Data("x".utf8).write(to: s.cacheURL)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        await shelf.start()
        XCTAssertNil(roots.appDefaults.object(forKey: ServerShelf.idsKey))
        XCTAssertTrue(FileManager.default.fileExists(atPath: s.cacheURL.path))
    }

    /// No value and no protected data (a prewarm, no trace readable): not trusted. At the unlock with no trace it is
    /// "never written": trusted and written.
    func testNoListBeforeTheUnlockIsTrustedAtTheUnlock() async throws {
        dataAvailable = false
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        await shelf.start()
        XCTAssertNil(roots.appDefaults.object(forKey: ServerShelf.idsKey))
        dataAvailable = true
        await shelf.protectedDataBecameAvailable()
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first])
    }

    /// Review 2, N3: when the list becomes trusted the active model is made again: its settings (the owner's name)
    /// are read from the real defaults, not from the empty ones of the prewarm.
    func testTheModelOfThePrewarmIsMadeAgainAtTheUnlock() async throws {
        _ = try twoServers()
        dataAvailable = false
        appDefaults.locked = true
        let shelf = ServerShelf(source: source, relay: PushRelay())
        let first = shelf.active
        XCTAssertNotEqual(first.macName, "Mac mini", "the prewarm read the owner's name")
        await shelf.start()
        appDefaults.locked = false
        dataAvailable = true
        await shelf.protectedDataBecameAvailable()
        XCTAssertFalse(shelf.active === first, "the model of the prewarm stayed")
        XCTAssertTrue(first.stopped)
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        XCTAssertEqual(shelf.active.macName, "Mac mini")
    }

    /// Review 2, N1: while the list is not trusted a Reply, a tap, a banner and a foreground use no server.
    func testNothingRoutesWhileTheListIsNotTrusted() async throws {
        _ = try twoServers()
        dataAvailable = false
        appDefaults.locked = true
        let shelf = ServerShelf(source: source, relay: PushRelay())
        var strays: [[String]] = []
        shelf.removeStrays = { strays.append($0) }
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        // A Reply of Studio's untagged notification: with a short list "one server" would be main.
        await shelf.reply("for studio", payload: payload(from: nil), tasks: FakeBackgroundTasks())
        XCTAssertFalse(try XCTUnwrap(wires[ServerID.first]).requests.contains("POST /api/endless/send"), "the Reply went to main")
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["for studio"])
        // A tap of main's own tag: no navigation from a list that was not read.
        await shelf.tapped(payload(from: Self.mainCookie))
        XCTAssertNil(shelf.active.push.open)
        // A banner of Studio: shown (the app cannot tell).
        XCTAssertTrue(shelf.showsBanner(payload(from: Self.bCookie)))
        // A foreground: Studio's notifications are not taken for strays.
        await shelf.cameToForeground()
        XCTAssertEqual(strays, [])
        XCTAssertFalse(shelf.listTrusted)
        // The unlock: the routes work again.
        appDefaults.locked = false
        dataAvailable = true
        await shelf.cameToForeground()
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertEqual(strays.count, 1)
        XCTAssertEqual(strays.first?.count, 2, "both servers' tags")
    }

    /// Before the first unlock the list reads as empty: no sweep, no save of the short list. At the unlock the real
    /// list comes back, the server that was active comes on screen, and only then does the sweep run.
    /// Review 3, B2: the list becomes trusted through a route (no sweep then); an add starts and signs in; the unlock's
    /// late sweep keeps the server that is being added.
    func testALateSweepKeepsTheServerThatIsBeingAdded() async throws {
        _ = try twoServers()
        dataAvailable = false
        appDefaults.locked = true
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        await shelf.start()
        appDefaults.locked = false                            // the defaults read again, the probe still says "locked"
        _ = shelf.showsBanner(payload(from: Self.bCookie))  // a route reads the list again
        XCTAssertTrue(shelf.listTrusted)
        shelf.beginAdding()
        let m = try XCTUnwrap(shelf.adding)
        let candidate = try XCTUnwrap(ServerStorage(id: m.environment.serverId, roots: roots))
        try store(candidate.credentialService).write("v2.dev-new00001.sig")
        candidate.defaults.set("https://new.example.com", forKey: AppModel.addressKey)
        candidate.makeFolders()
        dataAvailable = true
        await shelf.protectedDataBecameAvailable()
        XCTAssertEqual(stores[candidate.credentialService]?.read(), "v2.dev-new00001.sig", "the sweep took the candidate's sign-in")
        XCTAssertEqual(candidate.address, "https://new.example.com")
        XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(candidate.folder).path))
        shelf.cancelAdding()
    }

    func testNothingIsSweptOrSavedBeforeTheFirstUnlock() async throws {
        _ = try twoServers(active: b)
        let other = try leaveFiles(of: b, cookie: Self.bCookie)
        let orphan = "c0c0c0c0-0000-4000-8000-000000000003"
        let gone = try leaveFiles(of: orphan, cookie: "v2.dev-orphan1.sig")
        dataAvailable = false
        appDefaults.locked = true
        let shelf = ServerShelf(source: source, relay: PushRelay())
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertEqual(shelf.list.ids, [ServerID.first])
        await shelf.start()
        shelf.beginAdding()
        XCTAssertNil(shelf.adding, "an add from a list that was not read")
        XCTAssertFalse(appDefaults.writesWhileLocked.contains(ServerShelf.idsKey), "the short list was saved")
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.cacheURL.path), "Studio's cache went")
        XCTAssertTrue(FileManager.default.fileExists(atPath: gone.cacheURL.path))
        // The unlock.
        appDefaults.locked = false
        dataAvailable = true
        await shelf.protectedDataBecameAvailable()
        XCTAssertTrue(shelf.listTrusted)
        XCTAssertEqual(shelf.list.ids, [ServerID.first, b])
        XCTAssertEqual(shelf.active.environment.serverId, b)
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.cacheURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(gone.folder).path), "the orphan stays after the unlock")
    }

    /// Finding 7: a removal of `main` that a stop cut short (the list was saved, the storage was not removed).
    func testTheSweepRemovesMainWhenTheListHasNoMain() async throws {
        _ = try twoServers(active: b)
        let main = try leaveFiles(of: ServerID.first, cookie: Self.mainCookie)
        roots.appDefaults.set([b], forKey: ServerShelf.idsKey)
        let shelf = ServerShelf(source: source, relay: PushRelay())
        await shelf.start()
        XCTAssertNil(stores["dispatch.access"]?.read(), "the credential of main stays")
        XCTAssertFalse(FileManager.default.fileExists(atPath: main.cacheURL.path))
        XCTAssertNil(roots.appDefaults.string(forKey: AppModel.addressKey))
        XCTAssertEqual(stores["dispatch.access.\(b)"]?.read(), Self.bCookie)
    }

    /// Finding 2 (a): "Add a server" writes the list before the candidate writes anything.
    func testAddWritesTheListFirst() async throws {
        let shelf = try twoServers()
        await shelf.start()
        roots.appDefaults.removeObject(forKey: ServerShelf.idsKey)
        shelf.beginAdding()
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [ServerID.first, b])
        shelf.cancelAdding()
    }

    /// Finding 9: the active server's environment cannot be made: the shelf shows another server of the list with its
    /// own storage, never the app's storage under the active server's id.
    func testAServerWithNoEnvironmentIsNotShownWithAnotherStorage() throws {
        _ = try twoServers(active: b)
        let inner = source
        let failing = ServerShelf.Source(roots: inner.roots) { [unowned self] storage in
            storage.id == self.b ? nil : inner.environment(storage)
        }
        let shelf = ServerShelf(source: failing, relay: PushRelay())
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        XCTAssertEqual(try shelf.active.environment.credentials.read(), Self.mainCookie)
        XCTAssertEqual(shelf.list.active, ServerID.first)
    }

    /// Review 2, note: no server of the list can be made: `main` of the same source (the test's store, not the
    /// Keychain), and the list is not trusted (never saved with a server that is not in it).
    func testNoServerOfTheListUsesMainOfTheSameSource() throws {
        _ = try twoServers(active: b)
        roots.appDefaults.set([b], forKey: ServerShelf.idsKey)
        let inner = source
        let failing = ServerShelf.Source(roots: inner.roots) { [unowned self] storage in
            storage.id == self.b ? nil : inner.environment(storage)
        }
        let shelf = ServerShelf(source: failing, relay: PushRelay())
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
        XCTAssertTrue(shelf.active.environment.credentials is MemoryCredentialStore, "the live Keychain")
        XCTAssertEqual(try shelf.active.environment.credentials.read(), Self.mainCookie)
        XCTAssertFalse(shelf.listTrusted)
        XCTAssertEqual(roots.appDefaults.stringArray(forKey: ServerShelf.idsKey), [b])
    }

    /// Review 2, note: the contract of the live probe. It answers true where its file can be read or written (after
    /// the first unlock, also when the iPhone is locked), and false where it cannot (as before the first unlock).
    func testTheProtectedDataProbe() throws {
        let folder = root.appendingPathComponent("probe", isDirectory: true)
        XCTAssertTrue(ProtectedDataProbe.firstUnlockDone(in: folder))
        XCTAssertTrue(FileManager.default.fileExists(atPath: folder.appendingPathComponent(ProtectedDataProbe.fileName).path))
        XCTAssertTrue(ProtectedDataProbe.firstUnlockDone(in: folder), "a second read")
        // A folder that cannot exist (its parent is a file): the probe can neither read nor write.
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let file = root.appendingPathComponent("a-file")
        try Data("x".utf8).write(to: file)
        XCTAssertFalse(ProtectedDataProbe.firstUnlockDone(in: file.appendingPathComponent("inside", isDirectory: true)))
    }

    /// Review 2, design 5: the shown address breaks after a dot, a slash and a port's colon; the value is unchanged.
    func testTheShownAddressBreaksAfterDotsAndSlashes() {
        let z = "\u{200B}"
        XCTAssertEqual(AddressText.breakable("https://studio.example.com/x"), "https://\(z)studio.\(z)example.\(z)com/\(z)x")
        XCTAssertEqual(AddressText.breakable("mini.tail1a2b.ts.net:3456"), "mini.\(z)tail1a2b.\(z)ts.\(z)net:\(z)3456")
        XCTAssertEqual(AddressText.breakable("mini.tail1a2b.ts.net:3456").replacingOccurrences(of: z, with: ""), "mini.tail1a2b.ts.net:3456")
    }

    func testResetStateRemovesEveryServer() throws {
        _ = try twoServers()
        let r = roots
        let other = try XCTUnwrap(ServerStorage(id: b, roots: r))
        other.makeFolders()
        ServerShelf.removeEveryServer(roots: r)
        XCTAssertNil(stores["dispatch.access"]?.read())
        XCTAssertNil(stores["dispatch.access.\(b)"]?.read())
        XCTAssertNil(r.appDefaults.stringArray(forKey: ServerShelf.idsKey))
        XCTAssertNil(other.defaults.string(forKey: AppModel.addressKey))
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(other.folder).path))
    }

    // MARK: - Notifications

    private func payload(from cookie: String?, kind: PushKind = .chat) -> PushPayload {
        PushPayload(kind: kind, url: "/chat", from: cookie.flatMap(PushFromTag.make(cookieValue:)))
    }

    /// Review 1, finding 5 (A3): the tap of a cold start, delivered before the shelf starts, picks its server before
    /// any model starts: the server that was active last gets no request.
    func testTheTapOfAColdStartPicksItsServerBeforeAnyStart() async throws {
        let shelf = try twoServers()
        await relay.tapped(payload(from: Self.bCookie))
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first, "the tap switched before the start")
        await shelf.start()
        XCTAssertEqual(shelf.active.environment.serverId, b)
        await connected(shelf.active)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(try XCTUnwrap(wires[ServerID.first]).requests, [], "main was started first")
        noWrongCookie()
    }

    /// Review 2, N6: the tap that the scene's connection options give (before SwiftUI's first task) picks its server
    /// before any start, and the same tap from the notification center's delegate later is not taken a second time.
    func testTheTapOfTheSceneOptionsPicksItsServerOneTime() async throws {
        let shelf = try twoServers()
        let at = Date(timeIntervalSince1970: 1_800_000_000)
        relay.launchedBy(payload(from: Self.bCookie), requestId: "req-1", date: at)
        await shelf.start()
        XCTAssertEqual(shelf.active.environment.serverId, b)
        await connected(shelf.active)
        XCTAssertEqual(try XCTUnwrap(wires[ServerID.first]).requests, [], "main was started first")
        // The same response through the delegate: nothing. Another tap: it goes.
        shelf.switchTo(ServerID.first)
        await relay.tapped(payload(from: Self.bCookie), requestId: "req-1", date: at)
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first, "the launch tap was taken twice")
        await relay.tapped(payload(from: Self.bCookie), requestId: "req-2")
        XCTAssertEqual(shelf.active.environment.serverId, b)
    }

    /// Review 3: the scene delegate's rule. A plain tap of the launch waits for the shelf and picks its server; a Reply
    /// action of the launch does not go through it.
    func testTheSceneDelegateTakesOnlyAPlainTap() async throws {
        let shelf = try twoServers()
        let tag = try XCTUnwrap(PushFromTag.make(cookieValue: Self.bCookie))
        let info: [AnyHashable: Any] = ["dispatch": ["kind": "chat", "url": "/chat", "from": tag]]
        XCTAssertEqual(PushPayload(userInfo: info).from, tag)
        LaunchSceneDelegate.take(action: PushCategories.replyAction, userInfo: info, requestId: "r1", date: nil, relay: relay)
        LaunchSceneDelegate.take(action: UNNotificationDismissActionIdentifier, userInfo: info, requestId: "r1", date: nil, relay: relay)
        await shelf.start()
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first, "a Reply or a dismiss became a tap")
        let other = PushRelay()
        LaunchSceneDelegate.take(action: UNNotificationDefaultActionIdentifier, userInfo: info, requestId: "r2", date: nil, relay: other)
        let shelf2 = ServerShelf(source: source, relay: other)
        await shelf2.start()
        XCTAssertEqual(shelf2.active.environment.serverId, b, "the plain tap of the launch did not pick its server")
    }

    /// Review 3, C1: a request id is the collapse id, and some kinds repeat it. A later tap with the same id routes:
    /// the launch's id is used one time, and its date must match.
    func testALaterTapWithTheSameRequestIdRoutes() async throws {
        let shelf = try twoServers()
        let at = Date(timeIntervalSince1970: 1_800_000_000)
        relay.launchedBy(payload(from: Self.bCookie), requestId: "account", date: at)
        await shelf.start()
        XCTAssertEqual(shelf.active.environment.serverId, b)
        await connected(shelf.active)
        // The next notification of the same kind, same id, a later date: it routes.
        shelf.switchTo(ServerID.first)
        await relay.tapped(payload(from: Self.bCookie), requestId: "account", date: at.addingTimeInterval(60))
        XCTAssertEqual(shelf.active.environment.serverId, b, "a later tap with the same id was dropped")
        // The delegate's copy of the launch tap after it was used once: it routes too (one use only).
        shelf.switchTo(ServerID.first)
        await relay.tapped(payload(from: Self.bCookie), requestId: "account", date: at)
        await relay.tapped(payload(from: Self.bCookie), requestId: "account", date: at)
        XCTAssertEqual(shelf.active.environment.serverId, b, "the second same tap was dropped")
    }

    /// After the start a tap goes to the router at once.
    func testATapAfterTheStartSwitchesAtOnce() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await relay.tapped(payload(from: Self.bCookie))
        XCTAssertEqual(shelf.active.environment.serverId, b)
    }

    func testATapOfAnotherServerSwitchesToIt() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await shelf.tapped(payload(from: Self.bCookie))
        XCTAssertEqual(shelf.active.environment.serverId, b)
        // A wrong tag and no tag (several servers): no switch.
        await shelf.tapped(payload(from: "v2.dev-main01.WRONG"))
        await shelf.tapped(payload(from: nil))
        XCTAssertEqual(shelf.active.environment.serverId, b)
        await shelf.tapped(payload(from: Self.mainCookie))
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first)
    }

    func testAReplyGoesToTheServerOfItsTagOnly() async throws {
        let shelf = try twoServers()
        await shelf.start()
        await connected(shelf.active)
        let tasks = FakeBackgroundTasks()
        await shelf.reply("to studio", payload: payload(from: Self.bCookie), tasks: tasks)
        XCTAssertTrue(try XCTUnwrap(wires[b]).requests.contains("POST /api/endless/send"), "\(wires[b]!.requests)")
        XCTAssertFalse(try XCTUnwrap(wires[ServerID.first]).requests.contains("POST /api/endless/send"))
        XCTAssertEqual(shelf.active.environment.serverId, ServerID.first, "a Reply switched the server")
        // A tag that no server makes (B's daemon with A's device id): nothing is sent, no draft gets it.
        let sendsA = wires[ServerID.first]!.requests.filter { $0 == "POST /api/endless/send" }.count
        let sendsB = wires[b]!.requests.filter { $0 == "POST /api/endless/send" }.count
        await shelf.reply("lost", payload: payload(from: "v2.dev-main01.FORGED"), tasks: tasks)
        await shelf.reply("lost too", payload: payload(from: nil), tasks: tasks)
        XCTAssertEqual(wires[ServerID.first]!.requests.filter { $0 == "POST /api/endless/send" }.count, sendsA)
        XCTAssertEqual(wires[b]!.requests.filter { $0 == "POST /api/endless/send" }.count, sendsB)
        XCTAssertNil(shelf.active.composerCache.value(ComposerModel.draftKey))
        XCTAssertEqual(shelf.unsentReplies.map(\.text), ["lost", "lost too"], "a second Reply replaced the first")
        XCTAssertEqual(shelf.unsentReply?.text, "lost")
        shelf.discardUnsent()
        XCTAssertEqual(shelf.unsentReply?.text, "lost too")
        shelf.discardUnsent()
        XCTAssertNil(shelf.unsentReply)
        noWrongCookie()
    }

    /// Review 1, finding 11 and the missing tests: the unsent Replies stay after a new launch; "Send to" sends the
    /// first to the server that the owner picks; a swipe down hides the sheet until the next foreground.
    func testUnsentRepliesStayAfterALaunchAndSendToThePickedServer() async throws {
        let shelf = try twoServers()
        await shelf.start()
        let tasks = FakeBackgroundTasks()
        await shelf.reply("first", payload: payload(from: nil), tasks: tasks)
        await shelf.reply("second", payload: payload(from: nil), tasks: tasks)
        shelf.showsUnsent = false                                    // the owner swiped the sheet down
        XCTAssertNil(shelf.unsentReply)
        await shelf.cameToForeground()
        XCTAssertEqual(shelf.unsentReply?.text, "first", "the sheet did not show again at the foreground")

        let again = ServerShelf(source: source, relay: relay)       // a new launch
        XCTAssertEqual(again.unsentReplies.map(\.text), ["first", "second"])
        XCTAssertEqual(again.unsentReply?.text, "first")
        await again.start()
        let sent = await again.sendUnsent(try XCTUnwrap(again.unsentReply), to: b)
        XCTAssertTrue(sent)
        await waitFor(.seconds(3)) { self.wires[self.b]!.requests.contains("POST /api/endless/send") }
        XCTAssertTrue(wires[b]!.requests.contains("POST /api/endless/send"), "\(wires[b]!.requests)")
        XCTAssertEqual(again.unsentReplies.map(\.text), ["second"])
        XCTAssertEqual(again.unsentReply?.text, "second")
        XCTAssertEqual(again.active.environment.serverId, ServerID.first, "Send to switched the server")
    }

    func testTheUnsentListHasALimit() async throws {
        let shelf = try twoServers()
        let tasks = FakeBackgroundTasks()
        for i in 0..<(ServerShelf.unsentLimit + 3) { await shelf.reply("r\(i)", payload: payload(from: nil), tasks: tasks) }
        XCTAssertEqual(shelf.unsentReplies.count, ServerShelf.unsentLimit)
        XCTAssertEqual(shelf.unsentReplies.first?.text, "r3")
    }

    func testABannerOfAnUnknownTagNeverShows() throws {
        let shelf = try twoServers()
        XCTAssertFalse(shelf.showsBanner(payload(from: "v2.dev-other01.sig")))
        XCTAssertTrue(shelf.showsBanner(payload(from: Self.bCookie)))
    }

    // MARK: - One factory (review A7)

    /// `DaemonClient(` is made in one place of the app: `AppEnvironment.makeClient`.
    func testOneFactoryMakesEveryClient() throws {
        let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        // Every form of a maker: `DaemonClient(`, `DaemonClient.init(`, and `.init(` with the type before it.
        // Also a bare `.init(address:` or `Self(address:` with the client's own first labels (an inferred type).
        let makers = try NSRegularExpression(pattern: #"DaemonClient\s*(\.\s*init\s*)?\(|:\s*DaemonClient\??\s*=\s*\.init\(|(\.init|\bSelf)\s*\(\s*address:\s*[^,]*,\s*credentials:"#)
        for form in ["let c = DaemonClient(address: a", "let c = DaemonClient.init(address: a", "let c: DaemonClient = .init(address: a",
                     "var c: DaemonClient? = .init(address: a", "return .init(address: a, credentials: s", "Self(address: a, credentials: s"] {
            XCTAssertNotNil(makers.firstMatch(in: form, range: NSRange(form.startIndex..., in: form)), "the scan misses: \(form)")
        }
        for other in ["PairingInput.init(address: a, code: c)", "let c: DaemonClient? = nil", "// DaemonClient(address:"] where !other.hasPrefix("//") {
            XCTAssertNil(makers.firstMatch(in: other, range: NSRange(other.startIndex..., in: other)), "the scan is too wide: \(other)")
        }
        func scan(_ folder: URL) throws -> [String] {
            let files = try XCTUnwrap(FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
            XCTAssertGreaterThan(files.count, 10, folder.path)
            var found: [String] = []
            for f in files {
                let text = try String(contentsOf: f, encoding: .utf8)
                for (n, line) in text.components(separatedBy: "\n").enumerated() {
                    let code = line.trimmingCharacters(in: .whitespaces)
                    guard !code.hasPrefix("//"), !code.hasPrefix("///") else { continue }
                    if makers.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil { found.append("\(f.lastPathComponent):\(n + 1)") }
                }
            }
            return found
        }
        // The app: the factory of `AppEnvironment` only.
        let app = try scan(here.appendingPathComponent("App"))
        XCTAssertEqual(app.count, 1, "\(app)")
        XCTAssertTrue(app.first?.hasPrefix("AppEnvironment.swift") == true, "\(app)")
        // The kit: only the files that the factory calls or that make a client of a client (allowed list).
        let kit = try scan(here.appendingPathComponent("DispatchKit/Sources"))
        let allowed: Set<String> = []                                  // the kit makes no client today
        XCTAssertEqual(Set(kit.map { String($0.split(separator: ":")[0]) }).subtracting(allowed), [], "\(kit)")
    }
}


/// The app's defaults before the first unlock: every read gives nothing, and a write while locked is counted (and
/// dropped), as iOS does with a file that it cannot open yet.
/// A credential store that can lose its value right after the first write (review 2, N7: `cancelAdding` clears it in
/// the gap between the sign-in's write and the next line of `pair`).
final class GapStore: CredentialStore, @unchecked Sendable {
    let inner: MemoryCredentialStore
    private var clearNext: Bool
    /// Each write throws (review 6, R6-2: a Keychain that refuses the write).
    var failWrites = false
    init(inner: MemoryCredentialStore, clearAfterWrite: Bool) { self.inner = inner; clearNext = clearAfterWrite }
    func read() throws -> String? { inner.read() }
    func write(_ value: String) throws {
        if failWrites { throw KeychainError(status: -25308) }
        try inner.write(value)
        if clearNext { clearNext = false; inner.clear() }
    }
    func clear() { inner.clear() }
}

final class LockableDefaults: UserDefaults, @unchecked Sendable {
    var locked = false
    private(set) var writesWhileLocked: [String] = []
    override func object(forKey defaultName: String) -> Any? { locked ? nil : super.object(forKey: defaultName) }
    override func string(forKey defaultName: String) -> String? { locked ? nil : super.string(forKey: defaultName) }
    override func stringArray(forKey defaultName: String) -> [String]? { locked ? nil : super.stringArray(forKey: defaultName) }
    override func set(_ value: Any?, forKey defaultName: String) {
        if locked { writesWhileLocked.append(defaultName); return }
        super.set(value, forKey: defaultName)
    }
}

/// The built-in node's route in a test: it counts each read of its configuration (each plan made on it).
final class CountingNodeRoute: DaemonRoute, @unchecked Sendable {
    private let count = Mutex(0)
    var reads: Int { count.withLock { $0 } }
    var kind: RouteKind { .tailscale }
    func configuration() async throws -> URLSessionConfiguration {
        count.withLock { $0 += 1 }
        return .ephemeral
    }
    func proxy() async -> ProxyConfiguration? { nil }
}
