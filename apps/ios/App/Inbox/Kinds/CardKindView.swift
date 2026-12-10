import SwiftUI
import UIKit
import DispatchKit

/// `card`: the text and a button for the link (http and https only). The daemon's answer has no `fields` (G10).
/// The link opens as a link item's does (security A6): a Safari page in the app (`BrowserPage`), never
/// `UIApplication.open` (a universal link would hand it to another app).
struct CardKindView: View {
    let drop: InboxDrop

    var body: some View {
        let url = InboxItem.httpURL(drop.url)
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            if let text = drop.text, !text.isEmpty {
                ItemCard {
                    Text(text)
                        .themeText(Theme.Text.itemBody)
                        .foregroundStyle(Theme.Color.text.swiftUI)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("item-card-text")
                }
            }
            if let url {
                let host = InboxItem.host(of: url)
                ItemButton(title: "Open \(host.hasPrefix("www.") ? String(host.dropFirst(4)) : host)", icon: .arrowSquareOut) { BrowserPage.open(url) }
                    .accessibilityIdentifier("item-open")
            }
            if (drop.text ?? "").isEmpty && url == nil { ItemHint(text: "This card has no text.") }
        }
    }
}
