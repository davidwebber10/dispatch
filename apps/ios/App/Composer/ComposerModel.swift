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
    /// Images that wait for their conversion or are in it; a send waits for none.
    private(set) var converting = 0
    /// The last image conversion: the next one waits for it (one decode at a time).
    @ObservationIgnored private var conversions: Task<Void, Never>?
    @ObservationIgnored private let convert: @Sendable (Data, String) -> ImageConverter.Prepared

    /// The voice button's action (Task 29 sets it).
    @ObservationIgnored var onTalk: (() -> Void)?

    // MARK: Dictation
    /// The microphone button: record, then the Mac gives back the text, which goes into the draft at the caret.
    @ObservationIgnored let dictation: DictationModel
    /// The caret of the text view (the text view writes it; a dictation reads it and sets the next one).
    @ObservationIgnored let caret = CaretBox()
    /// A voice call is on (the microphone is the call's). The app reads the voice session; tests set their own.
    @ObservationIgnored var isCallLive: () -> Bool = { false }

    @ObservationIgnored let chat: ChatStore
    @ObservationIgnored let api: ChatAPI
    @ObservationIgnored private let cache: ChatCache
    @ObservationIgnored private let draftDelay: Duration
    @ObservationIgnored private var draftTask: Task<Void, Never>?
    /// True from the tap on Send until the send's Outbox file is on the disk: the saved draft keeps the text until then.
    @ObservationIgnored private var draftHeld = false
    @ObservationIgnored private var sending = false
    /// The sends (Task 26): a message goes here, never to `api.send` directly.
    @ObservationIgnored let outbox: Outbox
    /// The background tasks that keep a send going when the phone is locked (R2; tests give a stand-in).
    @ObservationIgnored private let tasks: BackgroundTasks
    /// The tap on Send (the send budget's clock starts) and the send in the Outbox (the transcript draws it now).
    @ObservationIgnored var onSubmit: (() -> Void)?
    @ObservationIgnored var onEnqueued: (() -> Void)?

    convenience init(model: AppModel) {
        self.init(chat: model.chat, api: model.composerAPI, cache: model.composerCache, outbox: model.outbox, dictation: Self.dictation(model))
        onSubmit = { [weak model] in model?.chatBridge.submitted() }
        onEnqueued = { [weak model] in model?.chatBridge.sent() }
        // MARK: Voice
        onTalk = { [weak self, weak model] in model?.voice.talk(project: self?.project?.id) }
        // MARK: Dictation
        isCallLive = { [weak model] in model?.voice.session.isLive ?? false }
        model.cancelDictation = { [weak self] in self?.dictation.abandon() }     // a switch to another server
    }

    /// `outbox` nil: an Outbox of its own in a new temporary folder (tests).
    /// `convert`: what each image goes through before it is attached (tests give their own).
    // MARK: Dictation
    /// The dictation of the app: the routes on the client of the moment (through `DaemonClient`, never a session of its
    /// own), and the microphone; a scene records nothing (no permission prompt in a screen test).
    static func dictation(_ model: AppModel) -> DictationModel {
        let api = ClientDictationAPI(client: { @MainActor [weak model] in model?.client })
        #if DEBUG
        if model.environment.isScene { return DictationModel(recorder: SceneDictationRecorder(), api: api) }
        #endif
        return DictationModel(recorder: AudioDictationRecorder(), api: api)
    }

    /// `dictation` nil: one on the app's microphone with no Mac (tests that do not dictate).
    init(chat: ChatStore, api: ChatAPI, cache: ChatCache, outbox: Outbox? = nil, tasks: BackgroundTasks = LiveBackgroundTasks(), draftDelay: Duration = .milliseconds(300),
         convert: @escaping @Sendable (Data, String) -> ImageConverter.Prepared = { ImageConverter.prepare($0, mediaType: $1, maxBytes: AttachmentRules.maxImageBytes) },
         dictation: DictationModel? = nil) {
        self.chat = chat
        self.api = api
        self.outbox = outbox ?? Outbox(api: api, folder: FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)", isDirectory: true),
                                       hasClientId: { true })
        self.cache = cache
        self.tasks = tasks
        self.draftDelay = draftDelay
        self.convert = convert
        self.dictation = dictation ?? DictationModel(recorder: AudioDictationRecorder(), api: ClientDictationAPI(client: { nil }))
        text = cache.value(Self.draftKey) ?? ""
        self.dictation.onText = { [weak self] in self?.insertDictated($0) }
    }

    // MARK: - Draft

    /// Writes the draft now (the app goes to the background). An empty box deletes it.
    func saveDraft() {
        draftTask?.cancel()
        draftTask = nil
        guard !draftHeld else { return }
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

    static let unreadableImageText = ImageConverter.unreadableText

    /// Adds an item from Photos, the camera, Files or a paste. The check runs here, before any upload: a refused
    /// item is not added and the notice says why. Each image goes through `convert` off the main thread, one after
    /// the other in the order of the adds: no location data, at most 4096 pixels on its long side, and a type that
    /// Chat takes (`ImageConverter.prepare`).
    func add(data: Data, name: String, mediaType: String) {
        switch AttachmentRules.check(mediaType: mediaType, bytes: data.count) {
        case .refused(let why):
            say(why, error: true)
        case .file:
            append(Attachment(id: UUID(), name: name, mediaType: mediaType.lowercased(), data: data, isImage: false))
        case .image, .convertToJPEG:
            converting += 1
            let previous = conversions, convert = convert, type = mediaType.lowercased()
            conversions = Task { [weak self] in
                await previous?.value
                let out = await Task.detached(priority: .userInitiated) { convert(data, type) }.value
                guard let self else { return }
                converting -= 1
                switch out {
                case .refused(let why):
                    say(why, error: true)
                case .image(let image, let media):
                    append(Attachment(id: UUID(), name: Self.name(name, for: media, was: type), mediaType: media, data: image, isImage: true))
                }
            }
        }
    }

    /// The image conversions of the adds so far are done (tests).
    func conversionsDone() async { await conversions?.value }

    /// The name of a converted image: the extension of its new type when the type changed.
    nonisolated static func name(_ name: String, for media: String, was type: String) -> String {
        guard media != type else { return name }
        let base = (name as NSString).deletingPathExtension
        return "\(base.isEmpty ? "image" : base).\(media == "image/png" ? "png" : "jpg")"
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

    /// A slash command runs here; a message goes to the Outbox (Task 26).
    func submit() async {
        onSubmit?()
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
        do { try await api.stop() } catch DaemonError.http(status: 409, _, _) {} catch { say("Stop failed: \(Self.errorText(error))", error: true) }
    }

    /// The right button.
    func tapRightButton() async {
        switch rightButton {
        case .send: await submit()
        case .stop: await stop()
        case .voice: if voiceEnabled { onTalk?() }
        }
    }

    func clearNotice() { notice = nil }

    // MARK: - Dictation

    /// The microphone button shows when no dictation row is there (a recording, a transcription, a failure).
    var showsMic: Bool { dictation.phase == .idle }
    /// A voice call has the microphone.
    var micEnabled: Bool { !isCallLive() }
    /// The voice button waits while a dictation records or sends.
    var voiceEnabled: Bool { !dictation.isBusy }

    func tapMic() {
        guard micEnabled else { return }
        let d = dictation
        Task { await d.start() }
    }

    /// The text of a dictation goes into the draft at the caret; the message is not sent.
    func insertDictated(_ said: String) {
        let out = DictationModel.insert(said, into: text, at: caret.location)
        caret.next = out.caret
        caret.location = out.caret
        text = out.text
    }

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

    /// The send (Task 26): the box clears and the bubble shows in the same run of the main actor (text only: no await
    /// before `enqueue`), with the light haptic; then the request. A failure stays on the bubble ("Not sent", Retry,
    /// Discard): the text does not come back to the box, and the app does not send it again by itself.
    /// The saved draft keeps the text until the send's file is on the disk: an app killed after the tap loses nothing.
    private func send(text t: String, raw: String) async {
        let proj = project
        let items = attachments
        draftHeld = true
        setText("")
        project = nil
        attachments = []
        Haptics.shared.play(.send)
        // R2: from here to the daemon's answer the send runs in a background task (a lock does not stop it).
        await SendWork.run(tasks: tasks) { started in
            var body = SendBody(text: t, project: proj?.id, images: [], files: [], clientId: nil)
            if !items.isEmpty {
                // Base64 of up to 36 MB is not work for the main thread. A second tap waits for it.
                sending = true
                let (images, files) = await Task.detached(priority: .userInitiated) { Self.encode(items) }.value
                sending = false
                body.images = images
                body.files = files
            }
            let p = outbox.enqueue(body, projectName: proj?.name)
            started(p.clientId, outbox)
            onEnqueued?()
            await outbox.written()
            draftHeld = false
            saveDraft()                                     // the box as it is now (empty, or what the owner typed since)
            await outbox.deliver(p.clientId)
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
        case DaemonError.http(_, let e, _): return e
        case DaemonError.unreachable: return "the Mac does not answer"
        case DaemonError.badAnswer: return "the answer of the Mac cannot be read"
        default: return error.localizedDescription
        }
    }
}

/// The caret of the composer's text view, as a UTF-16 offset. `next`: where the caret goes at the next new text of the
/// model (a dictation's text); nil: the end, as for any other new text.
@MainActor final class CaretBox {
    var location: Int?
    var next: Int?
}
