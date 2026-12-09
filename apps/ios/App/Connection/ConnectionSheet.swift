import SwiftUI
import DispatchKit

/// Screen 10: the state of the link to the Mac, and "Disconnect this iPhone". `BottomSheet` draws it.
struct ConnectionSheet: View {
    let model: AppModel
    @State private var askDisconnect = false
    @Environment(\.dynamicTypeSize) private var typeSize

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
        .task { await model.refreshNotificationState() }
        .confirmationDialog("Disconnect this iPhone from \(model.macName)?", isPresented: $askDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { Task { await model.disconnectThisIPhone() } }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var rows: some View {
        let status = model.status
        return VStack(alignment: .leading, spacing: 0) {
            header(status)
            if let facts = model.facts, !facts.missing.isEmpty {
                Text(updateText)
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.amber.swiftUI)
                    .padding(.top, Theme.Metric.paragraphGap)
            }
            if status.showsOpenTailscale {
                OpenTailscaleButton().padding(.top, Theme.Metric.paragraphGap)
            }
            section("Connection")
            list {
                row("Route", model.route.kind == .tailscale ? "Built-in Tailscale" : "Direct address")
                row("Response", model.facts?.responseTime.map(Self.milliseconds) ?? "No answer")
                row("Tailscale app", model.route.kind == .tailscale ? "Not needed" : (model.vpnUp ? "On" : "Off"))
                // MARK: Notifications
                NotificationsRow(push: model.push)     // the state, the switch, a build with no push (Task 31)
                // MARK: Tailscale
                if let tailscale = model.tailscale { TailscaleSignInView(tailscale: tailscale) }
            }
            section("This iPhone")
            list {
                row("Signed in as", "iPhone app")
                Button { askDisconnect = true } label: {
                    Text("Disconnect this iPhone")
                        .themeText(Theme.Text.kvLabel)
                        .foregroundStyle(Theme.Color.red.swiftUI)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, Theme.Metric.listRowV)
                        .padding(.horizontal, Theme.Metric.listRowH)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            // MARK: Tailscale
            if model.tailscale != nil {
                Text("Disconnect this iPhone ends the pairing with the Mac. It does not sign out of Tailscale.")
                    .themeText(Theme.Text.meta)
                    .foregroundStyle(Theme.Color.dim.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(EdgeInsets(top: Theme.Metric.sectionLabelBottom, leading: Theme.Metric.sectionLabelH, bottom: 0, trailing: Theme.Metric.sectionLabelH))
            }
            // MARK: Settings
            Spacer().frame(height: Theme.Metric.sectionLabelTop)
            list {
                Button { model.showSettings = true } label: {
                    HStack {
                        Text("Settings").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
                        Spacer(minLength: Theme.Metric.listRowH)
                        IconView(.caretRight, size: Theme.Metric.foldCaret).foregroundStyle(Theme.Color.dim.swiftUI)
                    }
                    .padding(.vertical, Theme.Metric.listRowV)
                    .padding(.horizontal, Theme.Metric.listRowH)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Settings")
                .accessibilityIdentifier("connection-settings")
            }
        }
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

    private func section(_ text: String) -> some View {
        Text(text)
            .themeText(Theme.Text.sectionLabel)
            .foregroundStyle(Theme.Color.dim.swiftUI)
            .padding(EdgeInsets(top: Theme.Metric.sectionLabelTop, leading: Theme.Metric.sectionLabelH,
                                bottom: Theme.Metric.sectionLabelBottom, trailing: Theme.Metric.sectionLabelH))
    }

    private func list<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous)
        return VStack(spacing: 0) {
            Group(subviews: content()) { rows in
                ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                    // The line between two rows takes no room (a box-shadow in the mockup).
                    row.overlay(alignment: .top) {
                        if i > 0 { Rectangle().fill(Theme.Color.hair.swiftUI).frame(height: 1).offset(y: -0.5) }
                    }
                }
            }
        }
        .background(Theme.Color.listBg.swiftUI, in: shape)
        .overlay(shape.strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
    }

    private func row(_ label: String, _ value: String) -> some View {
        // The mockup puts the value at the top of the row (not on the baseline of the label).
        // At the accessibility sizes the value goes under its label (side by side, both are cut).
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .top))
        return layout {
            Text(label).themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
                .fixedSize(horizontal: false, vertical: typeSize.isAccessibilitySize)
            if !typeSize.isAccessibilitySize { Spacer(minLength: Theme.Metric.listRowH) }
            Text(value).themeText(Theme.Text.kvValue).foregroundStyle(Theme.Color.sec.swiftUI)
                .fixedSize(horizontal: false, vertical: typeSize.isAccessibilitySize)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, Theme.Metric.listRowV)
        .padding(.horizontal, Theme.Metric.listRowH)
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
