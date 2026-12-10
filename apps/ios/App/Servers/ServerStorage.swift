import Foundation
import DispatchKit

/// Where ONE server keeps its state. One value gives all of it for one checked id (the credential, the defaults, the
/// cache, the Outbox, Chat's media and the Inbox files), so no caller can take the address of one server and the
/// credential of another (security 7.1).
///
/// | | `main` (the install before this list) | an added server (a lower-case UUID) |
/// |---|---|---|
/// | credential | Keychain `dispatch.access` | Keychain `dispatch.access.<id>` |
/// | defaults | the app's defaults (only `serverKeys`) | the suite `dispatch.server.<id>` |
/// | cache and Outbox | `Dispatch/chat-cache.sqlite` | `Dispatch/servers/<id>/chat-cache.sqlite` |
/// | Chat's media | `Caches/media` | `Caches/media-<id>` |
/// | Inbox files | `tmp/inbox-files/<id>` | `tmp/inbox-files/<id>` |
///
/// So an install from before needs no migration: nothing of `main` moves.
struct ServerStorage {
    /// The folders and stores that the servers' storage is made in: the real app's, or a scene's or a test's.
    struct Roots {
        /// Application Support/Dispatch (not in a backup).
        var support: URL
        var caches: URL
        var temporary: URL
        /// The defaults of the whole app (the list of servers, Tool calls, the Tailscale switch, `push.asked`), and of `main`.
        var appDefaults: UserDefaults
        /// The prefix of an added server's suite: `<prefix><id>`.
        var suitePrefix: String
        /// The credential of a Keychain service (the real app), or a store of a scene or a test.
        var credentials: (_ service: String) -> CredentialStore

        static var live: Roots {
            let fm = FileManager.default
            return Roots(support: fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Dispatch", isDirectory: true),
                         caches: fm.urls(for: .cachesDirectory, in: .userDomainMask)[0],
                         temporary: fm.temporaryDirectory,
                         appDefaults: .standard,
                         suitePrefix: "dispatch.server.",
                         credentials: { KeychainCredentialStore(service: $0) })
        }
    }

    /// The keys of one server in a defaults store. For `main` they are in the app's defaults beside the keys of the
    /// whole app: a removal of `main` takes these keys only.
    static let serverKeys = [AppModel.addressKey, AppModel.macNameKey, AppModel.macNameOverrideKey, AppModel.fallbackKey,
                             AppModel.deviceIdKey, PushModel.offKey, PushModel.pendingOffKey, PushRegistrar.deviceIdKey]

    let id: String
    let roots: Roots

    /// Nil for an id that fails `ServerID.isValid`: an id is checked before it is part of a path, a suite or a service.
    init?(id: String, roots: Roots) {
        guard ServerID.isValid(id) else { return nil }
        self.id = id
        self.roots = roots
    }

    private var isFirst: Bool { id == ServerID.first }

    var credentialService: String { isFirst ? "dispatch.access" : "dispatch.access.\(id)" }
    var credentials: CredentialStore { roots.credentials(credentialService) }

    var suiteName: String? { isFirst ? nil : roots.suitePrefix + id }
    var defaults: UserDefaults { suiteName.flatMap(UserDefaults.init(suiteName:)) ?? roots.appDefaults }

    /// The folder of an added server in Application Support (nil for `main`, whose files are at the top).
    var folder: URL? { isFirst ? nil : roots.support.appendingPathComponent("servers", isDirectory: true).appendingPathComponent(id, isDirectory: true) }
    var cacheURL: URL { (folder ?? roots.support).appendingPathComponent("chat-cache.sqlite") }
    var mediaURL: URL { roots.caches.appendingPathComponent(isFirst ? "media" : "media-\(id)", isDirectory: true) }
    var inboxFilesURL: URL { roots.temporary.appendingPathComponent("inbox-files", isDirectory: true).appendingPathComponent(id, isDirectory: true) }

    /// The folder of the cache exists and is not in a backup.
    func makeFolders() {
        let dir = cacheURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for var url in [roots.support, dir] {
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? url.setResourceValues(values)
        }
    }

    /// The server's address, names and device ids, read from its defaults (no Keychain, no cache).
    var address: String? { defaults.string(forKey: AppModel.addressKey) }
    var ownerName: String? { defaults.string(forKey: AppModel.macNameOverrideKey) }
    var daemonName: String? { defaults.string(forKey: AppModel.macNameKey) }
    var name: String { ServerName.display(owner: ownerName, daemon: daemonName, address: address) }
    /// The device ids that this server gave this iPhone (whoami, and the APNs registration).
    var deviceIds: Set<String> {
        Set([defaults.string(forKey: AppModel.deviceIdKey), defaults.string(forKey: PushRegistrar.deviceIdKey)].compactMap { $0 }.filter { !$0.isEmpty })
    }

    /// Security 7.5: everything of this server goes, and nothing of another one. The credential, the defaults (the
    /// suite, or the server's keys of `main`), the cache with its -wal and -shm, the Outbox, the media and the Inbox files.
    func remove() {
        credentials.clear()
        if let suiteName {
            let d = defaults
            for key in d.dictionaryRepresentation().keys { d.removeObject(forKey: key) }
            roots.appDefaults.removePersistentDomain(forName: suiteName)
        } else {
            for key in Self.serverKeys { roots.appDefaults.removeObject(forKey: key) }
        }
        let fm = FileManager.default
        Outbox.waitForDisk()
        for suffix in ["", "-wal", "-shm"] { try? fm.removeItem(atPath: cacheURL.path + suffix) }
        try? fm.removeItem(at: URL(fileURLWithPath: cacheURL.deletingPathExtension().path + "-outbox", isDirectory: true))
        if let folder { try? fm.removeItem(at: folder) }
        try? fm.removeItem(at: mediaURL)
        try? fm.removeItem(at: inboxFilesURL)
    }
}
