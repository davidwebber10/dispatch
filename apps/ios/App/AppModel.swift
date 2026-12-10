import Foundation
import Network
import Observation
import UserNotifications
import Synchronization
import DispatchKit

/// The app for ONE server: paired or not, the client of the Mac, the events socket and the conversation. `ServerShelf`
/// holds the model of the active server (and makes a new one at each switch).
@MainActor @Observable final class AppModel {
    enum Phase: Equatable { case pairing(address: String?), ready }

    nonisolated static let addressKey = "daemon.address"
    nonisolated static let macNameKey = "daemon.macName"
    /// The cache's key for the device id of the pairing whose rows it holds (whoami). Another id wipes the cache.
    nonisolated static let pairKey = "pairDeviceId"
    /// The server's defaults key: true when its daemon tags each notification with its pairing (`apns-from-v1`), false
    /// when its capability list has no such entry; no value before the first facts (deviation (a): the update hint).
    nonisolated static let tagsPushKey = "daemon.tagsPush"

    private(set) var phase: Phase
    private(set) var facts: DaemonFacts?
    /// This iPhone's device on the Mac, from the last whoami (the facts can come later).
    private(set) var deviceId: String?
    private(set) var link: LinkState = .closed
    /// The URL error of the last check that got no answer; nil after an answer.
    private(set) var lastUnreachable: URLError.Code?
    /// True after the first open of the socket: a later `.connecting` is a reconnect.
    private(set) var hasOpened = false
    let chat: ChatStore
    // MARK: Inbox
    /// The Inbox and the Threads sheet (Tasks 27, 30; `Inbox/SideStores.swift`). The socket's events reach them after Chat.
    let side: SideStores
    // MARK: Voice
    /// The one voice call, to Chat (Task 29; `Voice/`). It outlives its screen.
    let voice: VoiceModel
    // MARK: Notifications
    /// Notifications (Task 31; `Push/`): the permission, the token, presence, the badge, a tap and a Reply.
    let push: PushModel
    /// The client of now and the plan of its network (security check 3, T1). Nil while there is none: a route change
    /// retires the client at once, before the next one connects.
    private(set) var connection: PlannedClient?
    var client: DaemonClient? { connection?.client }
    // MARK: Send
    /// The sends of Chat, from the tap to their row (Task 26). The store's user rows confirm them.
    let outbox: Outbox
    /// The composer and the transcript (two layers of ChatScreen) through the model.
    let chatBridge = ChatBridge()
    /// The open thread pages (security check 3, T2: the background discards them; `AppModel+Suspension.swift`).
    let threadPages = ThreadPageList()
    /// "Try again" of the Connection sheet (security check 3, T7a).
    let proofRetry = RetryPacer()
    /// Whether the Mac takes a `clientId` (nil until the first facts: the app sends it; a daemon before 4.22.0 ignores it).
    @ObservationIgnored private let clientIdSupport = ClientIdSupport()
    /// Whether the owner allows notifications (the "Notifications" row).
    private(set) var notificationsOn = false

    /// The route of the next client. A client takes its network from its own plan (`RoutePlan`, read one time at its
    /// connect), never from this value later. The built-in Tailscale route is Task 32.
    @ObservationIgnored var route: DaemonRoute = DirectRoute()
    /// Bumped by each route change: a connect that read an older route stops (security check 3, T1).
    @ObservationIgnored private var routeGeneration = 0
    /// Whether a VPN is up (the Tailscale app). A test can replace it.
    @ObservationIgnored var vpnProbe: () -> Bool = VPNProbe.isUp

    var vpnUp: Bool { vpnProbe() }

    /// The last check: the address did not prove that it is the Mac (security A1; not for no answer, which is
    /// `lastUnreachable`). Nil after an answer of the Mac.
    private(set) var proofProblem: ProofFailure?

    /// The status line: from the link, the last check and the VPN.
    var status: ConnectionStatus {
        let reason = proofProblem.flatMap(UnreachableReason.init(proof:)) ?? lastUnreachable.map { code in
            address.map { classify(code, address: $0, route: route.kind, vpnUp: vpnUp) } ?? .noAnswer
        }
        return ConnectionStatus.from(link: link, hasOpened: hasOpened, unreachable: reason, mac: macName)
    }

    @ObservationIgnored let environment: AppEnvironment
    @ObservationIgnored private let cache: ChatCache
    @ObservationIgnored private(set) var socket: EventsSocket?
    /// False from `.background` until `.active` (security check 4, F1; `AppModel+Suspension.swift`).
    @ObservationIgnored var appActive: Bool
    /// The last change of the gate's state (the changes run one after the other).
    @ObservationIgnored var activity: Task<Void, Never>?
    /// The wait of the socket's reconnects (a test gives a stand-in).
    @ObservationIgnored var socketSleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    @ObservationIgnored private var socketTasks: [Task<Void, Never>] = []
    /// The one path monitor of the app (made at the first connect; security A1).
    @ObservationIgnored private var pathWatcher: PathWatching?
    /// Makes the path monitor; nil in a scene (a test gives a stand-in that it fires).
    @ObservationIgnored lazy var makePathWatcher: @MainActor () -> PathWatching? = { [environment] in environment.isScene ? nil : SystemPathWatcher() }
    /// The check that runs, and the client that it is for. A request for the same client joins it; a request for a
    /// new client waits for it and then runs its own check (a new client always gets its own facts).
    @ObservationIgnored private var checkTask: (client: DaemonClient, task: Task<Void, Never>)?
    /// The fetch of the three facts (one at a time); it never holds up a check.
    @ObservationIgnored private var factsTask: Task<Void, Never>?
    @ObservationIgnored private var pathSeen = false
    /// The last path of the monitor (security A1).
    @ObservationIgnored private var lastPath: PathSignature?
    /// The last start found the Keychain locked: it did not connect, and it waits for the unlock.
    @ObservationIgnored private var credentialLocked = false

    /// `active`: the app's state at launch (a notification Reply or a push launches it in the background, not active).
    init(environment: AppEnvironment, voice: VoiceModel = VoiceModel(), active: Bool = AppModel.launchedActive) {
        #if DEBUG
        LaunchClock.mark("model-init")
        #endif
        self.environment = environment
        appActive = active
        self.voice = voice
        side = SideStores(inboxRoot: environment.inboxFilesURL)
        cache = AppModel.openCache(at: environment.cacheURL)
        let api = CurrentChatAPI()
        chatAPI = api
        chat = ChatStore(api: api, cache: cache)
        // MARK: Send
        let support = clientIdSupport
        outbox = Outbox(api: api, folder: environment.outboxURL, hasClientId: { support.has })
        outbox.onFailure = { _ in Haptics.shared.play(.error) }
        outbox.watch(chat)                                  // R1: user rows confirm sends; older pages are searched for them
        let address = environment.defaults.string(forKey: Self.addressKey)
        // A credential that cannot be read now (a locked Keychain) is kept: no pairing screen for it.
        phase = Self.mayHaveCredential(environment.credentials) && address != nil ? .ready : .pairing(address: address)
        // MARK: Notifications (`ServerShelf` attaches the push model of the active server to `PushRelay`)
        push = PushModel.make(isScene: environment.isScene, serverDefaults: environment.defaults, appDefaults: environment.appDefaults)
        push.navigator.places = self
        // MARK: Settings
        loadSettings()
        // Task 35: the cached rows are in the store before the first draw (the transcript's first layout has them; `start`
        // runs after the first frame).
        if phase == .ready {
            chat.openFromCache()
            cacheOpenedAtInit = true
        }
    }

    /// The cache was read in `init`: the first `start` does not read it again.
    @ObservationIgnored private var cacheOpenedAtInit = false

    /// The Chat routes go to the client of the moment (the store is made before there is one).
    @ObservationIgnored private let chatAPI: CurrentChatAPI

    var address: DaemonAddress? { environment.defaults.string(forKey: Self.addressKey).flatMap(DaemonAddress.init) }

    /// The name of the Mac: the last check's, else the one kept from before, else the first label of the address.
    var macName: String {
        macNameOverride ?? ServerName.cleanDaemon(facts?.macName ?? environment.defaults.string(forKey: Self.macNameKey)) ?? address?.firstLabel ?? "the Mac"
    }

    // MARK: Composer
    /// The composer's way to the draft (the cache) and to the Chat routes (Tasks 23 to 25; `Composer/`).
    var composerCache: ChatCache { cache }
    var composerAPI: ChatAPI { chatAPI }

    // MARK: - Start

    /// Draws the cache first (no network), then checks the pairing, then opens the socket and loads the tail.
    func start() async {
        guard !stopped else { return }              // MARK: Servers (security A4: a stopped model is stopped for ever)
        guard Self.mayHaveCredential(environment.credentials), let address else { phase = .pairing(address: address?.url.absoluteString); return }
        #if DEBUG
        LaunchClock.mark("start")
        #endif
        if cacheOpenedAtInit { cacheOpenedAtInit = false } else { chat.openFromCache() }
        outbox.confirm(chat.rows)                   // MARK: Send (a send whose row is in the cache is not "Not sent")
        phase = .ready
        // MARK: Tailscale
        setUpTailscale()                            // the node starts beside the first draw of the cache, not before it
        // Review 1, finding 1: the shelf's node can be up already (a switch, a removal): no `onChange` comes for it, so
        // the model takes the route of now before its first connect.
        applyRoute()
        // A locked Keychain: keep everything and read again at the unlock or the next foreground.
        guard (try? environment.credentials.read()) != nil else { credentialLocked = true; return }
        credentialLocked = false
        await connect(to: address)
    }

    /// True for a credential, and for a store that cannot be read now (a throw is not "no credential").
    nonisolated private static func mayHaveCredential(_ store: CredentialStore) -> Bool {
        do { return try store.read() != nil } catch { return true }
    }

    /// The device was unlocked (`protectedDataDidBecomeAvailableNotification`): a start that waited on a locked
    /// Keychain goes on.
    func protectedDataBecameAvailable() async {
        guard credentialLocked, phase == .ready, !stopped else { return }
        await start()
    }

    /// Signs in with a pairing code, keeps the address, and starts. Plain HTTP to an address that is not private
    /// sends nothing until the owner said yes to `plainHTTPQuestion` (`plainHTTPConfirmed`).
    func pair(address: DaemonAddress, code: String, plainHTTPConfirmed: Bool = false) async throws {
        // Review 6, R6-1: no code is used, no cookie is written and no cache is wiped while the settings may not be read.
        if pairingBlocked?() == true { throw PairingProblem.needsRelaunch }
        guard let normalized = PairingLink.normalize(code: code) else { throw PairingInput.Problem.badCode }
        guard !address.needsPlainHTTPWarning || plainHTTPConfirmed else { throw PairingProblem.plainHTTPNotConfirmed }
        // MARK: Servers (an address of another server of the app is refused before any sign-in)
        if let name = otherServerName?(address) { throw PairingProblem.alreadyAdded(name) }
        // Review A11: a server of the list pairs again with its own address only (a code of another server would go there).
        if let pinned = pinnedAddress?(), !address.sameServer(as: pinned) { throw PairingProblem.otherAddress }
        disconnectNotice = nil
        tailscaleRemoveNotice = nil
        let plan = try await makePlan(route)
        guard let candidate = environment.makeClient(.pairing(address), plan: plan, proofActive: appActive) else { return }
        // The cookie of this sign-in, for a best-effort unpair if the add screen closes before the end (finding 6). From
        // the sign-in itself, not from the store (review 2, N7: a close can clear the store right after the write).
        // Review 5, R5-5: the sign-in does not write the store; the cookie is kept only after the check of `stopped`.
        let signInCookie: String? = try await candidate.login(code: normalized, keep: false)
        // MARK: Servers (the add screen closed during the sign-in: nothing of it is kept, and the server forgets this
        // iPhone if it answers; review 1, finding 6)
        guard !stopped else { await abandon(candidate, plan: plan, cookie: signInCookie); throw CancellationError() }
        if let signInCookie {
            // Review 6, R6-2: a write that fails leaves no device on the Mac with no credential on the phone.
            do { try environment.credentials.write(signInCookie) } catch {
                await abandon(candidate, plan: plan, cookie: signInCookie)
                throw error
            }
        }
        // Review A1: two records never share a device id (a server that hands out another server's id is refused).
        if let value = try? environment.credentials.read(), let id = AddressProof.deviceId(cookieValue: value), otherDeviceIds().contains(id) {
            environment.credentials.clear()
            throw PairingProblem.sameDevice
        }
        try await refuseADaemonWithNoDeviceId(candidate)
        // Review 1, finding 6: the add screen can close during that wait too; nothing after this line may run then (it
        // would write the address of a storage that is gone and set the badge to 0).
        guard !stopped else { await abandon(candidate, plan: plan, cookie: signInCookie); throw CancellationError() }
        // A new pairing (maybe with another Mac): the old rows go.
        if environment.defaults.string(forKey: Self.addressKey) != address.url.absoluteString { wipeLocal() }
        clearFallback()                             // MARK: Settings (a fallback of an older pairing is not kept)
        environment.defaults.set(address.url.absoluteString, forKey: Self.addressKey)
        phase = .ready
        onPaired?()                                 // MARK: Servers (an added server becomes the active one now)
        // MARK: Tailscale (a first pairing has had no start: the node and the route of the new address)
        setUpTailscale()
        applyRoute()
        // The client that signed in counts as proven (security A1): the first connect uses it when the route is the same.
        signedIn = PlannedClient(client: candidate, plan: plan)
        await connect(to: address)
    }

    /// The body of the whoami right after a sign-in stops at 64 KB (security check 3, T7b).
    static let signInWhoamiLimit = 64 * 1024
    /// The most bytes of a short answer of the Mac: the list of devices, a terminal (security check 4, F7a).
    nonisolated static let shortAnswerLimit = 64 * 1024
    /// The most bytes of the answer of a DELETE (`{ok:true}`).
    nonisolated static let deleteAnswerLimit = 4096

    /// The client of the last sign-in and its plan, for the first connect after it (`connectNow`).
    @ObservationIgnored private var signedIn: PlannedClient?

    /// Right after a sign-in: a whoami with no device id is a daemon older than 4.22.0 (G2). Each later check would
    /// send the phone back to pairing with no word, and each try would add a device on the Mac. So the phone asks
    /// the Mac to remove the device that the sign-in just made (`GET /api/access/devices` names it as
    /// `currentDeviceId`, 4.21 has it), forgets the credential, and throws the update text (G1).
    /// A pairing that signed in on the server, then stopped (the add screen closed): the server forgets this iPhone
    /// if it answers (best effort), and the credential goes. The close removed the credential already: the cookie of the
    /// sign-in is put back for the one DELETE (a stop in between leaves it to the launch sweep: the id is not in the list).
    private func abandon(_ candidate: DaemonClient, plan: RoutePlan, cookie: String?) async {
        guard let cookie else { return }
        // Review 4, F8: the server's store is never written for this. It goes at the end only if it still holds the
        // cookie of THIS pairing (a newer sign-in stays); also for a cookie with no device id (a daemon older than 4.22.0).
        defer { if (try? environment.credentials.read()).flatMap({ $0 }) == cookie { environment.credentials.clear() } }
        guard let id = AddressProof.deviceId(cookieValue: cookie) else { return }
        // A client of the candidate's own address and route plan, through `DaemonClient` (its proof gate), with a store
        // of its own that holds only this cookie.
        guard let own = environment.makeClient(.pairing(candidate.address), plan: plan, proofActive: appActive,
                                               credentials: MemoryCredentialStore(cookie)) else { return }
        _ = try? await own.call("DELETE", "/api/access/devices/\(id)", limit: Self.deleteAnswerLimit)
    }

    private func refuseADaemonWithNoDeviceId(_ candidate: DaemonClient) async throws {
        guard let who: WhoAmI = try? await candidate.get("/api/whoami", limit: Self.signInWhoamiLimit), who.kind == "owner", (who.deviceId ?? "").isEmpty else { return }
        struct Devices: Decodable, Sendable { var currentDeviceId: String? }
        if let devices: Devices = try? await candidate.get("/api/access/devices", limit: Self.shortAnswerLimit), let id = devices.currentDeviceId, !id.isEmpty {
            _ = try? await candidate.call("DELETE", "/api/access/devices/\(id)", limit: Self.deleteAnswerLimit)
        }
        environment.credentials.clear()
        throw PairingProblem.daemonTooOld
    }

    /// Forgets the pairing on this phone: the credential and the cache go, the address stays, and the built-in
    /// Tailscale node leaves the tailnet (security A4).
    func disconnect() async {
        voice.hangUp()                              // MARK: Voice (first: no microphone stays on)
        await stopSocket()
        environment.credentials.clear()
        wipeLocal()
        connection = nil
        chatAPI.set(nil)
        phase = .pairing(address: address?.url.absoluteString)
        onPairingEnded?()
        leaveTheBuiltInRoute()
        await signOutTailscaleNode()
    }

    /// The next pairing goes on the direct route (security check 4, F4): the built-in node starts again only after a
    /// pairing. A connect that read the old route stops.
    private func leaveTheBuiltInRoute() {
        route = DirectRoute()
        routeGeneration += 1
        tailscaleFailures = 0
        tailscaleRetry?.cancel(); tailscaleRetry = nil
    }

    // MARK: Tailscale (security A4)

    /// The limit of the node's logout at a Disconnect or a revoke.
    nonisolated static let tailscaleWipeLimit: Duration = .seconds(5)
    /// The wait of that limit (a test gives a stand-in).
    @ObservationIgnored var wipeSleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    /// The line of the pairing screen when the node's logout did not reach Tailscale's control server.
    private(set) var tailscaleRemoveNotice: String?
    @ObservationIgnored private var tailscaleSigningOut = false

    /// Every path that ends on the pairing screen: the built-in node signs out at the control server (at most
    /// `tailscaleWipeLimit`), then its state folder goes, whatever the answer (`TailscaleNodeDriver.signOut`). With
    /// no answer in time, the pairing screen asks the owner to remove the node in the admin console.
    private func signOutTailscaleNode() async {
        // Once: a late check of the old client can end here too (a revoke after a Disconnect).
        guard let tailscale, tailscale.signedIn || tailscale.wanted, !tailscaleSigningOut else { return }
        // Security 7.7: the node is for every server of the app; it leaves only with the last one that uses it.
        guard isLastServer() else { onNodeStays?(); return }
        tailscaleSigningOut = true
        defer { tailscaleSigningOut = false }
        let ok = await tailscaleLogout(nodeRunning: true, startForLogout: {},
                                       logout: { await tailscale.signOut(); return await tailscale.signOutNotice == nil },
                                       limit: Self.tailscaleWipeLimit, sleep: wipeSleep)
        tailscaleRemoveNotice = ok ? nil : TailscaleController.removeInAdminText
    }

    /// "Disconnect this iPhone": the Mac forgets this device (`DELETE /api/access/devices/<id>`, with the device id
    /// kept in the cache when no whoami answered in this launch), then the phone forgets the pairing. With no answer
    /// from the Mac the phone forgets it all the same, stops the pushes of its token, and says how to remove it on
    /// the Mac (`disconnectNotice`).
    func disconnectThisIPhone() async {
        let removed = await askServerToForget()
        if !removed { push.unregisterForRemoteIfLast() }   // security 7.7: only with the last server
        await disconnect()
        if !removed { disconnectNotice = Self.disconnectNoAnswerText }
    }

    /// The first half of "Disconnect": the server forgets this iPhone's APNs token and the device. False when it did
    /// not answer (`ServerShelf` then asks "Remove anyway" for a server that is not the last one: review A10).
    func askServerToForget() async -> Bool {
        voice.hangUp()                              // MARK: Voice (first: the call does not wait for the Mac's answer)
        var reached: DaemonClient? = client
        // No client now: a new one, with a plan of its own from one read of the route.
        if reached == nil, address != nil, let plan = try? await makePlan(route) {
            reached = environment.makeClient(.first, plan: plan, proofActive: appActive)
        }
        // MARK: Notifications
        var removed = await push.disconnecting(client: reached)   // the daemon deletes this iPhone's APNs token while the cookie still works
        // The device id of this pairing: whoami's, else the one that the cookie itself names (a model that never
        // connected: a server that is not active, multi-server).
        let cookieDevice = (try? environment.credentials.read()).flatMap { $0 }.flatMap { AddressProof.deviceId(cookieValue: $0) }
        if let reached, let id = deviceId ?? facts?.deviceId ?? cache.value(Self.pairKey) ?? cookieDevice {
            do { _ = try await reached.call("DELETE", "/api/access/devices/\(id)", limit: Self.deleteAnswerLimit) } catch { removed = false }
        } else {
            removed = false
        }
        return removed
    }

    /// "Keep" of a server that is not active (review 2, N10): its facts, then the token again (the Disconnect may have
    /// removed it while the device removal failed). A model that is not on screen; the caller stops it.
    func registerPushAgain(token: Data?) async {
        guard let cookie = (try? environment.credentials.read()).flatMap({ $0 }),
              let id = AddressProof.deviceId(cookieValue: cookie), address != nil,
              let plan = try? await makePlan(route) else { return }
        let c = environment.makeClient(.first, plan: plan, proofActive: appActive)
        guard let c else { return }
        let f = await c.facts(deviceId: id, responseTime: nil)
        guard !stopped else { return }
        await push.resume(client: c, facts: f)
        if let token { await push.tokenArrived(token) }
    }

    /// The line of the pairing screen after a Disconnect that the Mac did not answer.
    private(set) var disconnectNotice: String?
    static let disconnectNoAnswerText = "The Mac did not answer. Remove this iPhone on the Mac: Dispatch › Settings › Devices & access."
    /// Where Dispatch on the Mac makes a pairing code: the web client's Settings section and its button.
    static let pairingCodePath = ["Settings", "Devices & access", "Make a code"]

    func refreshNotificationState() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notificationsOn = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
    }

    /// The app came back to the foreground: is this iPhone still paired (whoami, at once), and is the socket alive
    /// (a new one if not)? The ping runs at the same time as whoami, not before it.
    func sceneBecameActive() async {
        guard !stopped else { return }
        // Security A1: the phone may be on another network now; the next request with the cookie proves the address again.
        await client?.forgetProof()
        resumeThreadPages()                         // security check 3, T2: the pages that the background discarded
        if credentialLocked, phase == .ready { await start(); return }
        // MARK: Tailscale
        guard phase == .ready else { return }
        // MARK: Notifications (the badge at each foreground)
        Task { [weak self] in await self?.refreshUnread() }
        // MARK: Settings (the fallback is for a moment: each foreground tries the first address again)
        if usingFallback, let address { await connect(to: address); return }
        retryTailscale(force: true)
        if await tailscaleLoopbackIsDead() { await tailscale?.restart(); return }
        guard let socket else { return }
        async let alive: Bool = socket.checkAlive()
        await check()
        _ = await alive
    }

    /// Asks the Mac whether this iPhone is still paired (`whoami` alone), then gets its facts in another task. It runs
    /// in its own task, one at a time: a call while a check of the same client runs waits for that check and starts
    /// no other; a call for a new client waits for the old check, then checks the new client.
    func check() async {
        guard let client, !stopped else { return }
        if let c = checkTask, c.client === client { await c.task.value; return }
        await startCheck(for: client).value
    }

    /// A check with no wait (a link change): joins the one of this client that runs, if any.
    func requestCheck() {
        guard let client, !stopped else { return }
        if let c = checkTask, c.client === client { return }
        startCheck(for: client)
    }

    @discardableResult
    private func startCheck(for client: DaemonClient) -> Task<Void, Never> {
        let previous = checkTask?.task
        let kind = client.route                     // the route of the client's own plan
        let task = Task { [weak self] in
            await previous?.value
            await self?.runCheck(client, kind: kind)
            if let self, self.checkTask?.client === client { self.checkTask = nil }
        }
        checkTask = (client, task)
        return task
    }

    /// `kind`: the route of the client that asked (a failure counts for the built-in route only on it).
    private func runCheck(_ client: DaemonClient, kind: RouteKind) async {
        // MARK: Settings (an answer of the fallback address never clears the credential or the cache)
        if let first = address, client.address != first { await runFallbackCheck(client, first: first); return }
        let answer = await client.checkWhoami()
        // MARK: Servers (a model that a switch stopped changes nothing on screen on a late answer; a revoke goes to
        // the shelf, which wipes this server's storage only: security A4)
        guard !stopped else {
            if case .mustPair = answer { onLateRevoke?() }
            return
        }
        // The answer of a client that is gone: only a revoke counts (the new client has its own check).
        guard self.client === client else {
            if case .mustPair = answer { await revoked() }
            return
        }
        if case .notProven = answer {} else { proofProblem = nil }
        switch answer {
        case .paired(let deviceId, let took):
            lastUnreachable = nil
            tailscaleCheck(answered: true, kind: kind)          // MARK: Tailscale
            fallbackCheck(answered: true)           // MARK: Settings
            self.deviceId = deviceId
            tieTheCache(to: deviceId)
            if var f = facts, f.deviceId == deviceId { f.responseTime = took; facts = f }
            fetchFacts(client, deviceId: deviceId, responseTime: took)
        case .mustPair:
            await revoked()
        case .unreachable(let code):
            lastUnreachable = code
            tailscaleCheck(answered: false, kind: kind)         // MARK: Tailscale
            fallbackCheck(answered: false, code: code)          // MARK: Settings
        case .credentialLocked:
            break                                   // not a revoke: the next foreground asks again
        case .notProven(let failure):
            // Security A1: no cookie went; the credential stays. No answer is "not connected", as for any request; a
            // machine that is not the Mac, or an old Mac, is said in the Connection sheet. Both count as no answer of
            // the Mac for the built-in route and the fallback.
            if case .unreachable(let code) = failure {
                proofProblem = nil
                lastUnreachable = code
                tailscaleCheck(answered: false, kind: kind)     // MARK: Tailscale
                fallbackCheck(answered: false, code: code)      // MARK: Settings
            } else {
                proofProblem = failure
                lastUnreachable = nil
                tailscaleCheck(answered: false, kind: kind)     // MARK: Tailscale
                fallbackCheck(answered: false)                  // MARK: Settings
            }
        }
    }

    /// The Connection sheet's "Try again": one proof at a time, with the spacing of `RetryPacer` (security check 3, T7a).
    func tryProofAgain() async { await proofRetry.press { [weak self] in await self?.retryProof() } }

    /// "Try again" of the Connection sheet (a failed proof): a new proof and a new check now.
    func retryProof() async {
        await client?.forgetProof()
        await check()
        await socket?.checkAlive()
    }

    /// "Pair again" of the Connection sheet: the owner's choice clears the credential (never a failed proof by itself).
    func pairAgain() async {
        await disconnect()
    }

    /// The cache holds the rows of one pairing. Another device id (a new pairing with the address kept) wipes it
    /// before the tail is drawn; at a foreground check the tail is loaded again.
    private func tieTheCache(to deviceId: String) {
        let kept = cache.value(Self.pairKey)
        if let kept, kept != deviceId {
            chat.clear()
            cache.wipe()
            if socket != nil { Task { await chat.loadTail() } }
        }
        if kept != deviceId { cache.set(Self.pairKey, deviceId) }
    }

    /// The capabilities, the version and the name of the Mac. A slow or failed answer changes no pairing decision.
    private func fetchFacts(_ client: DaemonClient, deviceId: String, responseTime: Duration) {
        guard factsTask == nil else { return }
        factsTask = Task { [weak self] in
            let f = await client.facts(deviceId: deviceId, responseTime: responseTime)
            guard let self else { return }
            factsTask = nil
            guard self.client === client, phase == .ready, !stopped else { return }
            facts = f
            clientIdSupport.has = f.has(.chatClientId)       // MARK: Send
            environment.defaults.set(f.macName, forKey: Self.macNameKey)
            environment.defaults.set(f.tagsPushes, forKey: Self.tagsPushKey)   // from the server's own capability list
            await push.factsArrived(f)              // MARK: Notifications (the facts come after the connect)
        }
    }

    // MARK: - Inside

    /// A new client with its plan (one read of the route), the pairing check, a new socket and the tail. Connects run
    /// one after the other: a route change in the middle of the first connect (the built-in Tailscale node came up) waits for it,
    /// so no connect leaves the app with a socket and no rows, or with no facts of the Mac.
    private func connect(to address: DaemonAddress) async {
        guard !stopped else { return }
        let previous = connecting
        let task = Task { [weak self] in
            await previous?.value
            await self?.connectNow(to: address)
        }
        connecting = task
        await task.value
    }

    private func connectNow(to address: DaemonAddress) async {
        // A facts fetch of the old client drops its answer once the client changes, and blocks a new one: let it end.
        await factsTask?.value
        guard phase == .ready, !stopped else { return }
        // Every path that ends connected (a start, a first pairing, a route or address change) has the one path
        // monitor (security review 2, B2): a network change drops the proof from the first connect on.
        watchPath()
        // The one read of the route for this client (security check 3, T1): its plan gives the transport, the socket's
        // connector, the downloads and the web view's proxy. A route change after this read retires the client.
        let route = self.route, generation = routeGeneration
        // The client of the sign-in, when it is for this address and route (security A1: it counts as proven).
        // Not while the app is not active (its gate keeps no proof then, security check 4, F1).
        let reuse = signedIn.flatMap { appActive && $0.client.address == address && $0.plan.kind == route.kind ? $0 : nil }
        signedIn = nil
        let planned: PlannedClient
        if let reuse {
            planned = reuse
        } else {
            await connectStep(.reading, route.kind)
            let plan: RoutePlan
            do { plan = try await makePlan(route) } catch {
                if generation == routeGeneration { lastUnreachable = .cannotConnectToHost }
                return
            }
            // The first address or the fallback of this server's own record (A7); another address makes no client.
            let which: AppEnvironment.ClientAddress
            if address == self.address { which = .first } else if address == fallbackAddress { which = .fallback } else { return }
            guard let made = environment.makeClient(which, plan: plan, proofActive: appActive) else { return }
            planned = PlannedClient(client: made, plan: plan)
        }
        guard phase == .ready, generation == routeGeneration else { return }
        let client = planned.client
        connection = planned
        usingFallback = address != self.address     // MARK: Settings
        chatAPI.set(client)
        await connectStep(.planned, planned.plan.kind)
        guard isCurrent(client) else { return }
        await check()
        guard isCurrent(client) else { return }
        await connectStep(.checked, planned.plan.kind)
        guard isCurrent(client) else { return }
        await startSocket(planned)
        guard isCurrent(client) else { return }
        // After the first load the store resyncs by itself when the new socket opens (the reconnect path).
        if !chat.loaded { await chat.loadTail() }
        guard isCurrent(client) else { return }
        // MARK: Notifications
        await push.connected(client: client, facts: facts)   // register the token; a tap of a cold start opens now
    }

    /// One plan from one read of `route` (a scene's transport and connector replace the real ones).
    func makePlan(_ route: DaemonRoute) async throws -> RoutePlan {
        #if DEBUG
        if route.kind == .tailscale, let node = environment.nodeTransport {
            return try await RoutePlan.make(route, transport: node, connector: environment.connector)
        }
        #endif
        return try await RoutePlan.make(route, transport: environment.transport, connector: environment.connector)
    }

    /// The client is still the one of now (no route change, revoke or disconnect retired it).
    private func isCurrent(_ client: DaemonClient) -> Bool { phase == .ready && !stopped && self.client === client }

    /// A route change: the client of now goes as a whole (security check 3, T1). Its socket closes, the Chat routes
    /// and the side stores lose it, a thread page discards its document (it watches the client), and a connect that
    /// runs for it stops at its next step. The next connect makes a new client with a new plan.
    private func retireClient() {
        routeGeneration += 1
        guard connection != nil else { return }
        connection = nil
        chatAPI.set(nil)
        side.attach(nil)
        socketTasks.forEach { $0.cancel() }
        socketTasks = []
        let old = socket
        socket = nil
        link = .closed
        Task { await old?.stop() }
    }

    /// The steps of a connect where a DEBUG test can change the route (security check 3, T1).
    enum ConnectStep: Sendable { case reading, planned, checked, socket }
    #if DEBUG
    @ObservationIgnored var onConnectStep: (@MainActor (ConnectStep, RouteKind) async -> Void)?
    #endif

    /// A DEBUG test's stop (no stop in a Release build).
    private func connectStep(_ step: ConnectStep, _ kind: RouteKind) async {
        #if DEBUG
        await onConnectStep?(step, kind)
        #endif
    }

    /// The Mac does not know this iPhone any more: no old content stays on screen or on the disk. The screen,
    /// the cache and the credential go at once; then the socket stops.
    private func revoked() async {
        guard !stopped else { return }              // MARK: Servers (the next switch to this server checks again)
        voice.hangUp()                              // MARK: Voice (first: no microphone stays on)
        socketTasks.forEach { $0.cancel() }
        socketTasks = []
        environment.credentials.clear()
        wipeLocal()
        connection = nil
        chatAPI.set(nil)
        phase = .pairing(address: address?.url.absoluteString)
        onPairingEnded?()
        leaveTheBuiltInRoute()
        await stopSocket()
        await signOutTailscaleNode()                // MARK: Tailscale (security A4)
    }

    private func wipeLocal() {
        voice.hangUp()                              // MARK: Voice
        factsTask?.cancel(); factsTask = nil
        deviceId = nil
        chat.clear()
        cache.wipe()
        outbox.wipe()                               // MARK: Send
        clientIdSupport.has = true
        facts = nil
        lastUnreachable = nil
        proofProblem = nil
        environment.defaults.removeObject(forKey: Self.macNameKey)
        environment.defaults.removeObject(forKey: Self.tagsPushKey)
        removeFilesOfTheMac()                       // security A5
        clearFallback()                             // MARK: Settings
        // MARK: Notifications
        push.forget()
    }

    /// Every file that the app wrote for this Mac, but the SQLite cache (`cache.wipe()`) and the node's state folder
    /// (`signOutTailscaleNode`): Chat's media (Caches/media), the Inbox files with their Quick Look copies and the
    /// downloads in progress (tmp/inbox-files), and the Outbox's files (beside the cache).
    private func removeFilesOfTheMac() {
        MediaLoader.removeAll(in: environment.mediaURL)
        try? FileManager.default.removeItem(at: environment.inboxFilesURL)   // every page's folder and the downloads in progress
        Outbox.waitForDisk()
        let fm = FileManager.default
        for url in (try? fm.contentsOfDirectory(at: environment.outboxURL, includingPropertiesForKeys: nil)) ?? [] { try? fm.removeItem(at: url) }
    }

    /// The events socket of the client of now, on the connector of its own plan (never the route of now).
    private func startSocket(_ planned: PlannedClient) async {
        await stopSocket()
        let client = planned.client
        guard isCurrent(client) else { return }
        // The upgrade waits for the client's gate (security A1); a socket's transport error drops the client's proof.
        // Plain http on the direct route, not active: no connect until `.active` (each one costs a proof; F1).
        let socket = EventsSocket(request: { try await client.eventsRequest() }, connector: planned.plan.connector, sleep: socketSleep,
                                  active: appActive || !client.proofNeeded, transportFailed: { await client.forgetProof() })
        self.socket = socket
        hasOpened = false
        // One ordered stream: the store learns of a reconnect before the next frame.
        socketTasks = [
            Task { [weak self] in for await signal in socket.signals { self?.take(signal) } },
        ]
        await connectStep(.socket, planned.plan.kind)
        // A route change during the step retired the client and stopped this socket: it does not start.
        guard isCurrent(client), self.socket === socket else { return }
        await socket.start()
    }

    private func take(_ signal: SocketSignal) {
        guard !stopped else { return }
        // The store drops the live text and resyncs on a reconnect (frames were lost; deltas are not replayed).
        // MARK: Send (the haptic of a turn that ended or failed, from the turn events only)
        let turnBefore = chat.turn.status
        chat.take(signal)
        if let h = haptic(from: turnBefore, to: chat.turn.status), case .event(.turn) = signal { Haptics.shared.play(h) }
        // MARK: Inbox (the side stores take each frame from the one consumer of the socket)
        if case .event(let event) = signal { side.apply(event) }
        if case .link(let state) = signal { linkChanged(state) }
    }

    /// A change of the link. The check runs in its own task and never holds up the next frame.
    func linkChanged(_ state: LinkState) {
        link = state
        switch state {
        case .open:
            if hasOpened { requestCheck() }
            hasOpened = true
        case .closed:
            // The reason for the status line, from an answer of the Mac (one check at a time).
            requestCheck()
        case .connecting:
            break
        }
    }

    private func stopSocket() async {
        socketTasks.forEach { $0.cancel() }
        socketTasks = []
        await socket?.stop()
        socket = nil
        link = .closed
    }

    /// A change of the network path (Wi-Fi to cellular, a VPN that comes up): is the socket still alive? One monitor
    /// for the life of the app, made at the first connect (idempotent). A path that comes back asks the Mac at once (a check that had no network waits).
    private func watchPath() {
        guard pathWatcher == nil, let watcher = makePathWatcher() else { return }
        pathSeen = false
        pathWatcher = watcher
        watcher.start { [weak self] up, signature in
            Task { @MainActor in await self?.pathChanged(up: up, signature: signature) }
        }
    }

    /// The first answer of the monitor is the path as it is, not a change. Security A1: each path whose status,
    /// interfaces or gateways differ from the last one drops the client's proof (another network can hold the address).
    func pathChanged(up: Bool, signature: PathSignature) async {
        guard !stopped else { return }
        if signature != lastPath {
            lastPath = signature
            await client?.forgetProof()
            for p in threadPages.all { Task { await p.networkChanged() } }   // security check 4, F3: the built-in route
        }
        let cameBack = up && !networkAvailable
        networkAvailable = up
        guard pathSeen else { pathSeen = true; return }
        if cameBack, phase == .ready { requestCheck() }
        await socket?.checkAlive()
    }

    /// Protected data is available (the first unlock after a restart came): a test gives a stand-in.
    nonisolated(unsafe) static var protectedDataAvailable: () -> Bool = {
        ProtectedDataProbe.firstUnlockDone(in: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0])
    }

    /// Review 3, openCache: before the first unlock the cache file cannot be opened, and it must not be deleted then
    /// (the draft and the rows are in it). A cache for this launch only is used; the model that the unlock makes again
    /// (review 2, N3) opens the real one. No `try!`: the last fallback is a cache in memory.
    static func openCache(at url: URL) -> ChatCache {
        let unlocked = protectedDataAvailable()
        if let c = try? ChatCache(url: url, removeOnFailure: unlocked) { return c }
        if unlocked {
            // A file that SQLite cannot open is only a cache: start it again.
            for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: url.path + suffix) }
            if let c = try? ChatCache(url: url) { return c }
        }
        let name = "chat-cache-\(UUID().uuidString).sqlite"
        ServerStorage.openTemporaryCaches.withLock { _ = $0.insert(name) }     // review 2, N9: the sweep leaves it
        if let c = try? ChatCache(url: FileManager.default.temporaryDirectory.appendingPathComponent(name)) { return c }
        if let c = try? ChatCache.inMemory() { return c }
        // SQLite cannot open even a database in memory: nothing works then; this is not reachable in practice.
        preconditionFailure("no chat cache can be opened")
    }

    // MARK: Tailscale

    /// The built-in Tailscale node: its switch, sign-in and state (nil when the build has no TailscaleKit).
    /// "Sign out of Tailscale", "Disconnect this iPhone", a revoke and "Pair again" sign it out (security A4).
    private(set) var tailscale: TailscaleController?
    @ObservationIgnored private var tailscaleRoute: DaemonRoute?
    /// Checks in a row of a client on the built-in route that got no answer: at 2 the app uses the direct route, and
    /// tries the built-in route again at each foreground and after `tailscaleRetryDelays`.
    @ObservationIgnored private var tailscaleFailures = 0
    /// After a fall back to the direct route: 30 s, then 60 s, then each 120 s (while the node says connected and
    /// the direct route gives no answer).
    nonisolated static let tailscaleRetryDelays: [Duration] = [.seconds(30), .seconds(60), .seconds(120)]
    @ObservationIgnored private var tailscaleRetryRound = 0
    @ObservationIgnored private var tailscaleRetry: Task<Void, Never>?
    /// Route changes run one after the other.
    @ObservationIgnored private var routeSwitch: Task<Void, Never>?
    /// The connect that runs or ran last (connects run one after the other), and the route of the client it made.
    @ObservationIgnored private var connecting: Task<Void, Never>?
    /// The route of the plan of the client of now (a check counts for the built-in route only when its client is on it).
    var clientRouteKind: RouteKind? { connection?.plan.kind }
    /// Makes the node and its route (a test gives a stand-in).
    @ObservationIgnored lazy var makeTailscale: @MainActor () -> (TailscaleController, DaemonRoute)? = { [environment] in TailscaleSetup.make(environment: environment) }
    /// The wait of the retries (a test gives a stand-in).
    @ObservationIgnored var sleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }

    private func setUpTailscale() {
        guard tailscale == nil, let (controller, route) = makeTailscale() else { return }
        tailscale = controller
        tailscaleRoute = route
        // With several servers the shelf owns the node's `onChange` and calls only the active model (security A4).
        if !shelfOwnsTailscale { controller.onChange = { [weak self] in self?.tailscaleChanged() } }
        Task { await controller.startIfWanted() }
    }

    /// The node came up, went down, or the switch changed: the route again.
    func tailscaleChanged() {
        guard !stopped else { return }
        tailscaleFailures = 0
        applyRoute()
    }

    /// Picks the route again (`chooseRoute`). With the switch off or the node down, the direct route, as before.
    func applyRoute() {
        guard let tailscale, let tailscaleRoute, let address, phase == .ready, !stopped else { return }
        let kind: RouteKind = tailscaleFailures >= 2 ? .direct
            : chooseRoute(wanted: tailscale.wanted, frameworkInBuild: true, signedIn: tailscale.isConnected, address: address)
        guard kind != route.kind else { return }
        route = kind == .tailscale ? tailscaleRoute : DirectRoute()
        retireClient()                              // security check 3, T1: the old client goes as a whole, now
        let previous = routeSwitch
        routeSwitch = Task { [weak self] in
            await previous?.value
            await self?.reconnectOnTheRoute()
        }
    }

    /// A new client with a new plan and a new socket, with the same address and credential (no new pairing).
    /// The store resyncs when the new socket opens (the reconnect path), so no row is lost or shown two times.
    private func reconnectOnTheRoute() async {
        // No client yet: the first connect is not started, and it takes the route of now by itself.
        guard phase == .ready, !stopped, client != nil || connecting != nil, let address else { return }
        await connecting?.value
        // The client is on this route already (the route changed before the first connect made its client).
        guard phase == .ready, clientRouteKind != route.kind else { return }
        lastUnreachable = nil
        await connect(to: address)
    }

    /// Counts a check of a client on the built-in route (a check of a direct client does not count).
    private func tailscaleCheck(answered: Bool, kind: RouteKind) {
        guard kind == .tailscale else { return }
        if answered {
            tailscaleFailures = 0
            tailscaleRetryRound = 0
            tailscaleRetry?.cancel(); tailscaleRetry = nil
            return
        }
        tailscaleFailures += 1
        guard tailscaleFailures == 2 else { return }
        applyRoute()
        scheduleTailscaleRetry()
    }

    /// The next try of the built-in route after a fall back to the direct route.
    private func scheduleTailscaleRetry() {
        let delay = Self.tailscaleRetryDelays[min(tailscaleRetryRound, Self.tailscaleRetryDelays.count - 1)]
        tailscaleRetryRound += 1
        tailscaleRetry?.cancel()
        let sleep = sleep
        tailscaleRetry = Task { [weak self] in
            await sleep(delay)
            guard !Task.isCancelled, self?.stopped == false else { return }
            self?.retryTailscale(force: false)
        }
    }

    /// The built-in route again, after a fall back: at a foreground (`force`), or after the delay when the direct
    /// route gives no answer. Only while the node says connected.
    private func retryTailscale(force: Bool) {
        guard tailscaleFailures >= 2, tailscale?.isConnected == true, phase == .ready else { return }
        guard force || lastUnreachable != nil else { return }
        tailscaleFailures = 0
        applyRoute()
    }

    /// At a foreground on the built-in route: iOS can take the node's loopback listener back while the app is
    /// suspended. A whoami with a limit of 3 s tells; true when it got no answer.
    private func tailscaleLoopbackIsDead() async -> Bool {
        guard route.kind == .tailscale, clientRouteKind == .tailscale, let client, tailscale != nil else { return false }
        let answer: WhoamiCheck? = await withTaskGroup(of: WhoamiCheck?.self) { group in
            group.addTask { await client.checkWhoami() }
            group.addTask { try? await Task.sleep(for: .seconds(3)); return nil }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
        switch answer {
        case .paired?: return false
        case .mustPair?: await revoked(); return false
        case .credentialLocked?: return false
        case .unreachable?, .notProven?, nil: return true
        }
    }

    // MARK: Settings

    nonisolated static let macNameOverrideKey = "settings.macName"
    nonisolated static let fallbackKey = "daemon.fallbackAddress"
    /// The key of Tool calls (Hidden or Shown); `toolCalls` writes it, and only the launch reads it.
    nonisolated static let toolCallsKey = "chat.toolCalls"

    /// The owner's name for the Mac (Settings › Name); nil: the daemon's name.
    private(set) var macNameOverride: String?
    /// The second address (Settings › Fallback address), tried when the first gives no answer two times in a row.
    private(set) var fallbackAddress: DaemonAddress?
    /// The client talks to the fallback address now.
    private(set) var usingFallback = false
    /// Tool calls Hidden or Shown (the Chat menu and Settings show the same value).
    var toolCalls: ToolCallsMode = .hidden {
        didSet { environment.appDefaults.set(toolCalls.rawValue, forKey: Self.toolCallsKey) }
    }
    /// The Settings page is open (from the Connection sheet, or the Chat menu).
    var showSettings = false
    /// The address of the client of now (the fallback or the first), else the first.
    var reachedAddress: DaemonAddress? { client?.address ?? address }
    @ObservationIgnored private var fallbackMisses = 0
    /// The phone has a network path (the path monitor; true until it says otherwise). No fallback without one.
    @ObservationIgnored var networkAvailable = true
    /// The time of now for the pace of the switches (a test gives a stand-in).
    @ObservationIgnored var now: () -> Duration = { ContinuousClock.now - AppModel.origin }
    @ObservationIgnored private var switchPacer = SwitchPacer()
    nonisolated static let origin = ContinuousClock.now
    /// The fallback address answered as another machine: it is not used again in this launch.
    @ObservationIgnored private var fallbackRefused = false
    /// The line of Settings after the fallback address answered as another machine.
    private(set) var fallbackNotice: String?
    static let fallbackNotMyMacText = "The fallback address did not answer as your Mac."

    private func loadSettings() {
        let d = environment.defaults
        macNameOverride = ServerName.clean(d.string(forKey: Self.macNameOverrideKey))   // review 3, G2: as a typed name
        // Only https or a Tailscale address (an older build kept a Wi-Fi address: it is dropped).
        if let kept = d.string(forKey: Self.fallbackKey) {
            if case .success(let a) = DaemonAddress.parseFallback(kept) { fallbackAddress = a } else { d.removeObject(forKey: Self.fallbackKey) }
        }
        toolCalls = environment.appDefaults.string(forKey: Self.toolCallsKey).flatMap(ToolCallsMode.init(rawValue:)) ?? .hidden
    }

    /// The shelf's rename of this server (unique names; with 2+ servers a name cannot be cleared). Nil: no shelf.
    @ObservationIgnored var renameServer: ((String) -> String?)?

    func setMacNameOverride(_ name: String) {
        macNameOverride = ServerName.clean(name)
        environment.defaults.set(macNameOverride, forKey: Self.macNameOverrideKey)
    }

    /// Keeps the fallback address (nil: none). The caller checked it with `DaemonAddress.parseFallback` (https or a
    /// Tailscale address). With no fallback the client goes back to the first address.
    func setFallbackAddress(_ a: DaemonAddress?) {
        guard !stopped else { return }
        if let a, otherServerName?(a) != nil { return }       // review A8 (Settings says why)
        fallbackAddress = a
        fallbackMisses = 0
        fallbackRefused = false
        fallbackNotice = nil
        environment.defaults.set(a?.url.absoluteString, forKey: Self.fallbackKey)
        if a == nil, usingFallback, let address { Task { await connect(to: address) } }
    }

    /// A check of the first address: after two in a row with no answer on the direct route, and with a network, the
    /// fallback address. The built-in Tailscale route goes to the direct route first (`tailscaleCheck`). An error of
    /// "no network" counts for nothing: the app waits for the path to come back.
    private func fallbackCheck(answered: Bool, code: URLError.Code? = nil) {
        if answered { switchPacer.reset() }
        guard let fallbackAddress, route.kind == .direct, phase == .ready, !fallbackRefused else { fallbackMisses = 0; return }
        if answered { fallbackMisses = 0; return }
        guard networkAvailable, !(code.map(meansNoNetwork) ?? false) else { return }
        fallbackMisses += 1
        guard fallbackMisses >= 2 else { return }
        fallbackMisses = 0
        switchAddress(to: fallbackAddress)
    }

    /// A connect to the other address, at the pace of `SwitchPacer` (at least 5 s apart, up to 60 s).
    private func switchAddress(to target: DaemonAddress) {
        guard !stopped, switchPacer.mayStart(at: now()) else { return }
        Task { [weak self] in await self?.connect(to: target) }
    }

    /// The check of a client on the fallback address. Its answer never clears the credential or the cache and never
    /// shows the pairing screen. A 401, or a whoami that does not name this iPhone's device: another machine has the
    /// address; the app goes back to the first address and does not use the fallback again in this launch. No
    /// answer: back to the first address.
    private func runFallbackCheck(_ client: DaemonClient, first: DaemonAddress) async {
        let known = deviceId ?? cache.value(Self.pairKey)
        let answer: FallbackCheck = if let known { await client.checkFallback(knownDeviceId: known) } else { .notMyMac }
        guard self.client === client, phase == .ready, !stopped else { return }
        switch answer {
        case .sameMac(let took):
            lastUnreachable = nil
            switchPacer.reset()
            if let known { fetchFacts(client, deviceId: known, responseTime: took) }
        case .notMyMac:
            fallbackRefused = true
            fallbackNotice = Self.fallbackNotMyMacText
            Task { [weak self] in await self?.connect(to: first) }
        case .unreachable(let code):
            lastUnreachable = code
            if !meansNoNetwork(code) { switchAddress(to: first) }      // no network: wait for the path
        case .credentialLocked:
            break
        }
    }

    /// No fallback (a disconnect, a revoke, a new pairing).
    private func clearFallback() {
        fallbackAddress = nil
        fallbackMisses = 0
        fallbackRefused = false
        fallbackNotice = nil
        environment.defaults.removeObject(forKey: Self.fallbackKey)
    }

    // MARK: - Servers

    /// A switch stopped this model (`stop()`): nothing of it runs again, and a late answer changes nothing.
    @ObservationIgnored private(set) var stopped = false
    /// True when no other server of the app keeps a pairing with a tailnet address (security 7.7, review A9;
    /// `ServerShelf` sets it). The built-in node goes only then. (The APNs registration has its own rule: `PushModel`.)
    @ObservationIgnored var isLastServer: () -> Bool = { true }
    /// The node stayed on for other servers at a path that ends on the pairing screen (the shelf says so).
    @ObservationIgnored var onNodeStays: (() -> Void)?
    /// The name of another server of the app with this address; nil when none has it (`ServerShelf`).
    @ObservationIgnored var otherServerName: ((DaemonAddress) -> String?)?
    /// A pairing signed in and kept the address (`ServerShelf`: an added server becomes the active one).
    @ObservationIgnored var onPaired: (() -> Void)?
    /// The owner's "Disconnect" of this server (`ServerShelf`: the list moves to another server when one is left).
    @ObservationIgnored var onDisconnect: (() async -> Void)?
    /// The address that a pairing of this server must have (`ServerShelf`: a server of a list of two or more).
    @ObservationIgnored var pinnedAddress: (() -> DaemonAddress?)?
    /// Review 6, R6-1: true while the app's settings may not be readable in this process (`ServerShelf.needsRelaunch`):
    /// `pair` refuses before any request.
    @ObservationIgnored var pairingBlocked: (() -> Bool)?
    /// The device ids of the other servers' credentials (`ServerShelf`; review A1: a pairing that gives one of them is refused).
    @ObservationIgnored var otherDeviceIds: () -> Set<String> = { [] }
    /// Two or more servers: a "Not sent" note names this server (review A3).
    @ObservationIgnored var namesServerInNotes: () -> Bool = { false }
    /// The node's `onChange` belongs to `ServerShelf` (it calls `tailscaleChanged()` of the active model only).
    @ObservationIgnored var shelfOwnsTailscale = false
    /// A stopped model heard that its server revoked this iPhone (`ServerShelf` wipes that server's storage only).
    @ObservationIgnored var onLateRevoke: (() -> Void)?
    /// The pairing of this server ended (a Disconnect, a revoke, "Pair again"): the shelf checks that a server is
    /// left for a Reply that waits (review 3, D2).
    @ObservationIgnored var onPairingEnded: (() -> Void)?
    /// The dictation of the composer ends (a switch; `ComposerModel` sets it).
    @ObservationIgnored var cancelDictation: (() -> Void)?

    /// "Disconnect" of a Connection sheet or of Settings: through the shelf when there is one.
    func requestDisconnect() async {
        if let onDisconnect { await onDisconnect() } else { await disconnectThisIPhone() }
    }

    /// A switch to another server: this model stops as a whole, with no wipe (security 7.3). The call hangs up, a
    /// dictation ends, the sends that run are interrupted, the client goes (its socket, the Chat routes, the side
    /// stores), the thread pages are discarded and scrubbed, each retry and timer ends, the path monitor stops, and the
    /// built-in node no longer calls this model. The server hears one last time that Chat is not on screen
    /// (presence, best effort), so it sends notifications again.
    func stop() {
        guard !stopped else { return }
        stopped = true
        voice.hangUp()
        cancelDictation?()
        outbox.close()
        let pages = threadPages.all
        pages.forEach { $0.willSuspend() }
        for p in pages { Task { await p.close() } }
        push.leave()                                // presence: not in the foreground, then nothing more
        tailscaleRetry?.cancel(); tailscaleRetry = nil
        routeSwitch?.cancel(); routeSwitch = nil
        connecting?.cancel(); connecting = nil
        checkTask?.task.cancel(); checkTask = nil
        factsTask?.cancel(); factsTask = nil
        signedIn = nil                              // "Try again" of the proof finds no client now
        retireClient()
        pathWatcher?.stop(); pathWatcher = nil
        if !shelfOwnsTailscale { tailscale?.onChange = nil }
        showSettings = false
    }

    /// The removal of this server (review A6): it stops, then its Outbox and its cache are wiped; the shelf then
    /// deletes the storage. Nothing of it writes again.
    func forgetEverything() {
        stop()
        outbox.wipe()
        Outbox.waitForDisk()
        chat.clear()
        cache.wipe()
    }

    // MARK: - Texts of the pairing screen

    static let otherAddressText = "This code is for another address."
    static let sameDeviceText = "This server answered as another server of the app. Nothing was kept."
    static let wrongCodeText = "That code is not correct, or it is too old. Make a new code on the Mac."

    enum PairingProblem: Error, Equatable {
        /// The Mac signed the phone in, but its whoami names no device: Dispatch on the Mac is older than 4.22.0.
        case daemonTooOld
        /// Plain HTTP to an address that is not private, and the owner did not say yes to `plainHTTPQuestion`.
        case plainHTTPNotConfirmed
        /// Another server of the app has this address (its name).
        case alreadyAdded(String)
        /// The server gave this iPhone the device id of another server of the app.
        case sameDevice
        /// "Pair again" of a server of the list, with the code of another address.
        case otherAddress
        /// The app's settings may not be readable in this process (review 6, R6-1).
        case needsRelaunch
    }

    /// Asked before the app sends anything to a plain HTTP address that is not private (Cancel is the default).
    static let plainHTTPQuestion = "This address is not encrypted and is not on your tailnet or your Wi-Fi network. The code and your messages could be read on the way. Pair anyway?"

    static func pairingMessage(for error: Error, address: DaemonAddress) -> String {
        switch error {
        case PairingInput.Problem.badCode, DaemonError.http(status: 401, _, _), DaemonError.http(status: 400, _, _):
            return wrongCodeText
        case PairingInput.Problem.noAddress:
            return AddressProblem.noAddress.text
        case PairingInput.Problem.address(let problem):
            return problem.text
        case DaemonError.http(status: 429, _, _):
            return "Too many tries. Wait one minute."
        case DaemonError.redirected:
            return DaemonError.redirectedText
        case PairingProblem.daemonTooOld:
            return updateText
        case PairingProblem.plainHTTPNotConfirmed:
            return plainHTTPQuestion
        case PairingProblem.alreadyAdded(let name):
            return ServerAdding.alreadyAddedText(name)
        case PairingProblem.sameDevice:
            return sameDeviceText
        case PairingProblem.otherAddress:
            return otherAddressText
        case PairingProblem.needsRelaunch:
            return ServerShelf.relaunchMessage
        case DaemonError.http(status: 404, _, _), DaemonError.badAnswer:
            return "\(address.url.host(percentEncoded: false) ?? address.firstLabel) does not answer like Dispatch. Check the address."
        default:
            return "Cannot reach \(address.url.host(percentEncoded: false) ?? address.firstLabel)."
        }
    }

    static func plainHTTPWarning(_ address: DaemonAddress) -> String? {
        address.needsPlainHTTPWarning ? "This address uses plain HTTP on a public network. Other people can read the traffic." : nil
    }
}

/// The network path monitor: each answer gives whether the path is up and its signature (security A1).
@MainActor protocol PathWatching: AnyObject {
    func start(_ onChange: @escaping @MainActor @Sendable (Bool, PathSignature) -> Void)
    /// The monitor stops (a switch to another server).
    func stop()
}

/// `NWPathMonitor` on the main queue.
@MainActor final class SystemPathWatcher: PathWatching {
    private let monitor = NWPathMonitor()
    func start(_ onChange: @escaping @MainActor @Sendable (Bool, PathSignature) -> Void) {
        monitor.pathUpdateHandler = { path in
            let up = path.status == .satisfied
            let signature = PathSignature(path)
            Task { @MainActor in onChange(up, signature) }
        }
        monitor.start(queue: .main)
    }
    func stop() { monitor.cancel() }
}

// MARK: Send
/// Whether the Mac takes a `clientId`; true until its facts say no.
@MainActor final class ClientIdSupport {
    var has = true
}

/// The Chat API of the client of the moment. With no client, each call fails as if there were no network.
final class CurrentChatAPI: ChatAPI {
    private let current = Mutex<ChatAPI?>(nil)
    func set(_ api: ChatAPI?) { current.withLock { $0 = api } }
    private func api() throws -> ChatAPI {
        guard let a = current.withLock({ $0 }) else { throw DaemonError.unreachable(.notConnectedToInternet) }
        return a
    }
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage { try await api().messages(limit: limit, before: before, around: around) }
    func messages(after: Int, limit: Int) async throws -> MessagesPage { try await api().messages(after: after, limit: limit) }
    func state() async throws -> ChatState { try await api().state() }
    func settings() async throws -> ChatSettings { try await api().settings() }
    func putSettings(_ patch: SettingsPatch) async throws { try await api().putSettings(patch) }
    func send(_ body: SendBody) async throws -> SendAnswer { try await api().send(body) }
    func retry() async throws { try await api().retry() }
    func stop() async throws { try await api().stop() }
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { try await api().search(q, limit: limit) }
    func projects() async throws -> ProjectsPage { try await api().projects() }
}
