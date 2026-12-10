import UserNotifications
import DispatchKit

/// The delegate of `UNUserNotificationCenter` (review F10i). The system calls it on the main thread; its methods are
/// `@MainActor` (the conformance checks that at run time), and each completion of the system is called one time:
/// the banner answer at once, the response after its work (a Reply's work ends inside the background task). It
/// keeps no state.
@MainActor final class NotificationCenterDelegate: NSObject {
    /// A notification while the app is in the foreground: no banner (and no sound) for the place on screen.
    static func presentation(for payload: PushPayload, relay: PushRelay = .shared) -> UNNotificationPresentationOptions {
        relay.showsBanner(payload) ? [.banner, .list, .sound, .badge] : [.badge]
    }

    /// A tap (the default action) or a Reply (the text input `REPLY`). The dismiss action does nothing. `done`
    /// runs one time, after the work.
    static func respond(action: String, text: String?, payload: PushPayload, note: PushNoteInfo? = nil, requestId: String? = nil,
                        date: Date? = nil, relay: PushRelay = .shared, done: @escaping () -> Void) {
        Task { @MainActor in
            if action == PushCategories.replyAction {
                if let text { await relay.reply(text, payload: payload, note: note) }
            } else if action == UNNotificationDefaultActionIdentifier {
                await relay.tapped(payload, requestId: requestId, date: date)
            }
            done()
        }
    }
}

extension NotificationCenterDelegate: @preconcurrency UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler(Self.presentation(for: PushPayload(userInfo: notification.request.content.userInfo)))
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let content = response.notification.request.content
        Self.respond(action: response.actionIdentifier, text: (response as? UNTextInputNotificationResponse)?.userText,
                     payload: PushPayload(userInfo: content.userInfo),
                     note: PushNoteInfo(title: content.title.isEmpty ? nil : content.title, date: response.notification.date),
                     requestId: response.notification.request.identifier, date: response.notification.date,
                     done: completionHandler)
    }
}
