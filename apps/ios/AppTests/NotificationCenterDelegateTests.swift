import XCTest
import UserNotifications
import DispatchKit
@testable import DispatchApp

/// Review F10i: the delegate works on the main actor, and it calls each completion of the system one time.
@MainActor
final class NotificationCenterDelegateTests: XCTestCase {
    func testEachResponseCallsItsCompletionOneTime() async {
        let relay = PushRelay()
        let payload = PushPayload(kind: .chat, i: 3)
        for action in [UNNotificationDefaultActionIdentifier, UNNotificationDismissActionIdentifier, "other", PushCategories.replyAction] {
            var calls = 0
            let done = expectation(description: action)
            NotificationCenterDelegate.respond(action: action, text: nil, payload: payload, relay: relay) {
                calls += 1
                done.fulfill()
            }
            await fulfillment(of: [done], timeout: 2)
            try? await Task.sleep(for: .milliseconds(50))
            XCTAssertEqual(calls, 1, action)
        }
    }

    func testTheBannerOfThePlaceOnScreen() {
        let relay = PushRelay()
        XCTAssertEqual(NotificationCenterDelegate.presentation(for: PushPayload(kind: .chat), relay: relay), UNNotificationPresentationOptions([.banner, .list, .sound, .badge]))
    }
}
