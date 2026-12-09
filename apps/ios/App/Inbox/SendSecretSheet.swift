import SwiftUI
import UIKit
import DispatchKit

// Inbox → Send a secret (packages/plugins/previews/web.js, SendSecret): a name, the value, "For" (a project, then a
// thread of it or the whole project) and "Let the thread read it". Send posts it once; the sheet then shows the
// 6-character ID with Copy, and the line to give the thread. The value is cleared from memory at the send and when
// the sheet closes; it is never in the cache, a log or a scene, and the field does not learn it.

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

    @ObservationIgnored private let api: SecretsAPI
    @ObservationIgnored private let projects: () async throws -> ProjectsPage

    init(api: SecretsAPI, projects: @escaping () async throws -> ProjectsPage) {
        self.api = api
        self.projects = projects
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
        switch SecretRequest.make(name: name, value: value, projectId: projectId, threadId: threadId, allowReveal: allowReveal) {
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
        value = ""; name = ""; threadId = nil; allowReveal = false; error = nil; made = nil
    }
}

/// The value field: a `UITextField` with secure entry and a "Show" toggle. It offers no autocorrection, no spell
/// check, no prediction and no smart punctuation, so the keyboard learns nothing, and no password content type (the
/// web marks its field for password managers to ignore). Secure entry also turns off dictation and keyboard learning.
struct SecretValueField: UIViewRepresentable {
    @Binding var text: String
    var shown: Bool

    static func makeTextField() -> UITextField {
        let f = UITextField()
        f.isSecureTextEntry = true
        f.autocorrectionType = .no
        f.spellCheckingType = .no
        f.autocapitalizationType = .none
        f.smartQuotesType = .no
        f.smartDashesType = .no
        f.smartInsertDeleteType = .no
        f.inlinePredictionType = .no
        f.keyboardType = .asciiCapable
        f.textContentType = .oneTimeCode
        f.writingToolsBehavior = .none
        f.font = Theme.Text.command.font()
        f.textColor = Theme.Color.text
        f.tintColor = Theme.Color.accent
        f.attributedPlaceholder = NSAttributedString(string: "Paste the value", attributes: [.foregroundColor: Theme.Color.dim, .font: Theme.Text.itemField.font()])
        f.accessibilityLabel = "Value"
        f.accessibilityIdentifier = "secret-value-field"
        return f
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
        if f.isSecureTextEntry == shown {
            // A secure field clears itself at the next key after a toggle: set the text again to keep it.
            let t = f.text
            f.isSecureTextEntry = !shown
            f.text = ""; f.text = t
        }
        if f.text != text { f.text = text }
    }

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var text: Binding<String>
        init(text: Binding<String>) { self.text = text }
        @MainActor @objc func changed(_ f: UITextField) { text.wrappedValue = f.text ?? "" }
        func textFieldShouldReturn(_ f: UITextField) -> Bool { f.resignFirstResponder(); return true }
    }
}

/// The sheet of Send a secret.
struct SendSecretSheet: View {
    @State private var model: SendSecretModel
    @State private var shown = false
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
        }
        .task(id: reload) { await model.loadProjects() }
        .onDisappear { model.close(); shown = false }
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
            Button { close() } label: { RoundIcon(icon: .x) }.buttonStyle(.plain).accessibilityLabel("Close")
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
                    SecretValueField(text: $model.value, shown: shown)
                    Button { shown.toggle() } label: {
                        IconView(shown ? .eyeSlash : .eye, size: Theme.Metric.itemCopyIcon + 2).foregroundStyle(Theme.Color.sec.swiftUI)
                            .frame(width: Theme.Metric.copyPillHeight, height: Theme.Metric.copyPillHeight).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(shown ? "Hide the value" : "Show the value")
                }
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
                    .lineLimit(1)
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

    private func field<Content: View>(_ label: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Theme.Metric.sectionLabelBottom) {
            Text(label).themeText(Theme.Text.itemLabel).foregroundStyle(Theme.Color.sec.swiftUI).accessibilityHidden(true)
            content()
                .padding(.horizontal, Theme.Metric.commandCardLeading)
                .frame(height: Theme.Metric.itemFieldHeight)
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
        shown = false
        onClose()
    }
}
