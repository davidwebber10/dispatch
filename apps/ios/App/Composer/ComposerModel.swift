import Foundation
import Observation
import DispatchKit

/// The composer of Chat (screen 1): the text and its draft, the project pick, the slash commands and the
/// right button. The rules are those of the web Chat composer (EndlessColumn.tsx, useSlashMenu.tsx).
///
/// Typing stays instant: a key press only sets `text`. The draft is written to the cache 300 ms after
/// the last key, and when the app goes to the background. The draft is never written to a log.
@MainActor @Observable final class ComposerModel {
    /// The cache key of the draft (Task 31 adds a failed Reply to it).
    nonisolated static let draftKey = "draft"
    static let savedNote = "Saved for all of Chat. Applies from the next message."

    var text: String { didSet { if text != oldValue { textChanged() } } }
    /// The project of the next message; nil is "No project".
    var project: ProjectStatus?
    private(set) var projects: [ProjectStatus] = []
    /// A line over the text: why a command or a send was refused, or that a change was saved.
    private(set) var notice: String?
    private(set) var noticeIsError = false
    /// `/model` or `/effort` with no argument opens the model sheet (Task 25).
    var showModelSheet = false

    enum RightButton { case voice, send, stop }
    /// stop: the turn runs and there is nothing to send. send: there is text or an attachment. Else voice.
    var rightButton: RightButton {
        if hasContent { return .send }
        switch chat.turn.status {
        case .running, .waiting: return .stop
        default: return .voice
        }
    }

    /// There is a text or an attachment to send.
    var hasContent: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !extraContent.isEmpty }

    /// The voice button's action (Task 29 sets it).
    @ObservationIgnored var onTalk: (() -> Void)?

    @ObservationIgnored let chat: ChatStore
    @ObservationIgnored let api: ChatAPI
    @ObservationIgnored private let cache: ChatCache
    @ObservationIgnored private let draftDelay: Duration
    @ObservationIgnored private var draftTask: Task<Void, Never>?
    @ObservationIgnored private var sending = false
    /// The attachments (Task 24 fills it); a placeholder so that `hasContent` has one rule.
    var extraContent: [Int] { [] }

    convenience init(model: AppModel) {
        self.init(chat: model.chat, api: model.composerAPI, cache: model.composerCache)
    }

    init(chat: ChatStore, api: ChatAPI, cache: ChatCache, draftDelay: Duration = .milliseconds(300)) {
        self.chat = chat
        self.api = api
        self.cache = cache
        self.draftDelay = draftDelay
        text = cache.value(Self.draftKey) ?? ""
    }

    // MARK: - Draft

    /// Writes the draft now (the app goes to the background). An empty box deletes it.
    func saveDraft() {
        draftTask?.cancel()
        draftTask = nil
        cache.set(Self.draftKey, text.isEmpty ? nil : text)
    }

    private func textChanged() {
        if notice != nil { notice = nil }
        draftTask?.cancel()
        let delay = draftDelay
        draftTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            self?.saveDraft()
        }
    }

    // MARK: - Projects

    /// `GET /api/endless/projects`: the names of the project pick.
    func loadProjects() async {
        guard let page = try? await api.projects() else { return }
        projects = page.projects
        if let p = project, !projects.contains(where: { $0.id == p.id }) { project = nil }
    }

    // MARK: - Submit

    /// A slash command runs here; a message is sent (Task 26 moves the send to the Outbox).
    func submit() async {
        let raw = text
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!t.isEmpty || !extraContent.isEmpty), !sending else { return }
        notice = nil
        if extraContent.isEmpty {
            if let refusal = slashRefusal(t) { say(refusal, error: true); return }
            switch parseSlash(t) {
            case .stop?:
                setText("")
                await stop()
                return
            case .model(nil)?, .effort(nil)?:
                setText("")
                showModelSheet = true
                return
            case .model(let m?)?:
                await change(SettingsPatch(model: .some(m)), typed: raw)
                return
            case .effort(let e?)?:
                await change(SettingsPatch(effort: .some(e)), typed: raw)
                return
            default:
                break
            }
        }
        await send(text: t, raw: raw)
    }

    /// The stop button and `/stop`: `POST /api/endless/stop`. A 409 (no turn runs) is not an error.
    func stop() async {
        do { try await api.stop() } catch DaemonError.http(status: 409, _) {} catch { say("Stop failed: \(Self.errorText(error))", error: true) }
    }

    /// The right button.
    func tapRightButton() async {
        switch rightButton {
        case .send: await submit()
        case .stop: await stop()
        case .voice: onTalk?()
        }
    }

    func clearNotice() { notice = nil }

    // MARK: - Inside

    /// A model or effort change from a typed command. The text goes when the change is saved; a refusal keeps it.
    func change(_ patch: SettingsPatch, typed: String? = nil) async {
        do {
            try await chat.saveSettings(patch)
            if typed != nil, text == typed { setText("") }
            say(Self.savedNote, error: false)
        } catch {
            say("Model change refused: \(Self.errorText(error))", error: true)
        }
    }

    /// Until Task 26: the send itself. The box is cleared at once; a failure puts the text back and says why.
    private func send(text t: String, raw: String) async {
        let proj = project
        sending = true
        setText("")
        project = nil
        defer { sending = false }
        do {
            _ = try await api.send(SendBody(text: t, project: proj?.id, images: [], files: [], clientId: nil))
        } catch {
            let now = text
            setText(now.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? raw : "\(raw) \(now)")
            project = project ?? proj
            say("Send failed: \(Self.errorText(error))", error: true)
        }
    }

    private func setText(_ value: String) {
        text = value
        saveDraft()
    }

    private func say(_ text: String, error: Bool) {
        notice = text
        noticeIsError = error
    }

    static func errorText(_ error: Error) -> String {
        switch error {
        case DaemonError.http(_, let e): return e
        case DaemonError.unreachable: return "the Mac does not answer"
        case DaemonError.badAnswer: return "the answer of the Mac cannot be read"
        default: return error.localizedDescription
        }
    }
}
