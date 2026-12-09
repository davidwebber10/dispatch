import Foundation
import DispatchKit

/// Where the app keeps its state and how it reaches the Mac. `live` is the real app; a DEBUG build with the
/// launch argument `-scene <name>` answers from `Fixtures/Scenes/<name>` (tests use the same scenes).
struct AppEnvironment {
    /// The credential: the Keychain in the real app, memory in a scene.
    var credentials: CredentialStore
    var defaults: UserDefaults
    /// The SQLite cache of Chat (Application Support, not in a backup).
    var cacheURL: URL
    var appVersion: String
    /// A scene's transport and socket. Nil: the app makes them from the route (`URLSessionTransport`, `URLSessionConnector`).
    var transport: HTTPTransport?
    var connector: SocketConnector?
    /// True for a scene: no network monitor, no Keychain.
    var isScene: Bool

    // MARK: Send
    /// The folder of the Outbox's files, beside the cache (Application Support, not in a backup).
    var outboxURL: URL { URL(fileURLWithPath: cacheURL.deletingPathExtension().path + "-outbox", isDirectory: true) }

    static var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0" }

    static var live: AppEnvironment {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Dispatch", isDirectory: true)
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        var folder = support
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
        return AppEnvironment(credentials: KeychainCredentialStore(), defaults: .standard, cacheURL: support.appendingPathComponent("chat-cache.sqlite"),
                              appVersion: appVersion, transport: nil, connector: nil, isScene: false)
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
        return AppEnvironment(credentials: MemoryCredentialStore(paired ? FixtureTransport.sceneCookie : nil), defaults: defaults, cacheURL: cacheURL,
                              appVersion: appVersion, transport: SceneTransport(FixtureTransport(directory: dir)), connector: FixtureSocket(directory: dir), isScene: true)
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
    /// The credential leaves the Keychain, the defaults go, and the cache and the Outbox files go. The built-in
    /// Tailscale state is not touched.
    static func resetLiveState() {
        KeychainCredentialStore().clear()
        if let id = Bundle.main.bundleIdentifier { UserDefaults.standard.removePersistentDomain(forName: id) }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Dispatch", isDirectory: true)
        for name in ["chat-cache.sqlite", "chat-cache.sqlite-wal", "chat-cache.sqlite-shm", "chat-cache-outbox"] {
            try? FileManager.default.removeItem(at: support.appendingPathComponent(name))
        }
    }
    #endif
}
