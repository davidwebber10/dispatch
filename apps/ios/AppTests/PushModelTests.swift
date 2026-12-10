import XCTest
import Synchronization
import UserNotifications
import DispatchKit
@testable import DispatchApp

/// The system parts of notifications, as a test sees them.
@MainActor final class FakePushSystem: PushSystem {
    var status: UNAuthorizationStatus = .notDetermined
    var grant = true
    var asked = 0
    var registeredForRemote = 0
    var badges: [Int] = []
    var shown: [LocalNote] = []
    var removedGroups: [String] = []
    var unregisteredForRemote = 0
    func unregisterForRemote() { unregisteredForRemote += 1 }
    func authorization() async -> UNAuthorizationStatus { status }
    func requestAuthorization() async -> Bool { asked += 1; status = grant ? .authorized : .denied; return grant }
    func registerForRemote() { registeredForRemote += 1 }
    func setBadge(_ n: Int) async { badges.append(n) }
    func show(_ note: LocalNote) async { shown.append(note) }
    func removeDelivered(group: String, origin: PushOrigin) async { removedGroups.append(group) }
}

/// The push routes, as a test sees them.
final class AppFakePushAPI: PushAPI {
    struct Call: Equatable { var what: String; var token: String?; var env: String?; var deviceId: String?; var foreground: Bool?; var chat: Bool? }
    let calls = Mutex<[Call]>([])
    let registerError = Mutex<DaemonError?>(nil)
    let unregisterError = Mutex<DaemonError?>(nil)
    var all: [Call] { calls.withLock { $0 } }
    func registerDevice(token: String, environment: APSEnvironment) async throws -> String {
        calls.withLock { $0.append(Call(what: "register", token: token, env: environment.rawValue)) }
        if let e = registerError.withLock({ $0 }) { throw e }
        return "dev-1"
    }
    func unregisterDevice() async throws {
        calls.withLock { $0.append(Call(what: "unregister")) }
        if let e = unregisterError.withLock({ $0 }) { throw e }
    }
    func presence(deviceId: String, foreground: Bool, chat: Bool) async throws {
        calls.withLock { $0.append(Call(what: "presence", deviceId: deviceId, foreground: foreground, chat: chat)) }
    }
}

func facts(apns: Bool) -> DaemonFacts {
    DaemonFacts(version: "4.22.0", capabilities: apns ? ["inbox-v1", "apns-v1", "notify-v1", "chat-client-id"] : ["inbox-v1"], deviceId: "dev-1", macName: "Mac mini")
}

@MainActor
final class PushModelTests: XCTestCase {
    private func model(system: FakePushSystem = FakePushSystem(), api: AppFakePushAPI = AppFakePushAPI(), store: KeyValueStore = MemoryKeyValueStore(),
                       buildHasPush: Bool = true, retrySleep: (@Sendable (Duration) async -> Void)? = nil) -> PushModel {
        PushModel(store: store, system: system, api: api, buildHasPush: buildHasPush, environment: .sandbox, registersForRemote: true,
                  sleep: { _ in try? await Task.sleep(for: .seconds(3600)) },
                  retrySleep: retrySleep ?? { _ in try? await Task.sleep(for: .seconds(3600)) })
    }

    /// The permission is asked after the pairing (not at a first start before the owner sees any value), one time.
    func testThePermissionSheetAfterThePairing() async {
        let system = FakePushSystem()
        let store = MemoryKeyValueStore()
        let m = model(system: system, store: store)
        XCTAssertFalse(m.showPermission)
        await m.connected(facts: facts(apns: true))
        XCTAssertTrue(m.showPermission)
        XCTAssertEqual(system.asked, 0)                       // the system dialog waits for "Turn on notifications"
        m.notNow()
        XCTAssertFalse(m.showPermission)
        let again = model(system: system, store: store)
        await again.connected(facts: facts(apns: true))
        XCTAssertFalse(again.showPermission)                  // asked one time only
    }

    func testNoSheetWithNoAPNSOrNoPushInTheBuild() async {
        let a = model()
        await a.connected(facts: facts(apns: false))
        XCTAssertFalse(a.showPermission)
        XCTAssertEqual(a.rowText, updateText)
        let b = model(buildHasPush: false)
        await b.connected(facts: facts(apns: true))
        XCTAssertFalse(b.showPermission)
    }

    func testTurnOnRegistersTheTokenWithTheEnvironmentOfTheBuild() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.turnOn()
        XCTAssertEqual(system.asked, 1)
        XCTAssertEqual(system.registeredForRemote, 1)
        await m.tokenArrived(Data([0xAB, 0x01]))
        XCTAssertEqual(api.all.first, .init(what: "register", token: "ab01", env: "sandbox"))
        XCTAssertEqual(m.rowText, "On")
        // The next launch registers for remote notifications at once (the permission is there).
        let next = model(system: system, api: api)
        await next.connected(facts: facts(apns: true))
        XCTAssertEqual(system.registeredForRemote, 2)
    }

    /// A build with no push capability (a free Apple team) never registers.
    func testABuildWithNoPushNeverRegisters() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api, buildHasPush: false)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.setEnabled(true)
        XCTAssertEqual(system.registeredForRemote, 0)
        XCTAssertEqual(api.all.filter { $0.what == "register" }, [])
        XCTAssertEqual(m.rowText, PushModel.noPushBuildText)
        XCTAssertFalse(m.canSwitch)
    }

    /// The Info key `DispatchPushEnabled` comes from `DISPATCH_PUSH`; only NO turns notifications off.
    func testTheInfoKeyOfThePushSwitch() {
        XCTAssertFalse(PushModel.buildHasPush(info: ["DispatchPushEnabled": "NO"]))
        XCTAssertTrue(PushModel.buildHasPush(info: ["DispatchPushEnabled": "YES"]))
        XCTAssertTrue(PushModel.buildHasPush(info: [:]))
        // This test host is a default build.
        XCTAssertTrue(PushModel.buildHasPush(info: Bundle.main.infoDictionary ?? [:]))
    }

    func testDeviceRequiredShowsItsTextAndDoesNotLoop() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        api.registerError.withLock { $0 = .http(status: 403, error: "device_required") }
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.tokenArrived(Data([0xAB]))
        await m.connected(facts: facts(apns: true))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 1)
        XCTAssertEqual(m.rowText, PushModel.deviceRequiredText)
    }

    func testTurningOffInTheAppDeletesTheToken() async {
        let system = FakePushSystem(), api = AppFakePushAPI(), store = MemoryKeyValueStore()
        system.status = .authorized
        let m = model(system: system, api: api, store: store)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.setEnabled(false)
        XCTAssertEqual(api.all.last?.what, "unregister")
        XCTAssertEqual(m.rowText, "Off")
        // Off stays off at the next launch: no register.
        let next = model(system: system, api: api, store: store)
        await next.connected(facts: facts(apns: true))
        await next.tokenArrived(Data([0xAB]))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 1)
        // On again: the token goes again.
        await next.setEnabled(true)
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 2)
    }

    func testDisconnectDeletesTheToken() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.disconnecting()
        XCTAssertEqual(api.all.last?.what, "unregister")
    }

    /// Review F6: the Off switch with no answer from the Mac goes back to On and says why; the removal is sent again
    /// at the next connect, and then the switch is off.
    func testAnOffThatFailsGoesBackAndIsSentAgain() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        api.unregisterError.withLock { $0 = .unreachable(.timedOut) }
        await m.setEnabled(false)
        XCTAssertTrue(m.switchOn)
        XCTAssertEqual(m.rowText, "On")
        XCTAssertEqual(m.switchError, PushModel.offFailedText)
        api.unregisterError.withLock { $0 = nil }
        await m.connected(facts: facts(apns: true))
        XCTAssertEqual(api.all.filter { $0.what == "unregister" }.count, 2)
        XCTAssertEqual(m.rowText, "Off")
        XCTAssertNil(m.switchError)
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 1)       // no new register while it waited
    }

    /// Review F6: "Disconnect this iPhone" with no answer: the phone stops the pushes of that Mac by itself.
    func testADisconnectWithNoAnswerUnregistersThePhone() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        api.unregisterError.withLock { $0 = .unreachable(.timedOut) }
        let removed = await m.disconnecting()
        XCTAssertFalse(removed)
        XCTAssertEqual(system.unregisteredForRemote, 1)
    }

    /// Security 7.7 (missing tests): with another server still paired, a Disconnect with no answer does not end the
    /// app's APNs registration (the other server's notifications need it).
    func testADisconnectWithNoAnswerKeepsTheRegistrationForTheOtherServers() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        m.isLastServer = { false }
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        api.unregisterError.withLock { $0 = .unreachable(.timedOut) }
        let removed = await m.disconnecting()
        XCTAssertFalse(removed)
        XCTAssertEqual(system.unregisteredForRemote, 0)
    }

    /// Review 1, finding 11: "Keep" after a Disconnect that removed the token but not the device: the token goes up
    /// again and the presence goes again.
    func testResumeAfterKeepRegistersAgain() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.update(active: true, voice: false)
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 1)
        let removed = await m.disconnecting()
        XCTAssertTrue(removed)
        let presences = api.all.filter { $0.what == "presence" }.count
        await m.resume(client: nil, facts: facts(apns: true))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 2, "\(api.all.map(\.what))")
        XCTAssertGreaterThan(api.all.filter { $0.what == "presence" }.count, presences)
    }

    /// Review F6: no whoami answered in this launch (no facts): the removal still goes, with the kept device id.
    func testADisconnectWithNoFactsStillRemovesTheToken() async {
        let system = FakePushSystem(), api = AppFakePushAPI(), store = MemoryKeyValueStore()
        store.set(PushRegistrar.deviceIdKey, "dev-old")
        let m = model(system: system, api: api, store: store)
        let removed = await m.disconnecting()
        XCTAssertTrue(removed)
        XCTAssertEqual(api.all.last?.what, "unregister")
    }

    /// A new pairing: the token goes again for the new device.
    func testANewPairingSendsTheTokenAgain() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        m.forget()
        await m.connected(facts: facts(apns: true))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 2)
    }

    func testPresenceFollowsTheScreen() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.update(active: true, voice: false)
        XCTAssertEqual(api.all.last, .init(what: "presence", deviceId: "dev-1", foreground: true, chat: true))
        XCTAssertEqual(m.place, .chat)
        XCTAssertEqual(system.removedGroups.last, "chat")    // the owner opened Chat: its notifications go
        m.inboxShown = true
        await m.update(active: true, voice: false)
        XCTAssertEqual(api.all.last, .init(what: "presence", deviceId: "dev-1", foreground: true, chat: false))
        XCTAssertEqual(m.place, .inbox)
        m.inboxShown = false
        m.threadShown = "t1"
        await m.update(active: true, voice: false)
        XCTAssertEqual(m.place, .thread("t1"))
        XCTAssertEqual(system.removedGroups.last, "thread:t1")
        m.threadShown = nil
        await m.update(active: true, voice: true)
        XCTAssertEqual(m.place, .other)
        await m.update(active: false, voice: false)
        XCTAssertEqual(api.all.last, .init(what: "presence", deviceId: "dev-1", foreground: false, chat: false))
    }

    /// Review F10c: "Chat is on screen" only when the transcript is the top view: Settings or the Threads sheet
    /// over Chat is another place.
    func testSettingsOrTheThreadsSheetOverChatIsNotChat() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.update(active: true, voice: false)
        XCTAssertEqual(m.place, .chat)
        m.settingsShown = true
        await m.update(active: true, voice: false)
        XCTAssertEqual(m.place, .other)
        XCTAssertEqual(api.all.last, .init(what: "presence", deviceId: "dev-1", foreground: true, chat: false))
        m.settingsShown = false
        m.threadsSheetShown = true
        await m.update(active: true, voice: false)
        XCTAssertEqual(m.place, .other)
        m.threadsSheetShown = false
        await m.update(active: true, voice: false)
        XCTAssertEqual(m.place, .chat)
    }

    func testTheForegroundBanner() async {
        let m = model()
        await m.update(active: true, voice: false)
        XCTAssertFalse(m.showsBanner(PushPayload(kind: .chat, i: 1)))
        XCTAssertTrue(m.showsBanner(PushPayload(kind: .inbox, dropId: "d1")))
        m.inboxShown = true
        await m.update(active: true, voice: false)
        XCTAssertTrue(m.showsBanner(PushPayload(kind: .chat, i: 1)))
        XCTAssertFalse(m.showsBanner(PushPayload(kind: .inbox, dropId: "d1")))
    }

    /// The badge is the Inbox unread count; the pairing's end clears it.
    func testTheBadge() async {
        let system = FakePushSystem()
        let m = model(system: system)
        await m.badge(3)
        await m.badge(2)
        XCTAssertEqual(system.badges, [3, 2])
        m.forget()
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(system.badges.last, 0)
    }

    /// Review F4: `registerForRemoteNotifications` one time for each launch, and one time for each new pairing.
    func testRemoteRegistrationOneTimeForEachLaunchAndPairing() async {
        let system = FakePushSystem()
        system.status = .authorized
        let m = model(system: system)
        for _ in 0..<10 { await m.connected(facts: facts(apns: true)) }
        XCTAssertEqual(system.registeredForRemote, 1)
        m.forget()
        for _ in 0..<10 { await m.connected(facts: facts(apns: true)) }
        XCTAssertEqual(system.registeredForRemote, 2)
    }

    /// Review F10a: the app icon's badge is set at each foreground to the unread count, also when the count is the
    /// same as before (a badge of an older count stays on the icon otherwise).
    func testTheBadgeIsSetAtEachForeground() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "inbox"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("badge-\(UUID().uuidString).sqlite")
        let m = AppModel(environment: env)
        await m.start()
        XCTAssertNil(m.push.badgeCount)
        await m.sceneBecameActive()
        await waitFor(.seconds(2)) { m.push.badgeCount == 3 }
        XCTAssertEqual(m.push.badgeCount, 3)
    }

    /// Review F10b: a token upload with no answer is tried again after 5 s, 30 s and 120 s, and the row says that
    /// the Mac has not confirmed it yet.
    func testAFailedUploadIsTriedAgainAndTheRowSaysSo() async {
        let system = FakePushSystem(), api = AppFakePushAPI(), ticker = AppTicker()
        system.status = .authorized
        api.registerError.withLock { $0 = .unreachable(.timedOut) }
        let m = model(system: system, api: api, retrySleep: ticker.sleep)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        XCTAssertEqual(m.rowText, PushModel.notConfirmedText)
        await waitFor { ticker.sleepers == 1 }
        ticker.tick()
        await waitFor { ticker.sleepers == 1 && api.all.filter { $0.what == "register" }.count == 2 }
        api.registerError.withLock { $0 = nil }
        ticker.tick()
        await waitFor { m.rowText == "On" }
        XCTAssertEqual(m.rowText, "On")
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 3)
        XCTAssertEqual(ticker.slept.withLock { $0 }, [.seconds(5), .seconds(30)])
    }

    /// Review F10b: a foreground tries a failed upload again at once.
    func testAForegroundTriesAFailedUploadAgain() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        api.registerError.withLock { $0 = .unreachable(.timedOut) }
        let m = model(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        api.registerError.withLock { $0 = nil }
        await m.update(active: true, voice: false)
        await waitFor { m.rowText == "On" }
        XCTAssertEqual(m.rowText, "On")
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 2)
    }

    func testTheRowText() async {
        let system = FakePushSystem()
        let m = model(system: system)
        await m.connected(facts: facts(apns: true))
        XCTAssertEqual(m.rowText, "Off")
        system.status = .denied
        await m.connected(facts: facts(apns: true))
        XCTAssertEqual(m.rowText, PushModel.deniedText)
    }
}
