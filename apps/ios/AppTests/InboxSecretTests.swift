import XCTest
import UIKit
import UniformTypeIdentifiers
import DispatchKit
@testable import DispatchApp

/// A secret of the Inbox (screen 6) and Send a secret: where the value can be, and when it goes.
/// No value here looks like a real secret.
@MainActor
final class InboxSecretTests: XCTestCase {
    private let fake = "sk-test-EXAMPLE-not-a-key"

    // MARK: Stand-ins

    final class Auth: OwnerAuthenticator, @unchecked Sendable {
        var result: OwnerAuthResult
        var calls = 0
        init(_ r: OwnerAuthResult) { result = r }
        func authenticate(reason: String) async -> OwnerAuthResult { calls += 1; return result }
    }

    final class API: InboxAPI, SecretsAPI, @unchecked Sendable {
        var secretAnswer: Result<String, Error> = .success("sk-test-EXAMPLE-not-a-key")
        var secretCalls: [String] = []
        var sent: [SecretRequest] = []
        var sendAnswer: Result<SecretRecord, Error> = .success(SecretRecord(id: "7KQ2MX", name: "Stripe key", expiresAt: "2026-12-10T14:41:00.000Z", state: "waiting"))
        func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage { InboxPage(drops: [], hasMore: false, unread: 0) }
        func unread() async throws -> InboxUnread { InboxUnread(total: 0) }
        func drop(_ id: String) async throws -> InboxDrop { throw DaemonError.http(status: 404, error: "drop not found") }
        func markRead(_ id: String) async throws -> InboxDrop { throw DaemonError.http(status: 404, error: "drop not found") }
        func markAllRead() async throws {}
        func delete(_ id: String) async throws {}
        func secret(_ id: String) async throws -> String { secretCalls.append(id); return try secretAnswer.get() }
        func sendSecret(_ request: SecretRequest) async throws -> SecretRecord { sent.append(request); return try sendAnswer.get() }
    }

    final class Paste: SecretPasteboard {
        var items: [(String, Date)] = []
        func put(_ value: String, expiresAt: Date) { items.append((value, expiresAt)) }
    }

    /// A sleep that waits until the test lets it go.
    final class Clock: @unchecked Sendable {
        private var waiting: [CheckedContinuation<Void, Never>] = []
        var asked: [Duration] = []
        func sleep(_ d: Duration) async {
            asked.append(d)
            await withCheckedContinuation { waiting.append($0) }
        }
        func fire() { let w = waiting; waiting = []; w.forEach { $0.resume() } }
    }

    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func reveal(_ auth: Auth, _ api: API = API(), paste: Paste = Paste(), clock: Clock = Clock(), expired: Bool = false) -> SecretReveal {
        SecretReveal(dropId: "d-apns", expired: expired, api: api, auth: auth, pasteboard: paste,
                     sleep: { await clock.sleep($0) }, now: { [now] in now })
    }

    // MARK: Show

    func testShowAsksTheOwnerThenFetchesTheValue() async {
        let auth = Auth(.success), api = API()
        let r = reveal(auth, api)
        XCTAssertNil(r.value)
        XCTAssertTrue(api.secretCalls.isEmpty, "nothing is fetched before the owner asks")
        await r.show()
        XCTAssertEqual(auth.calls, 1)
        XCTAssertEqual(api.secretCalls, ["d-apns"])
        XCTAssertEqual(r.value, fake)
        XCTAssertEqual(r.state, .shown)
    }

    /// Review D12: a notification tap replaces the open page (`InboxNavigation.open(itemId:)`); a shown value clears,
    /// also when the tap opens the same item (SwiftUI keeps that page and its state), another item, or the list.
    @MainActor func testANotificationTapThatReplacesThePageClearsTheValue() async {
        for next in ["d-apns", "d-other", ""] {
            let nav = InboxNavigation()
            nav.open(itemId: "d-apns")
            let r = reveal(Auth(.success))
            r.follow(nav)
            r.follow(nav)   // the page appears again: still one observer, and it still works
            await r.show()
            XCTAssertEqual(r.value, fake, next)
            nav.open(itemId: next)
            XCTAssertNil(r.value, "a tap that opens \(next.isEmpty ? "the list" : next)")
            XCTAssertEqual(r.state, .hidden, next)
            // It still follows: a second tap after a second Show clears again.
            await Task.yield()
            await r.show()
            nav.open(itemId: next)
            XCTAssertNil(r.value, "a second tap, \(next)")
        }
    }

    /// Review D12: a notification opens the Inbox for an item and for the list, so `push.inboxShown` (which follows
    /// `isOpen` in ChatSideButtons) is true for both.
    @MainActor func testANotificationOpensTheInboxForAnItemAndForTheList() {
        for id in ["d-install", ""] {
            let nav = InboxNavigation()
            nav.open(itemId: id)
            XCTAssertTrue(nav.isOpen, id)
            XCTAssertEqual(nav.path, id.isEmpty ? [] : [id])
            XCTAssertEqual(nav.opens, 1)
        }
    }

    func testAFailedAuthenticationShowsNothingAndFetchesNothing() async {
        let auth = Auth(.failure), api = API()
        let r = reveal(auth, api)
        await r.show()
        XCTAssertTrue(api.secretCalls.isEmpty)
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .hidden)
    }

    func testNoPasscodeOnThePhoneShowsNothing() async {
        let auth = Auth(.notAvailable), api = API()
        let r = reveal(auth, api)
        await r.show()
        XCTAssertTrue(api.secretCalls.isEmpty)
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .refused(SecretReveal.noPasscodeText))
    }

    func testA410SaysExpired() async {
        let api = API()
        api.secretAnswer = .failure(DaemonError.http(status: 410, error: "secret_expired"))
        let r = reveal(Auth(.success), api)
        await r.show()
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .expired)
        XCTAssertTrue(SecretReveal.expiredText.contains("expired"))
    }

    func testAnExpiredDropNeverAsks() async {
        let auth = Auth(.success), api = API()
        let r = reveal(auth, api, expired: true)
        XCTAssertEqual(r.state, .expired)
        await r.show()
        XCTAssertEqual(auth.calls, 0)
        XCTAssertTrue(api.secretCalls.isEmpty)
    }

    // MARK: Clear

    func testTheValueGoesAfter30Seconds() async throws {
        let clock = Clock()
        let r = reveal(Auth(.success), clock: clock)
        await r.show()
        XCTAssertEqual(r.value, fake)
        for _ in 0..<50 where clock.asked.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(clock.asked, [.seconds(30)])
        clock.fire()
        for _ in 0..<50 where r.value != nil { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertNil(r.value)
        XCTAssertEqual(r.state, .hidden)
    }

    func testHideClearAndTheBackgroundRemoveTheValue() async {
        let r = reveal(Auth(.success))
        await r.show(); r.hide()
        XCTAssertNil(r.value)
        await r.show(); r.clear()
        XCTAssertNil(r.value)
        await r.show()
        r.scenePhaseChanged(.inactive)
        XCTAssertTrue(r.covered, "the page is covered when the app resigns active (the app switcher)")
        XCTAssertEqual(r.value, fake, "inactive only covers")
        r.scenePhaseChanged(.background)
        XCTAssertNil(r.value)
        r.scenePhaseChanged(.active)
        XCTAssertFalse(r.covered)
        XCTAssertEqual(r.state, .hidden)
    }

    /// Review G9g: the label says what it is; the value is the accessibility value only while it is shown.
    func testTheValueIsTheAccessibilityValueOnlyWhileShown() async {
        let r = reveal(Auth(.success))
        XCTAssertNil(r.accessibilityValue)
        await r.show()
        XCTAssertEqual(r.accessibilityText, "Secret, shown")
        XCTAssertEqual(r.accessibilityValue, fake)
        r.captureChanged(true)
        XCTAssertNil(r.accessibilityValue, "no value while the screen is recorded")
        r.captureChanged(false)
        r.hide()
        XCTAssertNil(r.accessibilityValue)
    }

    func testTheHiddenLabelNeverHasTheValue() async {
        let r = reveal(Auth(.success))
        XCTAssertEqual(r.accessibilityText, "Secret, hidden")
        await r.show()
        r.hide()
        XCTAssertFalse(r.accessibilityText.contains(fake))
    }

    // MARK: Copy

    func testCopyAsksFirstAndPutsALocalItemThatEnds() async {
        let auth = Auth(.success), api = API(), paste = Paste()
        let r = reveal(auth, api, paste: paste)
        let copied = await r.copy()
        XCTAssertTrue(copied)
        XCTAssertEqual(auth.calls, 1)
        XCTAssertEqual(paste.items.count, 1)
        XCTAssertEqual(paste.items[0].0, fake)
        XCTAssertEqual(paste.items[0].1, now.addingTimeInterval(60))
        XCTAssertNil(r.value, "a copy does not show the value, so it does not keep it")
    }

    func testCopyAfterAFailedAuthenticationPutsNothing() async {
        let paste = Paste(), api = API()
        let r = reveal(Auth(.failure), api, paste: paste)
        let copied = await r.copy()
        XCTAssertFalse(copied)
        XCTAssertTrue(paste.items.isEmpty)
        XCTAssertTrue(api.secretCalls.isEmpty)
    }

    func testCopyWhileShownAsksNoMore() async {
        let auth = Auth(.success), api = API(), paste = Paste()
        let r = reveal(auth, api, paste: paste)
        await r.show()
        _ = await r.copy()
        XCTAssertEqual(auth.calls, 1)
        XCTAssertEqual(api.secretCalls.count, 1)
        XCTAssertEqual(paste.items.count, 1)
    }

    func testThePasteboardOptionsAreLocalOnlyAndEnd() {
        let end = now.addingTimeInterval(60)
        let o = SecretPaste.options(expiresAt: end)
        XCTAssertEqual(o[.localOnly] as? Bool, true)
        XCTAssertEqual(o[.expirationDate] as? Date, end)
        // The real pasteboard takes the item with these options (a named one: the test leaves the general one alone).
        let board = UIPasteboard.withUniqueName()
        SystemSecretPasteboard(board: board).put(fake, expiresAt: Date().addingTimeInterval(60))
        XCTAssertEqual(board.string, fake)
        SystemSecretPasteboard(board: board).put(fake, expiresAt: Date().addingTimeInterval(-1))
        XCTAssertNil(board.string, "an item past its date is gone")
        UIPasteboard.remove(withName: board.name)
    }

    // MARK: Send a secret

    func testSendClearsTheValueAndShowsTheID() async {
        let api = API()
        let m = SendSecretModel(api: api, projects: { ProjectsPage(projects: [ProjectStatus(id: "p1", name: "Dispatch")], threads: [], truncated: false) })
        m.name = "Stripe key"; m.value = fake; m.projectId = "p1"
        XCTAssertTrue(m.ready)
        await m.send()
        XCTAssertEqual(api.sent.count, 1)
        XCTAssertEqual(api.sent[0].value, fake)
        XCTAssertEqual(api.sent[0].sessionId, "p1")
        XCTAssertEqual(m.value, "", "the value leaves the phone's memory at once")
        XCTAssertEqual(m.made?.id, "7KQ2MX")
        m.close()
        XCTAssertEqual(m.value, ""); XCTAssertEqual(m.name, ""); XCTAssertNil(m.made)
    }

    func testAFailedSendKeepsTheFormAndSaysWhy() async {
        let api = API()
        api.sendAnswer = .failure(DaemonError.http(status: 404, error: "project not found"))
        let m = SendSecretModel(api: api, projects: { ProjectsPage(projects: [], threads: [], truncated: false) })
        m.name = "k"; m.value = fake; m.projectId = "p1"
        await m.send()
        XCTAssertNil(m.made)
        XCTAssertEqual(m.error, "project not found")
        m.close()
        XCTAssertEqual(m.value, "")
    }

    func testSendNeedsAProject() async {
        let api = API()
        let m = SendSecretModel(api: api, projects: { ProjectsPage(projects: [], threads: [], truncated: false) })
        m.name = "k"; m.value = fake
        XCTAssertFalse(m.ready)
        await m.send()
        XCTAssertTrue(api.sent.isEmpty)
        XCTAssertEqual(m.error, SecretRequestError.targetMissing.text)
    }

    func testTheValueFieldLearnsNothing() {
        let f = SecretValueField.makeTextField()
        XCTAssertTrue(f.isSecureTextEntry)
        XCTAssertEqual(f.autocorrectionType, .no)
        XCTAssertEqual(f.spellCheckingType, .no)
        XCTAssertEqual(f.autocapitalizationType, .none)
        XCTAssertEqual(f.smartQuotesType, .no)
        XCTAssertEqual(f.smartDashesType, .no)
        XCTAssertEqual(f.inlinePredictionType, .no)
        XCTAssertNotEqual(f.textContentType, .password)
        XCTAssertNotEqual(f.textContentType, .newPassword)
    }
}
