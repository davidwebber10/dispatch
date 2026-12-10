import XCTest
import SwiftUI
import UIKit
import Synchronization
import DispatchKit
@testable import DispatchApp

/// Send a secret and a shown secret when the app leaves the screen, when the screen is recorded, and with another
/// keyboard (review G3). No value here is a real secret.
@MainActor
final class SendSecretSafetyTests: XCTestCase {
    private let fake = "sk-test-EXAMPLE-not-a-key"

    final class API: SecretsAPI, InboxAPI {
        private let answer: Result<SecretRecord, DaemonError>
        init(_ a: Result<SecretRecord, DaemonError> = .success(SecretRecord(id: "7KQ2MX", name: "k", expiresAt: "2026-12-10T14:41:00.000Z", state: "waiting"))) { answer = a }
        func sendSecret(_ request: SecretRequest) async throws -> SecretRecord { try answer.get() }
        func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage { InboxPage(drops: [], hasMore: false, unread: 0) }
        func unread() async throws -> InboxUnread { InboxUnread(total: 0) }
        func drop(_ id: String) async throws -> InboxDrop { throw DaemonError.http(status: 404, error: "drop not found") }
        func markRead(_ id: String) async throws -> InboxDrop { throw DaemonError.http(status: 404, error: "drop not found") }
        func markAllRead() async throws {}
        func delete(_ id: String) async throws {}
        func secret(_ id: String) async throws -> String { "sk-test-EXAMPLE-not-a-key" }
    }

    /// A sleep that waits until the test lets it go, and says what it was asked.
    final class Clock: Sendable {
        private struct S { var asked: [Duration] = []; var waiting: [CheckedContinuation<Void, Never>] = [] }
        private let s = Mutex(S())
        func sleep(_ d: Duration) async {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in s.withLock { $0.asked.append(d); $0.waiting.append(c) } }
        }
        var asked: [Duration] { s.withLock { $0.asked } }
        func fire() { let w = s.withLock { s in defer { s.waiting = [] }; return s.waiting }; w.forEach { $0.resume() } }
    }

    private func until(_ what: () -> Bool) async {
        for _ in 0..<200 where !what() { try? await Task.sleep(for: .milliseconds(5)) }
    }

    private func model(_ api: API = API(), clock: Clock = Clock()) -> SendSecretModel {
        let m = SendSecretModel(api: api, projects: { ProjectsPage(projects: [ProjectStatus(id: "p1", name: "Dispatch")], threads: [], truncated: false) },
                                sleep: { await clock.sleep($0) })
        m.name = "Stripe key"; m.value = fake; m.projectId = "p1"
        return m
    }

    // MARK: The background

    func testTheBackgroundHidesTheValueAtOnceAndClearsItAfter60Seconds() async {
        let clock = Clock()
        let m = model(clock: clock)
        m.toggleShown()
        XCTAssertTrue(m.revealed)
        m.scenePhaseChanged(.inactive)
        XCTAssertTrue(m.revealed, "inactive only covers (the cover is the view's)")
        m.scenePhaseChanged(.background)
        XCTAssertFalse(m.shown, "the eye goes off at once")
        XCTAssertEqual(m.value, fake, "60 s to copy a second part from a password manager")
        await until { !clock.asked.isEmpty }
        XCTAssertEqual(clock.asked, [.seconds(60)])
        clock.fire()
        await until { m.value.isEmpty }
        XCTAssertEqual(m.value, "")
    }

    func testABackBefore60SecondsKeepsTheValue() async {
        let clock = Clock()
        let m = model(clock: clock)
        m.scenePhaseChanged(.background)
        await until { !clock.asked.isEmpty }
        m.scenePhaseChanged(.active)
        clock.fire()
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(m.value, fake)
    }

    func testCancelAndCloseClearTheValueAtOnce() {
        let m = model()
        m.toggleShown()
        m.cancel()
        XCTAssertEqual(m.value, "")
        XCTAssertFalse(m.shown)
        let n = model()
        n.close()
        XCTAssertEqual(n.value, "")
    }

    func testAFailedSendKeepsTheValueForARetryUnderTheSameRules() async {
        let clock = Clock()
        let m = model(API(.failure(.unreachable(.timedOut))), clock: clock)
        await m.send()
        XCTAssertEqual(m.value, fake, "a retry needs the value")
        XCTAssertNotNil(m.error)
        m.scenePhaseChanged(.background)
        await until { !clock.asked.isEmpty }
        clock.fire()
        await until { m.value.isEmpty }
        XCTAssertEqual(m.value, "")
    }

    func testASentSecretLeavesTheField() async {
        let m = model()
        await m.send()
        XCTAssertEqual(m.value, "")
        XCTAssertEqual(m.made?.id, "7KQ2MX")
    }

    /// A paste with line breaks: the field holds what the web's `<input>` holds.
    func testAPasteWithALineBreakIsWhatTheWebSends() {
        let m = model()
        m.typed("sk-test-\nEXAMPLE\r\n-not-a-key")
        XCTAssertEqual(m.value, fake)
    }

    // MARK: The field

    func testTheFieldIsSecureAndOffersNoSMSCode() {
        let f = SecretValueField.makeTextField()
        XCTAssertTrue(f.isSecureTextEntry)
        XCTAssertNil(f.textContentType, "oneTimeCode offers SMS codes")
        XCTAssertEqual(f.keyboardType, .default, "the web's field takes any character")
    }

    func testTheShownFieldIsPlainAndLearnsNothing() {
        let f = SecretValueField.makeTextField()
        SecretValueField.apply(f, shown: true)
        XCTAssertFalse(f.isSecureTextEntry)
        XCTAssertEqual(f.autocorrectionType, .no)
        XCTAssertEqual(f.spellCheckingType, .no)
        XCTAssertEqual(f.autocapitalizationType, .none)
        XCTAssertEqual(f.smartQuotesType, .no)
        XCTAssertEqual(f.smartDashesType, .no)
        XCTAssertEqual(f.smartInsertDeleteType, .no)
        XCTAssertNil(f.textContentType)
        SecretValueField.apply(f, shown: false)
        XCTAssertTrue(f.isSecureTextEntry)
    }

    // MARK: Screen recording and mirroring

    func testTheEyeDoesNotShowTheValueWhileTheScreenIsRecorded() {
        let m = model()
        m.captureChanged(true)
        m.toggleShown()
        XCTAssertFalse(m.revealed)
        XCTAssertTrue(m.captureNotice)
        XCTAssertEqual(SecretCapture.text, "Hidden while the screen is recorded or mirrored.")
        m.captureChanged(false)
        XCTAssertFalse(m.captureNotice)
        m.toggleShown()
        XCTAssertTrue(m.revealed)
        m.captureChanged(true)
        XCTAssertFalse(m.revealed, "a recording that starts while the value shows hides it")
    }

    func testShowOfASecretDoesNothingWhileTheScreenIsRecorded() async {
        let r = SecretReveal(dropId: "d1", expired: false, api: API(), auth: SceneAuthenticator(), pasteboard: InboxSecretTests.Paste())
        r.captureChanged(true)
        await r.show()
        XCTAssertNil(r.value, "nothing is fetched while the screen is recorded")
        XCTAssertTrue(r.captureNotice)
        r.captureChanged(false)
        await r.show()
        XCTAssertEqual(r.value, fake)
        r.captureChanged(true)
        XCTAssertFalse(r.showsValue, "a recording that starts while the value shows covers it")
    }

    // MARK: Other keyboards

    func testTheAppRefusesOtherKeyboards() {
        let d = AppDelegate()
        XCTAssertFalse(d.application(UIApplication.shared, shouldAllowExtensionPointIdentifier: .keyboard))
    }
}
