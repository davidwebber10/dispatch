import SwiftUI
import UIKit
import DispatchKit

/// Where the Inbox is: open or not, the item pages on its stack, the sheet of Send a secret, and the line that
/// says an item went away. `AppModel.side.nav` holds it, so a notification (Task 31) can open an item.
@MainActor @Observable final class InboxNavigation {
    var isOpen = false
    /// The ids of the item pages over the list (one in practice).
    var path: [String] = []
    var sendingSecret = false
    /// "This item is no longer in the Inbox." on the list, for a few seconds.
    var notice: String?
    /// The last `plugin:data` event of a drop (its id, deleted or changed), and a count so the same event twice is two.
    private(set) var dropEvent: (id: String, deleted: Bool)?
    private(set) var dropEvents = 0
    /// A count of `open(itemId:)` (a notification tap): an open secret clears its value at each (review D12).
    private(set) var opens = 0

    /// Each event of the socket (SideStores): an open item page reads its own.
    func apply(_ event: ServerEvent) {
        guard case .pluginData(let plugin, let key, let deleted) = event, plugin == InboxStore.pluginId, key.hasPrefix(InboxStore.keyPrefix) else { return }
        dropEvent = (String(key.dropFirst(InboxStore.keyPrefix.count)), deleted)
        dropEvents += 1
    }

    /// Opens the Inbox at the item with this id. An empty id opens the list.
    func open(itemId: String) {
        isOpen = true
        sendingSecret = false
        path = itemId.isEmpty ? [] : [itemId]
        opens += 1
    }

    /// A tap on a row: its page goes on the stack (a second tap does not push it again).
    func push(_ id: String) {
        guard path.last != id else { return }
        path.append(id)
    }

    /// The page of an item that the Mac no longer has: back to the list, with the line.
    func itemGone(_ id: String) {
        path.removeAll { $0 == id }
        notice = InboxDetailModel.goneText
    }

    func pop(_ id: String) { path.removeAll { $0 == id } }

    func close() {
        isOpen = false
        path = []
        sendingSecret = false
    }
}

extension AppModel {
    /// Opens the Inbox item with this id (the notification path of Task 31). It works when the list is not
    /// loaded yet (the page loads the item by its id); an id that the Mac does not know closes the page with the
    /// line "This item is no longer in the Inbox.", so the list is what shows.
    func openInboxItem(_ id: String) {
        side.nav.open(itemId: id)
    }
}

/// The interactive back swipe of the navigation controller under a page whose bar is hidden: SwiftUI leaves the
/// edge pan without a delegate that allows it, so the page sets one that allows it when there is a page to go back to.
struct BackSwipe: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ c: Controller, context: Context) {}

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let nav = navigationController else { return }
            nav.interactivePopGestureRecognizer?.delegate = self
            nav.interactivePopGestureRecognizer?.isEnabled = true
        }
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool { (navigationController?.viewControllers.count ?? 0) > 1 }
    }
}
