import UIKit
import UserNotifications
import Synchronization
import DispatchKit

/// A local notification of the app (no `dispatch` object: a tap on it opens the Chat tail).
struct LocalNote: Equatable, Sendable {
    var title: String
    var body: String
}

@MainActor protocol LocalNotifier: AnyObject {
    func show(_ note: LocalNote) async
}

/// The parts of `UNUserNotificationCenter` and `UIApplication` that notifications use. Tests use a stand-in.
@MainActor protocol PushSystem: LocalNotifier {
    func authorization() async -> UNAuthorizationStatus
    /// Asks for alert, sound and badge. True when the owner allows it.
    func requestAuthorization() async -> Bool
    func registerForRemote()
    /// The phone stops showing the pushes of its token (`unregisterForRemoteNotifications`).
    func unregisterForRemote()
    func setBadge(_ n: Int) async
    /// Removes the delivered notifications of one `thread-id` group (`chat`, `thread:<id>`, `inbox`) that are this
    /// server's (`PushOrigin`, multi-server review A2).
    func removeDelivered(group: String, origin: PushOrigin) async
    /// Removes the delivered notifications whose `dispatch.from` is a tag that no server of the app makes (A2).
    func removeDelivered(notFrom tags: [String]) async
}

extension PushSystem {
    func removeDelivered(notFrom tags: [String]) async {}
}

/// The system of the real app.
@MainActor final class LivePushSystem: PushSystem {
    private var center: UNUserNotificationCenter { .current() }
    func authorization() async -> UNAuthorizationStatus { await center.notificationSettings().authorizationStatus }
    func requestAuthorization() async -> Bool { (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false }
    func registerForRemote() { UIApplication.shared.registerForRemoteNotifications() }
    func unregisterForRemote() { UIApplication.shared.unregisterForRemoteNotifications() }
    func setBadge(_ n: Int) async { try? await center.setBadgeCount(max(0, n)) }
    #if DEBUG
    /// A unit test reads the notes here instead of the notification center.
    static var shownForTests: ((LocalNote) -> Void)?
    #endif

    func show(_ note: LocalNote) async {
        #if DEBUG
        if let sink = Self.shownForTests { sink(note); return }
        #endif
        let content = UNMutableNotificationContent()
        content.title = note.title
        content.body = note.body
        content.sound = .default
        try? await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }
    func removeDelivered(group: String, origin: PushOrigin) async {
        let ids = await center.deliveredNotifications().filter { n in
            let c = n.request.content
            return origin.owns(threadId: c.threadIdentifier, group: group, from: PushPayload(userInfo: c.userInfo).from)
        }.map(\.request.identifier)
        if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }
    func removeDelivered(notFrom tags: [String]) async {
        let ids = await center.deliveredNotifications().filter { n in
            PushOrigin.isStray(from: PushPayload(userInfo: n.request.content.userInfo).from, knownTags: tags)
        }.map(\.request.identifier)
        if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }
}

/// The notification category of a Chat reply: one text input, "Reply". The owner must unlock the iPhone to send
/// (a person who holds a locked iPhone cannot give Chat an order); the send then runs in the background.
enum PushCategories {
    static let chatReply = "CHAT_REPLY"
    static let replyAction = "REPLY"

    static var all: Set<UNNotificationCategory> {
        let reply = UNTextInputNotificationAction(identifier: replyAction, title: "Reply", options: [.authenticationRequired],
                                                  textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        return [UNNotificationCategory(identifier: chatReply, actions: [reply], intentIdentifiers: [], options: [])]
    }
}

/// The push values of one server (`push.off`, `push.pendingOff`, `push.deviceId`) in that server's defaults; `push.asked`
/// (whether the app showed the permission sheet) in the app's defaults. `UserDefaults` is thread-safe (Apple's
/// documentation), but not marked Sendable: hence `@unchecked`.
final class ServerPushStore: KeyValueStore, @unchecked Sendable {
    let server: UserDefaults
    let app: UserDefaults
    /// The model of this server stopped: a late write (the registrar's answer) does not make the suite again (review A6).
    private let closed = Mutex(false)

    init(server: UserDefaults, app: UserDefaults) {
        self.server = server
        self.app = app
    }

    private func defaults(_ key: String) -> UserDefaults { key == PushModel.askedKey ? app : server }
    func string(_ key: String) -> String? { defaults(key).string(forKey: key) }
    func set(_ key: String, _ value: String?) {
        guard !closed.withLock({ $0 }) else { return }
        if let value { defaults(key).set(value, forKey: key) } else { defaults(key).removeObject(forKey: key) }
    }
    func close() { closed.withLock { $0 = true } }
}

/// The push routes on the client of the moment. With no client each call fails as if there were no network.
final class PushClientBox: PushAPI {
    private let current = Mutex<DaemonClient?>(nil)
    func set(_ client: DaemonClient?) { current.withLock { $0 = client } }
    private func client() throws -> DaemonClient {
        guard let c = current.withLock({ $0 }) else { throw DaemonError.unreachable(.notConnectedToInternet) }
        return c
    }
    func registerDevice(token: String, environment: APSEnvironment) async throws -> String { try await client().registerDevice(token: token, environment: environment) }
    func unregisterDevice() async throws { try await client().unregisterDevice() }
    func presence(deviceId: String, foreground: Bool, chat: Bool) async throws { try await client().presence(deviceId: deviceId, foreground: foreground, chat: chat) }
}

/// The background tasks of `UIApplication`. Tests use a stand-in.
@MainActor protocol BackgroundTasks: AnyObject, Sendable {
    func begin(_ name: String, expired: @escaping @MainActor @Sendable () -> Void) -> Int
    func end(_ id: Int)
}

@MainActor final class LiveBackgroundTasks: BackgroundTasks {
    func begin(_ name: String, expired: @escaping @MainActor @Sendable () -> Void) -> Int {
        UIApplication.shared.beginBackgroundTask(withName: name, expirationHandler: expired).rawValue
    }
    func end(_ id: Int) { UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: id)) }
}

/// Work that must finish when the app goes to the background (the Reply of a notification). It runs inside a
/// background task. When the system's time is up, `onExpire` ends the work (the Reply cancels its send, keeps its
/// text in the draft and says "Not sent"); the task ends after the work, one time. A work that does not end in 2 s
/// after the expiry has its task ended all the same (the system would end the app).
enum BackgroundWork {
    @MainActor static func run(_ tasks: BackgroundTasks, name: String, onExpire: @escaping @MainActor () -> Void = {},
                               _ work: @MainActor () async -> Void) async {
        @MainActor final class Once {
            var id: Int?
            var ended = false
        }
        let once = Once()
        let end: @MainActor @Sendable () -> Void = {
            guard !once.ended, let id = once.id else { return }
            once.ended = true
            tasks.end(id)
        }
        once.id = tasks.begin(name) {
            onExpire()
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2))
                end()
            }
        }
        await work()
        end()
    }
}
