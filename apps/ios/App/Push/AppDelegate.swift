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

    /// Review 2, N6: the scene's own delegate reads the notification that launched the app before SwiftUI's first
    /// `.task` runs (`LaunchSceneDelegate`). SwiftUI still makes and draws the scene.
    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = LaunchSceneDelegate.self
        return configuration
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
    func reply(_ text: String, payload: PushPayload, note: PushNoteInfo?, tasks: BackgroundTasks) async
}

/// What the notification of a Reply said (its title, the server's own text) and when it came: the unsent-reply sheet
/// shows it so the owner knows what the Reply answered.
struct PushNoteInfo: Sendable, Equatable {
    var title: String?
    var date: Date?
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
    /// The request id and date of the tap that the scene's connection options gave (review 2, N6): the same tap
    /// through the notification center's delegate later is not taken a second time. Review 3, C1: used one time (a
    /// request id is the collapse id, and some kinds repeat it), and the date must match too.
    private var launchTap: (id: String, date: Date?)?
    private var launchTapTaken = false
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

    /// The tap that launched the app, from the scene's connection options (`LaunchSceneDelegate`, before the shelf's
    /// start). It waits as any tap of a cold start does.
    func launchedBy(_ payload: PushPayload, requestId: String, date: Date? = nil) {
        guard !launchTapTaken, !routerStarted || router == nil else { return }
        launchTapTaken = true
        launchTap = (requestId, date)
        waitingTap = payload
    }

    /// A tap from the notification center's delegate, with its request id and date.
    func tapped(_ payload: PushPayload, requestId: String?, date: Date? = nil) async {
        if let requestId, let launch = launchTap, launch.id == requestId, launch.date == date {
            launchTap = nil                                       // the scene gave it already; the next one routes
            return
        }
        await tapped(payload)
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
    func reply(_ text: String, payload: PushPayload = PushPayload(kind: .chat), note: PushNoteInfo? = nil) async {
        let tasks = tasks
        await BackgroundWork.run(tasks, name: "dispatch.reply.wait") {
            if model == nil { await waitForModel(seconds: 5) }
        }
        guard let model else { await LivePushSystem().show(ReplyHandler.notSent); return }
        if let router { await router.reply(text, payload: payload, note: note, tasks: tasks); return }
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

/// The delegate of the app's scene (review 2, N6). Only one job: the notification response that launched the app is
/// in `connectionOptions` at `willConnectTo`, which runs before SwiftUI's first `.task`. So the shelf's start finds the
/// tap without a wait of one run-loop turn, and the server that was active last gets no request first. SwiftUI keeps
/// the window and the views; this class makes none.
final class LaunchSceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let response = connectionOptions.notificationResponse else { return }
        let action = response.actionIdentifier, userInfo = response.notification.request.content.userInfo
        let id = response.notification.request.identifier, date = response.notification.date
        MainActor.assumeIsolated { Self.take(action: action, userInfo: userInfo, requestId: id, date: date, relay: .shared) }
    }

    /// The delegate's own rule (a test calls it: UIKit has no public way to make the connection options or a
    /// notification response): only a plain tap waits for the shelf; a Reply or another action does not (the
    /// notification center's delegate gets those).
    @MainActor static func take(action: String, userInfo: [AnyHashable: Any], requestId: String, date: Date?, relay: PushRelay) {
        guard action == UNNotificationDefaultActionIdentifier else { return }
        relay.launchedBy(PushPayload(userInfo: userInfo), requestId: requestId, date: date)
    }
}
