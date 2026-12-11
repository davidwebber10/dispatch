import SwiftUI
import DispatchKit

/// Over Chat: the Settings page while `AppModel.showSettings` is true (the Connection sheet's last row opens it;
/// the Chat menu of Task 22 can set the same flag).
struct SettingsLayer: View {
    let model: AppModel

    var body: some View {
        ZStack {
            if model.showSettings {
                SettingsScreen(model: model) { model.showSettings = false }
                    .transition(Motion.transition(.move(edge: .trailing)))
            }
        }
        .animation(Motion.animation(.snappy(duration: 0.3)), value: model.showSettings)
        // A tap on a notification closes Settings and its sheets (final review R8a).
        .onChange(of: model.push.open?.id) { _, id in if id != nil { model.showSettings = false } }
        #if DEBUG
        // A screen check opens Settings at launch: `-open settings`.
        .onAppear {
            let args = ProcessInfo.processInfo.arguments
            if let i = args.firstIndex(of: "-open"), args.dropFirst(i + 1).first == "settings" { model.showSettings = true }
        }
        #endif
    }
}

/// Settings (Task 33). It has no mockup: it uses the rows, the type, the colours, the section labels and the
/// spacing of the Connection sheet (screen 10), on the sheet's colour, with the top bar and the big title of the
/// Inbox (screen 5).
struct SettingsScreen: View {
    let model: AppModel
    let onBack: () -> Void
    @State private var settings: SettingsModel
    @State private var nameDraft = ""
    @State private var fallbackDraft = ""
    @State private var askDisconnect = false
    @State private var showLicences = false
    @Environment(\.openURL) private var openURL
    /// The list of servers (nil in a preview with no list): Settings shows the same section as the Connection sheet.
    @Environment(ServerShelf.self) private var shelf: ServerShelf?

    init(model: AppModel, onBack: @escaping () -> Void) {
        self.model = model
        self.onBack = onBack
        _settings = State(initialValue: SettingsModel(app: model))
    }

    var body: some View {
        ZStack {
            Theme.Color.sheet.swiftUI.ignoresSafeArea()
            VStack(spacing: 0) {
                SettingsTopBar(back: "Chat", onBack: onBack)
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        Text("Settings")
                            .themeText(Theme.Text.bigTitleTracked)
                            .foregroundStyle(Theme.Color.text.swiftUI)
                            .padding(.horizontal, Theme.Metric.sectionLabelH)
                            .padding(.top, Theme.Metric.bigTitleTop)
                            .accessibilityAddTraits(.isHeader)
                        // First: the owner looks for the servers in Settings, and Rename, Disconnect and Remove are
                        // here (the sheet of Chat's top line only switches). A switch, an add or a removal closes
                        // Settings (the page is the page of one server).
                        if let shelf { ServersSection(shelf: shelf, close: { model.showSettings = false }, manages: true) }
                        mac
                        connection
                        notifications
                        chat
                        about
                        disconnect
                    }
                    .padding(EdgeInsets(top: 0, leading: Theme.Metric.sheetPaddingH, bottom: Theme.Metric.sheetPaddingBottom, trailing: Theme.Metric.sheetPaddingH))
                }
                .scrollDismissesKeyboard(.interactively)
                // The rows fade out under the top bar, as in Chat (`.tfade`).
                .overlay(alignment: .top) {
                    LinearGradient(colors: [Theme.Color.sheet.swiftUI, Theme.Color.sheet.swiftUI.opacity(0)], startPoint: .top, endPoint: .bottom)
                        .frame(height: Theme.Metric.paragraphGap * 2)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .padding(.top, Theme.Metric.statusBarHeight)
            .ignoresSafeArea(edges: .top)
            if showLicences {
                LicensesView { showLicences = false }
                    .transition(Motion.transition(.move(edge: .trailing)))
                    .zIndex(1)
            }
        }
        .animation(Motion.animation(.snappy(duration: 0.3)), value: showLicences)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings-root")
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { onBack() }
        .task {
            nameDraft = settings.macName
            fallbackDraft = settings.fallbackAddress
            await model.refreshNotificationState()
            await settings.load()
        }
        .onChange(of: model.client.map(ObjectIdentifier.init)) { Task { await settings.load() } }
        // A Rename from the row's menu changes the name outside the field: the field follows. Not while the field
        // itself is the source (the saved name is the typed text made clean; a typed space must stay in the field).
        .onChange(of: model.macNameOverride) { _, name in if ServerName.clean(nameDraft) != name { nameDraft = name ?? "" } }
        .confirmationDialog("Disconnect this iPhone from \(model.macName)?", isPresented: $askDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { Task { model.showSettings = false; await model.requestDisconnect() } }
            Button("Cancel", role: .cancel) {}
        }
    }

    // MARK: - Sections

    private var mac: some View {
        Group {
            SettingsSection("Mac")
            SettingsList {
                SettingsFieldRow(label: "Name", text: $nameDraft, placeholder: settings.macNamePlaceholder, id: "settings-name")
                    .onChange(of: nameDraft) { _, t in settings.macName = t }
                SettingsValueRow(label: "Address", value: settings.address, id: "settings-address")
                SettingsFieldRow(label: "Fallback address", text: $fallbackDraft, placeholder: "None", id: "settings-fallback", url: true)
                    .onSubmit { commitFallback() }
            }
            if let e = settings.nameError {
                SettingsNote(e, color: Theme.Color.red, id: "settings-name-error")
            }
            if let e = settings.fallbackError {
                SettingsNote(e, color: Theme.Color.red, id: "settings-fallback-error")
            } else if let notice = settings.app.fallbackNotice {
                SettingsNote(notice, color: Theme.Color.red, id: "settings-fallback-notice")
            } else if settings.app.usingFallback {
                SettingsNote("The app uses the fallback address now: the first address gave no answer.", color: Theme.Color.amber)
            } else {
                SettingsNote("The app tries the fallback address (an https address or another Tailscale address of the Mac) when the first address gives no answer two times in a row.")
            }
        }
    }

    private var connection: some View {
        Group {
            SettingsSection("Connection")
            SettingsList {
                // The facts of the link (they were in the sheet of the top line, which is a switcher now).
                ConnectionSheet.factRows(model)
                if let tailscale = model.tailscale {
                    TailscaleSignInView(tailscale: tailscale)     // the same switch as the Connection sheet
                } else {
                    VStack(alignment: .leading, spacing: Theme.Metric.stateSubTop) {
                        Text("Built-in Tailscale").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
                        Text("This build has no built-in Tailscale.").themeText(Theme.Text.kvValue).foregroundStyle(Theme.Color.sec.swiftUI)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("settings-tailscale")
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, Theme.Metric.listRowV)
                    .padding(.horizontal, Theme.Metric.listRowH)
                }
            }
            if model.tailscale != nil {
                SettingsNote("This app's build of Tailscale sends no logs to Tailscale: the library is built with the log upload left out.")
            }
        }
    }

    private var notifications: some View {
        Group {
            SettingsSection("Notifications")
            SettingsList {
                NotificationsRow(push: model.push)              // the same state and switch as the Connection sheet
                if settings.notificationState != model.push.rowText {
                    SettingsTextRow(settings.notificationState, color: Theme.Color.amber, id: "settings-push-state")
                }
                SettingsToggleRow(label: "Show message text", isOn: settings.showText, enabled: settings.showTextValue != nil && !settings.savingShowText,
                                  id: "settings-show-text") { on in Task { await settings.setShowText(on) } }
                if let e = settings.showTextError { SettingsTextRow(e, color: Theme.Color.red, id: "settings-show-text-error") }
                SettingsActionRow(title: settings.testing ? "Sending a test notification" : "Send a test notification", color: Theme.Color.accent,
                                  id: "settings-test") { Task { await settings.sendTest() } }
                    .disabled(settings.testing)
                ForEach(Array((settings.testResult ?? []).enumerated()), id: \.offset) { _, line in
                    SettingsTextRow(line, id: line)
                }
            }
            SettingsNote(settings.showText
                         ? "The text of a message passes through Apple's servers. Turn off \"Show message text\" to send only the title."
                         : "A notification shows only its title.")
            SettingsNote(SettingsModel.twoNotificationsText)
        }
    }

    private var chat: some View {
        Group {
            SettingsSection("Chat")
            SettingsList {
                HStack(alignment: .center) {
                    Text("Tool calls").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
                        .accessibilityIdentifier("settings-tool-calls")
                    Spacer(minLength: Theme.Metric.listRowH)
                    SettingsSegmented(items: [("hidden", "Hidden"), ("shown", "Shown")], selected: settings.toolCalls.rawValue,
                                      idPrefix: "settings-tool-calls") { id in settings.toolCalls = ToolCallsMode(rawValue: id) ?? .hidden }
                        .frame(width: Theme.Metric.settingsSegmentWidth)
                        .padding(.vertical, -Theme.Metric.listRowV / 2)
                }
                .padding(.vertical, Theme.Metric.listRowV)
                .padding(.horizontal, Theme.Metric.listRowH)
            }
            SettingsNote(settings.toolCalls == .shown ? "Each group of tool calls starts open." : "Each group of tool calls starts closed. A tap opens it.")
        }
    }

    private var about: some View {
        Group {
            SettingsSection("About")
            SettingsList {
                SettingsValueRow(label: "App version", value: settings.appVersion, id: "settings-app-version")
                SettingsValueRow(label: "Dispatch on the Mac", value: settings.macVersion, id: "settings-mac-version")
                if let u = settings.macUpdateText { SettingsTextRow(u, color: Theme.Color.amber, id: "settings-update") }
                SettingsActionRow(title: "Licences", color: Theme.Color.text, caret: true, id: "settings-licences") { showLicences = true }
                if let url = settings.webURL {
                    SettingsActionRow(title: "Open Dispatch in Safari", color: Theme.Color.accent, id: "settings-open-web") { openURL(url) }
                }
            }
            SettingsNote("Safari has the parts that this app does not: projects, files and the Settings pages of Dispatch.")
        }
    }

    /// The one action that ends the pairing, alone at the end of the page, with what it does to Tailscale.
    private var disconnect: some View {
        Group {
            Spacer().frame(height: Theme.Metric.sectionLabelTop)
            SettingsList {
                SettingsActionRow(title: "Disconnect this iPhone", color: Theme.Color.red, id: "settings-disconnect") { askDisconnect = true }
            }
            if model.tailscale != nil {
                // Multi-server review A9: the node stays while another server of the app needs it.
                SettingsNote(model.isLastServer()
                             ? "Disconnect this iPhone ends the pairing with \(model.macName) and signs this iPhone out of Tailscale."
                             : "Disconnect this iPhone ends the pairing with \(model.macName). Tailscale stays on for your other servers.")
            }
        }
    }

    /// The keyboard's Done. A page that closes saves nothing that was not submitted.
    private func commitFallback() {
        let text = fallbackDraft
        guard text != settings.fallbackAddress else { return }
        settings.submitFallback(text)
        if settings.fallbackError == nil { fallbackDraft = settings.fallbackAddress }
    }
}

// MARK: - The parts (those of the Connection sheet)

/// "‹ Chat": the top bar of a page (the Inbox's).
struct SettingsTopBar: View {
    let back: String
    let onBack: () -> Void

    var body: some View {
        HStack {
            Button(action: onBack) {
                HStack(spacing: Theme.Metric.backGap) {
                    IconView(.caretLeft, size: Theme.Metric.backIcon)
                    Text(back).themeText(Theme.Text.back)
                }
                .foregroundStyle(Theme.Color.accent.swiftUI)
                .frame(minHeight: Theme.Metric.roundButton)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(back)
            .accessibilityIdentifier("settings-back")
            Spacer(minLength: 0)
        }
        .padding(.leading, Theme.Metric.topBarLeading)
        .padding(.trailing, Theme.Metric.topBarTrailing)
        .frame(height: Theme.Metric.topBarHeight)
    }
}

/// A section label (`.slabel`).
struct SettingsSection: View {
    let text: String
    /// The room above the label: none for the first label under a sheet's grabber (the grabber has its own gap).
    var top: CGFloat = Theme.Metric.sectionLabelTop
    init(_ text: String, top: CGFloat = Theme.Metric.sectionLabelTop) { self.text = text; self.top = top }

    var body: some View {
        Text(text)
            .themeText(Theme.Text.sectionLabel)
            .foregroundStyle(Theme.Color.dim.swiftUI)
            .padding(EdgeInsets(top: top, leading: Theme.Metric.sectionLabelH,
                                bottom: Theme.Metric.sectionLabelBottom, trailing: Theme.Metric.sectionLabelH))
            .accessibilityAddTraits(.isHeader)
    }
}

/// A list box (`.list`): rows with a hairline between them.
struct SettingsList<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous)
        VStack(spacing: 0) {
            Group(subviews: content()) { rows in
                ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                    row.overlay(alignment: .top) {
                        if i > 0 { Rectangle().fill(Theme.Color.hair.swiftUI).frame(height: 1).offset(y: -0.5) }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.Color.listBg.swiftUI, in: shape)
        .overlay(shape.strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
    }
}

/// A label and a value (`.kv`); a nil value: the label alone.
struct SettingsValueRow: View {
    let label: String
    let value: String?
    let id: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // At the accessibility sizes the value goes under its label, at the full width.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .top))
        layout {
            Text(label).themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
            if !typeSize.isAccessibilitySize { Spacer(minLength: Theme.Metric.listRowH) }
            if let value {
                Text(value).themeText(Theme.Text.kvValue).foregroundStyle(Theme.Color.sec.swiftUI)
                    .themeLineLimit(1)
                    .minimumScaleFactor(0.7)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                    .accessibilityIdentifier(id)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, Theme.Metric.listRowV)
        .padding(.horizontal, Theme.Metric.listRowH)
    }
}

/// A label and a text field in the value's place.
struct SettingsFieldRow: View {
    let label: String
    @Binding var text: String
    let placeholder: String
    let id: String
    var url = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // At the accessibility sizes the field goes under its label, at the full width (else it has no room).
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .center))
        layout {
            Text(label).themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI).fixedSize()
            if !typeSize.isAccessibilitySize { Spacer(minLength: Theme.Metric.listRowH) }
            TextField(label, text: $text, prompt: Text(placeholder).foregroundStyle(Theme.Color.dim.swiftUI))
                .themeText(Theme.Text.kvValue)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .multilineTextAlignment(typeSize.isAccessibilitySize ? .leading : .trailing)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .keyboardType(url ? .URL : .default)
                .submitLabel(.done)
                .tint(Theme.Color.accent.swiftUI)
                .accessibilityLabel(label)
                .accessibilityIdentifier(id)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, Theme.Metric.listRowV)
        .padding(.horizontal, Theme.Metric.listRowH)
    }
}

/// A label and a switch (the switch takes the height of the label line, as in the Connection sheet).
struct SettingsToggleRow: View {
    let label: String
    let isOn: Bool
    let enabled: Bool
    let id: String
    let set: (Bool) -> Void

    var body: some View {
        HStack(alignment: .center) {
            Text(label).themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.text.swiftUI)
            Spacer(minLength: Theme.Metric.listRowH)
            Toggle(label, isOn: Binding(get: { isOn }, set: set))
                .labelsHidden()
                .tint(Theme.Color.accent.swiftUI)
                .disabled(!enabled)
                .padding(.vertical, -Theme.Metric.listRowV / 2)
                .accessibilityIdentifier(id)
        }
        .padding(.vertical, Theme.Metric.listRowV)
        .padding(.horizontal, Theme.Metric.listRowH)
    }
}

/// A row that is a button: its title in a colour, and a caret for a page.
struct SettingsActionRow: View {
    let title: String
    let color: UIColor
    var caret = false
    let id: String
    let run: () -> Void

    var body: some View {
        Button(action: run) {
            HStack {
                Text(title).themeText(Theme.Text.kvLabel).foregroundStyle(color.swiftUI)
                Spacer(minLength: Theme.Metric.listRowH)
                if caret { IconView(.caretRight, size: Theme.Metric.foldCaret).foregroundStyle(Theme.Color.dim.swiftUI) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, Theme.Metric.listRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityIdentifier(id)
    }
}

/// A line of text in a list (a state, an answer).
struct SettingsTextRow: View {
    let text: String
    let color: UIColor
    let id: String?

    init(_ text: String, color: UIColor = Theme.Color.sec, id: String? = nil) {
        self.text = text; self.color = color; self.id = id
    }

    var body: some View {
        Text(text)
            .themeText(Theme.Text.statSub)
            .foregroundStyle(color.swiftUI)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, Theme.Metric.listRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .accessibilityIdentifier(id ?? "")
    }
}

/// A note under a list (the Tailscale note of the Connection sheet).
struct SettingsNote: View {
    let text: String
    let color: UIColor
    let id: String?

    init(_ text: String, color: UIColor = Theme.Color.dim, id: String? = nil) {
        self.text = text; self.color = color; self.id = id
    }

    var body: some View {
        Text(text)
            .themeText(Theme.Text.meta)
            .foregroundStyle(color.swiftUI)
            .fixedSize(horizontal: false, vertical: true)
            .padding(EdgeInsets(top: Theme.Metric.sectionLabelBottom, leading: Theme.Metric.sectionLabelH, bottom: 0, trailing: Theme.Metric.sectionLabelH))
            .accessibilityIdentifier(id ?? "")
    }
}

/// Two or three choices (`.seg` of the model sheet).
struct SettingsSegmented: View {
    let items: [(id: String, label: String)]
    let selected: String
    let idPrefix: String
    let pick: (String) -> Void

    var body: some View {
        HStack(spacing: 0) {
            ForEach(items, id: \.id) { item in
                let on = item.id == selected
                Button { if !on { pick(item.id) } } label: {
                    Text(item.label)
                        .themeText(Theme.Text.segment)
                        .foregroundStyle((on ? Theme.Color.text : Theme.Color.sec).swiftUI)
                        .themeLineLimit(1)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: Theme.Metric.segmentHeight)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: Theme.Metric.segmentRadius, style: .continuous)
                                    .fill(Theme.Color.segOn.swiftUI)
                                    .overlay(RoundedRectangle(cornerRadius: Theme.Metric.segmentRadius, style: .continuous).strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
                                    .shadow(color: Theme.Color.segOnShadow.swiftUI, radius: Theme.Metric.segOnShadowRadius, y: Theme.Metric.segOnShadowY)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.label)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("\(idPrefix)-\(item.id)")
            }
        }
        .padding(Theme.Metric.segmentedPadding)
        .background(RoundedRectangle(cornerRadius: Theme.Metric.segmentedRadius, style: .continuous).fill(Theme.Color.segmentedBg.swiftUI))
    }
}

extension Theme.Metric {
    /// The width of the Hidden/Shown control in the "Tool calls" row.
    static let settingsSegmentWidth: CGFloat = 176
}
