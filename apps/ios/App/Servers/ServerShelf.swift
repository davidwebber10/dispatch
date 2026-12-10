import Foundation
import Observation
import UIKit
import DispatchKit

/// The servers of the app (the Dispatch daemons that this iPhone is paired with) and the model of the active one.
/// `AppModel` is the app for ONE server; the shelf holds the list, the active server's model, the model of a server
/// that is being added, and the one built-in Tailscale node. Only the active server has a client, a socket, presence
/// and a voice call: a switch stops the old model as a whole (`AppModel.stop`) and makes a NEW model from the other
/// server's own storage (`ServerStorage`).
@MainActor @Observable final class ServerShelf {
    nonisolated static let idsKey = "servers.ids"
    nonisolated static let activeKey = "servers.active"

    /// One row of the Servers list.
    struct Row: Identifiable, Equatable {
        let id: String
        let name: String
        /// The address as the list shows it (no scheme for plain http).
        let address: String?
        let isActive: Bool
        /// A server of the list that is not active and has no pairing now (review A4, review 1 finding 11): a mark,
        /// and its menu offers "Remove this server", not "Disconnect".
        var lostPairing = false
        /// Deviation (a): two or more servers and this server's capability list has no `apns-from-v1`.
        var needsUpdateForPush = false
    }

    private(set) var list: ServerList
    /// The model of the active server (RootView draws it).
    private(set) var active: AppModel
    /// The model of a server that is being added: the pairing screen over Chat. The active server runs meanwhile.
    private(set) var adding: AppModel?
    /// The server whose name the app asks for ("Name this server"), after an add or a Rename.
    var naming: String?
    /// A line for the owner after a step of the list (a Disconnect that the server did not answer).
    var notice: String?
    /// The Servers list over the pairing screen (a revoked server while other servers are paired).
    var showServers = false
    /// "Pair again with <address>" of a server whose pairing is gone: its pairing screen shows (review A11).
    var pairingAgain: String?
    /// Goes up when a name or an address of a server that is not active changes (the rows read the defaults again).
    private var revision = 0

    @ObservationIgnored let source: Source
    @ObservationIgnored private let relay: PushRelay
    /// `start` ran: a switch starts the new model at once.
    @ObservationIgnored private var started = false
    /// The one built-in node of the app, made at the first call (security 7.7: it outlives each model).
    @ObservationIgnored private var tailscaleMade = false
    @ObservationIgnored private var tailscale: (TailscaleController, DaemonRoute)?
    /// Tests: sees the removal of stray notifications (else the system's notification center).
    @ObservationIgnored var removeStrays: (([String]) async -> Void)?
    /// Makes the node (a test gives a stand-in).
    @ObservationIgnored var makeTailscale: @MainActor (AppEnvironment) -> (TailscaleController, DaemonRoute)? = { TailscaleSetup.make(environment: $0) }

    /// Where the servers keep their state, and how the app reaches them: the real app's, a scene's, or a test's.
    struct Source {
        let roots: ServerStorage.Roots
        /// The environment of one server, made from its storage only.
        let environment: @MainActor (ServerStorage) -> AppEnvironment?
    }

    /// The list is the real one (`ListRead`): only a trusted list is saved, sweeps, adds a server or routes a
    /// notification.
    @ObservationIgnored private(set) var listTrusted: Bool
    /// The key of the list existed at that read (an install of an older version has none: no sweep then).
    @ObservationIgnored private var listKeyExisted: Bool
    /// No server of the list could be made at launch: `main` is on screen and the list stays not trusted.
    @ObservationIgnored private var onFallback = false
    /// The sweep ran in this launch.
    @ObservationIgnored private var swept = false
    /// The active model was made before the first unlock (review 4, F5): it read its settings from locked files, so
    /// it is made again when protected data becomes available, whatever the state of the list.
    @ObservationIgnored private var madeBeforeUnlock = false

    init(source: Source, relay: PushRelay = .shared) {
        self.source = source
        self.relay = relay
        madeLocked = !source.roots.protectedDataAvailable()
        let read = Self.readList(source.roots)
        // The Inbox files of every server that an earlier run left (a crash, a kill in the background) go at each launch.
        try? FileManager.default.removeItem(at: InboxFileLoader.top)
        // Review 1, finding 9: fail closed. The active server is the first one of the list whose storage and environment
        // can be made (never the storage of another server or of the app under its id).
        var chosen = read.list
        var made: AppModel?
        for id in [read.list.active] + read.list.ids where made == nil {
            guard let storage = ServerStorage(id: id, roots: source.roots), let env = source.environment(storage) else { continue }
            made = AppModel(environment: env)
            chosen.activate(id)
        }
        // Review 2, note: no server of the list can be made. `main` of the SAME source comes on screen (never the live
        // environment in a scene or a test), and the list is not trusted (it is not saved: `main` is not in it).
        var fellBack = false
        if made == nil, let storage = ServerStorage(id: ServerID.first, roots: source.roots), let env = source.environment(storage) {
            made = AppModel(environment: env)
            fellBack = true
        }
        list = chosen
        listTrusted = read.read.trusted && !fellBack
        onFallback = fellBack
        listKeyExisted = read.read == .read
        guard let made else {
            // Only a source that cannot make `main` ends here: a scene with no fixtures. The real app's source makes it
            // always (its storage has no suite, `AppEnvironment.live` cannot fail).
            #if DEBUG
            preconditionFailure("The source cannot make the storage of main")
            #else
            active = AppModel(environment: .live)
            wire(active); relay.router = self; attach(active)
            loadUnsent()
            return
            #endif
        }
        active = made
        madeBeforeUnlock = !source.roots.protectedDataAvailable()
        wire(active)
        relay.router = self
        attach(active)
        // Review 1, finding 2 (a): the first launch of this version writes the list, so "never written" does not last.
        if read.read == .neverWritten { save() }
        // Review 3, D2: the one-slot file of an earlier build of this branch.
        try? FileManager.default.removeItem(at: source.roots.support.appendingPathComponent("unsent-reply.txt"))
        refreshListProblem()
        loadUnsent()
    }

    /// THE TRUST RULE OF THE LIST (review 1, finding 2; review 2, N1 to N3). One read of the app's defaults gives one
    /// of three results:
    ///
    /// | the read | result | trusted | saved | sweep |
    /// |---|---|---|---|---|
    /// | `servers.ids` has a value | `.read` | yes, by itself (a value cannot come from a locked file) | when it changes | yes, with protected data |
    /// | no value, protected data available, no trace of an added server | `.neverWritten` (an install from before the list) | yes | the list `[main]` at once | no |
    /// | no value, and protected data not available (a prewarm before the first unlock; a locked iPhone) | `.unreadable` | no | never | never |
    /// | no value, and a trace of an added server (a `dispatch.server.*` suite that holds an address, or a `Dispatch/servers/*` folder) | `.unreadable` | no | never | never |
    ///
    /// A trace with no list cannot be "never written": an added server always comes after its list (`beginAdding`
    /// saves first). A credential alone is not a trace (review 3, B1): the Keychain keeps it after an uninstall, and
    /// it has no address. A new install then reads `.neverWritten`, and the sweep of its second launch removes the
    /// credential. While the list is not trusted the shelf reads it again at the start, at the unlock and before
    /// each notification route; until then a notification routes to no server (a Reply waits in the unsent list), no
    /// server is added, no list is saved and nothing is swept. When it becomes trusted the active model is made again
    /// (its settings were read from the empty defaults). A list that never becomes readable keeps the app on `main`
    /// with no add: the safe side (no data goes). It is never silent (review 3, B1): while protected data is available
    /// the Servers section and the pairing screen say so, with one way out that removes nothing (review 4, F2:
    /// `restoreTheServers`).
    enum ListRead: Equatable {
        case read, neverWritten, unreadable
        var trusted: Bool { self != .unreadable }
    }

    private static func readList(_ roots: ServerStorage.Roots) -> (list: ServerList, read: ListRead) {
        let d = roots.appDefaults
        let ids = d.stringArray(forKey: idsKey)
        let list = ServerList(ids: ids, active: d.string(forKey: activeKey))
        if ids != nil { return (list, .read) }
        guard roots.protectedDataAvailable(), !hasTraceOfAddedServers(roots) else { return (list, .unreadable) }
        return (list, .neverWritten)
    }

    /// A record of an added server exists: a suite that holds an address, or a folder (review 3, B1). Both are in the
    /// app's container, so a new install has none. A credential alone is NOT a trace: the Keychain keeps an item after
    /// an uninstall, and a credential with no suite has no address and cannot be used. The sweep of the next launch
    /// removes it.
    static func hasTraceOfAddedServers(_ roots: ServerStorage.Roots) -> Bool {
        for suite in roots.suiteNames() where suite.hasPrefix(roots.suitePrefix) {
            let id = String(suite.dropFirst(roots.suitePrefix.count))
            if ServerStorage(id: id, roots: roots)?.address != nil { return true }
        }
        let folders = (try? FileManager.default.contentsOfDirectory(atPath: roots.support.appendingPathComponent("servers", isDirectory: true).path)) ?? []
        return folders.contains { ServerID.isValid($0) && $0 != ServerID.first }
    }

    /// Review A6 and review 1, findings 2 and 7: the storage of each server that is not in the list goes, one time per
    /// launch, only from a list that was really read and that was written before (an older install has no list).
    private func sweepIfTrusted() {
        guard !swept, listTrusted, listKeyExisted, source.roots.protectedDataAvailable() else { return }
        swept = true
        // Review 3, B2: a late sweep (at an unlock) keeps the server that is being added (it is not in the list yet).
        let candidate = adding.map { [$0.environment.serverId] } ?? []
        ServerStorage.sweep(keeping: list.ids + candidate, roots: source.roots)
    }

    /// The first unlock after a restart (`protectedDataDidBecomeAvailable`): a list that could not be read at launch
    /// is read again now. The server that was active comes on screen if it is not the one there; then the sweep runs.
    func protectedDataBecameAvailable() async {
        if let next = readAgainIfNeeded() {
            madeBeforeUnlock = false
            if started { await next.start() }
        } else if madeBeforeUnlock {
            // Review 4, F5: the list stays as it was (or it is still not readable): the model is made again all the same.
            madeBeforeUnlock = false
            await remakeTheActiveModel()
        }
        refreshListProblem()
        sweepIfTrusted()
        await active.protectedDataBecameAvailable()
    }

    /// Reads a list that was not trusted again (`ListRead`). When it is trusted now, the active model is made again
    /// (review 2, N3: the model of the prewarm read its settings from the empty defaults), for the server that the
    /// list names. Returns that model (not started); nil when nothing changed.
    private func readAgainIfNeeded() -> AppModel? {
        guard !listTrusted, !onFallback else { return nil }
        let read = Self.readList(source.roots)
        guard read.read.trusted else { return nil }
        listTrusted = true
        listKeyExisted = read.read == .read
        list = read.list
        if read.read == .neverWritten { save() }
        revision += 1
        guard let next = model(for: list.active, onScreen: true) ?? list.ids.lazy.compactMap({ self.model(for: $0, onScreen: true) }).first else { return nil }
        list.activate(next.environment.serverId)
        show(next)
        return next
    }

    /// Before a route of a notification (review 2, N1): the list is read again if it was not trusted. True: the list
    /// is trusted now. A model that came on screen starts when the app started already.
    private func listIsTrustedNow() -> Bool {
        if let next = readAgainIfNeeded(), started { Task { await next.start() } }
        refreshListProblem()
        return listTrusted
    }

    /// The list is not trusted while the owner can see the app (protected data is available): the Servers section and
    /// the pairing screen show a line and "Restore the servers" (review 3, B1; review 4, F2 and F4). Before the first
    /// unlock nothing shows.
    private(set) var showsListProblem = false

    private func refreshListProblem() {
        let shows = !listTrusted && source.roots.protectedDataAvailable()
        if shows != showsListProblem { showsListProblem = shows }
    }

    static let listProblemText = "Dispatch could not read the list of servers."
    static let addWhileListProblemText = "Dispatch could not read the list of servers. To add a server, choose Restore the servers first."
    static let restoreText = "Restore the servers"
    static let relaunchTitle = "Close Dispatch and open it again"
    static let relaunchLine = "Dispatch cannot read its settings in this session."
    static let relaunchHow = "Close the app in the app switcher, then open it again. Nothing is removed."
    static var relaunchMessage: String { "\(relaunchLine) \(relaunchHow)" }

    /// The process started before the first unlock after a restart (review 6, R6-1). It never changes: it is a fact of
    /// this process (not `madeBeforeUnlock`, which a later model clears).
    @ObservationIgnored let madeLocked: Bool

    /// Review 6, R6-1: the list is still not readable after the unlock, in a process that started locked. Its defaults
    /// can still read as empty, so nothing may pair, remove, disconnect, add or restore: the owner opens the app again.
    /// A process that started after the first unlock reads its defaults truly: there an empty read is a real loss, and
    /// "Restore the servers" rebuilds the list. So one new launch ends this state.
    var needsRelaunch: Bool { madeLocked && showsListProblem }

    /// "Add a server" in the `needsRelaunch` state: the alert of `relaunchTitle` and `relaunchMessage` shows.
    var showsRelaunchAlert = false

    /// Review 6, R6-1: `main` offers no Rename, no Disconnect, no Remove and no "Pair again" in the `needsRelaunch`
    /// state (its row has no "more" button then).
    func protectsMain(_ id: String) -> Bool {
        id == ServerID.first && needsRelaunch
    }

    /// The way out of a list that cannot be read (review 4, F2). It removes NOTHING. It reads the list again first:
    /// a list that is readable now is used as it is (nothing is written). Else the list is made again from the disk:
    /// `main`, then each valid server id whose suite holds an address, by name. A server with a credential comes back
    /// paired; one with none comes back "Not paired". `main` is active. No sweep in this launch: an orphan (a credential
    /// or a folder with no suite address) waits for the sweep of the next launch, which keeps each server of the list.
    func restoreTheServers() async {
        guard !listTrusted, source.roots.protectedDataAvailable() else { return }
        let read = Self.readList(source.roots)
        // Review 6, R6-1: in a process that started locked, a rebuild would write the list into defaults that this
        // process may not read (the real list would go). Nothing is written then; the owner opens the app again.
        if read.read != .read, madeLocked { return }
        if read.read == .read {
            list = read.list
        } else {
            list = ServerList(ids: [ServerID.first] + Self.serversOnDisk(source.roots), active: ServerID.first)
        }
        listTrusted = true
        onFallback = false
        listKeyExisted = true
        swept = true                                    // no sweep in this launch
        if read.read != .read { save() }
        madeBeforeUnlock = false
        refreshListProblem()
        revision += 1
        // Review 4, F5: the model is made again. Its Connection sheet opens again only when it shows Chat (review 5,
        // R5-6: a restore from the pairing screen shows no Chat, so no flag is left for a later one).
        await remakeTheActiveModel(id: list.active, reopenConnection: true)
    }

    /// The servers (but `main`) whose suite holds an address, ordered by their names (then by id). The ids come from
    /// the suite files on disk and from the `servers/<id>` folders (a suite that this process wrote can reach its file
    /// later); the address is read from the suite itself.
    static func serversOnDisk(_ roots: ServerStorage.Roots) -> [String] {
        var found: [(id: String, name: String)] = []
        let suites = roots.suiteNames().filter { $0.hasPrefix(roots.suitePrefix) }.map { String($0.dropFirst(roots.suitePrefix.count)) }
        let folders = (try? FileManager.default.contentsOfDirectory(atPath: roots.support.appendingPathComponent("servers", isDirectory: true).path)) ?? []
        for id in suites + folders.sorted() {
            guard id != ServerID.first, ServerID.isValid(id), let s = ServerStorage(id: id, roots: roots), s.address != nil,
                  !found.contains(where: { $0.id == id }) else { continue }
            found.append((id, s.name))
        }
        return found.sorted { ($0.name.lowercased(), $0.id) < ($1.name.lowercased(), $1.id) }.map(\.id)
    }

    /// The Connection sheet of the model that "Restore the servers" made opens at its first draw (one time).
    @ObservationIgnored private var reopenConnection = false
    func takeReopenConnection() -> Bool {
        defer { reopenConnection = false }
        return reopenConnection
    }

    /// The model on screen is made again from its storage (its settings are read again), and starts when the app did.
    private func remakeTheActiveModel(id: String? = nil, reopenConnection reopen: Bool = false) async {
        let target = id ?? active.environment.serverId
        guard let next = model(for: target, onScreen: true) else { return }
        show(next)
        if reopen { reopenConnection = next.phase == .ready }   // in the same turn as `show`: before Chat draws
        if started { await next.start() }
    }

    // MARK: - The list

    var rows: [Row] {
        _ = revision
        return list.ids.map { id in
            let many = list.ids.count > 1
            if id == active.environment.serverId {
                let tags = active.facts?.tagsPushes ?? storage(id)?.tagsPushes
                return Row(id: id, name: active.macName, address: active.address.map(Self.shown), isActive: true,
                           needsUpdateForPush: many && tags == false && active.phase == .ready)
            }
            let s = storage(id)
            let lost = s?.lostPairing ?? false
            return Row(id: id, name: s?.name ?? "Server", address: s?.address.flatMap(DaemonAddress.init).map(Self.shown), isActive: false,
                       lostPairing: lost, needsUpdateForPush: many && !lost && s?.tagsPushes == false)
        }
    }

    /// The address in the list: host and port, and the scheme only when it is https.
    static func shown(_ a: DaemonAddress) -> String {
        let s = a.url.absoluteString
        return s.hasPrefix("http://") ? String(s.dropFirst("http://".count)) : s
    }

    func name(of id: String) -> String { rows.first { $0.id == id }?.name ?? "Server" }

    private func storage(_ id: String) -> ServerStorage? { ServerStorage(id: id, roots: source.roots) }

    /// Review 1, finding 2: a list that came from a failed read is never saved (it would replace the real one).
    private func save() {
        guard listTrusted else { return }
        source.roots.appDefaults.set(list.ids, forKey: Self.idsKey)
        source.roots.appDefaults.set(list.active, forKey: Self.activeKey)
    }

    // MARK: - The life of the app

    /// The launch: the active model draws its cache, then connects.
    func start() async {
        // Review A3: the tap that launched the app picks its server before any model starts, so the server that was
        // active last gets no socket and no presence first.
        let readAgain = readAgainIfNeeded()         // the unlock came before the start
        // Review 5, R5-1: the model of a locked launch (a prewarm) read its settings from locked files. When no model
        // was made above and protected data is available now, it is made again here, before any model starts.
        if readAgain == nil, madeBeforeUnlock, source.roots.protectedDataAvailable() {
            await remakeTheActiveModel()            // not started yet: `started` is false
            madeBeforeUnlock = false
        }
        // Review 1, finding 5: one turn of the main queue, so the tap of a cold start that the system delivers just after
        // the launch is here before any model starts.
        await Task.yield()
        let tap = relay.takeWaitingTap()
        if let tap, case .server(let id) = pushRoute(tap), id != active.environment.serverId, tag(of: id) != nil {
            switchTo(id)
        }
        started = true
        sweepIfTrusted()                            // review 1, finding 2 (c): not in `init` (a prewarm makes the shelf)
        await active.start()
        if let tap, case .server(let id) = pushRoute(tap), id == active.environment.serverId { await active.push.tapped(tap) }
        await removeStrayNotifications()            // review 2, N12: a cold start too, not only a foreground
    }

    /// A model of one server, from its own storage. `onScreen`: false for a model that only removes a server or sends
    /// a Reply: it is never attached to `PushRelay`, never started, and its voice is not the app's.
    private func model(for id: String, onScreen: Bool) -> AppModel? {
        guard let s = storage(id), let env = source.environment(s) else { return nil }
        let m = AppModel(environment: env, voice: VoiceModel(current: onScreen), active: AppModel.launchedActive)
        wire(m)
        if !onScreen {
            m.push.ownsBadge = false
            m.route = route(for: m)
        }
        return m
    }

    /// The hooks of the shelf in a model: the shared node, the last-server rule, the same-address check, Disconnect.
    private func wire(_ m: AppModel) {
        let id = m.environment.serverId
        let env = m.environment
        m.shelfOwnsTailscale = true
        m.makeTailscale = { [weak self] in self?.sharedTailscale(env) }
        m.onLateRevoke = { [weak self] in self?.lateRevoke(id) }
        m.onPairingEnded = { [weak self] in self?.forgetUnsentIfNoServerIsPaired() }
        m.isLastServer = { [weak self] in self?.isLastOnTheNode(except: id) ?? true }
        m.onNodeStays = { [weak self] in                    // a revoke or "Pair again" that left the node on
            guard let self, self.active.environment.serverId == id, self.usesTheNode(id) else { return }
            self.tailscaleNotice(self.name(of: id))
        }
        m.push.isLastServer = { [weak self] in self?.isLast(except: id) ?? true }
        m.otherServerName = { [weak self] address in self?.serverName(with: address, except: id) }
        m.onDisconnect = { [weak self] in await self?.disconnect(id) }
        m.renameServer = { [weak self] name in self?.rename(id, to: name) }   // review 1, finding 3: Settings › Name
        m.push.origin = { [weak self] in self?.origin(of: id) ?? .single }
        m.pinnedAddress = { [weak self] in
            guard let self, self.list.ids.count > 1, self.list.ids.contains(id) else { return nil }
            return self.storage(id)?.address.flatMap(DaemonAddress.init)
        }
        m.otherDeviceIds = { [weak self] in self?.deviceIds(except: id) ?? [] }
        m.namesServerInNotes = { [weak self] in (self?.list.ids.count ?? 1) > 1 }
        m.pairingBlocked = { [weak self] in self?.needsRelaunch ?? false }      // review 6, R6-1
    }

    /// The push model of the active server gets the events of the system; it alone sets the badge.
    private func attach(_ m: AppModel) {
        m.push.ownsBadge = true
        relay.attach(m.push)
    }

    private func sharedTailscale(_ environment: AppEnvironment) -> (TailscaleController, DaemonRoute)? {
        if !tailscaleMade {
            tailscaleMade = true
            tailscale = makeTailscale(environment)
            // Only the model on screen hears the node (and the add screen's model): a stopped one never does.
            tailscale?.0.onChange = { [weak self] in
                self?.active.tailscaleChanged()
                self?.adding?.tailscaleChanged()
            }
        }
        return tailscale
    }

    /// The route of a model that is not started (a removal, a Reply): the built-in node's when the node is up and the
    /// address is on the tailnet, as `AppModel.applyRoute` picks it.
    private func route(for m: AppModel) -> DaemonRoute {
        guard let (node, route) = tailscale, let address = m.address,
              chooseRoute(wanted: node.wanted, frameworkInBuild: true, signedIn: node.isConnected, address: address) == .tailscale else { return DirectRoute() }
        return route
    }

    /// Security 7.7: no server but `id` keeps a pairing (a credential, or a Keychain that cannot be read now).
    func isLast(except id: String) -> Bool {
        // Review 3, B3: a short list that was not read says nothing of the other servers: keep the registration.
        guard listTrusted else { return false }
        return LastServerRule.isLast(otherCredentials: list.ids.filter { $0 != id }.compactMap { storage($0)?.credentials }.map { c in { try c.read() } })
    }

    /// The name of the server of the list (but `id`) with this address.
    /// The first address and the fallback address of each other record count (review A8, A11: normalized).
    private func serverName(with address: DaemonAddress, except id: String) -> String? {
        let known = rows.flatMap { r in
            [storage(r.id)?.address, storage(r.id)?.defaults.string(forKey: AppModel.fallbackKey)].compactMap { $0 }
                .map { KnownServer(id: r.id, name: r.name, address: $0) }
        }
        return ServerAdding.existing(address, in: known, except: id)
    }

    // MARK: - A switch

    /// The active server becomes `id`: the old model stops as a whole (no wipe), a new model of `id` draws its cache at
    /// once (in its init, as a launch does) and then connects. The list keeps `id` as the active one; open sheets close.
    func switchTo(_ id: String) {
        guard id != active.environment.serverId, list.ids.contains(id), let next = model(for: id, onScreen: true) else { return }
        show(next)
        if started { Task { await next.start() } }
    }

    /// `next` is on screen now; the old model stops before (security 7.3).
    private func show(_ next: AppModel) {
        // Review 5, R5-1: a model made with protected data available is never made again at a later unlock.
        if source.roots.protectedDataAvailable() { madeBeforeUnlock = false }
        reopenConnection = false                    // review 5, R5-6: a flag never waits for a later Chat
        SecretPaste.clearIfOurs()
        active.stop()
        active = next
        next.voice.becomeCurrent()                  // review 1, finding 4
        list.activate(next.environment.serverId)
        save()
        attach(next)
        showServers = false
        pairingAgain = nil
        revision += 1
    }

    /// The model on screen has no pairing: with other servers in the list it shows its state ("<name> is not paired",
    /// with Pair again, Switch server and Remove), with an address or not (review A11, review 1 finding 8), until the
    /// owner chose "Pair again".
    func showsStateScreen(for model: AppModel) -> Bool {
        guard case .pairing = model.phase else { return false }
        return list.ids.count > 1 && pairingAgain != model.environment.serverId
    }

    // MARK: - Add

    /// "Add a server": the pairing screen of a new server, over Chat. Nothing is kept until its pairing signs in.
    func beginAdding() {
        // Review 1, finding 2 (a): the list is on disk before the candidate writes anything, so a launch sweep after a
        // crash knows that the candidate is not in it. No add from a list that was not really read.
        guard adding == nil, listTrusted else { return }
        save()
        // Review 1, finding 4: the candidate's voice is not the app's (the return button of a call keeps reading the
        // active server's voice), and it does not own the badge (its `wipeLocal` would set it to 0).
        guard let m = model(for: ServerID.make(), onScreen: false) else { return }
        active.voice.hangUp()                       // review A5: no call runs with no control on screen
        m.onPaired = { [weak self, weak m] in
            guard let self, let m, self.adding === m else { return }
            self.added(m)
        }
        adding = m
    }

    /// The close button of the add screen: the new server's storage goes (a sign-in that ends later keeps nothing:
    /// `AppModel.pair` clears its credential when the model was stopped).
    func cancelAdding() {
        guard let m = adding else { return }
        adding = nil
        m.forgetEverything()
        storage(m.environment.serverId)?.remove()
    }

    /// The pairing signed in: the new server joins the list and becomes the active one; the app asks its name.
    private func added(_ m: AppModel) {
        let id = m.environment.serverId
        // Review A11: the names that the other servers show now are kept as their names (a server cannot change its
        // shown name later).
        for r in rows where storage(r.id)?.ownerName == nil {
            if r.isActive { active.setMacNameOverride(r.name) } else { storage(r.id)?.defaults.set(r.name, forKey: AppModel.macNameOverrideKey) }
        }
        // Review 1, finding 3: the new server has a saved, unique name before the prompt shows (an app that stops before
        // Done never shows a name that the server chose, nor one of another server).
        let known = rows.map { KnownServer(id: $0.id, name: $0.name, address: nil) }
        let proposed = ServerName.cleanDaemon(m.facts?.macName) ?? storage(id)?.daemonName.flatMap(ServerName.cleanDaemon) ?? m.address?.firstLabel ?? "Server"
        m.setMacNameOverride(ServerName.unique(proposed, among: known, except: id))
        list.add(id)
        adding = nil
        show(m)
        naming = id
    }

    // MARK: - Rename

    /// The owner's name for a server. Review A11: the prompt always saves a name (an empty field saves the name shown
    /// now), so a server can never change its shown name later; names are unique, letter case aside. Returns the text
    /// of a refusal, or nil when the name was saved.
    @discardableResult func rename(_ id: String, to name: String) -> String? {
        guard list.ids.contains(id) || adding?.environment.serverId == id else { return nil }
        // A rename writes a setting. A process that cannot read its settings (`needsRelaunch`) writes none of them.
        if needsRelaunch { return Self.relaunchMessage }
        // One server: an empty name gives the server's own name again, as before (no other server to pass as).
        if list.ids.count == 1, id == active.environment.serverId, ServerName.clean(name) == nil {
            active.setMacNameOverride("")
            revision += 1
            return nil
        }
        let chosen = ServerName.clean(name) ?? self.name(of: id)
        let known = rows.map { KnownServer(id: $0.id, name: $0.name, address: nil) }
        if ServerName.isTaken(chosen, by: known, except: id) { return ServerName.takenText(chosen) }
        if id == active.environment.serverId {
            active.setMacNameOverride(chosen)
        } else if let s = storage(id) {
            s.defaults.set(chosen, forKey: AppModel.macNameOverrideKey)
        }
        revision += 1
        return nil
    }

    /// A server's own name, clean (30 characters) and made unique in the list; nil when nothing is left of it.
    func freeName(_ daemonName: String, for id: String) -> String? {
        guard let clean = ServerName.cleanDaemon(daemonName) else { return nil }
        return ServerName.unique(clean, among: rows.map { KnownServer(id: $0.id, name: $0.name, address: nil) }, except: id)
    }

    /// The text that the name prompt starts with: the owner's name, else the server's own name.
    func nameDraft(_ id: String) -> String {
        if id == active.environment.serverId {
            return active.macNameOverride ?? ServerName.cleanDaemon(active.facts?.macName) ?? storage(id)?.daemonName.flatMap(ServerName.cleanDaemon) ?? ""
        }
        let s = storage(id)
        return ServerName.clean(s?.ownerName) ?? s?.daemonName.flatMap(ServerName.cleanDaemon) ?? ""    // review 4, F9
    }

    // MARK: - Disconnect and remove

    /// A server that did not answer its Disconnect: the app asks "Remove anyway" or "Keep" (review A10).
    struct NoAnswer: Identifiable, Equatable {
        let id: String
        let name: String
    }
    var noAnswer: NoAnswer?

    /// "Disconnect" of a server. The server forgets this device and its APNs token, then the phone forgets the pairing
    /// and every file of that server (security 7.5). The last server stays in the list, on its pairing screen (as
    /// with one server). Another server leaves the list; for the active one the first server left becomes active.
    /// A server that is not the last one and does not answer is kept until the owner says "Remove anyway".
    func disconnect(_ id: String) async {
        guard list.ids.contains(id), !protectsMain(id) else { return }
        let isActive = id == active.environment.serverId
        if list.ids.count == 1 {
            await active.disconnectThisIPhone()             // its end of the pairing removes the unsent Replies (D2)
            return
        }
        guard let m = isActive ? active : model(for: id, onScreen: false) else { return }
        let name = name(of: id)
        if await m.askServerToForget() {
            remove(id, model: m)
        } else {
            if !isActive { m.stop() }
            noAnswer = NoAnswer(id: id, name: name)
        }
    }

    /// "Keep" after a Disconnect with no answer (review 1, finding 11): the server is fully in use again. For the active
    /// one the Disconnect stopped the presence and may have removed the APNs token on the server: they come back now.
    /// Review 2, N10: a server that is not active gets its token again now (the Disconnect may have removed it), through
    /// a model of its own that stops after it.
    func keep(_ id: String) {
        noAnswer = nil
        guard list.ids.contains(id) else { return }
        if id == active.environment.serverId {
            guard active.phase == .ready else { return }
            let m = active
            keeping = Task { await m.push.resume(client: m.client, facts: m.facts) }
            return
        }
        guard let m = model(for: id, onScreen: false) else { return }
        let token = active.push.deviceToken
        keeping = Task {
            await m.registerPushAgain(token: token)
            m.stop()
        }
    }
    /// The work of the last "Keep" (tests wait for it).
    @ObservationIgnored private(set) var keeping: Task<Void, Never>?

    /// "Remove anyway" after a Disconnect with no answer.
    func removeAnyway(_ id: String) {
        noAnswer = nil
        remove(id)
    }

    /// "Remove" of a server whose pairing is gone (a revoke), or "Remove anyway".
    func remove(_ id: String) {
        guard list.ids.contains(id), list.ids.count > 1, !protectsMain(id) else { return }
        let m = id == active.environment.serverId ? active : model(for: id, onScreen: false)
        remove(id, model: m)
    }

    /// Review A6, in this order: the model stops, its Outbox and cache are wiped, then the storage goes. The record
    /// leaves the list first, so no switch can reach it meanwhile. The active one: the first server left comes on screen.
    private func remove(_ id: String, model m: AppModel?) {
        guard list.ids.count > 1 else { return }
        let wasActive = id == active.environment.serverId
        let name = name(of: id)
        let onTheTailnet = usesTheNode(id)
        let lastOnTheNode = onTheTailnet && isLastOnTheNode(except: id)
        list.remove(id)
        save()
        if wasActive, let next = model(for: list.active, onScreen: true) {
            show(next)
            if started { Task { await next.start() } }
        }
        m?.forgetEverything()
        storage(id)?.remove()
        if naming == id { naming = nil }
        // Review 1, finding 10 and review 2, N5: only for a server that the node reached. The last one on the node signs
        // it out (as one server's Disconnect does); else the owner hears that it stays.
        if lastOnTheNode { signOutNode() } else if onTheTailnet { tailscaleNotice(name) }
        revision += 1
    }

    /// A revoke that a model heard after a switch stopped it (review A4): that server's pairing and files go, its record
    /// stays (the list shows that it needs a pairing). The node, the badge and the screen of the active server do not change.
    func lateRevoke(_ id: String) {
        guard id != active.environment.serverId, list.ids.contains(id) else { return }
        storage(id)?.forgetPairing()
        revision += 1
        forgetUnsentIfNoServerIsPaired()
    }

    /// Review A9: the node stays while another server needs it; the owner hears that the server that left (`name`) may
    /// still be reachable from this node.
    /// The node signs out at the control server (at most `AppModel.tailscaleWipeLimit`); with no answer in time the
    /// owner hears to remove it in the admin console.
    private func signOutNode() {
        // Review 3, E1: no model of this launch made the node (the active server was not paired), but its state is on
        // disk: it is made now to sign it out. No state: no node is made only for this.
        if !tailscaleMade, nodeStateOnDisk() { _ = sharedTailscale(active.environment) }
        guard let node = tailscale?.0, node.signedIn || node.wanted else { return }
        let sleep = nodeSignOutSleep
        nodeSignOut = Task { [weak self] in
            let ok = await tailscaleLogout(nodeRunning: true, startForLogout: {},
                                           logout: { await node.signOut(); return await node.signOutNotice == nil },
                                           limit: AppModel.tailscaleWipeLimit, sleep: sleep)
            if !ok { self?.notice = TailscaleController.removeInAdminText }
        }
    }
    /// The node has a state on disk (a test gives a stand-in).
    @ObservationIgnored var nodeStateOnDisk: @MainActor () -> Bool = { TailscaleSetup.nodeStateExists }
    /// The last sign-out of the node (tests wait for it), and its clock.
    @ObservationIgnored private(set) var nodeSignOut: Task<Void, Never>?
    @ObservationIgnored var nodeSignOutSleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }

    private func tailscaleNotice(_ name: String) {
        guard let node = tailscale?.0, node.isConnected || node.wanted else { return }
        notice = Self.nodeStaysText(name)
    }

    static func nodeStaysText(_ name: String) -> String {
        "The built-in Tailscale stays on for your other servers. \(name) may still be reachable from this iPhone on your tailnet. To end that, remove this iPhone in the Tailscale admin console."
    }

    /// The server's address or its fallback address is on the tailnet (the built-in node can reach it).
    func usesTheNode(_ id: String) -> Bool {
        guard let s = storage(id) else { return false }
        return [s.address, s.defaults.string(forKey: AppModel.fallbackKey)].compactMap { $0.flatMap(DaemonAddress.init) }.contains { $0.isTailnet }
    }

    /// Review A9 and review 1, finding 10: the node leaves only when no other server has a pairing AND a tailnet address.
    func isLastOnTheNode(except id: String) -> Bool {
        guard listTrusted else { return false }                 // review 3, B3: keep the node
        return LastServerRule.isLast(otherCredentials: list.ids.filter { $0 != id && usesTheNode($0) }.compactMap { storage($0)?.credentials }.map { c in { try c.read() } })
    }

    /// `-resetState` (DEBUG): every server's storage goes, and the list (review A6: by a search, before the list goes).
    nonisolated static func removeEveryServer(roots: ServerStorage.Roots) {
        let ids = Set((roots.appDefaults.stringArray(forKey: idsKey) ?? []) + [ServerID.first])
        for id in ids { ServerStorage(id: id, roots: roots)?.remove() }
        ServerStorage.sweep(keeping: [], roots: roots)
        try? FileManager.default.removeItem(at: roots.support.appendingPathComponent("servers", isDirectory: true))
        try? FileManager.default.removeItem(at: InboxFileLoader.top)
        roots.appDefaults.removeObject(forKey: idsKey)
        roots.appDefaults.removeObject(forKey: activeKey)
    }

    // MARK: - Notifications (multi-server review A1 to A3)

    /// The tag of a server's pairing (`PushFromTag`), made from its Keychain value each time (kept in memory only).
    private func tag(of id: String) -> String? {
        guard let s = storage(id), let value = try? s.credentials.read() else { return nil }
        return PushFromTag.make(cookieValue: value)
    }

    /// The server of a notification: the one whose pairing makes its `from` tag (constant-time compare), else none.
    func pushRoute(_ payload: PushPayload) -> PushServerRoute {
        guard listIsTrustedNow() else { return .none }      // review 2, N1: never from a list that was not read
        return pushServer(from: payload.from, servers: list.ids.map { PushServerCandidate(id: $0, tag: tag(of: $0)) })
    }

    /// Which delivered notifications are the server's (A2).
    /// Not trusted (review 2, N1): never "the sole server" (an untagged notification may be another server's).
    private func origin(of id: String) -> PushOrigin {
        let trusted = listIsTrustedNow()
        return PushOrigin(tag: tag(of: id), sole: trusted && list.ids.count == 1)
    }

    /// The device id of each other server's credential (A1: two records never share a device id).
    private func deviceIds(except id: String) -> Set<String> {
        Set(list.ids.filter { $0 != id }.compactMap { other in
            (try? storage(other)?.credentials.read()).flatMap { $0 }.flatMap { AddressProof.deviceId(cookieValue: $0) }
        })
    }

    /// Each foreground: the notifications of a tag that no server makes go (A2), and the badge is the active
    /// server's count (iOS sets it from the last push of any server).
    func cameToForeground() async {
        loadUnsent()                                        // a Reply of the background, or one that the owner hid
        await removeStrayNotifications()
        await active.refreshUnread()
    }

    /// The notifications of a tag that no server of the list makes go (A2), only from a trusted list (review 2, N1:
    /// a short list would take another server's notifications for strays). At the start too (review 2, N12).
    private func removeStrayNotifications() async {
        guard listIsTrustedNow() else { return }
        let tags = list.ids.compactMap(tag(of:))
        if let removeStrays { await removeStrays(tags) } else { await active.push.system.removeDelivered(notFrom: tags) }
    }

    // MARK: A Reply that found no server (A3)

    /// A Reply that no server could be picked for (review A3), and what the app knows of the notification that it
    /// answered. `title` is the notification's own text (its server wrote it), shown as such.
    struct UnsentReply: Codable, Equatable, Identifiable {
        var id = UUID()
        var text: String
        var title: String?
        var at: Date?
    }

    /// The Replies that wait, the oldest first, at most `unsentLimit` (review 1, finding 11: a list, so a second Reply
    /// never replaces the first). A file of Application Support (not in a backup, not in a server's cache).
    private(set) var unsentReplies: [UnsentReply] = []
    /// The sheet is on screen. A swipe down hides it until the next foreground; the Replies stay.
    var showsUnsent = false
    /// The Reply that the sheet shows.
    var unsentReply: UnsentReply? { showsUnsent ? unsentReplies.first : nil }
    /// The server that "Send to" sends to now (review 2, N4: one send at a time; the sheet's rows wait).
    private(set) var sendingUnsent: String?

    static let unsentLimit = 20
    /// The most bytes of one kept Reply, and characters of its notification's title (review 2, N12).
    static let unsentTextLimit = 4096
    static let unsentTitleLimit = 120
    private var unsentURL: URL { source.roots.support.appendingPathComponent("unsent-replies.json") }

    /// The Replies that the owner sent or discarded while the file could not be written (review 3, D1): a read of the
    /// file does not bring them back until a write succeeds.
    @ObservationIgnored private var removedUnsent: Set<UUID> = []
    /// Tests: runs in the wait of `sendUnsent` (a revoke there).
    @ObservationIgnored var afterUnsentTargetWait: (() async -> Void)?

    private func keepUnsent(_ text: String, title: String?, at: Date?) {
        loadUnsent()
        // Review 3, D3: one character over the limit gives an empty cut: no entry with no text.
        let cut = Self.cut(text, bytes: Self.unsentTextLimit)
        guard !cut.isEmpty else { return }
        let reply = UnsentReply(text: cut, title: ServerName.cleanLine(title, limit: Self.unsentTitleLimit), at: at)
        unsentReplies.append(reply)
        // At the limit the oldest goes: a Reply from a flood of notifications is worth less than the newest.
        if unsentReplies.count > Self.unsentLimit { unsentReplies.removeFirst(unsentReplies.count - Self.unsentLimit) }
        writeUnsent()
        showsUnsent = true
    }

    /// The first `bytes` bytes of UTF-8, on a character boundary.
    static func cut(_ text: String, bytes: Int) -> String {
        guard text.utf8.count > bytes else { return text }
        var out = ""
        for c in text {
            if out.utf8.count + String(c).utf8.count > bytes { break }
            out.append(c)
        }
        return out
    }

    /// Writes the list; false when the write failed (the list in memory stays, review 2, N8).
    @discardableResult private func writeUnsent() -> Bool {
        let fm = FileManager.default
        guard !unsentReplies.isEmpty else {
            try? fm.removeItem(at: unsentURL)
            let gone = !fm.fileExists(atPath: unsentURL.path)
            if gone { removedUnsent = [] }
            return gone
        }
        do {
            try fm.createDirectory(at: source.roots.support, withIntermediateDirectories: true)
            try JSONEncoder().encode(unsentReplies).write(to: unsentURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch { return false }
        removedUnsent = []
        var url = unsentURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        return true
    }

    /// At the launch and at each foreground: the kept Replies show again. A Reply in memory that the file does not
    /// have (a write that failed) stays (review 2, N8).
    func loadUnsent() {
        let onDisk = ((try? Data(contentsOf: unsentURL)).flatMap { try? JSONDecoder().decode([UnsentReply].self, from: $0) } ?? [])
            .filter { !removedUnsent.contains($0.id) }
        let onlyInMemory = unsentReplies.filter { r in !onDisk.contains { $0.id == r.id } }
        unsentReplies = Array((onDisk + onlyInMemory).filter { !$0.text.isEmpty }.suffix(Self.unsentLimit))
        if !onlyInMemory.isEmpty { writeUnsent() }
        showsUnsent = !unsentReplies.isEmpty
    }

    /// "Discard" of the Reply on the sheet; the next one shows.
    func discardUnsent() {
        guard let first = unsentReplies.first, sendingUnsent == nil else { return }
        removeUnsent(first)
    }

    /// One Reply leaves the list, and stays out of it even when the write fails (review 3, D1).
    private func removeUnsent(_ reply: UnsentReply) {
        unsentReplies.removeAll { $0.id == reply.id }
        removedUnsent.insert(reply.id)
        writeUnsent()
        showsUnsent = !unsentReplies.isEmpty
    }

    /// The servers that "Send to" offers: the paired ones (review 2, N12).
    var unsentTargets: [Row] {
        rows.filter { $0.isActive ? active.phase == .ready : (!$0.lostPairing && $0.address != nil) }
    }

    /// "Send to <name>": `reply` (the one that the sheet shows) goes to that server through a client of its own record
    /// (its draft on a failure). Review 2, N4: only the Reply on the sheet, one send at a time. A server with no pairing
    /// now keeps the Reply in the list. True: the server took it.
    @discardableResult func sendUnsent(_ reply: UnsentReply, to id: String) async -> Bool {
        guard sendingUnsent == nil, unsentReplies.first == reply, unsentTargets.contains(where: { $0.id == id }) else { return false }
        sendingUnsent = id
        defer { sendingUnsent = nil }
        let m = id == active.environment.serverId ? active : model(for: id, onScreen: false)
        defer { if let m, m !== active { m.stop() } }
        guard let handler = await m?.replyHandler() else { return false }
        await afterUnsentTargetWait?()
        // Review 3, D3: the target is checked again after the wait (a revoke in it). The Reply stays first in the list.
        guard unsentTargets.contains(where: { $0.id == id }), list.ids.contains(id) else { return false }
        if unsentReplies.first == reply { removeUnsent(reply) }
        return await handler.reply(reply.text)
    }

    /// Review 2, N12 and review 3, D2: when no paired server is left, for any reason (a Disconnect, a revoke, "Pair
    /// again"), a Reply that waits has no server any more: the list and its file go. So a Mac that is paired later
    /// never gets "Send to" for an old Reply.
    func forgetUnsentIfNoServerIsPaired() {
        guard listTrusted, unsentTargets.isEmpty else { return }
        forgetUnsent()
    }

    private func forgetUnsent() {
        unsentReplies = []
        showsUnsent = false
        try? FileManager.default.removeItem(at: unsentURL)
    }

    static let unsentNote = LocalNote(title: "Not sent", body: "Open Dispatch to send it.")
}

extension ServerShelf: PushRouting {
    /// A tap: the server of the notification becomes the active one (only a server that is paired), then the tap goes
    /// on as with one server. No server (an older daemon with several servers, a wrong tag): the app opens and does
    /// not navigate.
    func tapped(_ payload: PushPayload) async {
        guard case .server(let id) = pushRoute(payload) else { return }
        if id != active.environment.serverId {
            guard tag(of: id) != nil else { return }        // A11: only a server that is paired (`.ready` at its start)
            switchTo(id)
        }
        guard id == active.environment.serverId else { return }
        await active.push.tapped(payload)
    }

    /// A notification in the foreground: another server's always shows; the active server's by its own rule; one with
    /// a tag that no server makes never shows (A2).
    func showsBanner(_ payload: PushPayload) -> Bool {
        switch pushRoute(payload) {
        case .server(let id) where id == active.environment.serverId: return active.push.showsBanner(payload)
        case .server: return true
        case .none: return payload.from == nil || !listTrusted    // not trusted: the app cannot tell, so it shows
        }
    }

    /// A Reply goes to the server that sent the notification (active or not), through a client of that server's own
    /// address and credential, with that server's draft as the fallback. No server: nothing is sent and no draft
    /// gets it (one tap on Send would send it to the wrong server); it waits in the app's slot (A3).
    func reply(_ text: String, payload: PushPayload, note: PushNoteInfo? = nil, tasks: BackgroundTasks) async {
        switch pushRoute(payload) {
        case .server(let id) where id == active.environment.serverId:
            await active.push.reply(text, tasks: tasks)
        case .server(let id):
            guard let m = model(for: id, onScreen: false) else { return }
            await m.push.reply(text, tasks: tasks)
            m.stop()
        case .none:
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            keepUnsent(trimmed, title: note?.title, at: note?.date)
            await active.push.system.show(Self.unsentNote)
        }
    }
}

// MARK: - Sources

extension ServerShelf.Source {
    /// The real app.
    static var live: Self { Self(roots: .live, environment: { AppEnvironment.live($0) }) }

    /// `-scene <name>` in a DEBUG build, else the real app.
    @MainActor static func fromLaunchArguments(_ arguments: [String] = ProcessInfo.processInfo.arguments) -> Self {
        #if DEBUG
        if let i = arguments.firstIndex(of: "-scene"), i + 1 < arguments.count, let s = scene(arguments[i + 1], arguments: arguments) { return s }
        if arguments.contains("-resetState") { AppEnvironment.resetLiveState() }
        #endif
        return .live
    }

    #if DEBUG
    /// A scene. Its first server is the scene of today (`AppEnvironment.scene(named:)`); a server that the add flow makes
    /// answers from the `pairing` scene. The scene `servers` has the servers of `servers/servers.json` (two fixture
    /// folders). Credentials are in memory, kept here, so a switch back finds them.
    @MainActor static func scene(_ name: String, arguments: [String]) -> Self? {
        guard let first = AppEnvironment.scene(named: name) else { return nil }
        let tmp = FileManager.default.temporaryDirectory
        let keep = arguments.contains("-keepDefaults")
        let prefix = "dispatch.scene.\(name)."
        let credentials = SceneCredentials()
        var roots = ServerStorage.Roots(support: tmp.appendingPathComponent("scene-\(name)-servers", isDirectory: true), caches: tmp, temporary: tmp,
                                        appDefaults: first.appDefaults, suitePrefix: prefix, credentials: { credentials.store($0) })
        // `-madeLocked`: the shelf is made before the first unlock, and the unlock comes before the start (review 6,
        // R6-1: the pictures of `needsRelaunch`, with `-listUnreadable`).
        if arguments.contains("-madeLocked") {
            let lock = SceneLock()
            roots.protectedDataAvailable = { !lock.locked }
            DispatchQueue.main.async { lock.locked = false }
        }
        let plan = ScenePlan.load(name)
        if !keep { try? FileManager.default.removeItem(at: roots.support) }      // the caches of the last launch
        plan?.apply(to: roots, keepDefaults: keep)
        // `-unsentReply <text>`: a Reply that found no server waits (the picture of its sheet). `-unsentTitle <title>`
        // gives the notification's title (else a long one that needs the cut).
        let title = arguments.firstIndex(of: "-unsentTitle").flatMap { arguments.dropFirst($0 + 1).first }
            ?? "Release 4.22.3 is ready for a check: the iPhone app, the daemon, the share extension, the widgets and the release note all passed their tests on the simulator and on the Mac mini"
        if let i = arguments.firstIndex(of: "-unsentReply"), i + 1 < arguments.count,
           let data = try? JSONEncoder().encode([ServerShelf.UnsentReply(text: arguments[i + 1],
                                                                         title: title,
                                                             at: Date().addingTimeInterval(-12 * 60))]) {
            try? FileManager.default.createDirectory(at: roots.support, withIntermediateDirectories: true)
            try? data.write(to: roots.support.appendingPathComponent("unsent-replies.json"))
        }
        // Each server's credential exists before any read (the Servers list reads the others' credentials).
        for entry in plan?.servers ?? [] {
            guard let storage = ServerStorage(id: entry.id, roots: roots) else { continue }
            _ = credentials.store(storage.credentialService, cookie: entry.paired ? "v2.\(entry.deviceId ?? "dev-scene").sig" : nil)
        }
        var made: [String: AppEnvironment] = [:]
        let environment: @MainActor (ServerStorage) -> AppEnvironment? = { storage in
            if let e = made[storage.id] { return e }
            let e: AppEnvironment?
            if let entry = plan?.servers.first(where: { $0.id == storage.id }) {
                let device = entry.deviceId ?? "dev-scene"
                e = AppEnvironment.scene(named: entry.scene, storage: storage,
                                         credential: credentials.store(storage.credentialService, cookie: entry.paired ? "v2.\(device).sig" : nil),
                                         deviceId: device)
            } else if storage.id == ServerID.first {
                e = first
            } else {
                // An added server answers from the `pairing` scene, with a device id of its own.
                let device = "dev-" + storage.id.prefix(8)
                e = AppEnvironment.scene(named: "pairing", storage: storage, credential: credentials.store(storage.credentialService, cookie: nil),
                                         deviceId: String(device))
            }
            made[storage.id] = e
            return e
        }
        return Self(roots: roots, environment: environment)
    }
    #endif
}

#if DEBUG
/// `-madeLocked`: protected data is not available until the first turn of the main queue after the launch.
final class SceneLock: @unchecked Sendable {
    var locked = true
}

/// The credentials of a scene's servers, in memory, by Keychain service.
final class SceneCredentials: @unchecked Sendable {
    private var stores: [String: MemoryCredentialStore] = [:]
    private let lock = NSLock()

    func store(_ service: String) -> CredentialStore { store(service, cookie: nil) }

    func store(_ service: String, cookie: String?) -> MemoryCredentialStore {
        lock.lock(); defer { lock.unlock() }
        if let s = stores[service] { return s }
        let s = MemoryCredentialStore(cookie)
        stores[service] = s
        return s
    }
}

/// A scene server's answers with its own device id (`dev-scene` of the fixtures becomes `deviceId`).
struct DeviceSceneTransport: HTTPTransport {
    let inner: HTTPTransport
    let deviceId: String

    private func swap(_ r: (Data, HTTPURLResponse)) -> (Data, HTTPURLResponse) {
        guard deviceId != "dev-scene" else { return r }
        let body = Data(String(decoding: r.0, as: UTF8.self).replacingOccurrences(of: "dev-scene", with: deviceId).utf8)
        var headers: [String: String] = [:]
        for (k, v) in r.1.allHeaderFields { if let k = k as? String, let v = v as? String { headers[k] = v.replacingOccurrences(of: "dev-scene", with: deviceId) } }
        return (body, HTTPURLResponse(url: r.1.url!, statusCode: r.1.statusCode, httpVersion: "HTTP/1.1", headerFields: headers)!)
    }
    /// The fixtures' routes name `dev-scene`: a request for this server's device id asks for it.
    private func back(_ r: URLRequest) -> URLRequest {
        guard deviceId != "dev-scene", let url = r.url?.absoluteString, url.contains(deviceId) else { return r }
        var out = r
        out.url = URL(string: url.replacingOccurrences(of: deviceId, with: "dev-scene"))
        return out
    }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { swap(try await inner.send(back(request))) }
    func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) { swap(try await inner.send(back(request), limit: limit)) }
    func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse) {
        swap(try await inner.send(back(request), sent: sent))
    }
}

/// `Fixtures/Scenes/<name>/servers.json`: the servers of a scene with more than one (their ids, the fixture folder
/// of each, the address, the owner's name and the server's own name), and the active one.
struct ScenePlan: Decodable {
    struct Entry: Decodable {
        var id: String
        var scene: String
        var address: String
        var name: String?
        var daemonName: String?
        var deviceId: String?
        var paired = true
        /// The daemon's `apns-from-v1` (deviation (a)); nil: the facts of the scene say it.
        var tagsPushes: Bool?
        private enum CodingKeys: String, CodingKey { case id, scene, address, name, daemonName, deviceId, paired, tagsPushes }
        init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id); scene = try c.decode(String.self, forKey: .scene)
            address = try c.decode(String.self, forKey: .address)
            name = try c.decodeIfPresent(String.self, forKey: .name); daemonName = try c.decodeIfPresent(String.self, forKey: .daemonName)
            deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId); paired = try c.decodeIfPresent(Bool.self, forKey: .paired) ?? true
            tagsPushes = try c.decodeIfPresent(Bool.self, forKey: .tagsPushes)
            // The pictures of a state: `-serverUnpaired <id>` (its pairing is gone), `-serverOld <id>` (no `apns-from-v1`).
            let args = ProcessInfo.processInfo.arguments
            func named(_ flag: String) -> Bool { args.firstIndex(of: flag).flatMap { args.dropFirst($0 + 1).first } == id }
            if named("-serverUnpaired") { paired = false }
            if named("-serverOld") { tagsPushes = false }
        }
    }
    var servers: [Entry]
    var active: String?

    static func load(_ scene: String) -> ScenePlan? {
        guard let url = Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent(scene).appendingPathComponent("servers.json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ScenePlan.self, from: data)
    }

    /// The list, and each server's address and names, in the scene's defaults (`-keepDefaults` keeps a later name).
    func apply(to roots: ServerStorage.Roots, keepDefaults: Bool) {
        let args = ProcessInfo.processInfo.arguments
        let active = args.firstIndex(of: "-server").flatMap { args.dropFirst($0 + 1).first } ?? self.active
        if !keepDefaults || roots.appDefaults.stringArray(forKey: ServerShelf.idsKey) == nil {
            roots.appDefaults.set(servers.map(\.id), forKey: ServerShelf.idsKey)
            roots.appDefaults.set(active, forKey: ServerShelf.activeKey)
        }
        // `-listUnreadable`: the list is gone and the added servers are folders only (review 3, B1, picture 20).
        if args.contains("-listUnreadable") {
            roots.appDefaults.removeObject(forKey: ServerShelf.idsKey)
            roots.appDefaults.removeObject(forKey: ServerShelf.activeKey)
            for e in servers where e.id != ServerID.first { ServerStorage(id: e.id, roots: roots)?.makeFolders() }
        }
        for e in servers {
            guard let s = ServerStorage(id: e.id, roots: roots) else { continue }
            if !keepDefaults, let suite = s.suiteName { roots.appDefaults.removePersistentDomain(forName: suite) }
            let d = s.defaults
            if keepDefaults, d.string(forKey: AppModel.addressKey) != nil { continue }
            d.set(e.address, forKey: AppModel.addressKey)
            d.set(e.name, forKey: AppModel.macNameOverrideKey)
            d.set(e.daemonName, forKey: AppModel.macNameKey)
            if let tags = e.tagsPushes { d.set(tags, forKey: AppModel.tagsPushKey) }
        }
        // `-mainAddressGone`: `main` keeps its credential, and its address reads as absent (as the empty defaults of a
        // process that started locked give it; review 6, R6-1, picture 24).
        if args.contains("-mainAddressGone") { roots.appDefaults.removeObject(forKey: AppModel.addressKey) }
    }
}
#endif
