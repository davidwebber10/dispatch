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
    /// True for a scene: no network monitor, no Keychain.
    var isScene: Bool
    /// Chat's media of this server (Caches; `MediaLoader`), and its Inbox files (tmp; `InboxFileLoader`).
    var mediaURL: URL
    var inboxFilesURL: URL

    // MARK: Send
    /// The folder of the Outbox's files, beside the cache (Application Support, not in a backup).
    var outboxURL: URL { URL(fileURLWithPath: cacheURL.deletingPathExtension().path + "-outbox", isDirectory: true) }

    static var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0" }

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

    /// A scene of an added server (`ServerShelf`): the fixtures of `scene`, the storage of `storage` (its own suite,
    /// cache and folders), and a credential in memory (`credential`: kept by the shelf, so a switch back finds it).
    static func scene(named name: String, storage: ServerStorage, credential: CredentialStore) -> AppEnvironment? {
        guard let dir = Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent(name, isDirectory: true),
              FileManager.default.fileExists(atPath: dir.path) else { return nil }
        storage.makeFolders()
        return AppEnvironment(serverId: storage.id, credentials: credential, defaults: storage.defaults, appDefaults: storage.roots.appDefaults,
                              cacheURL: storage.cacheURL, appVersion: appVersion, transport: SceneTransport(FixtureTransport(directory: dir)),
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
