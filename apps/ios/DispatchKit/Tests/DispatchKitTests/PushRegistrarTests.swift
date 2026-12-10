import Foundation
import Testing
@testable import DispatchKit

@Suite struct PushRegistrarTests {
    @Test func theTokenIsLowerCaseHexAndGoesOneTimeForEachLaunch() async {
        let api = FakePushAPI(), store = MemoryKeyValueStore()
        let r = PushRegistrar(api: api, store: store)
        await r.register(token: Data([0xA1, 0xB2]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.map(\.0) == ["a1b2"])
        #expect(api.registered.map(\.1) == [.sandbox])
        #expect(await r.deviceId == "dev-1")
        #expect(store.string(PushRegistrar.deviceIdKey) == "dev-1")
        #expect(await r.state == .registered)
        // The same token again in this launch: no second call.
        await r.register(token: Data([0xA1, 0xB2]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.count == 1)
        // A new token: it goes.
        await r.register(token: Data([0xC3]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.map(\.0) == ["a1b2", "c3"])
    }

    @Test func noCapabilityNoCall() async {
        let api = FakePushAPI(), store = MemoryKeyValueStore()
        let r = PushRegistrar(api: api, store: store)
        await r.register(token: Data([0xA1]), environment: .production, hasCapability: false)
        #expect(api.registered.isEmpty)
        #expect(await r.state == .noCapability)
    }

    @Test func deviceRequiredDoesNotLoop() async {
        let api = FakePushAPI(register: [.failure(.http(status: 403, error: "device_required"))])
        let r = PushRegistrar(api: api, store: MemoryKeyValueStore())
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        #expect(await r.state == .deviceRequired)
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        await r.register(token: Data([0xB2]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.count == 1)
        #expect(await r.deviceId == nil)
    }

    @Test func aBadTokenIsNotSentAgain() async {
        let api = FakePushAPI(register: [.failure(.http(status: 400, error: "bad_token"))])
        let r = PushRegistrar(api: api, store: MemoryKeyValueStore())
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.count == 1)
        #expect(await r.state == .badToken)
    }

    @Test func noAnswerTriesAgainAtTheNextCall() async {
        let api = FakePushAPI(register: [.failure(.unreachable(.timedOut)), .success("dev-2")])
        let r = PushRegistrar(api: api, store: MemoryKeyValueStore())
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        #expect(await r.state == .failed)
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        #expect(await r.state == .registered)
        #expect(await r.deviceId == "dev-2")
    }

    @Test func aNewPairingSendsTheTokenAgain() async {
        let api = FakePushAPI(register: [.success("dev-1"), .success("dev-9")])
        let store = MemoryKeyValueStore()
        let r = PushRegistrar(api: api, store: store)
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        await r.reset()
        #expect(await r.deviceId == nil)
        #expect(store.string(PushRegistrar.deviceIdKey) == nil)
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.count == 2)
        #expect(await r.deviceId == "dev-9")
    }

    @Test func unregisterDeletesAndForgets() async {
        let api = FakePushAPI(), store = MemoryKeyValueStore()
        let r = PushRegistrar(api: api, store: store)
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        await r.unregister()
        #expect(api.unregistered == 1)
        #expect(await r.deviceId == nil)
        #expect(store.string(PushRegistrar.deviceIdKey) == nil)
        // After an unregister the same token goes again when the owner turns notifications on.
        await r.register(token: Data([0xA1]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.count == 2)
    }

    /// Review F6 (the reviewer's probe, with the right result): a removal that fails says so and keeps its trace,
    /// so that the app can tell the owner and send it again.
    @Test func anUnregisterThatFailsLeavesATrace() async {
        let api = FakePushAPI()
        api.box.withLock { $0.unregisterError = .unreachable(.timedOut) }
        let store = MemoryKeyValueStore()
        let r = PushRegistrar(api: api, store: store)
        await r.register(token: Data([1, 2]), environment: .sandbox, hasCapability: true)
        let removed = await r.unregister()
        #expect(!removed)
        #expect(api.unregistered == 1)
        #expect(await r.state == .registered)
        #expect(store.string(PushRegistrar.deviceIdKey) == "dev-1")
        api.box.withLock { $0.unregisterError = nil }
        let again = await r.unregister()
        #expect(again)
        #expect(await r.state == .off)
        #expect(store.all.isEmpty)
    }

    /// Review 2, N10: the daemon may have deleted the token before the answer was lost: the next register of the same
    /// token in this launch sends it again.
    @Test func aRemovalWithALostAnswerSendsTheTokenAgain() async {
        let api = FakePushAPI()
        let r = PushRegistrar(api: api, store: MemoryKeyValueStore())
        await r.register(token: Data([1, 2]), environment: .sandbox, hasCapability: true)
        api.box.withLock { $0.unregisterError = .unreachable(.timedOut) }
        #expect(await r.unregister() == false)
        await r.register(token: Data([1, 2]), environment: .sandbox, hasCapability: true)
        #expect(api.registered.count == 2)
    }

    @Test func theDeviceIdOfALaunchBeforeIsKept() async {
        let store = MemoryKeyValueStore()
        store.set(PushRegistrar.deviceIdKey, "dev-old")
        let r = PushRegistrar(api: FakePushAPI(), store: store)
        #expect(await r.deviceId == "dev-old")
    }

    @Test func theStoreHasNoToken() async {
        let store = MemoryKeyValueStore()
        let r = PushRegistrar(api: FakePushAPI(), store: store)
        await r.register(token: Data([0xA1, 0xB2]), environment: .sandbox, hasCapability: true)
        #expect(!store.all.values.contains { $0.contains("a1b2") })
    }
}
