import SwiftUI
import DispatchKit

/// Screen 10. From Chat's top line (`close` set) it is a server switcher: the list of servers, "Add a server" and
/// "Settings"; a problem of the link shows above the list, and only then. From a thread page (`close` nil, no list) it
/// is a small status sheet: the state, and Route, Response and Tailscale app. Everything else is in Settings.
/// `BottomSheet` draws it.
struct ConnectionSheet: View {
    let model: AppModel
    /// Closes the sheet (a switch to another server, "Add a server"). Nil: the sheet shows no Servers section (a thread page).
    var close: (() -> Void)?
    @Environment(ServerShelf.self) private var shelf: ServerShelf?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Capsule().fill(Theme.Color.grabber.swiftUI)
                .frame(width: Theme.Metric.grabberWidth, height: Theme.Metric.grabberHeight)
                .frame(maxWidth: .infinity)
                .padding(.bottom, Theme.Metric.sheetGrabberBottom)
            // At the large text sizes the rows do not fit: then they scroll (the grabber stays).
            ViewThatFits(in: .vertical) {
                rows
                ScrollView { rows }.scrollIndicators(.hidden)
            }
        }
        .padding(EdgeInsets(top: Theme.Metric.sheetPaddingTop, leading: Theme.Metric.sheetPaddingH,
                            bottom: Theme.Metric.sheetPaddingBottom, trailing: Theme.Metric.sheetPaddingH))
        .frame(maxHeight: UIScreen.main.bounds.height * Theme.Metric.sheetMaxFraction, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var rows: some View {
        let status = model.status
        if let shelf, let close {
            // MARK: The switcher
            VStack(alignment: .leading, spacing: 0) {
                // The dot of each row carries a good link: the header shows only for a problem.
                let header = !Self.isConnected(status) || model.proofProblem != nil
                problem(status, header: header)
                ServersSection(shelf: shelf, close: close, manages: false, first: !header && !Self.hasNotes(model, status))
                Spacer().frame(height: Theme.Metric.sectionLabelTop)
                SettingsList {
                    SettingsActionRow(title: "Settings", color: Theme.Color.text, caret: true, id: "connection-settings") { model.showSettings = true }
                }
            }
        } else {
            // MARK: The status sheet of a thread page
            VStack(alignment: .leading, spacing: 0) {
                problem(status, header: true)
                SettingsSection("Connection")
                SettingsList { Self.factRows(model) }
            }
        }
    }

    /// A line of the problem block that shows without the header: the amber update text, "Open Tailscale".
    static func hasNotes(_ model: AppModel, _ status: ConnectionStatus) -> Bool {
        !(model.facts?.missing.isEmpty ?? true) || status.showsOpenTailscale
    }

    static func isConnected(_ status: ConnectionStatus) -> Bool {
        if case .connected = status { return true }
        return false
    }

    /// The state of the link and what to do about it: the header (when `header`), the amber update text, "Open
    /// Tailscale", and a failed proof with "Try again" and "Pair again" (security A1). Nothing at all for a good link.
    @ViewBuilder private func problem(_ status: ConnectionStatus, header showsHeader: Bool) -> some View {
        if showsHeader { header(status) }
        if let facts = model.facts, !facts.missing.isEmpty {
            Text(updateText)
                .themeText(Theme.Text.preview)
                .foregroundStyle(Theme.Color.amber.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, showsHeader ? Theme.Metric.paragraphGap : 0)
                .padding(.horizontal, showsHeader ? 0 : Theme.Metric.sectionLabelH)
        }
        if status.showsOpenTailscale {
            OpenTailscaleButton().padding(.top, Theme.Metric.paragraphGap)
        }
        // Security A1: the address did not prove that it is the Mac.
        if let problem = model.proofProblem, let text = Self.proofText(problem) {
            Text(text)
                .themeText(Theme.Text.preview)
                .foregroundStyle(Theme.Color.amber.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, Theme.Metric.paragraphGap)
                .accessibilityIdentifier("proof-text")
            Spacer().frame(height: Theme.Metric.paragraphGap)
            SettingsList {
                if problem != .oldPairing {
                    actionRow("Try again", icon: .arrowClockwise, tint: Theme.Color.accent, id: "proof-try-again", off: model.proofRetry.running) {
                        Task { await model.tryProofAgain() }
                    }
                }
                if problem != .oldDaemon {
                    actionRow("Pair again", icon: .qrCode, tint: problem == .oldPairing ? Theme.Color.accent : Theme.Color.sec, id: "proof-pair-again") {
                        Task { await model.pairAgain() }
                    }
                }
            }
        }
    }
}

extension ConnectionSheet {
    /// Route, Response and Tailscale app: the facts of the link (Settings › Connection, and a thread page's sheet).
    @ViewBuilder static func factRows(_ model: AppModel) -> some View {
        SettingsValueRow(label: "Route", value: route(model), id: "route-value")
        SettingsValueRow(label: "Response", value: response(model), id: "response-value")
        SettingsValueRow(label: "Tailscale app", value: tailscaleApp(model), id: "tailscale-app-value")
    }

    static func route(_ model: AppModel) -> String { model.route.kind == .tailscale ? "Built-in Tailscale" : "Direct address" }

    static func tailscaleApp(_ model: AppModel) -> String { model.route.kind == .tailscale ? "Not needed" : (model.vpnUp ? "On" : "Off") }
}

extension ConnectionSheet {
    /// What the sheet says about a failed proof (security A1). No answer at all keeps the "not connected" words.
    static func proofText(_ problem: ProofFailure) -> String? {
        switch problem {
        case .unreachable: nil
        case .notMyMac: notMyMacText
        case .oldDaemon: "If this is your Mac, update Dispatch on the Mac to 4.22.0 or later."
        case .oldPairing: "This iPhone was paired with a Dispatch older than 4.22.0. Pair it again to connect."
        }
    }

    /// The Response row: the time of the last answer; "Not your Mac" when a machine answered but did not prove
    /// (security check 3, T7c).
    static func response(_ model: AppModel) -> String {
        if model.proofProblem == .notMyMac { return "Not your Mac" }
        return model.facts?.responseTime.map(Self.milliseconds) ?? "No answer"
    }

    static let notMyMacText = "A machine answered at this address, but it is not your Mac. Dispatch sent no sign-in to it."

    /// A row that is a button: an icon and a text in one tint.
    private func actionRow(_ title: String, icon: IconName, tint: UIColor, id: String, off: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: Theme.Metric.statusDotGap) {
                IconView(icon, size: Theme.Metric.foldCaret).foregroundStyle(tint.swiftUI)
                Text(title).themeText(Theme.Text.kvLabel).foregroundStyle(tint.swiftUI)
                Spacer(minLength: 0)
            }
            .padding(.vertical, Theme.Metric.listRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(off)
        .accessibilityLabel(title)
        .accessibilityIdentifier(id)
    }

    static func milliseconds(_ d: Duration) -> String {
        let ms = Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15
        return "\(Int(ms.rounded())) ms"
    }

    private func header(_ status: ConnectionStatus) -> some View {
        let (icon, tint, tile): (IconName, UIColor, UIColor) = switch status {
        case .connected: (.checkCircleFill, Theme.Color.green, Theme.Color.greenSoft)
        case .connecting, .reconnecting: (.arrowClockwise, Theme.Color.amber, Theme.Color.warnBg)
        case .unreachable: (.warningCircle, Theme.Color.red, Theme.Color.redSoft)
        }
        let title = switch status {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .reconnecting: "Reconnecting"
        case .unreachable: "Not connected"
        }
        var sub = model.macName
        if case .unreachable = status { sub = status.line }
        else if let v = model.facts?.version, !v.isEmpty { sub += " · Dispatch \(v)" }
        return HStack(spacing: Theme.Metric.stateTileGap) {
            RoundedRectangle(cornerRadius: Theme.Metric.stateTileRadius, style: .continuous)
                .fill(tile.swiftUI)
                .frame(width: Theme.Metric.stateTile, height: Theme.Metric.stateTile)
                .overlay(IconView(icon, size: Theme.Metric.stateTileIcon).foregroundStyle(tint.swiftUI))
            VStack(alignment: .leading, spacing: Theme.Metric.stateSubTop) {
                Text(title).themeText(Theme.Text.statTitle).foregroundStyle(Theme.Color.text.swiftUI)
                Text(sub).themeText(Theme.Text.statSub).foregroundStyle(Theme.Color.sec.swiftUI)
            }
        }
        .padding(EdgeInsets(top: 2, leading: 2, bottom: 4, trailing: 2))
    }
}

/// A sheet from the bottom edge, as the mockups draw it: full width, flush with the bottom, top radius 34,
/// over a scrim. (A system sheet at a height detent floats with gaps on iOS 26.) A tap on the scrim, a drag
/// down or the escape gesture closes it.
struct BottomSheet<Content: View>: View {
    @Binding var isPresented: Bool
    @ViewBuilder let content: () -> Content
    @State private var drag: CGFloat = 0

    var body: some View {
        ZStack(alignment: .bottom) {
            if isPresented {
                Theme.Color.scrim.swiftUI
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                    .accessibilityHidden(true)
                    .transition(.opacity)
                content()
                    .frame(maxWidth: .infinity)
                    .background(
                        UnevenRoundedRectangle(topLeadingRadius: Theme.Metric.sheetTopRadius, topTrailingRadius: Theme.Metric.sheetTopRadius, style: .continuous)
                            .fill(Theme.Color.sheet.swiftUI)
                            .overlay(alignment: .top) {
                                UnevenRoundedRectangle(topLeadingRadius: Theme.Metric.sheetTopRadius, topTrailingRadius: Theme.Metric.sheetTopRadius, style: .continuous)
                                    .strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1).mask(alignment: .top) { Rectangle().frame(height: Theme.Metric.sheetTopRadius) }
                            }
                            .shadow(color: Theme.Color.sheetShadow.swiftUI, radius: Theme.Metric.sheetShadowRadius, y: -Theme.Metric.sheetShadowY)
                            .ignoresSafeArea(edges: .bottom)
                    )
                    .offset(y: max(0, drag))
                    .gesture(DragGesture()
                        .onChanged { drag = $0.translation.height }
                        .onEnded { v in if v.translation.height > Theme.Metric.sheetCloseDrag { close() } else { withAnimation(Motion.animation(.snappy)) { drag = 0 } } })
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { close() }
                    .transition(Motion.transition(.move(edge: .bottom)))
            }
        }
        .animation(Motion.animation(.snappy(duration: 0.3)), value: isPresented)
        .ignoresSafeArea(edges: .bottom)
    }

    private func close() {
        isPresented = false
        drag = 0
    }
}
