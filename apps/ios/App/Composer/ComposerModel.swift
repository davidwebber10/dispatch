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
    var hasContent: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty }

    /// The attachments of the next message (Task 24), in the order they were added.
    private(set) var attachments: [Attachment] = []
    /// Images that are being converted to JPEG; a send waits for none.
    private(set) var converting = 0

    /// The voice button's action (Task 29 sets it).
    @ObservationIgnored var onTalk: (() -> Void)?

    @ObservationIgnored let chat: ChatStore
    @ObservationIgnored let api: ChatAPI
    @ObservationIgnored private let cache: ChatCache
    @ObservationIgnored private let draftDelay: Duration
    @ObservationIgnored private var draftTask: Task<Void, Never>?
    @ObservationIgnored private var sending = false

    convenience init(model: AppModel) {
        self.init(chat: model.chat, api: model.composerAPI, cache: model.composerCache)
        // MARK: Voice
        onTalk = { [weak self, weak model] in model?.voice.talk(project: self?.project?.id) }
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

    // MARK: Notifications
    /// A Reply from a notification changed the draft in the cache (Task 31, `ReplyHandler`): the box takes it.
    func reloadDraft() {
        draftTask?.cancel()
        draftTask = nil
        text = cache.value(Self.draftKey) ?? ""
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

    // MARK: - Attachments

    static let unreadableImageText = "This image cannot be read."

    /// Adds an item from Photos, the camera, Files or a paste. The check runs here, before any upload: a refused
    /// item is not added and the notice says why. An image of another type becomes a JPEG off the main thread.
    func add(data: Data, name: String, mediaType: String) {
        switch AttachmentRules.check(mediaType: mediaType, bytes: data.count) {
        case .refused(let why):
            say(why, error: true)
        case .image:
            append(Attachment(id: UUID(), name: name, mediaType: mediaType.lowercased(), data: data, isImage: true))
        case .file:
            append(Attachment(id: UUID(), name: name, mediaType: mediaType.lowercased(), data: data, isImage: false))
        case .convertToJPEG:
            converting += 1
            Task {
                let jpeg = await Task.detached(priority: .userInitiated) { ImageConverter.jpeg(from: data, maxBytes: AttachmentRules.maxImageBytes) }.value
                converting -= 1
                guard let jpeg else {
                    say(ImageConverter.canRead(data) ? AttachmentRules.imageTooBigText : Self.unreadableImageText, error: true)
                    return
                }
                let base = (name as NSString).deletingPathExtension
                append(Attachment(id: UUID(), name: "\(base.isEmpty ? "image" : base).jpg", mediaType: "image/jpeg", data: jpeg, isImage: true))
            }
        }
    }

    func remove(_ id: UUID) {
        attachments.removeAll { $0.id == id }
    }

    /// A refusal from a picker (a file that cannot be read, no camera).
    func refuse(_ why: String) { say(why, error: true) }

    private func append(_ a: Attachment) {
        if let why = AttachmentRules.totalRefusal(current: attachments.reduce(0) { $0 + $1.data.count }, adding: a.data.count) {
            say(why, error: true)
            return
        }
        notice = nil
        attachments.append(a)
    }

    // MARK: - Submit

    /// A slash command runs here; a message is sent (Task 26 moves the send to the Outbox).
    func submit() async {
        let raw = text
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!t.isEmpty || !attachments.isEmpty), !sending, converting == 0 else { return }
        notice = nil
        if attachments.isEmpty {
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
                let s = chat.settings
                switch ChatModelCatalog.resolveModel(m, in: ChatModelCatalog.models(harness: s?.harness ?? "claude", defaultModel: s?.defaultModel ?? "")) {
                case .success(let id): await change(SettingsPatch(model: .some(id)), typed: raw)
                case .failure(let r): say("Model change refused: \(r.text)", error: true)
                }
                return
            case .effort(let e?)?:
                let s = chat.settings
                switch ChatModelCatalog.resolveEffort(e, levels: ChatModelCatalog.efforts(harness: s?.harness ?? "claude", model: s?.model)) {
                case .success(let level): await change(SettingsPatch(effort: .some(level)), typed: raw)
                case .failure(let r): say("Model change refused: \(r.text)", error: true)
                }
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
        let items = attachments
        sending = true
        setText("")
        project = nil
        attachments = []
        defer { sending = false }
        // Base64 of up to 36 MB is not work for the main thread.
        let (images, files) = await Task.detached(priority: .userInitiated) { Self.encode(items) }.value
        do {
            _ = try await api.send(SendBody(text: t, project: proj?.id, images: images, files: files, clientId: nil))
        } catch {
            let now = text
            setText(now.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? raw : "\(raw) \(now)")
            project = project ?? proj
            attachments = items + attachments
            say("Send failed: \(Self.errorText(error))", error: true)
        }
    }

    nonisolated static func encode(_ items: [Attachment]) -> ([SendImage], [SendFile]) {
        let images = items.filter(\.isImage).map { SendImage(media_type: $0.mediaType, data: $0.data.base64EncodedString()) }
        let files = items.filter { !$0.isImage }.map { SendFile(name: $0.name, media_type: $0.mediaType, data: $0.data.base64EncodedString()) }
        return (images, files)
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
