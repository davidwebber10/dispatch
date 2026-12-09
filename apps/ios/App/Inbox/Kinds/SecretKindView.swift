import SwiftUI
import DispatchKit

/// `secret`: a locked card with "Show" and Copy. Both ask for Face ID (or the passcode) and then fetch the value;
/// Show keeps it on screen for 30 s at most. `410`, or an expired drop, shows the web's expired line and no button.
/// The value is not selectable (a selection would copy it with no expiry) and leaves memory when the page closes.
struct SecretKindView: View {
    @State private var reveal: SecretReveal
    /// The item pages on the Inbox's stack: when this one leaves it, the value goes.
    let path: [String]
    @Environment(\.scenePhase) private var scenePhase
    @Environment(InboxNavigation.self) private var nav: InboxNavigation?

    init(drop: InboxDrop, path: [String], api: InboxAPI, auth: OwnerAuthenticator) {
        self.path = path
        let expired = drop.secret.map { $0.expired || !$0.present } ?? false
        _reveal = State(initialValue: SecretReveal(dropId: drop.id, expired: expired, api: api, auth: auth, pasteboard: SystemSecretPasteboard()))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemCardGap) {
            if reveal.state == .expired {
                ItemCard {
                    HStack(spacing: Theme.Metric.itemCardGap) {
                        IconView(.lock, size: Theme.Metric.itemCopyIcon).foregroundStyle(Theme.Color.dim.swiftUI)
                        Text(SecretReveal.expiredText)
                            .themeText(Theme.Text.itemHint)
                            .foregroundStyle(Theme.Color.sec.swiftUI)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("item-secret-expired")
            } else {
                ItemCard {
                    HStack(spacing: Theme.Metric.itemCardGap) {
                        IconView(reveal.value == nil ? .lock : .key, size: Theme.Metric.itemCopyIcon)
                            .foregroundStyle(Theme.Color.accent.swiftUI)
                        Group {
                            if let v = reveal.value, reveal.showsValue {
                                Text(v).foregroundStyle(Theme.Color.text.swiftUI)
                            } else if reveal.captured && (reveal.value != nil || reveal.captureNotice) {
                                Text(SecretCapture.text).themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.sec.swiftUI)
                            } else {
                                Text("\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}").foregroundStyle(Theme.Color.dim.swiftUI)
                            }
                        }
                        .themeText(Theme.Text.command)
                        .privacySensitive()
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(reveal.accessibilityText)
                .accessibilityValue(reveal.accessibilityValue ?? "")       // review G9g: the value only while shown
                .accessibilityIdentifier(reveal.showsValue ? "item-secret-value" : "item-secret-hidden")
                HStack(spacing: Theme.Metric.itemCardGap) {
                    if reveal.value == nil {
                        ItemButton(title: reveal.state == .working ? "Checking…" : "Show", icon: .eye) { Task { await reveal.show() } }
                            .disabled(reveal.state == .working)
                            .accessibilityIdentifier("item-secret-show")
                    } else {
                        ItemButton(title: "Hide", icon: .eyeSlash, filled: false) { reveal.hide() }
                            .accessibilityIdentifier("item-secret-hide")
                    }
                    CopyPill(accessibilityName: "Copy secret") { await reveal.copy() }
                }
                switch reveal.state {
                case .refused(let t), .failed(let t): ItemHint(text: t)
                default: ItemHint(text: "Removed 24 hours after it was sent. A copy leaves the clipboard after 60 seconds.")
                }
            }
        }
        .onChange(of: scenePhase) { _, p in reveal.scenePhaseChanged(p) }
        .onAppear { if let nav { reveal.follow(nav) } }
        .background(SecretCaptureReader { reveal.captureChanged($0) }.frame(width: 0, height: 0))
        .onChange(of: path) { _, p in reveal.pathChanged(p) }
        .onDisappear { reveal.clear() }
    }
}
