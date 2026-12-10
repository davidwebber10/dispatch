import SwiftUI
import AuthenticationServices
import DispatchKit

/// The "Built-in Tailscale" rows of the Connection sheet: the switch with the state in words under it, "Sign in to
/// Tailscale" while the node waits for a sign-in, and "Sign out of Tailscale" once there is a node.
///
/// The sign-in page opens in `ASWebAuthenticationSession` (SwiftUI's `webAuthenticationSession`), not in
/// `SFSafariViewController`: it shares Safari's cookies, so an owner who is already signed in to Google, Microsoft or
/// GitHub in Safari signs in with one tap, and the app closes it when the node says it is signed in (Tailscale's
/// page has no redirect to the app, so the session never ends by itself). No cookie of that page stays in the app.
struct TailscaleSignInView: View {
    let tailscale: TailscaleController
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var signIn: Task<Void, Never>?
    @State private var askSignOut = false

    var body: some View {
        let state = tailscale.state
        VStack(alignment: .leading, spacing: Theme.Metric.stateSubTop) {
            HStack(alignment: .center) {
                Text("Built-in Tailscale").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: Theme.Metric.listRowH)
                Toggle("Built-in Tailscale", isOn: Binding(get: { tailscale.wanted }, set: { on in Task { await tailscale.setWanted(on) } }))
                    .labelsHidden()
                    .tint(Theme.Color.green.swiftUI)
                    // The switch takes the height of the label line: the row keeps the height of the other rows.
                    .padding(.vertical, -Theme.Metric.listRowV / 2)
                    .accessibilityIdentifier("tailscale-switch")
            }
            Text(state.text)
                .themeText(Theme.Text.kvValue)
                .foregroundStyle(color(state).swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("tailscale-state")
        }
        .padding(.vertical, Theme.Metric.listRowV)
        .padding(.horizontal, Theme.Metric.listRowH)
        .onChange(of: state) { _, s in
            switch s {
            case .waitingForSignIn: break
            default: signIn?.cancel(); signIn = nil          // signed in (or stopped): close the page
            }
        }
        if let notice = tailscale.signOutNotice {
            Text(notice)
                .themeText(Theme.Text.statSub)
                .foregroundStyle(Theme.Color.amber.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, Theme.Metric.listRowH)
                .accessibilityIdentifier("tailscale-sign-out-notice")
        }
        if case .waitingForSignIn(let url?) = state {
            action("Sign in to Tailscale", color: Theme.Color.accent, id: "tailscale-sign-in") { open(url) }
        }
        if tailscale.signedIn || state != .notSignedIn {
            action("Sign out of Tailscale", color: Theme.Color.red, id: "tailscale-sign-out") { askSignOut = true }
                .confirmationDialog("Sign out of Tailscale?", isPresented: $askSignOut, titleVisibility: .visible) {
                    Button("Sign Out", role: .destructive) { Task { await tailscale.signOut() } }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("This iPhone leaves your tailnet and the app uses the direct address. The pairing with the Mac stays.")
                }
        }
    }

    private func color(_ s: TailscaleNodeState) -> UIColor {
        switch s {
        case .connected: Theme.Color.green
        case .needsApproval, .waitingForSignIn: Theme.Color.amber
        case .failed, .badSignInAddress: Theme.Color.red
        default: Theme.Color.sec
        }
    }

    private func action(_ title: String, color: UIColor, id: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Text(title)
                .themeText(Theme.Text.kvLabel)
                .foregroundStyle(color.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, Theme.Metric.listRowV)
                .padding(.horizontal, Theme.Metric.listRowH)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    private func open(_ url: URL) {
        signIn?.cancel()
        signIn = Task {
            // The callback scheme is never called (Tailscale's page does not redirect to the app); the session ends
            // when the owner closes it or when the node reports the sign-in (the task is cancelled above).
            _ = try? await webAuthenticationSession.authenticate(using: url, callback: .customScheme("dispatch-tailscale"),
                                                                 preferredBrowserSession: .shared, additionalHeaderFields: [:])
        }
    }
}
