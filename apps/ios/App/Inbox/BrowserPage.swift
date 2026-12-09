import SafariServices
import UIKit
import DispatchKit

/// "Open" of a link item (review G9d): a Safari page inside the app (`SFSafariViewController`), never
/// `UIApplication.open`. The reason: `open` gives a universal link to the app that claims it (so the page could
/// open in another app, on a host that the line did not show), and it has no option to stop that. The Safari page
/// stays in the app, shows the host in its own bar, and gets `InboxItem.browserURL`: the host that the line shows.
enum BrowserPage {
    static func controller(for url: URL) -> SFSafariViewController? {
        guard let open = InboxItem.browserURL(url) else { return nil }
        let config = SFSafariViewController.Configuration()
        config.entersReaderIfAvailable = false
        config.barCollapsingEnabled = true
        let page = SFSafariViewController(url: open, configuration: config)
        page.dismissButtonStyle = .close
        page.preferredControlTintColor = Theme.Color.accent
        page.preferredBarTintColor = Theme.Color.bg
        page.modalPresentationStyle = .pageSheet
        return page
    }

    /// Shows the page over the top screen of the active scene.
    @MainActor static func open(_ url: URL) {
        guard let page = controller(for: url) else { return }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        guard var top = scene?.keyWindow?.rootViewController else { return }
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        top.present(page, animated: true)
    }
}
