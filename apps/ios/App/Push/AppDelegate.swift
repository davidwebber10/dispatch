import UIKit
import UserNotifications
import os
import DispatchKit

/// The app delegate: the notification center's delegate and category must be in place before launch ends, so a
/// tap or a Reply that started the app (a cold start) reaches it. It holds no state: `PushRelay` does.
final class AppDelegate: NSObject, UIApplicationDelegate {
    private let centerDelegate = NotificationCenterDelegate()
    private static let log = Logger(subsystem: "dispatch.ios", category: "push")

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = centerDelegate
        center.setNotificationCategories(PushCategories.all)
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushRelay.shared.token(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // The simulator, or a build with no aps-environment. The error has no token.
        Self.log.error("remote notification registration failed: \((error as NSError).code, privacy: .public)")
    }

    // MARK: Inbox (review G3)
    /// No keyboard of another company in this app: a secret is typed or shown in it (`SecretKeyboardRule`).
    func application(_ application: UIApplication, shouldAllowExtensionPointIdentifier extensionPointIdentifier: UIApplication.ExtensionPointIdentifier) -> Bool {
        SecretKeyboardRule.allows(extensionPointIdentifier)
    }
}

/// Brings the events of the system to the app's `PushModel`. An event that comes before the model exists (a
/// cold start) waits here, in memory only.
@MainActor final class PushRelay {
    static let shared = PushRelay()

    private(set) weak var model: PushModel?
    private var waitingTap: PushPayload?
    private var waitingToken: Data?
    private var waiters: [CheckedContinuation<Void, Never>] = []
    var tasks: BackgroundTasks = LiveBackgroundTasks()

    func attach(_ model: PushModel) {
        self.model = model
        let w = waiters
        waiters = []
        w.forEach { $0.resume() }
        if let t = waitingToken { waitingToken = nil; Task { await model.tokenArrived(t) } }
        if let p = waitingTap { waitingTap = nil; Task { await model.tapped(p) } }
    }

    func token(_ data: Data) {
        guard let model else { waitingToken = data; return }
        Task { await model.tokenArrived(data) }
    }

    func tapped(_ payload: PushPayload) async {
        guard let model else { waitingTap = payload; return }
        await model.tapped(payload)
    }

    /// A notification in the foreground: a banner, or not.
    func showsBanner(_ payload: PushPayload) -> Bool { model?.showsBanner(payload) ?? true }

    /// The Reply: inside a background task. A background launch waits (up to 5 s) for the app model.
    func reply(_ text: String) async {
        let tasks = tasks
        await BackgroundWork.run(tasks, name: "dispatch.reply.wait") {
            if model == nil { await waitForModel(seconds: 5) }
        }
        guard let model else { await LivePushSystem().show(ReplyHandler.notSent); return }
        await model.reply(text, tasks: tasks)
    }

    private func waitForModel(seconds: Int) async {
        let timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            self?.attachTimedOut()
        }
        await withCheckedContinuation { waiters.append($0) }
        timeout.cancel()
    }

    private func attachTimedOut() {
        let w = waiters
        waiters = []
        w.forEach { $0.resume() }
    }
}
