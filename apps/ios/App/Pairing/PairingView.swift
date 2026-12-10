import SwiftUI
import DispatchKit

/// Screen 9: the first start. Scan the code that the Mac shows, or type the address.
struct PairingView: View {
    let model: AppModel
    let keptAddress: String?
    /// The add flow's close button (`ServerShelf.cancelAdding`); nil for the pairing screen of the active server.
    var onClose: (() -> Void)?
    /// "Pair again" of a server of a list of two or more: its name in the words (and its address, kept).
    var serverName: String?
    /// The way back to the state of that server ("Pair again", "Remove", "Switch server").
    var onBack: (() -> Void)?
    /// Review 4, F4: the shelf while its list cannot be read. The screen shows the line and "Restore the servers"
    /// under its own content, so the state is never silent here.
    var listProblem: ServerShelf?
    @State private var showForm = false
    @State private var message: String?
    @State private var busy = false
    /// A scanned link to a plain HTTP address that is not private: it waits for the owner's answer.
    @State private var unconfirmed: PairingLink?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                // At the large text sizes the column scrolls, and the link is at its end (not over the scan box).
                ScrollView {
                    column
                    if !relaunch { typeAddress.padding(.vertical, Theme.Metric.pairLinkBottom) }
                }
                .scrollIndicators(.hidden)
            } else {
                ZStack(alignment: .bottom) {
                    column
                    if !relaunch { typeAddress.padding(.bottom, Theme.Metric.pairLinkBottom) }
                }
                .ignoresSafeArea(edges: .bottom)
            }
        }
        .overlay(alignment: .topLeading) {
            if let close = onClose ?? onBack {
                Button(action: close) { RoundIcon(icon: onClose != nil ? .x : .caretLeft) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(onClose != nil ? "Close" : "Back")
                    .accessibilityIdentifier(onClose != nil ? "pairing-close" : "pairing-back")
                    .padding(.leading, Theme.Metric.topBarLeading)
                    .frame(height: Theme.Metric.topBarHeight)
            }
        }
        .sheet(isPresented: $showForm) {
            TypedAddressForm(model: model, initialAddress: keptAddress ?? "")
        }
        .plainHTTPQuestion($unconfirmed) { pair($0, confirmed: true) }
    }

    /// Review 6, R6-1: the settings may not be readable in this process (`ServerShelf.needsRelaunch`): no scan box, no
    /// path line and no "Type the address"; the two lines say what to do.
    private var relaunch: Bool { listProblem?.needsRelaunch == true }

    private var typeAddress: some View {
        Button { showForm = true } label: {
            Text("Type the address")
                .themeText(Theme.Text.link)
                .foregroundStyle(Theme.Color.accent.swiftUI)
        }
        .buttonStyle(.plain)
    }

    /// The mark, the words, the scan box and the hint.
    private var column: some View {
        VStack(spacing: 0) {
            PairingMark()
                .padding(.top, Theme.Metric.pairTop)
            Text(relaunch ? ServerShelf.relaunchTitle : serverName.map { "Pair again with \($0)" } ?? (onClose != nil ? "Add a server" : "Connect to your Mac"))
                .themeText(Theme.Text.pairTitle)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .multilineTextAlignment(.center)
                .padding(.top, Theme.Metric.pairTitleTop)
            if relaunch {
                RelaunchLines()
                    .frame(maxWidth: Theme.Metric.pairTextMaxWidth)
                    .padding(.top, Theme.Metric.pairTextTop)
            } else {
                Text(serverName.map { "Scan the code that Dispatch shows on \($0)." } ?? "Scan the code that Dispatch shows on your Mac.")
                    .themeText(Theme.Text.pairText)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: Theme.Metric.pairTextMaxWidth)
                    .padding(.top, Theme.Metric.pairTextTop)
            }
            if serverName != nil, let keptAddress, let a = DaemonAddress(keptAddress) {
                Text(ServerShelf.shown(a))
                    .themeText(Theme.Text.meta)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .padding(.top, Theme.Metric.serverAddressTop)
                    .accessibilityIdentifier("pairing-server-address")
            }
            if !relaunch {
                ScanBox(onCode: scanned)
                    .padding(.top, Theme.Metric.scanTop)
                hint
                    .padding(.top, Theme.Metric.hintTop)
            }
            if let notice = model.disconnectNotice {
                Text(notice)
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.amber.swiftUI)
                    .multilineTextAlignment(.center)
                    .padding(.top, Theme.Metric.paragraphGap)
                    .accessibilityIdentifier("pairing-disconnect-notice")
            }
            // MARK: Tailscale (security A4: the node's logout did not reach the control server)
            if let notice = model.tailscaleRemoveNotice {
                Text(notice)
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.amber.swiftUI)
                    .multilineTextAlignment(.center)
                    .padding(.top, Theme.Metric.paragraphGap)
                    .accessibilityIdentifier("pairing-tailscale-notice")
            }
            if let message {
                Text(message)
                    .themeText(Theme.Text.preview)
                    .foregroundStyle(Theme.Color.red.swiftUI)
                    .multilineTextAlignment(.center)
                    .padding(.top, Theme.Metric.paragraphGap)
            }
            if let listProblem, listProblem.showsListProblem, !relaunch {
                ListProblemRow(shelf: listProblem, inList: false)
                    .frame(maxWidth: Theme.Metric.pairTextMaxWidth)
                    .padding(.top, Theme.Metric.listProblemOnPairingTop)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Theme.Metric.pairSide)
        .frame(maxWidth: .infinity)
    }

    private var hint: some View {
        let path = AppModel.pairingCodePath
        let last = Text(path[path.count - 1]).foregroundStyle(Theme.Color.text.swiftUI)
        return Text("\(path.dropLast().joined(separator: " › ")) › \(last)")
            .foregroundStyle(Theme.Color.sec.swiftUI)
            .themeText(Theme.Text.pairHint)
    }

    private func scanned(_ text: String) {
        guard !busy, unconfirmed == nil else { return }
        guard let link = PairingInput.scanned(text) else {
            // A pairing link whose address is refused (a path, a port) says why; another code says nothing.
            if text.contains("#code="), case .failure(.address(let problem)) = PairingInput.resolve(address: text, code: "") { message = problem.text }
            return
        }
        if link.address.needsPlainHTTPWarning { unconfirmed = link; return }
        pair(link, confirmed: false)
    }

    private func pair(_ link: PairingLink, confirmed: Bool) {
        busy = true
        message = nil
        Task {
            do { try await model.pair(address: link.address, code: link.code, plainHTTPConfirmed: confirmed) }
            catch { message = AppModel.pairingMessage(for: error, address: link.address) }
            busy = false
        }
    }
}

extension View {
    /// Asks `AppModel.plainHTTPQuestion` while `link` is set. Cancel (the default) forgets the link; "Pair anyway" gives it to `pair`.
    func plainHTTPQuestion(_ link: Binding<PairingLink?>, pair: @escaping (PairingLink) -> Void) -> some View {
        alert(AppModel.plainHTTPQuestion, isPresented: Binding(get: { link.wrappedValue != nil }, set: { if !$0 { link.wrappedValue = nil } })) {
            Button("Cancel", role: .cancel) { link.wrappedValue = nil }
            Button("Pair anyway") {
                if let l = link.wrappedValue { pair(l) }
                link.wrappedValue = nil
            }
        } message: {
            // Review 3, DA-1: the PARSED address (the host the app will call), never the raw text of the code.
            if let l = link.wrappedValue { Text(ServerShelf.shown(l.address)) }
        }
    }
}

/// The mark: the Dispatch tray on the accent gradient, with its glow.
struct PairingMark: View {
    var body: some View {
        RoundedRectangle(cornerRadius: Theme.Metric.markRadius, style: .continuous)
            .fill(LinearGradient(colors: [Theme.Color.markTop.swiftUI, Theme.Color.markBottom.swiftUI],
                                 startPoint: UnitPoint(x: 0.21, y: 0.09), endPoint: UnitPoint(x: 0.79, y: 0.91)))
            .frame(width: Theme.Metric.mark, height: Theme.Metric.mark)
            .overlay(IconView(.trayFill, size: Theme.Metric.markIcon).foregroundStyle(Theme.Color.accentInk.swiftUI))
            .shadow(color: Theme.Color.markGlow.swiftUI, radius: Theme.Metric.markGlowRadius / 2, x: 0, y: Theme.Metric.markGlowY)
            .accessibilityHidden(true)
    }
}

/// The scan box: the camera when the phone can scan, else the QR icon. Four corner marks in `accent`.
struct ScanBox: View {
    let onCode: (String) -> Void
    @State private var canScan = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.scanBoxRadius, style: .continuous)
        ZStack {
            shape.fill(RadialGradient(colors: [Theme.Color.scanInner.swiftUI, Theme.Color.scanOuter.swiftUI],
                                      center: UnitPoint(x: 0.5, y: 0.4), startRadius: 0, endRadius: Theme.Metric.scanBox * 0.78))
            if canScan {
                ScannerView(onCode: onCode).clipShape(shape)
            } else {
                IconView(.qrCode, size: Theme.Metric.scanIcon).foregroundStyle(Theme.Color.hair.swiftUI)
            }
            ForEach(0..<4, id: \.self) { CornerMark(corner: $0) }
        }
        .frame(width: Theme.Metric.scanBox, height: Theme.Metric.scanBox)
        .overlay(shape.strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
        .task { canScan = await ScannerView.canScan() }
        .accessibilityElement()
        .accessibilityLabel(canScan ? "Camera. Point it at the code on the Mac." : "The camera is off. Type the address instead.")
    }
}

/// One corner mark of the scan box: 44 long, 3.5 wide, with a radius of 16, at 22 from the edges.
struct CornerMark: View {
    let corner: Int        // 0 top leading, 1 top trailing, 2 bottom leading, 3 bottom trailing

    var body: some View {
        let l = Theme.Metric.cornerLength, w = Theme.Metric.cornerWidth, r = Theme.Metric.cornerRadius
        Path { p in
            let h = w / 2
            p.move(to: CGPoint(x: h, y: l))
            p.addLine(to: CGPoint(x: h, y: r))
            p.addArc(tangent1End: CGPoint(x: h, y: h), tangent2End: CGPoint(x: r, y: h), radius: r - h)
            p.addLine(to: CGPoint(x: l, y: h))
        }
        .stroke(Theme.Color.accent.swiftUI, lineWidth: w)
        .frame(width: l, height: l)
        .scaleEffect(x: corner % 2 == 0 ? 1 : -1, y: corner < 2 ? 1 : -1)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: [Alignment.topLeading, .topTrailing, .bottomLeading, .bottomTrailing][corner])
        .padding(Theme.Metric.cornerInset)
    }
}
