import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// Review F10e: the logout needs a running node. A stopped node is started for it, with one limit of 10 s.
@Suite struct TailscaleSignOutTests {
    final class Steps: Sendable {
        let log = Mutex<[String]>([])
        let startHangs: Bool, logoutAnswer: Bool
        init(startHangs: Bool = false, logoutAnswer: Bool = true) { self.startHangs = startHangs; self.logoutAnswer = logoutAnswer }
        func start() async throws {
            log.withLock { $0.append("start") }
            if startHangs { try? await Task.sleep(for: .seconds(3600)) }
        }
        func logout() async -> Bool { log.withLock { $0.append("logout") }; return logoutAnswer }
    }

    @Test func aStoppedNodeIsStartedForTheLogout() async {
        let s = Steps()
        let ok = await tailscaleLogout(nodeRunning: false, startForLogout: { try await s.start() }, logout: { await s.logout() })
        #expect(ok)
        #expect(s.log.withLock { $0 } == ["start", "logout"])
    }

    @Test func aRunningNodeIsNotStartedAgain() async {
        let s = Steps()
        let ok = await tailscaleLogout(nodeRunning: true, startForLogout: { try await s.start() }, logout: { await s.logout() })
        #expect(ok)
        #expect(s.log.withLock { $0 } == ["logout"])
    }

    @Test func aLogoutThatTakesTooLongFails() async {
        let s = Steps(startHangs: true)
        let limits = Mutex<[Duration]>([])
        let ok = await tailscaleLogout(nodeRunning: false, startForLogout: { try await s.start() }, logout: { await s.logout() },
                                       sleep: { d in limits.withLock { $0.append(d) } })
        #expect(!ok)
        #expect(limits.withLock { $0 } == [.seconds(10)])
        #expect(s.log.withLock { $0 } == ["start"])
    }

    @Test func aLogoutThatTheServerRefusesFails() async {
        let s = Steps(logoutAnswer: false)
        #expect(await !tailscaleLogout(nodeRunning: true, startForLogout: { try await s.start() }, logout: { await s.logout() }))
    }

    @Test func aStartThatThrowsFails() async {
        struct E: Error {}
        #expect(await !tailscaleLogout(nodeRunning: false, startForLogout: { throw E() }, logout: { true }))
    }
}
