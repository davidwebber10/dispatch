import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// The life of a revealed secret when the link is slow (review G1, G2): a value that arrives after the clear is never
/// kept, never shown and never put on the pasteboard; a second tap while the check runs asks one time.
/// No value here is a real secret.
@MainActor
final class InboxSecretLifeTests: XCTestCase {
    private let fake = "sk-test-EXAMPLE-not-a-key"

    /// A gate that a test opens: `wait()` returns after `open()`.
    final class Gate: Sendable {
        private struct S { var open = false; var waiting: [CheckedContinuation<Void, Never>] = []; var arrivals = 0 }
        private let s = Mutex(S())
        func wait() async {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                let now = s.withLock { s -> Bool in
                    s.arrivals += 1
                    if s.open { return true }
                    s.waiting.append(c); return false
                }
                if now { c.resume() }
            }
        }
        func open() {
            let w = s.withLock { s -> [CheckedContinuation<Void, Never>] in s.open = true; defer { s.waiting = [] }; return s.waiting }
            w.forEach { $0.resume() }
        }
        var count: Int { s.withLock { $0.arrivals } }
    }

    final class Auth: OwnerAuthenticator {
        let gate: Gate?
        private let n = Mutex(0)
        init(gate: Gate? = nil) { self.gate = gate }
        var calls: Int { n.withLock { $0 } }
        func authenticate(reason: String) async -> OwnerAuthResult {
            n.withLock { $0 += 1 }
            await gate?.wait()
            return .success
        }
    }

    /// The Mac answers the secret only when the test opens the gate (a slow link).
    final class SlowAPI: InboxAPI {
        let gate = Gate()
        func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage { InboxPage(drops: [], hasMore: false, unread: 0) }
        func unread() async throws -> InboxUnread { InboxUnread(total: 0) }
        func drop(_ id: String) async throws -> InboxDrop { throw DaemonError.http(status: 404, error: "drop not found") }
        func markRead(_ id: String) async throws -> InboxDrop { throw DaemonError.http(status: 404, error: "drop not found") }
        func markAllRead() async throws {}
        func delete(_ id: String) async throws {}
        func secret(_ id: String) async throws -> String { await gate.wait(); return "sk-test-EXAMPLE-not-a-key" }
    }

    final class Paste: SecretPasteboard {
        var items: [String] = []
        func put(_ value: String, expiresAt: Date) { items.append(value) }
    }

    private func until(_ what: () -> Bool) async {
        for _ in 0..<400 where !what() { try? await Task.sleep(for: .milliseconds(5)) }
    }

    private func make(_ api: SlowAPI, auth: Auth = Auth(), paste: Paste = Paste()) -> SecretReveal {
        SecretReveal(dropId: "d1", expired: false, api: api, auth: auth, pasteboard: paste,
                     sleep: { _ in await Gate().wait() }, now: { Date(timeIntervalSince1970: 1_800_000_000) })
    }

    // MARK: G1

    /// Face ID passed, the answer is slow, the owner goes to the Home screen; the answer then arrives.
    func testAValueThatArrivesAfterTheBackgroundIsNotKept() async {
        let api = SlowAPI()
        let r = make(api)
        let show = Task { await r.show() }
        await until { api.gate.count == 1 }
        r.scenePhaseChanged(.inactive)
        r.scenePhaseChanged(.background)
        XCTAssertNil(r.value)
        api.gate.open()
        await show.value
        XCTAssertNil(r.value, "the value is in memory while the app is in the background")
        XCTAssertEqual(r.state, .hidden, "the page would show the secret at the return, with no new check")
    }

    /// The same when the page closes (Back, a 404, a notification that opens another item) while the request runs.
    func testAValueThatArrivesAfterThePageClosedIsNotKept() async {
        let api = SlowAPI()
        let r = make(api)
        let show = Task { await r.show() }
        await until { api.gate.count == 1 }
        r.clear()
        api.gate.open()
        await show.value
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .hidden)
    }

    /// A clear while the Face ID sheet is up: the check passes after it, and nothing is fetched.
    func testAClearDuringTheCheckFetchesNothing() async {
        let api = SlowAPI(), gate = Gate(), auth = Auth(gate: gate)
        let r = make(api, auth: auth)
        let show = Task { await r.show() }
        await until { auth.calls == 1 }
        r.clear()
        gate.open(); api.gate.open()
        await show.value
        XCTAssertEqual(api.gate.count, 0, "the Mac was asked for the value after the clear")
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .hidden)
    }

    /// Copy while the app goes to the background: nothing goes to the pasteboard after the clear.
    func testACopyThatEndsAfterTheBackgroundPutsNothingOnThePasteboard() async {
        let api = SlowAPI(), paste = Paste()
        let r = make(api, paste: paste)
        let copy = Task { await r.copy() }
        await until { api.gate.count == 1 }
        r.scenePhaseChanged(.background)
        api.gate.open()
        let ok = await copy.value
        XCTAssertTrue(paste.items.isEmpty, "the value went to the pasteboard after the app left the foreground")
        XCTAssertFalse(ok)
    }

    /// The Face ID sheet makes the scene inactive: that alone does not drop the value (else Show never works).
    func testTheInactiveOfTheFaceIDSheetKeepsTheRequest() async {
        let api = SlowAPI()
        let r = make(api)
        let show = Task { await r.show() }
        await until { api.gate.count == 1 }
        r.scenePhaseChanged(.inactive)
        r.scenePhaseChanged(.active)
        api.gate.open()
        await show.value
        XCTAssertEqual(r.value, fake)
        XCTAssertEqual(r.state, .shown)
    }

    // MARK: G2

    /// Show, then Copy before the check ends (the Copy pill is not disabled while the state is `working`): one check
    /// and one request, not two.
    func testASecondTapWhileTheCheckRunsAsksOnce() async {
        let api = SlowAPI(), gate = Gate(), auth = Auth(gate: gate)
        let r = make(api, auth: auth)
        let show = Task { await r.show() }
        await until { auth.calls == 1 }
        let copy = Task { await r.copy() }
        let again = Task { await r.show() }
        await until { auth.calls == 2 }
        XCTAssertEqual(auth.calls, 1, "a second Face ID check started while the first was up")
        gate.open(); api.gate.open()
        _ = await (show.value, copy.value, again.value)
        XCTAssertEqual(api.gate.count, 1, "the Mac was asked for the value \(api.gate.count) times")
        XCTAssertEqual(r.state, .shown)
    }

    /// A notification opens another item in place of this page (`InboxNavigation.open(itemId:)` replaces the path):
    /// the page that goes away clears its shown value.
    func testAPageThatLeavesThePathClearsItsValue() async {
        let api = SlowAPI()
        api.gate.open()
        let r = make(api)
        let nav = InboxNavigation()
        nav.open(itemId: "d1")
        r.pathChanged(nav.path)
        await r.show()
        XCTAssertEqual(r.value, fake)
        nav.open(itemId: "d2")
        r.pathChanged(nav.path)
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .hidden)
    }
}
