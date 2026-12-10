import Foundation
import Observation
import UserNotifications
import os
import DispatchKit

/// Notifications in the app (Task 31, screen 11): the permission, the token at the daemon, presence, the badge,
/// the banner in the foreground, a tap, and the Reply. `AppModel.push` holds it; `PushRelay` brings it the events
/// of the system. No token and nothing of a payload goes to a log or to the cache.
@MainActor @Observable final class PushModel {
    enum Permission: Equatable { case unknown, notDetermined, on, denied }

    static let permissionLine = "Dispatch can tell you when Chat replies, when a thread is done, and when the Inbox has a new item."
    static let noPushBuildText = "This build has no notifications. They need a paid Apple Developer team."
    static let deviceRequiredText = "Pair this iPhone again to get notifications."
    static let deniedText = "Off in iOS Settings"
    static let notConfirmedText = "On this iPhone; the Mac has not confirmed yet"
    nonisolated static let askedKey = "push.asked", offKey = "push.off"
    /// The owner turned notifications off and the Mac did not take the removal: it goes again at the next connect
    /// and the next foreground (only while paired).
    nonisolated static let pendingOffKey = "push.pendingOff"
    static let offFailedText = "Not turned off: the Mac did not answer. The app tries again when it reaches the Mac."

    private(set) var permission: Permission = .unknown
    private(set) var registration: PushRegistrar.State = .idle
    /// The permission sheet (after the first pairing).
    var showPermission = false
    /// The last place that a tap asked for.
    private(set) var open: PushOpen?
    /// Set by ChatSideButtons: the Inbox is over Chat; the page of this thread is over Chat.
    var inboxShown = false
    var threadShown: String?
    /// Set by ChatSideButtons and PushLayer: the Threads sheet or Settings covers the transcript (Chat is then not
    /// on screen; review F10c).
    var threadsSheetShown = false
    var settingsShown = false
    /// What is on screen now (for presence and the foreground banner).
    private(set) var place: ScreenPlace = .other
    /// The facts said: no `apns-v1`.
    private(set) var missingAPNS = false
    /// The count that the app icon's badge got last (nil: none in this launch).
    private(set) var badgeCount: Int?
    /// Why the switch went back (the Mac did not take the removal).
    private(set) var switchError: String?

    @ObservationIgnored let buildHasPush: Bool
    @ObservationIgnored let navigator = PushNavigator()
    @ObservationIgnored let system: PushSystem
    @ObservationIgnored private let box = PushClientBox()
    @ObservationIgnored private let store: KeyValueStore
    @ObservationIgnored private let environment: APSEnvironment
    @ObservationIgnored private let registersForRemote: Bool
    @ObservationIgnored private let registrar: PushRegistrar
    @ObservationIgnored private let reporter: PresenceReporter
    @ObservationIgnored private var token: Data?
    /// The APNs token of this launch (the same for every server of the app): "Keep" of a server that is not active
    /// registers it there (review 2, N10).
    var deviceToken: Data? { token }
    @ObservationIgnored private var hasAPNS = false
    @ObservationIgnored private var active = false
    /// `connected` ran for this pairing (late facts may then register the token).
    @ObservationIgnored private var isConnected = false
    @ObservationIgnored private var resetting: Task<Void, Never>?
    /// A token upload with no answer is tried again after these delays, and at each foreground.
    nonisolated static let uploadRetryDelays: [Duration] = [.seconds(5), .seconds(30), .seconds(120)]
    @ObservationIgnored private let retrySleep: @Sendable (Duration) async -> Void
    @ObservationIgnored private var uploadRetry: Task<Void, Never>?
    @ObservationIgnored private var uploadRetryRound = 0
    /// `registerForRemoteNotifications` ran in this launch for this pairing (one time each).
    @ObservationIgnored private var registeredForRemote = false
    /// A scene with `-askPush`: the sheet shows one time whatever iOS answered before (UI tests).
    @ObservationIgnored var askInScene = false
    @ObservationIgnored private static let log = Logger(subsystem: "dispatch.ios", category: "push")

    /// `api`: the push routes (nil: the client of the moment). `registersForRemote`: false in a scene (no APNs).
    init(store: KeyValueStore, system: PushSystem, api: PushAPI? = nil, buildHasPush: Bool, environment: APSEnvironment,
         registersForRemote: Bool, sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) },
         retrySleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }) {
        self.store = store
        self.system = system
        self.buildHasPush = buildHasPush
        self.environment = environment
        self.registersForRemote = registersForRemote
        let api: PushAPI = api ?? box
        let registrar = PushRegistrar(api: api, store: store)
        self.registrar = registrar
        self.retrySleep = retrySleep
        reporter = PresenceReporter(api: api, deviceId: { await registrar.deviceId }, sleep: sleep)
    }

    /// The model of one server of the real app, or of a scene (no remote registration; the sheet only with `-askPush`).
    /// Its values are in the server's defaults (the off switch, the device id); `push.asked` is the app's (iOS asks
    /// one time for the whole app).
    static func make(isScene: Bool, serverDefaults: UserDefaults, appDefaults: UserDefaults, arguments: [String] = ProcessInfo.processInfo.arguments,
                     info: [String: Any] = Bundle.main.infoDictionary ?? [:]) -> PushModel {
        let store = ServerPushStore(server: serverDefaults, app: appDefaults)
        if isScene && !arguments.contains("-askPush") { store.set(askedKey, "1") }
        let m = PushModel(store: store, system: LivePushSystem(), buildHasPush: buildHasPush(info: info),
                          environment: runningEnvironment(info: info),
                          registersForRemote: !isScene)
        m.askInScene = isScene && arguments.contains("-askPush")
        return m
    }

    /// The APNs environment of the signature (review F7): the provisioning profile of the bundle, not the build
    /// setting (a TestFlight or ad hoc build has a `production` entitlement).
    static func runningEnvironment(info: [String: Any]) -> APSEnvironment {
        #if targetEnvironment(simulator)
        let simulator = true
        #else
        let simulator = false
        #endif
        let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) }
        return apsEnvironment(provisioningProfile: profile, isSimulator: simulator, infoValue: info["DispatchAPSEnvironment"] as? String)
    }

    /// The Info key `DispatchPushEnabled` (from `DISPATCH_PUSH` of the build). Only `NO` turns it off.
    nonisolated static func buildHasPush(info: [String: Any]) -> Bool {
        (info["DispatchPushEnabled"] as? String)?.uppercased() != "NO"
    }

    var offInApp: Bool { store.string(Self.offKey) == "1" }

    /// The text of the "Notifications" row.
    var rowText: String {
        if !buildHasPush { return Self.noPushBuildText }
        if missingAPNS { return updateText }
        if registration == .deviceRequired { return Self.deviceRequiredText }
        if permission == .denied { return Self.deniedText }
        if offInApp || permission != .on { return "Off" }
        if registration == .failed { return Self.notConfirmedText }
        return "On"
    }

    /// The row has a switch: the build and the Mac can send, and iOS did not refuse.
    var canSwitch: Bool { buildHasPush && !missingAPNS && permission != .denied && registration != .deviceRequired }
    var switchOn: Bool { permission == .on && !offInApp }

    // MARK: - The life of the app

    /// The app checked the pairing (each launch, each new pairing) and loaded the tail.
    /// It runs again at each route change (a second call asks nothing again and sends no second token: the
    /// registrar sends a token one time for each launch). The facts can be nil: they come in their own task after
    /// whoami, and `factsArrived` gives them later.
    func connected(client: DaemonClient? = nil, facts: DaemonFacts?) async {
        if let client { box.set(client) }
        await resetting?.value
        if let facts { take(facts) }
        isConnected = true
        await sendPendingOff()
        await offerAndRegister()
        await navigator.becameReady()
    }

    /// The facts of the Mac came (each check fetches them again). Only a change of the capability does anything.
    func factsArrived(_ facts: DaemonFacts) async {
        let had = (hasAPNS, missingAPNS)
        take(facts)
        guard isConnected, had != (hasAPNS, missingAPNS) else { return }
        await offerAndRegister()
    }

    private func take(_ facts: DaemonFacts) {
        hasAPNS = facts.has(.apns)
        missingAPNS = !hasAPNS
    }

    /// The permission sheet (one time), the remote registration and the token, as the facts allow.
    private func offerAndRegister() async {
        await refreshPermission()
        if buildHasPush, hasAPNS, askInScene || (permission == .notDetermined && store.string(Self.askedKey) == nil) { showPermission = true }
        if hasAPNS { askInScene = false }
        if buildHasPush, permission == .on, !offInApp { registerForRemoteOnce() }
        await registerIfReady()
    }

    /// One time for each launch, and one time for each new pairing (`forget`).
    private func registerForRemoteOnce() {
        guard registersForRemote, !registeredForRemote else { return }
        registeredForRemote = true
        system.registerForRemote()
    }

    func refreshPermission() async {
        permission = switch await system.authorization() {
        case .notDetermined: .notDetermined
        case .denied: .denied
        default: .on
        }
    }

    /// The token of `didRegisterForRemoteNotificationsWithDeviceToken` (kept in memory only).
    func tokenArrived(_ data: Data) async {
        token = data
        await registerIfReady()
    }

    /// "Turn on notifications" (the sheet, or the switch when iOS has not asked yet).
    func turnOn() async {
        store.set(Self.askedKey, "1")
        showPermission = false
        guard buildHasPush else { return }
        let granted = await system.requestAuthorization()
        permission = granted ? .on : .denied
        guard granted else { return }
        store.set(Self.offKey, nil)
        registerForRemoteOnce()
        await registerIfReady()
    }

    func notNow() {
        store.set(Self.askedKey, "1")
        showPermission = false
    }

    /// The switch of the "Notifications" row. Off deletes the token at the daemon.
    func setEnabled(_ on: Bool) async {
        guard buildHasPush else { return }
        if on {
            store.set(Self.offKey, nil)
            if permission == .notDetermined || permission == .unknown { await refreshPermission() }
            if permission == .notDetermined { await turnOn(); return }
            guard permission == .on else { return }
            registerForRemoteOnce()
            await registerIfReady()
        } else {
            store.set(Self.pendingOffKey, "1")
            await sendPendingOff()
        }
    }

    /// The removal of the Off switch: off when the Mac took it; else the switch stays on, says why, and the
    /// removal goes again at the next connect or foreground.
    private func sendPendingOff() async {
        guard store.string(Self.pendingOffKey) == "1" else { return }
        if await registrar.unregister() {
            store.set(Self.pendingOffKey, nil)
            store.set(Self.offKey, "1")
            switchError = nil
            await reporter.stop()
        } else {
            switchError = Self.offFailedText
        }
        registration = await registrar.state
    }

    // MARK: Servers

    /// The push model of the active server: it has the app icon's badge (`ServerShelf`; another server's never sets it).
    @ObservationIgnored var ownsBadge = true
    /// True when no other server of the app keeps a pairing (security 7.7; `ServerShelf` sets it).
    @ObservationIgnored var isLastServer: () -> Bool = { true }

    /// The app stops the pushes of its token (`unregisterForRemoteNotifications`) only with the last server: the
    /// token is the app's, and each other server still sends to it.
    func unregisterForRemoteIfLast() {
        if isLastServer() { system.unregisterForRemote() }
    }

    /// A switch to another server: the server hears that Chat is not in the foreground (one report, best effort), and
    /// then nothing of this model runs (no presence timer, no retry, no tap that waits).
    /// Which delivered notifications are this server's (`ServerShelf` sets it; one server: every one of the group).
    @ObservationIgnored var origin: () -> PushOrigin = { .single }

    func leave() {
        (store as? ServerPushStore)?.close()
        navigator.forget()
        uploadRetry?.cancel(); uploadRetry = nil
        isConnected = false
        let reporter = reporter, box = box
        Task {
            await reporter.set(foreground: false, chatOnScreen: false)
            await reporter.stop()
            box.set(nil)
        }
    }

    /// "Disconnect this iPhone", before the Mac forgets the device: the daemon deletes the token. It goes also when
    /// no whoami answered in this launch (the kept device id says that the Mac has a token). False when the Mac did
    /// not take it: the phone then stops the pushes of its token by itself (the credential goes at Disconnect, so the
    /// app could never remove it later). `client`: the client of the removal when the app has none of the moment.
    func disconnecting(client: DaemonClient? = nil) async -> Bool {
        let hasDevice = await registrar.deviceId != nil
        guard buildHasPush, hasAPNS || hasDevice else { return true }
        if let client { box.set(client) }
        await reporter.stop()
        guard await registrar.unregister() else {
            unregisterForRemoteIfLast()
            return false
        }
        return true
    }

    /// "Keep" after a Disconnect that the server did not answer (review 1, finding 11): the server is in use again. The
    /// token goes up again (the server may have deleted it while the device removal failed), and the presence of the
    /// moment goes again (the Disconnect stopped it).
    func resume(client: DaemonClient?, facts: DaemonFacts?) async {
        await connected(client: client, facts: facts)
        await reporter.stop()
        await reporter.set(foreground: active, chatOnScreen: place == .chat)
    }

    /// The pairing ended (a revoke, a disconnect, a new pairing): nothing of it stays.
    func forget() {
        navigator.forget()
        open = nil
        isConnected = false
        registeredForRemote = false
        uploadRetry?.cancel(); uploadRetry = nil
        uploadRetryRound = 0
        switchError = nil
        store.set(Self.pendingOffKey, nil)
        hasAPNS = false
        missingAPNS = false
        registration = .idle
        box.set(nil)
        let registrar = registrar, reporter = reporter, system = system, badge = ownsBadge
        resetting = Task {
            await reporter.stop()
            await registrar.reset()
            if badge { await system.setBadge(0) }
        }
    }

    private func registerIfReady() async {
        guard buildHasPush, let token, permission == .on, !offInApp, store.string(Self.pendingOffKey) == nil else { return }
        await registrar.register(token: token, environment: environment, hasCapability: hasAPNS)
        let before = registration
        registration = await registrar.state
        if registration == .failed { scheduleUploadRetry() } else { uploadRetryRound = 0 }
        if registration == .registered, before != .registered {
            // The device id is new: the presence of the moment goes now.
            await reporter.stop()
            await reporter.set(foreground: active, chatOnScreen: place == .chat)
        }
    }

    /// The next try of a token upload that got no answer (5 s, 30 s, 120 s; then the next foreground).
    private func scheduleUploadRetry() {
        guard uploadRetry == nil, uploadRetryRound < Self.uploadRetryDelays.count else { return }
        let delay = Self.uploadRetryDelays[uploadRetryRound]
        uploadRetryRound += 1
        let sleep = retrySleep
        uploadRetry = Task { [weak self] in
            await sleep(delay)
            guard !Task.isCancelled, let self else { return }
            self.uploadRetry = nil
            await self.registerIfReady()
        }
    }

    /// A foreground: a failed upload goes again at once, with the delays from the start.
    private func retryUploadNow() async {
        guard registration == .failed else { return }
        uploadRetry?.cancel(); uploadRetry = nil
        uploadRetryRound = 0
        await registerIfReady()
    }

    // MARK: - The screen

    /// The scene's phase or a cover changed: presence, and the notifications of the place that opened go.
    func update(active: Bool, voice: Bool) async {
        if active, !self.active, isConnected {                               // a foreground: what waits goes again
            await sendPendingOff()
            await retryUploadNow()
        }
        self.active = active
        let covered = settingsShown || threadsSheetShown
        let now: ScreenPlace = !active || voice ? .other : threadShown.map(ScreenPlace.thread) ?? (inboxShown ? .inbox : covered ? .other : .chat)
        let changed = now != place
        place = now
        if changed {
            switch now {
            case .chat: await system.removeDelivered(group: "chat", origin: origin())
            case .thread(let id): await system.removeDelivered(group: "thread:\(id)", origin: origin())
            default: break
            }
        }
        await reporter.set(foreground: active, chatOnScreen: now == .chat)
    }

    /// A notification while the app is in the foreground: no banner for the place on screen.
    func showsBanner(_ p: PushPayload) -> Bool { bannerRule(p, place) }

    /// The badge of the app icon is the Inbox unread count.
    func badge(_ unread: Int) async {
        guard ownsBadge else { return }
        badgeCount = unread
        await system.setBadge(unread)
    }

    // MARK: - A tap and a Reply

    func tapped(_ payload: PushPayload) async { await navigator.tapped(payload) }

    func present(_ target: PushTarget) { open = PushOpen(target: target) }

    /// The Reply of a Chat notification, inside a background task.
    /// The Reply's limit is 20 s; the expiry of the background task ends it at once (`ReplyHandler.expire`).
    func reply(_ text: String, tasks: BackgroundTasks) async {
        @MainActor final class Current { var handler: ReplyHandler?; var expired = false }
        let current = Current()
        await BackgroundWork.run(tasks, name: "dispatch.reply", onExpire: { current.expired = true; current.handler?.expire() }) {
            guard let handler = await navigator.places?.replyHandler() else {
                Self.log.error("a Reply arrived while the app is not paired")
                await system.show(ReplyHandler.notSent)
                return
            }
            current.handler = handler
            if current.expired { handler.expire() }
            await handler.reply(text)
        }
    }
}

/// DispatchKit's `showsBanner(_:on:)` (the enum `DispatchKit` hides the module's name inside the class).
private func bannerRule(_ p: PushPayload, _ place: ScreenPlace) -> Bool { showsBanner(p, on: place) }
