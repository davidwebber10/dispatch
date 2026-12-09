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

    private(set) var phase: Phase
    private(set) var facts: DaemonFacts?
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
    let voice = VoiceModel()
    // MARK: Notifications
    /// Notifications (Task 31; `Push/`): the permission, the token, presence, the badge, a tap and a Reply.
    let push: PushModel
    private(set) var client: DaemonClient?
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
    @ObservationIgnored private var checking = false
    @ObservationIgnored private var pathSeen = false

    init(environment: AppEnvironment) {
        self.environment = environment
        cache = AppModel.openCache(at: environment.cacheURL)
        let api = CurrentChatAPI()
        chatAPI = api
        chat = ChatStore(api: api, cache: cache)
        let address = environment.defaults.string(forKey: Self.addressKey)
        phase = environment.credentials.read() != nil && address != nil ? .ready : .pairing(address: address)
        // MARK: Notifications
        push = PushModel.make(isScene: environment.isScene)
        push.navigator.places = self
        PushRelay.shared.attach(push)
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
        guard environment.credentials.read() != nil, let address else { phase = .pairing(address: address?.url.absoluteString); return }
        chat.openFromCache()
        phase = .ready
        await connect(to: address)
    }

    /// Signs in with a pairing code, keeps the address, and starts.
    func pair(address: DaemonAddress, code: String) async throws {
        guard let normalized = PairingLink.normalize(code: code) else { throw PairingInput.Problem.badCode }
        let candidate = DaemonClient(address: address, credentials: environment.credentials, transport: try await makeTransport(), appVersion: environment.appVersion)
        try await candidate.login(code: normalized)
        // A new pairing (maybe with another Mac): the old rows go.
        if environment.defaults.string(forKey: Self.addressKey) != address.url.absoluteString { wipeLocal() }
        environment.defaults.set(address.url.absoluteString, forKey: Self.addressKey)
        phase = .ready
        await connect(to: address)
    }

    /// Forgets the pairing on this phone: the credential and the cache go, the address stays.
    func disconnect() async {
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
        // MARK: Notifications
        await push.disconnecting()                  // the daemon deletes this iPhone's APNs token while the cookie still works
        if let client, let id = facts?.deviceId {
            _ = try? await client.call("DELETE", "/api/access/devices/\(id)")
        }
        await disconnect()
    }

    func refreshNotificationState() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notificationsOn = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
    }

    /// The app came back to the foreground: is the socket alive (a new one if not), and is this iPhone still paired?
    func sceneBecameActive() async {
        guard phase == .ready, let socket else { return }
        await socket.checkAlive()
        await check()
    }

    /// Asks the Mac whether this iPhone is still paired, and for its facts.
    func check() async {
        guard let client, !checking else { return }
        checking = true
        defer { checking = false }
        switch await client.check() {
        case .paired(let f):
            facts = f
            lastUnreachable = nil
            environment.defaults.set(f.macName, forKey: Self.macNameKey)
        case .mustPair:
            await revoked()
        case .unreachable(let code):
            lastUnreachable = code
        }
    }

    // MARK: - Inside

    private func connect(to address: DaemonAddress) async {
        let transport: HTTPTransport
        do { transport = try await makeTransport() } catch { lastUnreachable = .cannotConnectToHost; return }
        let client = DaemonClient(address: address, credentials: environment.credentials, transport: transport, appVersion: environment.appVersion)
        self.client = client
        chatAPI.set(client)
        await check()
        guard phase == .ready, self.client === client else { return }
        await startSocket(client)
        await chat.loadTail()
        // MARK: Notifications
        await push.connected(client: client, facts: facts)   // register the token; a tap of a cold start opens now
    }

    /// The Mac does not know this iPhone any more: no old content stays on screen or on the disk.
    private func revoked() async {
        await stopSocket()
        environment.credentials.clear()
        wipeLocal()
        client = nil
        chatAPI.set(nil)
        phase = .pairing(address: address?.url.absoluteString)
    }

    private func wipeLocal() {
        chat.clear()
        cache.wipe()
        facts = nil
        lastUnreachable = nil
        environment.defaults.removeObject(forKey: Self.macNameKey)
        // MARK: Notifications
        push.forget()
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
        socketTasks = [
            Task { [weak self] in for await event in socket.events { self?.chat.apply(event); self?.side.apply(event) } },
            Task { [weak self] in for await state in socket.states { await self?.linkChanged(state) } },
        ]
        await socket.start()
        watchPath()
    }

    private func linkChanged(_ state: LinkState) async {
        link = state
        switch state {
        case .open:
            if hasOpened {
                // Frames were lost while the link was down (deltas are not replayed).
                async let resync: Void = chat.resyncAfterReconnect()
                async let checked: Void = check()
                _ = await (resync, checked)
            }
            hasOpened = true
        case .closed:
            // The reason for the status line, from an answer of the Mac (one check at a time).
            await check()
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

    // MARK: - Texts of the pairing screen

    static let wrongCodeText = "That code is not correct, or it is too old. Make a new code on the Mac."

    static func pairingMessage(for error: Error, address: DaemonAddress) -> String {
        switch error {
        case PairingInput.Problem.badCode, DaemonError.http(status: 401, _), DaemonError.http(status: 400, _):
            return wrongCodeText
        case PairingInput.Problem.noAddress:
            return "Type the address of the Mac, for example mini.tail1a2b.ts.net:3456."
        case DaemonError.http(status: 429, _):
            return "Too many tries. Wait one minute."
        case DaemonError.http(status: 404, _), DaemonError.badAnswer:
            return "\(address.url.host(percentEncoded: false) ?? address.firstLabel) does not answer like Dispatch. Check the address."
        default:
            return "Cannot reach \(address.url.host(percentEncoded: false) ?? address.firstLabel)."
        }
    }

    static func plainHTTPWarning(_ address: DaemonAddress) -> String? {
        address.needsPlainHTTPWarning ? "This address uses plain HTTP on a public network. Other people can read the traffic." : nil
    }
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
