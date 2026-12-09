import SwiftUI
import UIKit
import DispatchKit

// Inbox → Send a secret (packages/plugins/previews/web.js, SendSecret): a name, the value, "For" (a project, then a
// thread of it or the whole project) and "Let the thread read it". Send posts it once; the sheet then shows the
// 6-character ID with Copy, and the line to give the thread. The value is cleared from memory at a send that
// succeeded, at Cancel and when the sheet closes, and 60 s after the app went to the background; it is never in the
// cache, a log or a scene, and the field does not learn it. A cover hides the sheet while the scene is not active, and
// a recording or a mirror of the screen never sees the value in plain text.

extension ClientBox: SecretsAPI {
    func sendSecret(_ request: SecretRequest) async throws -> SecretRecord { try await client().sendSecret(request) }
}

@MainActor @Observable final class SendSecretModel {
    var name = ""
    /// The value, only until the send (or the close).
    var value = ""
    var projectId: String?
    /// Nil: any thread of the project.
    var threadId: String?
    var allowReveal = false
    private(set) var busy = false
    private(set) var error: String?
    private(set) var made: SecretRecord?
    private(set) var page: ProjectsPage?
    /// The eye of the value field: on, the field is plain text.
    private(set) var shown = false
    /// True while the screen is recorded or mirrored.
    private(set) var captured = false
    /// The eye was tapped while the screen is recorded: the sheet says why nothing shows.
    private(set) var captureNotice = false

    @ObservationIgnored private let api: SecretsAPI
    @ObservationIgnored private let projects: () async throws -> ProjectsPage
    @ObservationIgnored private let sleep: @Sendable (Duration) async -> Void
    @ObservationIgnored private var backgroundClear: Task<Void, Never>?

    init(api: SecretsAPI, projects: @escaping () async throws -> ProjectsPage,
         sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }) {
        self.api = api
        self.projects = projects
        self.sleep = sleep
    }

    /// The value is in plain text on screen.
    var revealed: Bool { shown && !captured }

    /// The eye. While the screen is recorded it shows nothing and says why.
    func toggleShown() {
        if captured { shown = false; captureNotice = true; return }
        shown.toggle()
    }

    /// A key or a paste in the value field: the field keeps what the web's field keeps (no line breaks).
    func typed(_ text: String) { value = SecretRequest.fieldValue(text) }

    func captureChanged(_ on: Bool) {
        captured = on
        if on { if shown { captureNotice = true }; shown = false } else { captureNotice = false }
    }

    /// The background turns the eye off at once and clears the value after 60 s there. The 60 s let the owner go to a
    /// password manager to copy a second part of the value and come back; a longer stay ends the value. Back in front
    /// before then, the value stays (in memory only).
    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            backgroundClear?.cancel(); backgroundClear = nil
        case .inactive:
            break                                               // the sheet's cover is up; nothing else changes
        default:
            shown = false
            guard backgroundClear == nil else { return }
            let sleep = sleep
            backgroundClear = Task { [weak self] in
                await sleep(.seconds(Theme.Metric.itemSecretFieldBackgroundSeconds))
                guard !Task.isCancelled, let self else { return }
                self.value = ""
                self.backgroundClear = nil
            }
        }
    }

    var ready: Bool { !itemTrim(name).isEmpty && !value.isEmpty && projectId != nil && !busy }

    var projectName: String? { page?.projects.first { $0.id == projectId }?.name }
    var threadName: String? { page?.threads.first { $0.id == threadId }?.label }
    var threadsOfProject: [PaneThread] { page?.threads.filter { $0.project == projectId } ?? [] }

    /// The scope line of the web form.
    var scope: String? {
        guard projectId != nil else { return nil }
        if threadId != nil { return "For \(threadName.map { "\($0), " } ?? "")this thread only." }
        return "For any thread of \(projectName ?? "this project")."
    }

    func loadProjects() async {
        guard let p = try? await projects() else { return }
        page = p
        if projectId == nil, p.projects.count == 1 { projectId = p.projects[0].id }
    }

    func pick(project: String) { projectId = project; threadId = nil }

    func send() async {
        guard !busy else { return }
        switch SecretRequest.make(name: name, value: SecretRequest.fieldValue(value), projectId: projectId, threadId: threadId, allowReveal: allowReveal) {
        case .failure(let e):
            error = e.text
        case .success(var request):
            busy = true; error = nil
            defer { busy = false }
            do {
                let record = try await api.sendSecret(request)
                value = ""                       // the value leaves the phone at once
                request.value = ""
                made = record
            } catch DaemonError.http(_, let e, _) {
                request.value = ""
                error = e
            } catch {
                request.value = ""
                self.error = "Could not send the secret. Check the connection to the Mac and try again."
            }
        }
    }

    /// The sheet closes: nothing of the form stays.
    func close() {
        backgroundClear?.cancel(); backgroundClear = nil
        value = ""; name = ""; threadId = nil; allowReveal = false; error = nil; made = nil; shown = false; captureNotice = false
    }

    /// Cancel (the close button of the form): the value goes at once.
    func cancel() { close() }
}

/// The value field: a `UITextField`. With the eye off it is a secure field (iOS gives it the system keyboard, no
/// dictation and no keyboard learning). With the eye on it is plain text that offers no autocorrection, no spell
/// check, no prediction, no smart punctuation and no content type (`oneTimeCode` would offer SMS codes; a password
/// type would offer to save it). The web's field takes any character, so the keyboard is the default one. A paste
/// with line breaks keeps what the web's `<input>` keeps (`SecretRequest.fieldValue`).
///
/// The text is a `Binding`: with a plain value and a closure in its place, iOS put up "Save Password?" after a send
/// (seen on the simulator, iOS 26; the binding gives no prompt), which would offer to keep the secret in the Keychain.
/// `InboxDetailUITests.testSendASecretShowsTheID` fails when the prompt comes back.
struct SecretValueField: UIViewRepresentable {
    @Binding var text: String
    var shown: Bool

    static func makeTextField() -> UITextField {
        let f = UITextField()
        f.autocorrectionType = .no
        f.spellCheckingType = .no
        f.autocapitalizationType = .none
        f.smartQuotesType = .no
        f.smartDashesType = .no
        f.smartInsertDeleteType = .no
        f.inlinePredictionType = .no
        f.keyboardType = .default
        f.textContentType = nil
        f.writingToolsBehavior = .none
        f.font = Theme.Text.command.font()
        f.adjustsFontForContentSizeCategory = true
        f.textColor = Theme.Color.text
        f.tintColor = Theme.Color.accent
        f.attributedPlaceholder = NSAttributedString(string: "Paste the value", attributes: [.foregroundColor: Theme.Color.dim, .font: Theme.Text.itemField.font()])
        f.accessibilityLabel = "Value"
        f.accessibilityIdentifier = "secret-value-field"
        apply(f, shown: false)
        return f
    }

    /// The eye: secure entry off only while the value shows. A secure field clears itself at the next key after a
    /// toggle, so the text is set again to keep it.
    static func apply(_ f: UITextField, shown: Bool) {
        guard f.isSecureTextEntry == shown else { return }
        let t = f.text
        f.isSecureTextEntry = !shown
        f.text = ""; f.text = t
    }

    func makeUIView(context: Context) -> UITextField {
        let f = Self.makeTextField()
        f.delegate = context.coordinator
        f.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .editingChanged)
        f.setContentHuggingPriority(.defaultLow, for: .horizontal)
        f.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return f
    }

    func updateUIView(_ f: UITextField, context: Context) {
        Self.apply(f, shown: shown)
        if f.text != text { f.text = text }
    }

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var text: Binding<String>
        init(text: Binding<String>) { self.text = text }
        @MainActor @objc func changed(_ f: UITextField) {
            let clean = SecretRequest.fieldValue(f.text ?? "")
            if f.text != clean { f.text = clean }
            text.wrappedValue = clean
        }
        func textFieldShouldReturn(_ f: UITextField) -> Bool { f.resignFirstResponder(); return true }
    }
}

/// The sheet of Send a secret.
struct SendSecretSheet: View {
    @State private var model: SendSecretModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    /// Changes when the client comes or changes: the projects load again.
    let reload: ObjectIdentifier?
    let onClose: () -> Void

    init(api: SecretsAPI, projects: @escaping () async throws -> ProjectsPage, reload: ObjectIdentifier? = nil, onClose: @escaping () -> Void) {
        _model = State(initialValue: SendSecretModel(api: api, projects: projects))
        self.reload = reload
        self.onClose = onClose
    }

    var body: some View {
        ZStack(alignment: .top) {
            Theme.Color.sheet.swiftUI.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
                    header
                    if let made = model.made { sent(made) } else { form }
                }
                .padding(.horizontal, Theme.Metric.sheetPaddingH)
                .padding(.top, Theme.Metric.sheetPaddingTop + Theme.Metric.itemGap)
                .padding(.bottom, Theme.Metric.sheetPaddingBottom)
            }
            .scrollDismissesKeyboard(.interactively)
            if scenePhase != .active { SecretPrivacyCover() }
        }
        .background(SecretCaptureReader { model.captureChanged($0) }.frame(width: 0, height: 0))
        .task(id: reload) { await model.loadProjects() }
        .onChange(of: scenePhase) { _, p in model.scenePhaseChanged(p) }
        .onDisappear { model.close() }
        .presentationDetents([.large])
        .presentationCornerRadius(Theme.Metric.sheetTopRadius)
        .presentationBackground(Theme.Color.sheet.swiftUI)
        .preferredColorScheme(.dark)
    }

    private var header: some View {
        HStack(spacing: Theme.Metric.roundButtonGap) {
            IconView(.lock, size: Theme.Metric.fabIcon).foregroundStyle(Theme.Color.accent.swiftUI)
            Text(model.made == nil ? "Send a secret" : "Secret sent")
                .themeText(Theme.Text.sheetTitle).foregroundStyle(Theme.Color.text.swiftUI)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            Button { model.cancel(); onClose() } label: { RoundIcon(icon: .x) }.buttonStyle(.plain).accessibilityLabel("Close")
        }
    }

    // MARK: The form

    private var form: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            Text("Give a thread a password, token or key without the chat. The thread gets a short ID; the value stays on the Mac.")
                .themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.sec.swiftUI)
            field("Name") {
                TextField("", text: $model.name, prompt: Text("Stripe key").foregroundStyle(Theme.Color.dim.swiftUI))
                    .themeText(Theme.Text.itemField)
                    .foregroundStyle(Theme.Color.text.swiftUI)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.sentences)
                    .accessibilityLabel("Name")
                    .accessibilityIdentifier("secret-name-field")
            }
            field("Value") {
                HStack(spacing: Theme.Metric.itemCardGap) {
                    SecretValueField(text: Binding(get: { model.value }, set: { model.typed($0) }), shown: model.revealed)
                    Button { model.toggleShown() } label: {
                        IconView(model.revealed ? .eyeSlash : .eye, size: Theme.Metric.itemCopyIcon + 2).foregroundStyle(Theme.Color.sec.swiftUI)
                            .frame(width: Theme.Metric.copyPillHeight, height: Theme.Metric.copyPillHeight).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(model.revealed ? "Hide the value" : "Show the value")
                    .accessibilityIdentifier("secret-eye")
                }
            }
            if model.captured && model.captureNotice {
                ItemHint(text: SecretCapture.text).accessibilityIdentifier("secret-captured")
            }
            field("For") { forMenu }
            if let scope = model.scope { ItemHint(text: scope).accessibilityIdentifier("secret-scope") }
            Toggle(isOn: $model.allowReveal) {
                VStack(alignment: .leading, spacing: Theme.Metric.previewTop) {
                    Text("Let the thread read it").themeText(Theme.Text.itemLabel).foregroundStyle(Theme.Color.text.swiftUI)
                    Text(model.allowReveal ? "The thread may get the value itself." : "Off: the thread can only write it to a file or to Doppler.")
                        .themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.sec.swiftUI)
                }
            }
            .tint(Theme.Color.accent.swiftUI)
            if let e = model.error {
                Text(e).themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.red.swiftUI).accessibilityIdentifier("secret-error")
            }
            HStack(spacing: Theme.Metric.itemCardGap) {
                ItemButton(title: model.busy ? "Sending…" : "Send", icon: .lock) { Task { await model.send() } }
                    .disabled(!model.ready)
                    .opacity(model.ready ? 1 : 0.5)
                    .accessibilityIdentifier("secret-send")
                Text("One use. Gone after 24 hours.").themeText(Theme.Text.itemHint).foregroundStyle(Theme.Color.dim.swiftUI)
            }
        }
    }

    private var forMenu: some View {
        Menu {
            ForEach(model.page?.projects ?? []) { p in
                Button(p.name) { model.pick(project: p.id) }
            }
            if model.projectId != nil && !model.threadsOfProject.isEmpty {
                Divider()
                Button("The whole project") { model.threadId = nil }
                ForEach(model.threadsOfProject) { t in
                    Button(t.label) { model.threadId = t.id }
                }
            }
        } label: {
            HStack {
                Text(forLabel)
                    .themeText(Theme.Text.itemField)
                    .foregroundStyle((model.projectId == nil ? Theme.Color.dim : Theme.Color.text).swiftUI)
                    .themeLineLimit(1)
                Spacer(minLength: 0)
                IconView(.caretDown, size: Theme.Metric.itemCopyIcon).foregroundStyle(Theme.Color.sec.swiftUI)
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel("For, \(forLabel)")
        .accessibilityIdentifier("secret-for")
    }

    private var forLabel: String {
        guard let p = model.projectName else { return model.page == nil ? "Loading the projects…" : "Choose a project" }
        return model.threadName.map { "\(p) · \($0)" } ?? "\(p) · The whole project"
    }

    /// The mockup's height, or more at the large text sizes: the line of the field's font and its padding (Task 34).
    private var fieldHeight: CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        let line = max(Theme.Text.command.font(compatibleWith: traits).lineHeight, Theme.Text.itemField.font(compatibleWith: traits).lineHeight)
        return max(Theme.Metric.itemFieldHeight, ceil(line) + Theme.Metric.listRowV * 2)
    }

    private func field<Content: View>(_ label: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Theme.Metric.sectionLabelBottom) {
            Text(label).themeText(Theme.Text.itemLabel).foregroundStyle(Theme.Color.sec.swiftUI).accessibilityHidden(true)
            content()
                .padding(.horizontal, Theme.Metric.commandCardLeading)
                // At the large text sizes the field grows with its text (Task 34); else it has the mockup's height.
                .frame(height: fieldHeight)
                .background(RoundedRectangle(cornerRadius: Theme.Metric.itemFieldRadius, style: .continuous).fill(Theme.Color.surface.swiftUI))
                .overlay(RoundedRectangle(cornerRadius: Theme.Metric.itemFieldRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: Theme.Metric.hairline))
        }
    }

    // MARK: After Send

    private func sent(_ made: SecretRecord) -> some View {
        VStack(alignment: .leading, spacing: Theme.Metric.itemGap) {
            Text("Give the thread this ID. It works once, for 24 hours. The value is not shown again.")
                .themeText(Theme.Text.itemNote).foregroundStyle(Theme.Color.body.swiftUI)
            ItemCard {
                Text(made.id)
                    .themeText(Theme.Text.itemSecretId)
                    .foregroundStyle(Theme.Color.text.swiftUI)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Theme.Metric.itemCardGap)
                    .accessibilityLabel(made.id.map(String.init).joined(separator: " "))
                    .accessibilityIdentifier("secret-id")
            }
            HStack(spacing: Theme.Metric.itemCardGap) {
                CopyPill(text: made.id, label: "Copy ID")
                CopyPill(text: made.line, label: "Copy line")
            }
            ItemCard {
                Text(made.line).themeText(Theme.Text.cwd).foregroundStyle(Theme.Color.sec.swiftUI).textSelection(.enabled)
            }
            ItemButton(title: "Done") { close() }
        }
    }

    private func close() {
        model.close()
        onClose()
    }
}
