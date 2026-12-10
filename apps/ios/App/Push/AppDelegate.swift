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

/// Where the events of notifications go when the app has several servers (`ServerShelf`): it picks the server by the
/// payload's `dispatch.from` tag (`apns-from-v1`).
@MainActor protocol PushRouting: AnyObject {
    func tapped(_ payload: PushPayload) async
    func showsBanner(_ payload: PushPayload) -> Bool
    func reply(_ text: String, payload: PushPayload, tasks: BackgroundTasks) async
}

/// Brings the events of the system to the app's `PushModel` (the active server's), through the `router` when there is
/// one. An event that comes before the model exists (a cold start) waits here, in memory only.
@MainActor final class PushRelay {
    static let shared = PushRelay()

    private(set) weak var model: PushModel?
    /// The servers of the app (`ServerShelf`): a tap, a banner and a Reply go through it.
    weak var router: PushRouting?
    /// The APNs token of this launch (memory only): each server's push model gets it at its attach (a switch makes a
    /// new model, and the system gives the token one time).
    private var launchToken: Data?
    private var waitingTap: PushPayload?
    private var waiters: [CheckedContinuation<Void, Never>] = []
    var tasks: BackgroundTasks = LiveBackgroundTasks()

    func attach(_ model: PushModel) {
        self.model = model
        let w = waiters
        waiters = []
        w.forEach { $0.resume() }
        if let t = launchToken { Task { await model.tokenArrived(t) } }
        // With a router the tap of a cold start waits for `takeWaitingTap` (the shelf routes it before any start).
        if router == nil, let p = waitingTap { waitingTap = nil; Task { await model.tapped(p) } }
    }

    /// The router took the taps of the launch (`ServerShelf.start`): from now on a tap goes to it at once.
    private var routerStarted = false

    /// The tap that launched the app, once. From this call on, taps go to the router.
    func takeWaitingTap() -> PushPayload? {
        routerStarted = true
        defer { waitingTap = nil }
        return waitingTap
    }

    func token(_ data: Data) {
        launchToken = data
        guard let model else { return }
        Task { await model.tokenArrived(data) }
    }

    func tapped(_ payload: PushPayload) async {
        // Review 1, finding 5: the shelf attaches the active model in its init, so "no model" is not the cold start.
        // With a router, a tap waits until the shelf's start took it: the server of the tap is chosen before any model
        // starts (review A3).
        if router != nil, !routerStarted { waitingTap = payload; return }
        guard model != nil else { waitingTap = payload; return }
        if let router { await router.tapped(payload); return }
        await model?.tapped(payload)
    }

    /// A notification in the foreground: a banner, or not.
    func showsBanner(_ payload: PushPayload) -> Bool { router?.showsBanner(payload) ?? model?.showsBanner(payload) ?? true }

    /// The Reply: inside a background task. A background launch waits (up to 5 s) for the app model.
    func reply(_ text: String, payload: PushPayload = PushPayload(kind: .chat)) async {
        let tasks = tasks
        await BackgroundWork.run(tasks, name: "dispatch.reply.wait") {
            if model == nil { await waitForModel(seconds: 5) }
        }
        guard let model else { await LivePushSystem().show(ReplyHandler.notSent); return }
        if let router { await router.reply(text, payload: payload, tasks: tasks); return }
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
