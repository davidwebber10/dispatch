import Foundation
import DispatchKit

/// Where ONE server keeps its state and how the app reaches it (`ServerStorage` makes it for a server id). `live` is
/// the first server of the real app; a DEBUG build with the launch argument `-scene <name>` answers from
/// `Fixtures/Scenes/<name>` (tests use the same scenes).
struct AppEnvironment {
    /// The server's id (`ServerID`).
    var serverId = ServerID.first
    /// The credential: the Keychain in the real app, memory in a scene.
    var credentials: CredentialStore
    /// The defaults of this server: its address, names, device ids and push state.
    var defaults: UserDefaults
    /// The defaults of the whole app: Tool calls, the built-in Tailscale switch, `push.asked`, the list of servers.
    var appDefaults: UserDefaults
    /// The SQLite cache of Chat (Application Support, not in a backup).
    var cacheURL: URL
    var appVersion: String
    /// A scene's transport and socket. Nil: the app makes them from the route (`URLSessionTransport`, `URLSessionConnector`).
    var transport: HTTPTransport?
    var connector: SocketConnector?
    #if DEBUG
    /// A test's transport for the built-in route only (the machine at the address answers the direct route).
    var nodeTransport: HTTPTransport?
    #endif
    /// True for a scene: no network monitor, no Keychain.
    var isScene: Bool
    /// Chat's media of this server (Caches; `MediaLoader`), and its Inbox files (tmp; `InboxFileLoader`).
    var mediaURL: URL
    var inboxFilesURL: URL

    // MARK: Send
    /// The folder of the Outbox's files, beside the cache (Application Support, not in a backup).
    var outboxURL: URL { URL(fileURLWithPath: cacheURL.deletingPathExtension().path + "-outbox", isDirectory: true) }

    static var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0" }

    // MARK: - The one factory of clients (multi-server review A7)

    /// The addresses that a client of this server may have.
    enum ClientAddress {
        /// The server's address, as its defaults keep it.
        case first
        /// The fallback address of its defaults: the client always proves first (A8).
        case fallback
        /// A pairing's address, before the record keeps it (`AppModel.pair`).
        case pairing(DaemonAddress)
    }

    /// The only place that makes a `DaemonClient` (a source scan test checks it): the address and the credential come
    /// from this one server's record, never from two (security 7.1). Nil: the record has no such address.
    /// `credentials`: another store than the server's (review 4, F8: the unpair of a closed add sends ITS cookie from a
    /// store of its own, never through the server's store).
    func makeClient(_ which: ClientAddress, plan: RoutePlan, proofActive: Bool, credentials: CredentialStore? = nil) -> DaemonClient? {
        let address: DaemonAddress?
        switch which {
        case .first: address = defaults.string(forKey: AppModel.addressKey).flatMap(DaemonAddress.init)
        case .fallback: address = defaults.string(forKey: AppModel.fallbackKey).flatMap(DaemonAddress.init)
        case .pairing(let a): address = a
        }
        guard let address else { return nil }
        var fallback = false
        if case .fallback = which { fallback = true }
        return DaemonClient(address: address, credentials: credentials ?? self.credentials, transport: plan.transport, appVersion: appVersion, route: plan.kind,
                            proofActive: proofActive, alwaysProve: fallback)
    }

    /// The first server of the real app.
    static var live: AppEnvironment { live(ServerStorage(id: ServerID.first, roots: .live)!) }

    /// A server of the real app, from its own storage only (security 7.1: the address and the credential together).
    static func live(_ storage: ServerStorage) -> AppEnvironment {
        storage.makeFolders()
        return AppEnvironment(serverId: storage.id, credentials: storage.credentials, defaults: storage.defaults, appDefaults: storage.roots.appDefaults,
                              cacheURL: storage.cacheURL, appVersion: appVersion, transport: nil, connector: nil, isScene: false,
                              mediaURL: storage.mediaURL, inboxFilesURL: storage.inboxFilesURL)
    }

    /// The address that a paired scene starts with.
    static let sceneAddress = "http://mini.tail1a2b.ts.net:3456"

    #if DEBUG
    /// A scene of the app bundle (DEBUG builds only: a Release bundle has no Scenes folder). Each launch starts it fresh: its own defaults and an empty cache.
    /// Each scene starts paired, but `pairing` and the scenes whose name starts with `pairing-` (no credential and no address).
    static func scene(named name: String) -> AppEnvironment? {
        guard let dir = Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent(name, isDirectory: true),
              FileManager.default.fileExists(atPath: dir.path) else { return nil }
        let suite = "dispatch.scene.\(name)"
        let defaults = UserDefaults(suiteName: suite)!
        // MARK: Settings (a UI test of a restart keeps the defaults with -keepDefaults)
        if !ProcessInfo.processInfo.arguments.contains("-keepDefaults") { defaults.removePersistentDomain(forName: suite) }
        let paired = !name.hasPrefix("pairing")
        if paired { defaults.set(sceneAddress, forKey: AppModel.addressKey) }
        let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("scene-\(name).sqlite")
        // `-keepCache 1` (Task 35): the cache of the last launch stays (a cold start to the cached conversation).
        let args = ProcessInfo.processInfo.arguments
        let keepCache = args.firstIndex(of: "-keepCache").map { $0 + 1 < args.count && args[$0 + 1] == "1" } ?? false
        for suffix in ["", "-wal", "-shm", "-outbox"] where !keepCache { try? FileManager.default.removeItem(atPath: (suffix == "-outbox" ? cacheURL.deletingPathExtension().path : cacheURL.path) + suffix) }
        // The scene's Mac proves itself with the scene's cookie (security A1; `FixtureTransport` in DEBUG only).
        let tmp = FileManager.default.temporaryDirectory
        return AppEnvironment(credentials: MemoryCredentialStore(paired ? FixtureTransport.sceneCookie : nil), defaults: defaults, appDefaults: defaults,
                              cacheURL: cacheURL, appVersion: appVersion, transport: SceneTransport(FixtureTransport(directory: dir)),
                              connector: FixtureSocket(directory: dir), isScene: true,
                              mediaURL: tmp.appendingPathComponent("scene-\(name)-media", isDirectory: true),
                              inboxFilesURL: tmp.appendingPathComponent("inbox-files", isDirectory: true).appendingPathComponent("scene-\(name)", isDirectory: true))
    }

    /// A scene of a server of a scene with several (`ServerShelf`): the fixtures of `scene`, the storage of `storage`
    /// (its own suite, cache and folders), and a credential in memory (`credential`: kept by the shelf, so a switch
    /// back finds it). Each server of a scene has its own device id: its answers say `deviceId` where the fixtures say
    /// `dev-scene` (its sign-in sets the cookie `v2.<deviceId>.sig`), so two servers never share a cookie.
    static func scene(named name: String, storage: ServerStorage, credential: CredentialStore, deviceId: String) -> AppEnvironment? {
        guard let dir = Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent(name, isDirectory: true),
              FileManager.default.fileExists(atPath: dir.path) else { return nil }
        storage.makeFolders()
        let fixtures = DeviceSceneTransport(inner: FixtureTransport(directory: dir, mac: credential), deviceId: deviceId)
        return AppEnvironment(serverId: storage.id, credentials: credential, defaults: storage.defaults, appDefaults: storage.roots.appDefaults,
                              cacheURL: storage.cacheURL, appVersion: appVersion, transport: SceneTransport(fixtures),
                              connector: FixtureSocket(directory: dir), isScene: true, mediaURL: storage.mediaURL, inboxFilesURL: storage.inboxFilesURL)
    }
    #endif

    /// `-scene <name>` in a DEBUG build; else the real app.
    static func fromLaunchArguments(_ arguments: [String] = ProcessInfo.processInfo.arguments) -> AppEnvironment {
        #if DEBUG
        if let i = arguments.firstIndex(of: "-scene"), i + 1 < arguments.count, let env = scene(named: arguments[i + 1]) { return env }
        if arguments.contains("-resetState") { resetLiveState() }
        #endif
        return .live
    }

    #if DEBUG
    /// `-resetState 1` (DEBUG only; `EndToEndUITests` and `scripts/e2e.sh`): the real app starts as on a new phone.
    /// Every server's storage goes (its credential, defaults, cache, Outbox and files), then the app's defaults. The
    /// built-in Tailscale state is not touched.
    static func resetLiveState() {
        ServerShelf.removeEveryServer(roots: .live)
        if let id = Bundle.main.bundleIdentifier { UserDefaults.standard.removePersistentDomain(forName: id) }
    }
    #endif
}
