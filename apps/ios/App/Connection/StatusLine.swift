import SwiftUI
import DispatchKit

/// The line at the top of Chat: a dot and the state in words (never a spinner alone). A tap opens the Connection sheet.
struct StatusLine: View {
    let status: ConnectionStatus
    /// The caret after the name: the line opens the Servers list too (Chat; not a thread page).
    var showsServers = true
    /// With two or more servers: the server's name, which the line shows in every state (multi-server review A11:
    /// the owner always sees which server gets a message).
    var serverName: String?
    let onTap: () -> Void
    @Environment(\.openURL) private var openURL

    /// The width at the right of Chat's top bar that the round buttons take (ChatSideButtons: the menu, Threads and
    /// the Inbox), with a gap before them (security check 3, T7c).
    static let buttonsWidth = Theme.Metric.topBarTrailing + 3 * Theme.Metric.roundButton + 2 * Theme.Metric.roundButtonGap
        + Theme.Metric.statusDotGap

    /// The width for the text of the line in Chat on a screen of `screenWidth` (the caret of the Servers list after it).
    static func room(screenWidth: CGFloat) -> CGFloat {
        screenWidth - Theme.Metric.topBarLeading - buttonsWidth - Theme.Metric.statusDot - Theme.Metric.statusDotGap
            - Theme.Metric.serverCaretGap - Theme.Metric.serverCaret
    }

    /// The line's words: with a server name, the name first unless the state's words were built with that name
    /// (review 1, finding 11: never a search in the text, so "Mac", "No" or "Tailscale" keep their name).
    static func text(_ status: ConnectionStatus, serverName: String?) -> String {
        let line = status.line
        guard let serverName, !serverName.isEmpty, !(status.lineNamesMac && status.mac == serverName) else { return line }
        return "\(serverName) · \(line)"
    }

    /// The caret shows but when "Open Tailscale" takes its room.
    private var caret: Bool { showsServers && !status.showsOpenTailscale }

    var body: some View {
        HStack(spacing: Theme.Metric.statusDotGap) {
            Button(action: onTap) {
                HStack(spacing: Theme.Metric.statusDotGap) {
                    StatusDot(status: status)
                    Text(Self.text(status, serverName: serverName))
                        .themeText(Theme.Text.status)
                        .foregroundStyle(Theme.Color.body.swiftUI)
                        .lineLimit(1)
                        .truncationMode(.tail)          // one line, cut before the buttons (security check 3, T7c)
                    if caret {
                        IconView(.caretUpDown, size: Theme.Metric.serverCaret)
                            .foregroundStyle(Theme.Color.sec.swiftUI)
                            .padding(.leading, Theme.Metric.serverCaretGap - Theme.Metric.statusDotGap)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Self.text(status, serverName: serverName))
            .accessibilityValue(StatusDot.words(status))          // the dot's colour in words
            .accessibilityIdentifier("status-line")
            .accessibilityHint(showsServers ? "Servers and connection details" : "Connection details")
            if status.showsOpenTailscale {
                OpenTailscaleButton()
            }
            // MARK: Voice
            VoiceReturnButton()                 // "Voice · 0:42" while a call runs behind Chat (Task 29)
        }
    }
}

/// The dot of the status line: green when connected, amber while it connects, red when the Mac gives no answer.
/// Its colour is also in words: the line itself (but for "connected"), and `words` for VoiceOver.
struct StatusDot: View {
    let status: ConnectionStatus

    static func words(_ status: ConnectionStatus) -> String {
        switch status {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .reconnecting: "Reconnecting"
        case .unreachable: "Not connected"
        }
    }

    var body: some View {
        let (fill, halo): (UIColor, UIColor) = switch status {
        case .connected: (Theme.Color.green, Theme.Color.greenHalo)
        case .connecting, .reconnecting: (Theme.Color.amber, Theme.Color.amberHalo)
        case .unreachable: (Theme.Color.red, Theme.Color.redHalo)
        }
        // The halo is drawn outside the dot's frame (a box-shadow in the mockup): it takes no room.
        Circle().fill(fill.swiftUI)
            .frame(width: Theme.Metric.statusDot, height: Theme.Metric.statusDot)
            .background(Circle().fill(halo.swiftUI).padding(-Theme.Metric.statusDotHalo))
            .accessibilityHidden(true)
    }
}

/// Opens the Tailscale app (`tailscale://`); when that fails, its App Store page.
struct OpenTailscaleButton: View {
    @Environment(\.openURL) private var openURL
    static let appStore = URL(string: "https://apps.apple.com/app/tailscale/id1470499037")!

    var body: some View {
        Button {
            openURL(URL(string: "tailscale://")!) { accepted in if !accepted { openURL(Self.appStore) } }
        } label: {
            Text("Open Tailscale")
                .themeText(Theme.Text.status)
                .foregroundStyle(Theme.Color.accent.swiftUI)
        }
        .buttonStyle(.plain)
    }
}
