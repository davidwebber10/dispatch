import Foundation
import Synchronization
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
        /// The services of the credentials of added servers that exist now (the launch sweep).
        var credentialServices: () -> [String] = { [] }
        /// The names of the suites of added servers that exist now (the launch sweep).
        var suiteNames: () -> [String] = { [] }
        /// False before the first unlock after a restart (iOS can prewarm the app then): the app's defaults read as empty,
        /// so a list read now is not the real list (review 1, finding 2). A scene and a test: true.
        var protectedDataAvailable: @MainActor () -> Bool = { true }

        static var live: Roots {
            let fm = FileManager.default
            return Roots(support: fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Dispatch", isDirectory: true),
                         caches: fm.urls(for: .cachesDirectory, in: .userDomainMask)[0],
                         temporary: fm.temporaryDirectory,
                         appDefaults: .standard,
                         suitePrefix: "dispatch.server.",
                         credentials: { KeychainCredentialStore(service: $0) },
                         credentialServices: { KeychainCredentialStore.services(prefix: ServerStorage.addedServicePrefix) },
                         suiteNames: { ServerStorage.suitesOnDisk(prefix: "dispatch.server.") },
                         protectedDataAvailable: { ProtectedDataProbe.firstUnlockDone(in: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]) })
        }
    }

    /// The suites whose name starts with `prefix` that have a file now: a suite is a plist in Library/Preferences.
    static func suitesOnDisk(prefix: String) -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: preferencesFolder.path)) ?? []
        return names.filter { $0.hasPrefix(prefix) && $0.hasSuffix(".plist") }.map { String($0.dropLast(".plist".count)) }
    }

    static var preferencesFolder: URL {
        FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Preferences", isDirectory: true)
    }

    /// The keys of one server in a defaults store. For `main` they are in the app's defaults beside the keys of the
    /// whole app: a removal of `main` takes these keys only.
    static let serverKeys = [AppModel.addressKey, AppModel.macNameKey, AppModel.macNameOverrideKey, AppModel.fallbackKey,
                             AppModel.tagsPushKey, PushModel.offKey, PushModel.pendingOffKey, PushRegistrar.deviceIdKey]

    let id: String
    let roots: Roots

    /// Nil for an id that fails `ServerID.isValid`: an id is checked before it is part of a path, a suite or a service.
    /// Nil also when the suite of an added server cannot be made (review 1, finding 9: it never falls back to the
    /// app's defaults, where it would read and write the keys of `main`).
    init?(id: String, roots: Roots) {
        guard ServerID.isValid(id) else { return nil }
        self.id = id
        self.roots = roots
        if id == ServerID.first {
            defaults = roots.appDefaults
        } else {
            guard let d = UserDefaults(suiteName: roots.suitePrefix + id) else { return nil }
            defaults = d
        }
    }

    private var isFirst: Bool { id == ServerID.first }

    static let addedServicePrefix = "dispatch.access."
    var credentialService: String { isFirst ? "dispatch.access" : Self.addedServicePrefix + id }
    var credentials: CredentialStore { roots.credentials(credentialService) }

    var suiteName: String? { isFirst ? nil : roots.suitePrefix + id }
    /// The suite of an added server; the app's defaults for `main` (its keys are `serverKeys`).
    let defaults: UserDefaults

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
    /// False when the server's capability list has no `apns-from-v1`; nil before its first facts (deviation (a)).
    var tagsPushes: Bool? { defaults.object(forKey: AppModel.tagsPushKey) as? Bool }
    /// The server has no credential (a revoke that a stopped model heard). A Keychain that cannot be read now is not
    /// "no credential" (no mark is shown then).
    var lostPairing: Bool {
        do { return try credentials.read() == nil } catch { return false }
    }

    /// Security 7.5: everything of this server goes, and nothing of another one. The caller stopped every model of
    /// this id and wiped its Outbox and cache first (`AppModel.forgetEverything`, review A6). The files go (the cache
    /// with its -wal and -shm, the Outbox, the server's folder, the media, the Inbox files), then the defaults (the
    /// suite, or the server's keys of `main`), then the Keychain item.
    func remove() {
        removeFiles()
        if let suiteName {
            let d = defaults
            for key in d.dictionaryRepresentation().keys { d.removeObject(forKey: key) }
            roots.appDefaults.removePersistentDomain(forName: suiteName)
            // Review 3, B1: `removePersistentDomain` leaves an empty plist file. It goes too, so a removed server is
            // no trace of an added server at a later launch.
            try? FileManager.default.removeItem(at: Self.preferencesFolder.appendingPathComponent(suiteName + ".plist"))
        } else {
            for key in Self.serverKeys { roots.appDefaults.removeObject(forKey: key) }
        }
        credentials.clear()
    }

    /// A revoke that a stopped model heard (review A4): the pairing and every file go; the record stays (the address and
    /// the names), so the list shows a server that needs a pairing.
    func forgetPairing() {
        removeFiles()
        let d = defaults
        for key in Self.serverKeys where ![AppModel.addressKey, AppModel.macNameKey, AppModel.macNameOverrideKey].contains(key) {
            d.removeObject(forKey: key)
        }
        credentials.clear()
    }

    private func removeFiles() {
        let fm = FileManager.default
        Outbox.waitForDisk()
        for suffix in ["", "-wal", "-shm"] { try? fm.removeItem(atPath: cacheURL.path + suffix) }
        try? fm.removeItem(at: URL(fileURLWithPath: cacheURL.deletingPathExtension().path + "-outbox", isDirectory: true))
        if let folder { try? fm.removeItem(at: folder) }
        try? fm.removeItem(at: mediaURL)
        try? fm.removeItem(at: inboxFilesURL)
    }

    /// The launch sweep (review A6): the credential, the folder and the suite of each added server that is not in
    /// `ids` go (an add that was cancelled or that a crash ended writes a credential before its record exists), and
    /// the storage of `main` when the list has no `main` (a removal of `main` that a stop cut short; review 1,
    /// finding 7). The caller passes only a list that it really read (`ServerShelf.sweepIfTrusted`).
    /// The names of the temporary caches that models of this launch opened (`AppModel.openCache`).
    static let openTemporaryCaches = Mutex<Set<String>>([])

    static func sweep(keeping ids: [String], roots: Roots) {
        let keep = Set(ids)
        let fm = FileManager.default
        if !keep.contains(ServerID.first), let main = ServerStorage(id: ServerID.first, roots: roots) { main.remove() }
        for service in roots.credentialServices() where service.hasPrefix(addedServicePrefix) {
            let id = String(service.dropFirst(addedServicePrefix.count))
            if !keep.contains(id) { roots.credentials(service).clear() }
        }
        let servers = roots.support.appendingPathComponent("servers", isDirectory: true)
        for name in (try? fm.contentsOfDirectory(atPath: servers.path)) ?? [] where !keep.contains(name) {
            try? fm.removeItem(at: servers.appendingPathComponent(name, isDirectory: true))
        }
        for suite in roots.suiteNames() where suite.hasPrefix(roots.suitePrefix) {
            let id = String(suite.dropFirst(roots.suitePrefix.count))
            if !keep.contains(id), let s = ServerStorage(id: id, roots: roots) { s.remove() }
            else if !keep.contains(id) { roots.appDefaults.removePersistentDomain(forName: suite) }
        }
        for name in (try? fm.contentsOfDirectory(atPath: roots.caches.path)) ?? [] where name.hasPrefix("media-") {
            if !keep.contains(String(name.dropFirst("media-".count))) { try? fm.removeItem(at: roots.caches.appendingPathComponent(name)) }
        }
        // The temporary caches of `openCache` (a cache file that SQLite could not open) of an earlier launch. One that a
        // model of this launch has open stays (review 2, N9).
        let open = openTemporaryCaches.withLock { $0 }
        for name in (try? fm.contentsOfDirectory(atPath: roots.temporary.path)) ?? [] where name.hasPrefix("chat-cache-") {
            let base = ["-wal", "-shm"].reduce(name) { n, suffix in n.hasSuffix(suffix) ? String(n.dropLast(suffix.count)) : n }
            guard !open.contains(base) else { continue }
            try? fm.removeItem(at: roots.temporary.appendingPathComponent(name))
        }
    }
}

/// Was the iPhone unlocked one time since it started? (Review 2, note.) The app's defaults and its files use the class
/// "until first user authentication": before the first unlock they cannot be read; after it they can, also while the
/// iPhone is locked. So the probe is a small file of that class: it reads (or, the first time, writes) only after the
/// first unlock. It needs no `UIApplication` (the shelf is made in `DispatchApp.init`), and a locked iPhone after the
/// first unlock answers true (`isProtectedDataAvailable` is false each time the iPhone is locked).
enum ProtectedDataProbe {
    static let fileName = ".dispatch-unlock-probe"

    static func firstUnlockDone(in folder: URL) -> Bool {
        let url = folder.appendingPathComponent(fileName)
        if (try? Data(contentsOf: url)) != nil { return true }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data("1".utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return (try? Data(contentsOf: url)) != nil
        } catch {
            return false
        }
    }
}
