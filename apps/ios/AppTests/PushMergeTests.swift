import XCTest
import DispatchKit
@testable import DispatchApp

/// The merge of notifications with the app base: the facts of the Mac come in their own task (after whoami),
/// a connect runs again at each route change, and a Keychain read can throw.
@MainActor
final class PushMergeTests: XCTestCase {
    private let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("push-merge-\(UUID().uuidString).sqlite")

    private func push(system: FakePushSystem, api: AppFakePushAPI) -> PushModel {
        PushModel(store: MemoryKeyValueStore(), system: system, api: api, buildHasPush: true, environment: .sandbox, registersForRemote: true,
                  sleep: { _ in try? await Task.sleep(for: .seconds(3600)) })
    }

    /// The facts can come after the connect: the token goes when they say `apns-v1`.
    func testFactsThatComeAfterTheConnectStillRegisterTheToken() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = push(system: system, api: api)
        await m.connected(facts: nil)
        await m.tokenArrived(Data([0xAB]))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 0)      // the capability is not known yet
        await m.factsArrived(facts(apns: true))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.map(\.token), ["ab"])
        XCTAssertEqual(m.rowText, "On")
    }

    /// Facts with no `apns-v1` after the connect: the row says why.
    func testLateFactsWithNoAPNSShowTheUpdateText() async {
        let m = push(system: FakePushSystem(), api: AppFakePushAPI())
        await m.connected(facts: nil)
        await m.factsArrived(facts(apns: false))
        XCTAssertEqual(m.rowText, updateText)
    }

    /// A second connect (a route change) asks nothing again, sends no second token and opens no tap again.
    func testASecondConnectDoesNoHarm() async {
        let system = FakePushSystem(), api = AppFakePushAPI()
        system.status = .authorized
        let m = push(system: system, api: api)
        await m.connected(facts: facts(apns: true))
        await m.tokenArrived(Data([0xAB]))
        await m.connected(facts: facts(apns: true))
        await m.factsArrived(facts(apns: true))
        XCTAssertEqual(api.all.filter { $0.what == "register" }.count, 1)
        XCTAssertEqual(system.asked, 0)
        XCTAssertFalse(m.showPermission)
    }

    /// A locked Keychain is "cannot read now", not "not paired": a tap waits for the app.
    func testALockedKeychainIsNotNotPaired() throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = cacheURL
        env.credentials = AppLockedCredentialStore("v2.dev-scene.sig")
        let m = AppModel(environment: env)
        XCTAssertTrue(m.pushPaired)
    }

    /// The app model tells notifications the facts when they come after the connect.
    func testTheAppModelGivesTheLateFactsToNotifications() async throws {
        let gate = GateTransport(scene: "chat")
        gate.answer("/api/host-context", #"{"capabilities":["inbox-v1"]}"#)
        gate.hold("/api/host-context")
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        env.cacheURL = cacheURL
        env.transport = gate
        let m = AppModel(environment: env)
        await m.start()
        XCTAssertNil(m.facts)
        gate.release()
        await waitFor { m.facts != nil }
        await waitFor { m.push.rowText == updateText }
        XCTAssertEqual(m.push.rowText, updateText)
    }
}
