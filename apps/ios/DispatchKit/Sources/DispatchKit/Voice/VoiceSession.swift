import Foundation
import Observation

// Voice to Chat (screen 7). The rules are those of the web client (components/voice/useVoiceSession.ts)
// and of the daemon (routes/voice.ts, voice/service.ts). The phone holds no key and no token: it makes
// the WebRTC offer, the daemon makes the call at the provider and gives back the answer. The audio then
// goes from the phone to the provider. The pipeline transport (PCM over the daemon's socket) is not in
// this version (spec 5.7). Nothing here logs a key, an SDP or speech text.

// MARK: - The media and the audio session (the app gives the real ones)

/// The WebRTC side of one call. One object serves many calls: `makeOffer` makes a new connection and
/// `close` closes it (and releases the microphone track).
@MainActor public protocol VoiceMedia: AnyObject {
    /// A new connection with one microphone track and the data channel `oai-events`; the local SDP after
    /// the ICE candidates are gathered, or after `VoiceSession.iceWait`.
    func makeOffer() async throws -> String
    func setAnswer(_ sdp: String) async throws
    func setMuted(_ muted: Bool)
    /// True: the voice is not played (for a moment after an interrupt).
    func setVoiceSilenced(_ on: Bool)
    func close()
    /// The connection to the provider: false when it failed or dropped, true when it is up again.
    var onConnection: ((Bool) -> Void)? { get set }
}

/// The audio session of the phone: the microphone permission, and the session that is active only for a call.
@MainActor public protocol VoiceAudio: AnyObject {
    /// Asks the system the first time; after that it gives the owner's answer.
    func microphoneAllowed() async -> Bool
    func activate() throws
    /// Other apps' audio comes back.
    func deactivate() throws
}

// MARK: - The routes

/// The voice routes of the daemon. All are owner-strict.
public protocol VoiceAPI: Sendable {
    /// `GET /api/voice/status`.
    func voiceStatus() async throws -> VoiceStatus
    /// `POST /api/voice/session {sdp, target: {kind: "chat", project}}`; 201.
    func startVoice(sdp: String, project: String?) async throws -> VoiceAnswer
    /// `POST /api/voice/session/<id>/ping`: `{ok, state}`. The state, or nil for a state that this app does not know.
    func pingVoice(_ id: String) async throws -> VoiceState?
    /// `POST /api/voice/session/<id>/interrupt`.
    func interruptVoice(_ id: String) async throws
    /// `POST /api/voice/session/<id>/end`. A session that is over already is fine.
    func endVoice(_ id: String) async throws
}

/// The body of `POST /api/voice/session`: `project` is sent as null for "no project".
public struct VoiceStartBody: Encodable, Sendable, Equatable {
    public struct Target: Encodable, Sendable, Equatable {
        public var kind = "chat"
        public var project: String?
        private enum CodingKeys: String, CodingKey { case kind, project }
        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(kind, forKey: .kind)
            try c.encode(project, forKey: .project)
        }
    }
    public var sdp: String
    public var target: Target
    public init(sdp: String, project: String?) { self.sdp = sdp; target = Target(project: project) }
}

private struct VoicePing: Decodable, Sendable {
    var state: VoiceState?
    private enum CodingKeys: String, CodingKey { case state }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try? c.decodeIfPresent(VoiceState.self, forKey: .state)
    }
}

extension DaemonClient: VoiceAPI {
    public func voiceStatus() async throws -> VoiceStatus { try await get("/api/voice/status") }
    public func startVoice(sdp: String, project: String?) async throws -> VoiceAnswer {
        try await send("POST", "/api/voice/session", body: VoiceStartBody(sdp: sdp, project: project))
    }
    public func pingVoice(_ id: String) async throws -> VoiceState? {
        let (data, _) = try await call("POST", "/api/voice/session/\(id)/ping")
        let state = (try? JSONDecoder().decode(VoicePing.self, from: data))?.state
        return state == .unknown ? nil : state            // a state of a newer daemon is "no news", not a state
    }
    public func interruptVoice(_ id: String) async throws { _ = try await call("POST", "/api/voice/session/\(id)/interrupt") }
    public func endVoice(_ id: String) async throws { _ = try await call("POST", "/api/voice/session/\(id)/end") }
}

// MARK: - Availability, words, route

public enum VoiceAvailability: Sendable, Equatable { case ready, needsRealtimeProvider, needsKey, off(String) }

/// The picked provider is `settings.provider` (voice/service.ts `allSettings`). A pipeline provider needs a
/// realtime one in this app; a provider whose `keyState` is not `ok` needs its key.
public func voiceAvailability(_ status: VoiceStatus) -> VoiceAvailability {
    guard let picked = status.settings["provider"]?.stringValue else { return status.keySet ? .ready : .needsKey }
    guard let p = status.providers.first(where: { $0.id == picked }) else {
        return .off("This app does not know the voice provider of the Mac. Pick OpenAI Realtime or GPT-Live in Settings > Voice on the Mac.")
    }
    if p.kind == "pipeline" { return .needsRealtimeProvider }
    return p.keyState == "ok" ? .ready : .needsKey
}

/// The name of the key of the picked provider ("OpenAI" when the status does not say).
public func voiceKeyLabel(_ status: VoiceStatus?) -> String {
    let picked = status?.settings["provider"]?.stringValue
    let key = status?.providers.first(where: { $0.id == picked })?.needsKey ?? "openai"
    return voiceKeyLabels[key] ?? "OpenAI"
}
let voiceKeyLabels = ["openai": "OpenAI", "cartesia": "Cartesia", "elevenlabs": "ElevenLabs", "deepgram": "Deepgram"]

/// The state in words (the web's VoiceBar `VOICE_LABELS`). Muted while it waits for the owner: "Muted".
public func voiceStateWord(_ state: VoiceState, muted: Bool) -> String {
    if muted, state == .listening || state == .hearing { return "Muted" }
    // A table, not a switch: a state that a newer daemon adds reads as "Connecting".
    return voiceStateWords[state] ?? "Connecting"
}
private let voiceStateWords: [VoiceState: String] = [
    .connecting: "Connecting", .listening: "Listening", .hearing: "Hearing you", .thinking: "Thinking",
    .speaking: "Speaking", .confirming: "Say yes to send", .ended: "Ended",
]

/// The line of a session that ended by itself (the web's `voiceEndedLine`). Nil: the owner ended it.
public func voiceEndedLine(reason: String?, error: String?, idleSeconds: Int) -> String? {
    switch reason {
    case "idle":
        let minutes = max(1, Int((Double(idleSeconds) / 60).rounded()))
        return "Voice ended after \(minutes) \(minutes == 1 ? "minute" : "minutes") of silence."
    case "lost": return "Voice ended. The connection was lost."
    case "max": return "Voice ended. The session reached its time limit."
    case "replaced": return "Voice ended. A newer voice session took its place."
    case "error":
        let e = error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return e.isEmpty ? "Voice ended because of an error." : "Voice ended. \(e)"
    default: return nil
    }
}

/// The output of a call: the speaker when the owner wants it and no private device (headphones,
/// Bluetooth, CarPlay) is in the route. iOS clears the override at each route change, so the app asks again.
public func speakerOverride(preferSpeaker: Bool, privateRoute: Bool) -> Bool { preferSpeaker && !privateRoute }

/// Why voice did not start (the web's `voiceProblem`, with "on the Mac" where the fix is on the Mac).
public enum VoiceProblem: Sendable, Equatable {
    case needsRealtimeProvider, noKey(String), keyRefused, micBlocked, micBusy, unavailable(String?), startFailed(String?), off(String)

    public var title: String {
        switch self {
        case .needsRealtimeProvider: "Voice needs a realtime provider"
        case .noKey(let key): "Voice needs \(key.first.map { "AEIOU".contains($0) } == true ? "an" : "a") \(key) key"
        case .keyRefused: "OpenAI refused the voice key"
        case .micBlocked: "Microphone access is off"
        case .micBusy: "The microphone is in use"
        case .unavailable: "Voice is not available"
        case .startFailed: "Voice did not start"
        case .off: "Voice is off"
        }
    }

    public var text: String {
        switch self {
        case .needsRealtimeProvider:
            "Voice in the app needs a realtime provider for now. Pick OpenAI Realtime or GPT-Live in Settings > Voice on the Mac."
        case .noKey(let key):
            "No secret is picked for the \(key) key. Open Settings > Voice on the Mac and pick the secret that holds your \(key) API key. Then tap Talk again."
        case .keyRefused:
            "The provider did not accept the key in the picked secret. Put a valid OpenAI API key in the secret, or pick another secret in Settings > Voice on the Mac."
        case .micBlocked: "Allow the microphone for Dispatch in Settings, then tap Talk again."
        case .micBusy: "Another app uses the microphone, or a call is in progress. Close that app or end the call, then tap Talk again."
        case .unavailable(let d): "\(d.map { "\($0) " } ?? "")Try again in a moment."
        case .startFailed(let d): d.map { "\($0) Tap Talk to try again." } ?? "Dispatch did not answer. Tap Talk to try again."
        case .off(let t): t
        }
    }

    /// True: the iPhone's Settings can fix it (the screen shows a button to Settings).
    public var opensSettings: Bool { self == .micBlocked }
}

// MARK: - The session

/// The one voice session of the app, to Chat. Every path that ends a call closes the media and
/// deactivates the audio session, so the microphone is free and a new start works.
@MainActor @Observable public final class VoiceSession {
    public static let pingEvery: Duration = .seconds(15), pingMisses = 3, iceWait: Duration = .seconds(2)
    /// A connection that stays down this long is lost (the web's VOICE_LOST_MS).
    public static let lostAfter: Duration = .seconds(5)
    /// After an interrupt the voice is not played for this long (the web's VOICE_INTERRUPT_MUTE_MS).
    public static let interruptMute: Duration = .milliseconds(1500)
    static let defaultIdleSeconds = 180

    public private(set) var id: String?
    /// Nil: no call. `.connecting` from the tap until the daemon says more.
    public private(set) var state: VoiceState?
    public private(set) var startedAt: Date?
    /// What the voice sent to the Inbox in this call (`voice:send`), newest last.
    public private(set) var cards: [VoiceCard] = []
    public private(set) var muted = false
    /// The line of a call that ended by itself. Nil after an end by the owner.
    public private(set) var ended: String?
    /// Why the last start did not work.
    public private(set) var problem: VoiceProblem?
    /// True while the system holds the audio (a phone call): the microphone is off.
    public private(set) var held = false

    public var isLive: Bool { state != nil }

    @ObservationIgnored private let api: VoiceAPI
    @ObservationIgnored private let media: VoiceMedia
    @ObservationIgnored private let audio: VoiceAudio
    @ObservationIgnored private let sleep: @Sendable (Duration) async -> Void
    @ObservationIgnored private let now: @Sendable () -> Date
    /// Goes up at each start and each teardown: an awaited step of an older start sees that it is stale.
    @ObservationIgnored private var run = 0
    @ObservationIgnored private var audioActive = false
    /// The state events that came before the session's id was known; only the newest of its own can play.
    @ObservationIgnored private var early: [(id: String, state: VoiceState, reason: String?, error: String?)] = []
    /// The cards that came before the session's id was known, with their session id.
    @ObservationIgnored private var earlyCards: [(id: String, card: VoiceCard)] = []
    @ObservationIgnored private var idleSeconds = VoiceSession.defaultIdleSeconds
    @ObservationIgnored private var lastStatus: VoiceStatus?
    @ObservationIgnored private var pingTask: Task<Void, Never>?
    @ObservationIgnored private var lostTask: Task<Void, Never>?

    /// The wait before the second try to turn the audio session off.
    public static let deactivateRetry: Duration = .milliseconds(300)

    public init(api: VoiceAPI, media: VoiceMedia, audio: VoiceAudio = SilentVoiceAudio(), sleep: @escaping @Sendable (Duration) async -> Void,
                now: @escaping @Sendable () -> Date = { Date() }) {
        self.api = api
        self.media = media
        self.audio = audio
        self.sleep = sleep
        self.now = now
        media.onConnection = { [weak self] up in self?.connectionChanged(up) }
    }

    /// Starts a call to Chat. Does nothing while a call starts or runs.
    public func start(project: String?) async {
        guard state == nil else { return }
        run += 1
        let myRun = run
        let stale = { [weak self] in self?.run != myRun }
        ended = nil; problem = nil; cards = []; muted = false; held = false; early = []; earlyCards = []
        state = .connecting

        // The status names the provider and its key. No answer: go on, and the start says what is wrong.
        if let status = try? await api.voiceStatus() {
            guard !stale() else { return }
            lastStatus = status
            idleSeconds = status.idleEndSeconds ?? Self.defaultIdleSeconds
            switch voiceAvailability(status) {
            case .needsRealtimeProvider: return fail(.needsRealtimeProvider)
            case .needsKey: return fail(.noKey(voiceKeyLabel(status)))
            case .off(let text): return fail(.off(text))
            case .ready: break
            }
        }
        guard !stale() else { return }
        guard await audio.microphoneAllowed() else { return stale() ? () : fail(.micBlocked) }
        guard !stale() else { return }
        do { try audio.activate(); audioActive = true } catch { return fail(.micBusy) }

        let offer: String
        do { offer = try await media.makeOffer() } catch { return stale() ? () : fail(.startFailed(nil)) }
        guard !stale() else { return }

        let answer: VoiceAnswer
        do { answer = try await api.startVoice(sdp: offer, project: project) }
        catch { return stale() ? () : fail(startProblem(error)) }
        // Ended while the daemon worked: the session it made has no phone now.
        guard !stale() else { return postEnd(answer.id) }
        // A pipeline provider was picked on the Mac after the status: this app cannot carry its audio.
        guard let sdp = answer.sdp else { postEnd(answer.id); return fail(.needsRealtimeProvider) }
        id = answer.id
        startedAt = now()
        cards += earlyCards.filter { $0.id == answer.id }.map(\.card)      // a card of another session is not this call's
        earlyCards = []
        do { try await media.setAnswer(sdp) } catch {
            guard !stale() else { return }
            postEnd(answer.id)
            return fail(.startFailed(nil))
        }
        guard !stale() else { return }
        // Only the newest early state plays, and none when a newer event came while the answer was set (it cleared them).
        let newest = early.last { $0.id == answer.id }
        early = []
        if let e = newest, id == answer.id { applyState(e.state, reason: e.reason, error: e.error) }
        if id == answer.id { keepAlive(answer.id, run: myRun) }
    }

    /// A `voice:state` or `voice:send` of the events socket.
    public func apply(_ event: ServerEvent) {
        switch event {
        case .voiceState(let sid, let st, let reason, let error):
            guard state != nil else { return }
            guard let id else { early.append((sid, st, reason, error)); return }
            if sid == id { early = []; applyState(st, reason: reason, error: error) }
        case .voiceSend(let sid, let item):
            guard state != nil else { return }
            guard let id else { earlyCards.append((sid, item)); return }
            if sid == id { cards.append(item) }
        default:
            break
        }
    }

    public func toggleMute() {
        guard state != nil else { return }
        muted.toggle()
        if !held { media.setMuted(muted) }
    }

    /// Stops the voice in the middle of a sentence: the daemon is told, and the sound that still comes is not played.
    public func interrupt() async {
        guard let id else { return }
        let myRun = run
        media.setVoiceSilenced(true)
        let media = media, sleep = sleep
        Task { [weak self] in
            await sleep(Self.interruptMute)
            if self?.run == myRun { media.setVoiceSilenced(false) }
        }
        try? await api.interruptVoice(id)
    }

    /// The owner ends the call.
    public func end() async {
        let id = id
        teardown()
        problem = nil; ended = nil
        if let id { try? await api.endVoice(id) }
    }

    /// A disconnect or a revoke: the media and the audio session go now; the daemon is told with no wait for its answer.
    public func hangUp() {
        guard isLive else { return }
        let id = id
        teardown()
        problem = nil; ended = nil
        if let id { postEnd(id) }
    }

    /// The problem was read: it goes.
    public func dismissProblem() { problem = nil; ended = nil }

    // MARK: The app's life

    /// The call goes on in the background (the `audio` background mode); nothing changes.
    public func appEnteredBackground() {}

    /// Back on screen: one ping at once, because the daemon can have ended the call while the app slept.
    /// A hold whose end never came (the system does not always send it) ends here: the audio comes back, or the call
    /// ends with a clear line.
    public func appBecameActive() async {
        if held { audioInterruptionEnded() }
        guard let id, state != nil else { return }
        let myRun = run
        do {
            let st = try await api.pingVoice(id)
            if run == myRun, let st { applyState(st, reason: nil, error: nil) }
        } catch DaemonError.http(status: 404, _, _) {
            if run == myRun { finish(reason: "lost", error: nil) }
        } catch {}
    }

    /// The system took the audio (a phone call, an alarm): the microphone goes off; the call stays.
    public func audioInterruptionBegan() {
        guard state != nil, !held else { return }
        held = true
        media.setMuted(true)
    }

    /// The system gave the audio back: the session is active again and the owner's mute comes back.
    public func audioInterruptionEnded() {
        guard state != nil, held else { return }
        held = false
        do { try audio.activate(); audioActive = true } catch {
            let id = id
            finish(line: "Voice ended. The audio did not come back after the interruption.")
            if let id { postEnd(id) }
            return
        }
        media.setMuted(muted)
    }

    // MARK: Inside

    private func applyState(_ next: VoiceState, reason: String?, error: String?) {
        if next == .ended { finish(reason: reason, error: error); return }
        if next == .unknown { return }                      // a state of a newer daemon: keep the state that shows
        state = next
    }

    private func finish(reason: String?, error: String?) {
        finish(line: voiceEndedLine(reason: reason, error: error, idleSeconds: idleSeconds))
    }

    private func finish(line: String?) {
        teardown()
        ended = line
    }

    private func fail(_ p: VoiceProblem) {
        teardown()
        problem = p
    }

    /// Closes all that the phone holds for the call. It sends nothing to the daemon.
    private func teardown() {
        run += 1
        pingTask?.cancel(); pingTask = nil
        lostTask?.cancel(); lostTask = nil
        media.close()                                       // WebRTC's close returns when the connection is closed
        if audioActive {
            // After the media: the session can go off only when no audio runs. A failure is tried once more.
            audioActive = false
            do { try audio.deactivate() } catch {
                let audio = audio, sleep = sleep, myRun = run
                Task { [weak self] in
                    await sleep(Self.deactivateRetry)
                    if let self, self.run != myRun { return }           // a new call has the audio now
                    try? audio.deactivate()                             // a second failure: the system keeps it; nothing more to do
                }
            }
        }
        id = nil; state = nil; startedAt = nil; muted = false; held = false; early = []; earlyCards = []; cards = []
    }

    private func postEnd(_ id: String) {
        let api = api
        Task { try? await api.endVoice(id) }
    }

    private func startProblem(_ error: Error) -> VoiceProblem {
        guard case DaemonError.http(let status, let text, let code) = error else { return .startFailed(nil) }
        if status == 409 { return .noKey(voiceKeyLabel(lastStatus)) }
        // The daemon's 502 `key_refused`: found by its code, whatever the text says.
        if code == "key_refused" { return .keyRefused }
        if status == 503 { return .unavailable(text) }
        return .startFailed(text)
    }

    /// The heartbeat: a ping each 15 s. A 404 ends the call at once; three pings with no answer end it.
    private func keepAlive(_ sessionId: String, run myRun: Int) {
        let api = api, sleep = sleep
        pingTask = Task { [weak self] in
            var missed = 0
            while true {
                await sleep(Self.pingEvery)
                guard !Task.isCancelled, let self, self.run == myRun, self.id == sessionId else { return }
                do {
                    let st = try await api.pingVoice(sessionId)
                    guard self.run == myRun else { return }
                    missed = 0
                    if let st { self.applyState(st, reason: nil, error: nil) }
                } catch DaemonError.http(status: 404, _, _) {
                    if self.run == myRun { self.finish(reason: "lost", error: nil) }
                    return
                } catch {
                    guard self.run == myRun else { return }
                    missed += 1
                    if missed >= Self.pingMisses { self.finish(reason: "lost", error: nil); return }
                }
            }
        }
    }

    /// Failed, closed or disconnected for 5 s: the call is lost. A short drop that comes back is not.
    private func connectionChanged(_ up: Bool) {
        guard state != nil else { return }
        if up { lostTask?.cancel(); lostTask = nil; return }
        guard lostTask == nil else { return }
        let myRun = run, sleep = sleep
        lostTask = Task { [weak self] in
            await sleep(Self.lostAfter)
            guard !Task.isCancelled, let self, self.run == myRun else { return }
            let id = self.id
            self.finish(reason: "lost", error: nil)
            if let id { self.postEnd(id) }
        }
    }
}

/// An audio session that is always allowed and does nothing (the default; the app gives the real one).
@MainActor public final class SilentVoiceAudio: VoiceAudio {
    public init() {}
    public func microphoneAllowed() async -> Bool { true }
    public func activate() throws {}
    public func deactivate() throws {}
}
