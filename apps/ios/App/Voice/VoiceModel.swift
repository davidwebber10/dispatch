import Foundation
import Synchronization
import Observation
import DispatchKit

/// The voice of the app (Task 29): the one session, its audio route, and whether its screen shows.
/// `AppModel.voice` holds it, so a call goes on when the screen closes (the status line shows "Voice · 0:42").
@MainActor @Observable final class VoiceModel {
    let session: VoiceSession
    /// Nil in a scene (no audio session on the simulator, no permission alert in a UI test).
    let route: AudioRoute?
    /// The voice screen is on top of Chat.
    var showScreen = false
    @ObservationIgnored let api = VoiceClientBox()
    /// The voice of the app (the last made): the status line reads it.
    private(set) static weak var current: VoiceModel?

    /// The voice of the server on screen is the app's (the shelf calls it at each switch; review 1, finding 4).
    func becomeCurrent() { Self.current = self }

    /// `current`: false for the model of a server that is not on screen (`ServerShelf`): the status line keeps the
    /// voice of the active server.
    init(scene: Bool = AppEnvironment.isSceneLaunch, current: Bool = true) {
        let sleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
        if scene {
            route = nil
            session = VoiceSession(api: api, media: SceneVoiceMedia(), audio: SilentVoiceAudio(), sleep: sleep, now: SceneVoice.now)
        } else {
            let route = AudioRoute()
            self.route = route
            session = VoiceSession(api: api, media: WebRTCVoiceMedia(), audio: route, sleep: sleep)
            route.onInterruption = { [weak self] began in
                guard let s = self?.session else { return }
                if began { s.audioInterruptionBegan() } else { s.audioInterruptionEnded() }
            }
        }
        if current { Self.current = self }
    }

    /// Tests: a call on stand-in media and audio.
    init(media: VoiceMedia, audio: VoiceAudio) {
        route = nil
        session = VoiceSession(api: api, media: media, audio: audio, sleep: { try? await Task.sleep(for: $0) })
        Self.current = self
    }

    /// The voice button of the composer: the screen opens and the call starts (one at a time).
    func talk(project: String?) {
        showScreen = true
        guard !session.isLive else { return }
        let session = session
        Task {
            await session.start(project: project)
            #if DEBUG
            SceneVoice.play(into: session)
            #endif
        }
    }

    func end() {
        showScreen = false
        let session = session
        Task { await session.end() }
    }

    /// A disconnect or a revoke: the call ends at once (microphone, WebRTC and audio session), before the pairing goes.
    func hangUp() {
        showScreen = false
        session.hangUp()
    }

    /// The socket's voice events (`SideStores.onVoice`).
    func apply(_ event: ServerEvent) {
        switch event {
        case .voiceState, .voiceSend: session.apply(event)
        default: break
        }
    }
}

/// The voice routes on the client of the moment. With no client each call fails as if there were no network.
final class VoiceClientBox: VoiceAPI {
    private let current = Mutex<DaemonClient?>(nil)
    func set(_ client: DaemonClient?) { current.withLock { $0 = client } }
    private func client() throws -> DaemonClient {
        guard let c = current.withLock({ $0 }) else { throw DaemonError.unreachable(.notConnectedToInternet) }
        return c
    }
    func voiceStatus() async throws -> VoiceStatus { try await client().voiceStatus() }
    func startVoice(sdp: String, project: String?) async throws -> VoiceAnswer { try await client().startVoice(sdp: sdp, project: project) }
    func pingVoice(_ id: String) async throws -> VoiceState? { try await client().pingVoice(id) }
    func interruptVoice(_ id: String) async throws { try await client().interruptVoice(id) }
    func endVoice(_ id: String) async throws { try await client().endVoice(id) }
}

extension AppEnvironment {
    /// True when the app runs a scene (`-scene <name>`, DEBUG).
    static var isSceneLaunch: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-scene")
        #else
        return false
        #endif
    }
}

/// The media of a scene: an offer with no WebRTC. The scene's routes answer the POST.
@MainActor final class SceneVoiceMedia: VoiceMedia {
    var onConnection: ((Bool) -> Void)?
    func makeOffer() async throws -> String { "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=scene\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" }
    func setAnswer(_ sdp: String) async throws {}
    func setMuted(_ muted: Bool) {}
    func setVoiceSilenced(_ on: Bool) {}
    func close() {}
}

/// A scene's voice: `voice-events.jsonl` of the scene folder is played into the session after its start
/// (the scene socket plays its own lines at launch, before a call exists). `-voiceElapsed <s>` sets the clock.
enum SceneVoice {
    static var folder: URL? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-scene"), i + 1 < args.count else { return nil }
        return Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent(args[i + 1], isDirectory: true)
    }

    /// The time of a scene call: `-voiceElapsed 42` makes it 42 s old at its start.
    static let now: @Sendable () -> Date = {
        let args = ProcessInfo.processInfo.arguments
        let elapsed = args.firstIndex(of: "-voiceElapsed").flatMap { args.dropFirst($0 + 1).first }.flatMap(Double.init) ?? 0
        return Date().addingTimeInterval(-elapsed)
    }

    @MainActor static func play(into session: VoiceSession) {
        guard let url = folder?.appendingPathComponent("voice-events.jsonl"),
              let text = try? String(contentsOf: url, encoding: .utf8) else { return }
        let lines = text.split(separator: "\n").map { Data($0.utf8) }
        Task { @MainActor in
            for line in lines {
                let after = ((try? JSONSerialization.jsonObject(with: line)) as? [String: Any])?["_afterMs"] as? Int ?? 0
                if after > 0 { try? await Task.sleep(for: .milliseconds(after)) }
                session.apply(ServerEvent.decode(line))
            }
        }
    }
}
