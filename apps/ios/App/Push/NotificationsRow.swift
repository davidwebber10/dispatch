import SwiftUI
import UIKit
import DispatchKit

/// The "Notifications" row of the Connection sheet: the state, a switch (off deletes the token at the daemon),
/// "Open iOS Settings" when iOS refused, and the text of a build with no push capability.
struct NotificationsRow: View {
    let push: PushModel

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.paragraphGap / 2) {
            HStack(alignment: .center) {
                Text("Notifications").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
                Spacer(minLength: Theme.Metric.listRowH)
                if push.canSwitch {
                    Toggle("Notifications", isOn: Binding(get: { push.switchOn }, set: { on in Task { await push.setEnabled(on) } }))
                        .labelsHidden()
                        .tint(Theme.Color.accent.swiftUI)
                        .accessibilityIdentifier("push-switch")
                } else if push.rowText.count < 24 {
                    Text(push.rowText).themeText(Theme.Text.kvValue).foregroundStyle(Theme.Color.sec.swiftUI)
                }
            }
            if !push.canSwitch, push.rowText.count >= 24 {
                Text(push.rowText)
                    .themeText(Theme.Text.statSub)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("push-row-text")
            }
            if push.canSwitch, push.rowText == PushModel.notConfirmedText {
                Text(PushModel.notConfirmedText)
                    .themeText(Theme.Text.statSub)
                    .foregroundStyle(Theme.Color.amber.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("push-not-confirmed")
            }
            if let e = push.switchError {
                Text(e)
                    .themeText(Theme.Text.statSub)
                    .foregroundStyle(Theme.Color.red.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("push-switch-error")
            }
            if push.permission == .denied, push.buildHasPush {
                Button("Open iOS Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
                .themeText(Theme.Text.link)
                .foregroundStyle(Theme.Color.accent.swiftUI)
            }
        }
        .padding(.vertical, Theme.Metric.listRowV)
        .padding(.horizontal, Theme.Metric.listRowH)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("push-row")
        .task { await push.refreshPermission() }
    }
}
