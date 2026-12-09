import Foundation
import Network
import Observation
import UserNotifications
import Synchronization
import DispatchKit

/// The app: paired or not, the client of the Mac, the events socket and the conversation.
@MainActor @Observable final class AppModel {
    enum Phase: Equatable { case pairing(address: String?), ready }

    nonisolated static let addressKey = "daemon.address"
    nonisolated static let macNameKey = "daemon.macName"
    /// The cache's key for the device id of the pairing whose rows it holds (whoami). Another id wipes the cache.
    nonisolated static let pairKey = "pairDeviceId"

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
    let side = SideStores()
    // MARK: Voice
    /// The one voice call, to Chat (Task 29; `Voice/`). It outlives its screen.
    let voice: VoiceModel
    private(set) var client: DaemonClient?
    // MARK: Send
    /// The sends of Chat, from the tap to their row (Task 26). The store's user rows confirm them.
    let outbox: Outbox
    /// The composer and the transcript (two layers of ChatScreen) through the model.
    let chatBridge = ChatBridge()
    /// Whether the Mac takes a `clientId` (nil until the first facts: the app sends it; a daemon before 4.22.0 ignores it).
    @ObservationIgnored private let clientIdSupport = ClientIdSupport()
    /// Whether the owner allows notifications (the "Notifications" row).
    private(set) var notificationsOn = false

    /// The route of all traffic. The built-in Tailscale route is Task 32.
    @ObservationIgnored var route: DaemonRoute = DirectRoute()
    /// Whether a VPN is up (the Tailscale app). A test can replace it.
    @ObservationIgnored var vpnProbe: () -> Bool = VPNProbe.isUp

    var vpnUp: Bool { vpnProbe() }

    /// The status line: from the link, the last check and the VPN.
    var status: ConnectionStatus {
        let reason = lastUnreachable.map { code in
            address.map { classify(code, address: $0, route: route.kind, vpnUp: vpnUp) } ?? .noAnswer
        }
        return ConnectionStatus.from(link: link, hasOpened: hasOpened, unreachable: reason, mac: macName)
    }

    @ObservationIgnored let environment: AppEnvironment
    @ObservationIgnored private let cache: ChatCache
    @ObservationIgnored private var socket: EventsSocket?
    @ObservationIgnored private var socketTasks: [Task<Void, Never>] = []
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    /// The check that runs (one at a time: a request while one runs joins it).
    @ObservationIgnored private var checkTask: Task<Void, Never>?
    /// The fetch of the three facts (one at a time); it never holds up a check.
    @ObservationIgnored private var factsTask: Task<Void, Never>?
    @ObservationIgnored private var pathSeen = false
    /// The last start found the Keychain locked: it did not connect, and it waits for the unlock.
    @ObservationIgnored private var credentialLocked = false

    init(environment: AppEnvironment, voice: VoiceModel = VoiceModel()) {
        self.environment = environment
        self.voice = voice
        cache = AppModel.openCache(at: environment.cacheURL)
        let api = CurrentChatAPI()
        chatAPI = api
        chat = ChatStore(api: api, cache: cache)
        // MARK: Send
        let support = clientIdSupport
        outbox = Outbox(api: api, folder: environment.outboxURL, hasClientId: { support.has })
        outbox.onFailure = { _ in Haptics.shared.play(.error) }
        chat.onUserRows = { [weak outbox] rows in outbox?.confirm(rows) }
        let address = environment.defaults.string(forKey: Self.addressKey)
        // A credential that cannot be read now (a locked Keychain) is kept: no pairing screen for it.
        phase = Self.mayHaveCredential(environment.credentials) && address != nil ? .ready : .pairing(address: address)
    }

    /// The Chat routes go to the client of the moment (the store is made before there is one).
    @ObservationIgnored private let chatAPI: CurrentChatAPI

    var address: DaemonAddress? { environment.defaults.string(forKey: Self.addressKey).flatMap(DaemonAddress.init) }

    /// The name of the Mac: the last check's, else the one kept from before, else the first label of the address.
    var macName: String {
        facts?.macName ?? environment.defaults.string(forKey: Self.macNameKey) ?? address?.firstLabel ?? "the Mac"
    }

    // MARK: Composer
    /// The composer's way to the draft (the cache) and to the Chat routes (Tasks 23 to 25; `Composer/`).
    var composerCache: ChatCache { cache }
    var composerAPI: ChatAPI { chatAPI }

    // MARK: - Start

    /// Draws the cache first (no network), then checks the pairing, then opens the socket and loads the tail.
    func start() async {
        guard Self.mayHaveCredential(environment.credentials), let address else { phase = .pairing(address: address?.url.absoluteString); return }
        chat.openFromCache()
        outbox.confirm(chat.rows)                   // MARK: Send (a send whose row is in the cache is not "Not sent")
        phase = .ready
        // MARK: Tailscale
        setUpTailscale()                            // the node starts beside the first draw of the cache, not before it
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
        guard credentialLocked, phase == .ready else { return }
        await start()
    }

    /// Signs in with a pairing code, keeps the address, and starts. Plain HTTP to an address that is not private
    /// sends nothing until the owner said yes to `plainHTTPQuestion` (`plainHTTPConfirmed`).
    func pair(address: DaemonAddress, code: String, plainHTTPConfirmed: Bool = false) async throws {
        guard let normalized = PairingLink.normalize(code: code) else { throw PairingInput.Problem.badCode }
        guard !address.needsPlainHTTPWarning || plainHTTPConfirmed else { throw PairingProblem.plainHTTPNotConfirmed }
        let candidate = DaemonClient(address: address, credentials: environment.credentials, transport: try await makeTransport(), appVersion: environment.appVersion)
        try await candidate.login(code: normalized)
        try await refuseADaemonWithNoDeviceId(candidate)
        // A new pairing (maybe with another Mac): the old rows go.
        if environment.defaults.string(forKey: Self.addressKey) != address.url.absoluteString { wipeLocal() }
        environment.defaults.set(address.url.absoluteString, forKey: Self.addressKey)
        phase = .ready
        await connect(to: address)
    }

    /// Right after a sign-in: a whoami with no device id is a daemon older than 4.22.0 (G2). Each later check would
    /// send the phone back to pairing with no word, and each try would add a device on the Mac. So the phone asks
    /// the Mac to remove the device that the sign-in just made (`GET /api/access/devices` names it as
    /// `currentDeviceId`, 4.21 has it), forgets the credential, and throws the update text (G1).
    private func refuseADaemonWithNoDeviceId(_ candidate: DaemonClient) async throws {
        guard let who: WhoAmI = try? await candidate.get("/api/whoami"), who.kind == "owner", (who.deviceId ?? "").isEmpty else { return }
        struct Devices: Decodable, Sendable { var currentDeviceId: String? }
        if let devices: Devices = try? await candidate.get("/api/access/devices"), let id = devices.currentDeviceId, !id.isEmpty {
            _ = try? await candidate.call("DELETE", "/api/access/devices/\(id)")
        }
        environment.credentials.clear()
        throw PairingProblem.daemonTooOld
    }

    /// Forgets the pairing on this phone: the credential and the cache go, the address stays.
    func disconnect() async {
        voice.hangUp()                              // MARK: Voice (first: no microphone stays on)
        await stopSocket()
        environment.credentials.clear()
        wipeLocal()
        client = nil
        chatAPI.set(nil)
        phase = .pairing(address: address?.url.absoluteString)
    }

    /// "Disconnect this iPhone": the Mac forgets this device (`DELETE /api/access/devices/<id>`), then the phone
    /// forgets the pairing. With no answer from the Mac the phone forgets it all the same; the Mac's Settings › Devices can remove it later.
    func disconnectThisIPhone() async {
        voice.hangUp()                              // MARK: Voice (first: the call does not wait for the Mac's answer)
        if let client, let id = deviceId ?? facts?.deviceId {
            _ = try? await client.call("DELETE", "/api/access/devices/\(id)")
        }
        await disconnect()
    }

    func refreshNotificationState() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notificationsOn = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
    }

    /// The app came back to the foreground: is this iPhone still paired (whoami, at once), and is the socket alive
    /// (a new one if not)? The ping runs at the same time as whoami, not before it.
    func sceneBecameActive() async {
        if credentialLocked, phase == .ready { await start(); return }
        guard phase == .ready, let socket else { return }
        async let alive: Bool = socket.checkAlive()
        await check()
        _ = await alive
    }

    /// Asks the Mac whether this iPhone is still paired (`whoami` alone), then gets its facts in another task. It runs
    /// in its own task, one at a time: a call while a check runs waits for that check and starts no other.
    func check() async {
        await (checkTask ?? startCheck()).value
    }

    /// A check with no wait (a link change): joins the one that runs, if any.
    func requestCheck() {
        if checkTask == nil { startCheck() }
    }

    @discardableResult
    private func startCheck() -> Task<Void, Never> {
        let task = Task { [weak self] in
            await self?.runCheck()
            self?.checkTask = nil
        }
        checkTask = task
        return task
    }

    private func runCheck() async {
        guard let client else { return }
        switch await client.checkWhoami() {
        case .paired(let deviceId, let took):
            lastUnreachable = nil
            tailscaleCheck(answered: true)          // MARK: Tailscale
            self.deviceId = deviceId
            tieTheCache(to: deviceId)
            if var f = facts, f.deviceId == deviceId { f.responseTime = took; facts = f }
            fetchFacts(client, deviceId: deviceId, responseTime: took)
        case .mustPair:
            await revoked()
        case .unreachable(let code):
            lastUnreachable = code
            tailscaleCheck(answered: false)         // MARK: Tailscale
        case .credentialLocked:
            break                                   // not a revoke: the next foreground asks again
        }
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
            guard self.client === client, phase == .ready else { return }
            facts = f
            clientIdSupport.has = f.has(.chatClientId)       // MARK: Send
            environment.defaults.set(f.macName, forKey: Self.macNameKey)
        }
    }

    // MARK: - Inside

    /// A new client, the pairing check, a new socket and the tail, on the route of now. Connects run one after the
    /// other: a route change in the middle of the first connect (the built-in Tailscale node came up) waits for it,
    /// so no connect leaves the app with a socket and no rows, or with no facts of the Mac.
    private func connect(to address: DaemonAddress) async {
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
        guard phase == .ready else { return }
        let kind = route.kind
        let transport: HTTPTransport
        do { transport = try await makeTransport() } catch { lastUnreachable = .cannotConnectToHost; return }
        let client = DaemonClient(address: address, credentials: environment.credentials, transport: transport, appVersion: environment.appVersion)
        self.client = client
        clientRouteKind = kind
        chatAPI.set(client)
        await check()
        guard phase == .ready, self.client === client else { return }
        await startSocket(client)
        // After the first load the store resyncs by itself when the new socket opens (the reconnect path).
        if !chat.loaded { await chat.loadTail() }
    }

    /// The Mac does not know this iPhone any more: no old content stays on screen or on the disk. The screen,
    /// the cache and the credential go at once; then the socket stops.
    private func revoked() async {
        voice.hangUp()                              // MARK: Voice (first: no microphone stays on)
        socketTasks.forEach { $0.cancel() }
        socketTasks = []
        environment.credentials.clear()
        wipeLocal()
        client = nil
        chatAPI.set(nil)
        phase = .pairing(address: address?.url.absoluteString)
        await stopSocket()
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
        environment.defaults.removeObject(forKey: Self.macNameKey)
    }

    private func makeTransport() async throws -> HTTPTransport {
        if let t = environment.transport { return t }
        return URLSessionTransport(configuration: try await route.configuration())
    }

    private func makeConnector() async throws -> SocketConnector {
        if let c = environment.connector { return c }
        return URLSessionConnector(configuration: try await route.configuration())
    }

    private func startSocket(_ client: DaemonClient) async {
        await stopSocket()
        guard let connector = try? await makeConnector() else { return }
        let socket = EventsSocket(request: { client.eventsRequest() }, connector: connector)
        self.socket = socket
        hasOpened = false
        // One ordered stream: the store learns of a reconnect before the next frame.
        socketTasks = [
            Task { [weak self] in for await signal in socket.signals { self?.take(signal) } },
        ]
        await socket.start()
        watchPath()
    }

    private func take(_ signal: SocketSignal) {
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
        pathMonitor?.cancel()
        pathMonitor = nil
    }

    /// A change of the network path (Wi-Fi to cellular, a VPN that comes up): is the socket still alive?
    private func watchPath() {
        guard !environment.isScene, pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        pathSeen = false
        monitor.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor in await self?.pathChanged() }
        }
        monitor.start(queue: .main)
        pathMonitor = monitor
    }

    /// The first answer of the monitor is the path as it is, not a change.
    private func pathChanged() async {
        guard pathSeen else { pathSeen = true; return }
        await socket?.checkAlive()
    }

    private static func openCache(at url: URL) -> ChatCache {
        if let c = try? ChatCache(url: url) { return c }
        // A file that SQLite cannot open is only a cache: start it again.
        for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: url.path + suffix) }
        if let c = try? ChatCache(url: url) { return c }
        return try! ChatCache(url: FileManager.default.temporaryDirectory.appendingPathComponent("chat-cache-\(UUID().uuidString).sqlite"))
    }

    // MARK: Tailscale

    /// The built-in Tailscale node: its switch, sign-in and state (nil when the build has no TailscaleKit).
    /// "Disconnect this iPhone" and a revoke do not touch it; only "Sign out of Tailscale" signs it out.
    private(set) var tailscale: TailscaleController?
    @ObservationIgnored private var tailscaleRoute: DaemonRoute?
    /// Checks in a row over the built-in route that got no answer: at 2 the app uses the direct route until the
    /// node's state changes.
    @ObservationIgnored private var tailscaleFailures = 0
    /// Route changes run one after the other.
    @ObservationIgnored private var routeSwitch: Task<Void, Never>?
    /// The connect that runs or ran last (connects run one after the other), and the route of the client it made.
    @ObservationIgnored private var connecting: Task<Void, Never>?
    @ObservationIgnored private var clientRouteKind: RouteKind?

    private func setUpTailscale() {
        guard tailscale == nil, let (controller, route) = TailscaleSetup.make(environment: environment) else { return }
        tailscale = controller
        tailscaleRoute = route
        controller.onChange = { [weak self] in
            self?.tailscaleFailures = 0
            self?.applyRoute()
        }
        Task { await controller.startIfWanted() }
    }

    /// Picks the route again (`chooseRoute`). With the switch off or the node down, the direct route, as before.
    func applyRoute() {
        guard let tailscale, let tailscaleRoute, let address, phase == .ready else { return }
        let kind: RouteKind = tailscaleFailures >= 2 ? .direct
            : chooseRoute(wanted: tailscale.wanted, frameworkInBuild: true, signedIn: tailscale.isConnected, address: address)
        guard kind != route.kind else { return }
        route = kind == .tailscale ? tailscaleRoute : DirectRoute()
        let previous = routeSwitch
        routeSwitch = Task { [weak self] in
            await previous?.value
            await self?.reconnectOnTheRoute()
        }
    }

    /// A new client and a new socket on the route of now, with the same address and credential (no new pairing).
    /// The store resyncs when the new socket opens (the reconnect path), so no row is lost or shown two times.
    private func reconnectOnTheRoute() async {
        // No client yet: the first connect is not started, and it takes the route of now by itself.
        guard phase == .ready, client != nil || connecting != nil, let address else { return }
        await connecting?.value
        // The client is on this route already (the route changed before the first connect made its client).
        guard phase == .ready, clientRouteKind != route.kind else { return }
        lastUnreachable = nil
        await connect(to: address)
    }

    private func tailscaleCheck(answered: Bool) {
        guard route.kind == .tailscale else { return }
        tailscaleFailures = answered ? 0 : tailscaleFailures + 1
        if tailscaleFailures >= 2 { applyRoute() }
    }

    // MARK: - Texts of the pairing screen

    static let wrongCodeText = "That code is not correct, or it is too old. Make a new code on the Mac."

    enum PairingProblem: Error, Equatable {
        /// The Mac signed the phone in, but its whoami names no device: Dispatch on the Mac is older than 4.22.0.
        case daemonTooOld
        /// Plain HTTP to an address that is not private, and the owner did not say yes to `plainHTTPQuestion`.
        case plainHTTPNotConfirmed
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
    func state() async throws -> ChatState { try await api().state() }
    func settings() async throws -> ChatSettings { try await api().settings() }
    func putSettings(_ patch: SettingsPatch) async throws { try await api().putSettings(patch) }
    func send(_ body: SendBody) async throws -> SendAnswer { try await api().send(body) }
    func retry() async throws { try await api().retry() }
    func stop() async throws { try await api().stop() }
    func search(_ q: String, limit: Int) async throws -> [SearchHit] { try await api().search(q, limit: limit) }
    func projects() async throws -> ProjectsPage { try await api().projects() }
}
