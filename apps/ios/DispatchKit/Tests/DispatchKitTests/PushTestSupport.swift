import Foundation
import Synchronization
@testable import DispatchKit

/// A push API that records each call and answers from a script.
final class FakePushAPI: PushAPI {
    struct Presence: Equatable { var deviceId: String; var foreground: Bool; var chat: Bool }
    struct State {
        var registered: [(String, APSEnvironment)] = []
        var unregistered = 0
        var presence: [Presence] = []
        var registerAnswers: [Result<String, DaemonError>] = []
        var unregisterError: DaemonError?
    }
    let box = Mutex(State())
    init(register: [Result<String, DaemonError>] = [.success("dev-1")]) { box.withLock { $0.registerAnswers = register } }

    var registered: [(String, APSEnvironment)] { box.withLock { $0.registered } }
    var unregistered: Int { box.withLock { $0.unregistered } }
    var presence: [Presence] { box.withLock { $0.presence } }

    func registerDevice(token: String, environment: APSEnvironment) async throws -> String {
        let r = box.withLock { s in
            s.registered.append((token, environment))
            return s.registerAnswers.isEmpty ? .success("dev-1") : s.registerAnswers.removeFirst()
        }
        return try r.get()
    }
    func unregisterDevice() async throws {
        let e = box.withLock { s in s.unregistered += 1; return s.unregisterError }
        if let e { throw e }
    }
    func presence(deviceId: String, foreground: Bool, chat: Bool) async throws {
        box.withLock { $0.presence.append(Presence(deviceId: deviceId, foreground: foreground, chat: chat)) }
    }
}

/// A sleep that returns only when the test calls `tick()` (one waiting sleep for each tick).
final class Ticker: Sendable {
    private let waiting = Mutex<[CheckedContinuation<Void, Never>]>([])
    var sleep: @Sendable (Duration) async -> Void {
        { [self] _ in await withCheckedContinuation { c in waiting.withLock { $0.append(c) } } }
    }
    var sleepers: Int { waiting.withLock { $0.count } }
    func tick() { let w = waiting.withLock { w in defer { w = [] }; return w }; w.forEach { $0.resume() } }
}

/// Waits (up to 2 s) until the condition is true.
func eventually(_ condition: @Sendable () -> Bool) async -> Bool {
    for _ in 0..<200 {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}
