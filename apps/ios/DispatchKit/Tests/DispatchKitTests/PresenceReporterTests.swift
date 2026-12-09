import Foundation
import Testing
@testable import DispatchKit

@Suite struct PresenceReporterTests {
    @Test func presenceBodies() async {
        let api = FakePushAPI(), ticker = Ticker()
        let r = PresenceReporter(api: api, deviceId: { "dev-1" }, sleep: ticker.sleep)
        await r.set(foreground: true, chatOnScreen: true)
        #expect(api.presence == [.init(deviceId: "dev-1", foreground: true, chat: true)])
        await r.set(foreground: true, chatOnScreen: false)
        #expect(api.presence.last == .init(deviceId: "dev-1", foreground: true, chat: false))
        #expect(api.presence.count == 2)
        // After the 60 s sleep the same body goes again (inside the daemon's 90 s life).
        #expect(await eventually { ticker.sleepers == 1 })
        ticker.tick()
        #expect(await eventually { api.presence.count == 3 })
        #expect(api.presence.last == .init(deviceId: "dev-1", foreground: true, chat: false))
        // The background: foreground false, then no more sends.
        await r.set(foreground: false, chatOnScreen: false)
        #expect(api.presence.last == .init(deviceId: "dev-1", foreground: false, chat: false))
        let count = api.presence.count
        ticker.tick()
        try? await Task.sleep(for: .milliseconds(100))
        #expect(api.presence.count == count)
        #expect(ticker.sleepers == 0)
    }

    @Test func theSameStateSendsOneTime() async {
        let api = FakePushAPI(), ticker = Ticker()
        let r = PresenceReporter(api: api, deviceId: { "dev-1" }, sleep: ticker.sleep)
        await r.set(foreground: true, chatOnScreen: true)
        await r.set(foreground: true, chatOnScreen: true)
        #expect(api.presence.count == 1)
        // One timer only, whatever the count of changes.
        await r.set(foreground: true, chatOnScreen: false)
        await r.set(foreground: true, chatOnScreen: true)
        try? await Task.sleep(for: .milliseconds(50))
        ticker.tick()
        #expect(await eventually { api.presence.count == 4 })
        try? await Task.sleep(for: .milliseconds(50))
        #expect(api.presence.count == 4)
    }

    @Test func noDeviceIdNoPresence() async {
        let api = FakePushAPI(), ticker = Ticker()
        let r = PresenceReporter(api: api, deviceId: { nil }, sleep: ticker.sleep)
        await r.set(foreground: true, chatOnScreen: true)
        await r.set(foreground: false, chatOnScreen: false)
        #expect(api.presence.isEmpty)
    }

    @Test func theBodyOnTheWire() throws {
        let with = try JSONSerialization.jsonObject(with: PresenceBody(deviceId: "dev-1", foreground: true, chat: true).json()) as! [String: Any]
        #expect(with["deviceId"] as? String == "dev-1")
        #expect(with["foreground"] as? Bool == true)
        #expect(with["view"] as? String == "chat")
        let without = try JSONSerialization.jsonObject(with: PresenceBody(deviceId: "dev-1", foreground: true, chat: false).json()) as! [String: Any]
        #expect(without.keys.sorted() == ["deviceId", "foreground"])
    }
}
