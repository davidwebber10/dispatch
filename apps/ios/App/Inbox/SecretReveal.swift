import SwiftUI
import UIKit
import LocalAuthentication
import UniformTypeIdentifiers
import DispatchKit

// A secret of the Inbox (screen 6). Where its value can be, and when it goes:
// - It is fetched (`GET /api/inbox/drops/<id>/secret`, owner-strict on the Mac; the cookie makes the request the
//   owner's) only after the owner passed Face ID, Touch ID or the passcode, and only for Show or Copy.
// - It is in memory only in `SecretReveal.value`, while it is shown: Hide, 30 s, the page closing and the app going to
//   the background clear it. A Copy does not keep it.
// - When the app resigns active (the app switcher takes its picture then) the page is covered.
// - The pasteboard item is local to this iPhone (no Universal Clipboard) and ends after 60 s.
// - It is never in the cache, a log, a fixture, a list preview, a hidden state's accessibility label, or a restored
//   state (no `@SceneStorage`, no `NSUserActivity`). The transport has no URL cache, and the Mac answers `no-store`.

enum OwnerAuthResult: Equatable, Sendable { case success, failure, notAvailable }

/// Face ID, Touch ID or the passcode. A protocol, so a test drives each answer and a scene skips it.
protocol OwnerAuthenticator: Sendable {
    func authenticate(reason: String) async -> OwnerAuthResult
}

/// `LAContext` with `.deviceOwnerAuthentication`: biometry, with the passcode as its fallback. "Not available" is a
/// phone with no passcode.
struct DeviceOwnerAuthenticator: OwnerAuthenticator {
    func authenticate(reason: String) async -> OwnerAuthResult {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return .notAvailable }
        do { return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) ? .success : .failure }
        catch { return .failure }
    }
}

#if DEBUG
/// A scene: the simulator has no enrolled face, so the scene skips the check (DEBUG builds only).
struct SceneAuthenticator: OwnerAuthenticator {
    func authenticate(reason: String) async -> OwnerAuthResult { .success }
}
#endif

/// Where Copy of a secret puts the value.
@MainActor protocol SecretPasteboard {
    func put(_ value: String, expiresAt: Date)
}

enum SecretPaste {
    /// Local to this iPhone, and gone at `expiresAt`.
    static func options(expiresAt: Date) -> [UIPasteboard.OptionsKey: Any] { [.localOnly: true, .expirationDate: expiresAt] }
}

struct SystemSecretPasteboard: SecretPasteboard {
    var board: UIPasteboard = .general
    func put(_ value: String, expiresAt: Date) {
        board.setItems([[UTType.utf8PlainText.identifier: value]], options: SecretPaste.options(expiresAt: expiresAt))
    }
}

@MainActor @Observable final class SecretReveal {
    enum State: Equatable { case hidden, working, shown, expired, refused(String), failed(String) }

    static let reason = "Show a secret from the Inbox."
    static let noPasscodeText = "Set a passcode on this iPhone to see a secret."
    /// previews/web.js, SecretBlock.
    static let expiredText = "This secret expired (24 hours after it was sent). Ask the thread again if you still need it."

    private(set) var state: State
    /// The value, only while it is shown.
    private(set) var value: String?
    /// True while the app is not active: the page is covered, so no picture of the app switcher holds the value.
    private(set) var covered = false

    @ObservationIgnored private let dropId: String
    @ObservationIgnored private let api: InboxAPI
    @ObservationIgnored private let auth: OwnerAuthenticator
    @ObservationIgnored private let pasteboard: SecretPasteboard
    @ObservationIgnored private let sleep: @Sendable (Duration) async -> Void
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private weak var followed: InboxNavigation?

    init(dropId: String, expired: Bool, api: InboxAPI, auth: OwnerAuthenticator, pasteboard: SecretPasteboard,
         sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }, now: @escaping () -> Date = Date.init) {
        self.dropId = dropId; self.api = api; self.auth = auth; self.pasteboard = pasteboard; self.sleep = sleep; self.now = now
        state = expired ? .expired : .hidden
    }

    /// What VoiceOver reads for the value's card. Never the value while it is hidden.
    var accessibilityText: String {
        switch state {
        case .shown: "Secret, shown"
        case .expired: Self.expiredText
        default: "Secret, hidden"
        }
    }

    /// Show: ask the owner, then fetch. A failed check shows nothing and fetches nothing.
    func show() async {
        guard state != .expired, value == nil else { return }
        guard let v = await fetch() else { return }
        value = v
        state = .shown
        timer?.cancel()
        let sleep = sleep
        timer = Task { [weak self] in
            await sleep(.seconds(Theme.Metric.itemSecretSeconds))
            guard !Task.isCancelled else { return }
            self?.clear()
        }
    }

    func hide() { clear() }

    /// A notification tap that replaces the open page (`InboxNavigation.open(itemId:)`) clears the value (review D12),
    /// also when it opens the same item: SwiftUI keeps that page, and its state, for the same id.
    /// A second call (the page appears again) adds no second observer.
    func follow(_ nav: InboxNavigation) {
        guard followed !== nav else { return }
        followed = nav
        track(nav)
    }

    private func track(_ nav: InboxNavigation) {
        withObservationTracking { _ = nav.opens } onChange: { [weak self, weak nav] in
            // `opens` changes only in `open(itemId:)`, on the main actor.
            MainActor.assumeIsolated { self?.clear() }
            Task { @MainActor in
                guard let self, let nav, self.followed === nav else { return }
                self.track(nav)
            }
        }
    }

    /// Copy: the shown value, or (after the check) a fetched one that is not kept. True when the pasteboard has it.
    func copy() async -> Bool {
        if let v = value {
            pasteboard.put(v, expiresAt: now().addingTimeInterval(Theme.Metric.itemSecretPasteSeconds))
            return true
        }
        guard state != .expired, let v = await fetch() else { return false }
        pasteboard.put(v, expiresAt: now().addingTimeInterval(Theme.Metric.itemSecretPasteSeconds))
        if state == .working { state = .hidden }
        return true
    }

    /// The value leaves memory (Hide, 30 s, the page closing, the background).
    func clear() {
        timer?.cancel(); timer = nil
        value = nil
        if state == .shown || state == .working { state = .hidden }
    }

    /// Inactive covers the page; the background also clears the value.
    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active: covered = false
        case .inactive: covered = true
        case .background: covered = true; clear()
        @unknown default: covered = true; clear()
        }
    }

    private func fetch() async -> String? {
        let before = state
        state = .working
        switch await auth.authenticate(reason: Self.reason) {
        case .success: break
        case .notAvailable: state = .refused(Self.noPasscodeText); return nil
        default: state = before == .working ? .hidden : before; return nil
        }
        do { return try await api.secret(dropId) }
        catch DaemonError.http(status: 410, _, _) { state = .expired }
        catch DaemonError.http(status: 404, _, _) { state = .failed(InboxDetailModel.goneText) }
        catch DaemonError.unreachable { state = .failed("No answer from the Mac. Try again.") }
        catch { state = .failed("The secret could not load. Try again.") }
        return nil
    }
}
