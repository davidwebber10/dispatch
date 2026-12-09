import UserNotifications
import DispatchKit

/// The delegate of `UNUserNotificationCenter`. The system calls it off the main actor: it reads the payload
/// where it is called (into the Sendable `PushPayload`), then hops to the main actor. It keeps no state.
final class NotificationCenterDelegate: NSObject, UNUserNotificationCenterDelegate, Sendable {
    /// A notification while the app is in the foreground: no banner (and no sound) for the place on screen.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let payload = PushPayload(userInfo: notification.request.content.userInfo)
        let show = await PushRelay.shared.showsBanner(payload)
        return show ? [.banner, .list, .sound, .badge] : [.badge]
    }

    /// A tap (the default action) or a Reply (the text input `REPLY`). The dismiss action does nothing.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let payload = PushPayload(userInfo: response.notification.request.content.userInfo)
        let action = response.actionIdentifier
        let text = (response as? UNTextInputNotificationResponse)?.userText
        if action == PushCategories.replyAction {
            if let text { await PushRelay.shared.reply(text) }
        } else if action == UNNotificationDefaultActionIdentifier {
            await PushRelay.shared.tapped(payload)
        }
    }
}
