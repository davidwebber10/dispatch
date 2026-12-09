import SwiftUI
import UIKit
import DispatchKit

/// `link`: the host in full (so the owner sees where it goes), the URL, "Open" (a Safari page in the app on that
/// host, only on a tap: `BrowserPage`) and Copy.
/// Only http and https open; any other text is shown and copied, never opened.
struct LinkKindView: View {
    let drop: InboxDrop

    private var raw: String { itemTrim(drop.url ?? drop.text ?? "") }

    var body: some View {
        let url = InboxItem.httpURL(raw)
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            ItemCard {
                VStack(alignment: .leading, spacing: Theme.Metric.previewTop * 2) {
                    if let url {
                        Text(InboxItem.host(of: url))
                            .themeText(Theme.Text.itemHost)
                            .foregroundStyle(Theme.Color.text.swiftUI)
                            .accessibilityIdentifier("item-host")
                    }
                    HiddenText(text: raw, color: url == nil ? Theme.Color.body : Theme.Color.accent)
                        .themeText(Theme.Text.command)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("item-url")
                }
            }
            HStack(spacing: Theme.Metric.itemCardGap) {
                if let url {
                    ItemButton(title: "Open", icon: .arrowSquareOut) { BrowserPage.open(url) }
                        .accessibilityIdentifier("item-open")
                }
                CopyPill(text: raw)
            }
            if url == nil { ItemHint(text: "This is not a web link, so it does not open.") }
        }
    }
}

/// The trim of web.js (`String.trim`), for the views.
func itemTrim(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }
