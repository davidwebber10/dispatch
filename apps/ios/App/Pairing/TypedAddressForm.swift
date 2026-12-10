import SwiftUI
import DispatchKit

/// "Type the address": the address of the Mac and the pairing code. A pairing link pasted in either field gives both.
struct TypedAddressForm: View {
    let model: AppModel
    @State var address: String
    @State private var code = ""
    @State private var message: String?
    @State private var busy = false
    @State private var unconfirmed: PairingLink?
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss

    private enum Field { case address, code }

    init(model: AppModel, initialAddress: String) {
        self.model = model
        _address = State(initialValue: initialAddress)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Capsule().fill(Theme.Color.grabber.swiftUI)
                .frame(width: Theme.Metric.grabberWidth, height: Theme.Metric.grabberHeight)
                .frame(maxWidth: .infinity)
            Text("Type the address")
                .themeText(Theme.Text.sheetTitle)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .padding(.top, Theme.Metric.sectionLabelTop)
            label("Address")
            field("mini.tail1a2b.ts.net:3456", text: $address, id: "Address")
                .keyboardType(.URL)
                .focused($focus, equals: .address)
                .submitLabel(.next)
                .onSubmit { focus = .code }
            if let parsedAddress, parsedAddress.isPlainHTTP, model.route.kind == .direct {
                // Security review 2, B5: one quiet line for any plain-http address (not over the built-in route).
                HStack(alignment: .firstTextBaseline, spacing: Theme.Metric.kindIconGap) {
                    IconView(.warningCircle, size: Theme.Metric.kindIcon)
                        .foregroundStyle(Theme.Color.dim.swiftUI)
                        .accessibilityHidden(true)
                    Text(Self.plainHTTPNote)
                        .themeText(Theme.Text.meta)
                        .foregroundStyle(Theme.Color.dim.swiftUI)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("plain-http-note")
                }
                .padding(.top, Theme.Metric.sectionLabelBottom)
            }
            if let warning = parsedAddress.flatMap(AppModel.plainHTTPWarning) {
                note(warning, Theme.Color.amber)
            }
            label("Code")
            field("XXXX-XXXX", text: $code, id: "Code")
                .keyboardType(.asciiCapable)
                .textInputAutocapitalization(.characters)
                .focused($focus, equals: .code)
                .submitLabel(.go)
                .onSubmit(connect)
            Text("On the Mac: \(AppModel.pairingCodePath.joined(separator: " › ")).")
                .themeText(Theme.Text.meta)
                .foregroundStyle(Theme.Color.dim.swiftUI)
                .padding(.top, Theme.Metric.sectionLabelBottom)
            if let message { note(message, Theme.Color.red) }
            Button(action: connect) {
                Text(busy ? "Connecting" : "Connect")
                    .themeText(Theme.Text.fab)
                    .foregroundStyle(Theme.Color.accentInk.swiftUI)
                    .frame(maxWidth: .infinity, minHeight: Theme.Metric.sendSecretHeight)
                    .background(Theme.Color.accent.swiftUI, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .opacity(busy ? 0.6 : 1)
            .padding(.top, Theme.Metric.sectionLabelTop)
            Spacer(minLength: 0)
        }
        .padding(EdgeInsets(top: Theme.Metric.sheetPaddingTop, leading: Theme.Metric.sheetPaddingH,
                            bottom: Theme.Metric.sheetPaddingBottom, trailing: Theme.Metric.sheetPaddingH))
        .presentationDetents([.large])
        .presentationCornerRadius(Theme.Metric.sheetTopRadius)
        .presentationBackground(Theme.Color.sheet.swiftUI)
        .presentationDragIndicator(.hidden)
        .onAppear { focus = address.isEmpty ? .address : .code }
        .plainHTTPQuestion($unconfirmed) { pair($0, confirmed: true) }
    }

    static let plainHTTPNote = "Not encrypted. Pair only on a network that you trust."

    private var parsedAddress: DaemonAddress? {
        (try? PairingInput.resolve(address: address, code: code).get())?.address ?? DaemonAddress(address)
    }

    private func label(_ text: String) -> some View {
        Text(text)
            .themeText(Theme.Text.sectionLabel)
            .foregroundStyle(Theme.Color.dim.swiftUI)
            .padding(EdgeInsets(top: Theme.Metric.sectionLabelTop, leading: Theme.Metric.sectionLabelH,
                                bottom: Theme.Metric.sectionLabelBottom, trailing: Theme.Metric.sectionLabelH))
    }

    private func field(_ prompt: String, text: Binding<String>, id: String) -> some View {
        TextField(id, text: text, prompt: Text(prompt).foregroundStyle(Theme.Color.dim.swiftUI))
            .themeText(Theme.Text.command)
            .foregroundStyle(Theme.Color.text.swiftUI)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .padding(.horizontal, Theme.Metric.listRowH)
            .frame(height: Theme.Metric.fieldHeight)
            .background(Theme.Color.listBg.swiftUI, in: RoundedRectangle(cornerRadius: Theme.Metric.fieldRadius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Metric.fieldRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
            .accessibilityIdentifier(id)
    }

    private func note(_ text: String, _ color: UIColor) -> some View {
        Text(text)
            .themeText(Theme.Text.preview)
            .foregroundStyle(color.swiftUI)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, Theme.Metric.sectionLabelBottom)
    }

    private func connect() {
        guard !busy else { return }
        switch PairingInput.resolve(address: address, code: code) {
        case .failure(let problem):
            message = AppModel.pairingMessage(for: problem, address: DaemonAddress(address) ?? DaemonAddress("mac")!)
        case .success(let link) where link.address.needsPlainHTTPWarning:
            focus = nil
            unconfirmed = link
        case .success(let link):
            pair(link, confirmed: false)
        }
    }

    private func pair(_ link: PairingLink, confirmed: Bool) {
        busy = true
        message = nil
        focus = nil
        Task {
            do {
                try await model.pair(address: link.address, code: link.code, plainHTTPConfirmed: confirmed)
                dismiss()
            } catch {
                message = AppModel.pairingMessage(for: error, address: link.address)
            }
            busy = false
        }
    }
}
