import Foundation
import Testing
import Synchronization
@testable import DispatchKit

// MARK: - Stand-ins

/// The media of a call with no WebRTC: it records what the session asks.
@MainActor final class FakeMedia: VoiceMedia {
    var offer: String
    var offerError: Error?
    var answerError: Error?
    private(set) var offers = 0
    private(set) var answers: [String] = []
    private(set) var mutes: [Bool] = []
    private(set) var silences: [Bool] = []
    private(set) var closed = 0
    /// True between makeOffer and close: the microphone track exists.
    private(set) var open = false
    var onConnection: ((Bool) -> Void)?
    init(offer: String) { self.offer = offer }
    func makeOffer() async throws -> String {
        offers += 1
        if let offerError { throw offerError }
        open = true
        return offer
    }
    func setAnswer(_ sdp: String) async throws {
        if let answerError { throw answerError }
        answers.append(sdp)
    }
    func setMuted(_ muted: Bool) { mutes.append(muted) }
    func setVoiceSilenced(_ on: Bool) { silences.append(on) }
    func close() { closed += 1; open = false }
}

/// The audio session of a call with no AVAudioSession.
@MainActor final class FakeAudio: VoiceAudio {
    var allowed = true
    var activateError: Error?
    private(set) var active = false
    private(set) var asked = 0
    private(set) var activations = 0
    /// The tries to deactivate, and how many of the first ones throw.
    private(set) var deactivations = 0
    var deactivateFailures = 0
    /// Runs at each try to deactivate, before it throws or succeeds.
    var onDeactivate: (() -> Void)?
    func microphoneAllowed() async -> Bool { asked += 1; return allowed }
    func activate() throws {
        if let activateError { throw activateError }
        activations += 1
        active = true
    }
    func deactivate() throws {
        deactivations += 1
        onDeactivate?()
        if deactivateFailures > 0 { deactivateFailures -= 1; throw URLError(.unknown) }
        active = false
    }
}

/// Media whose `setAnswer` waits for `release()`.
@MainActor final class SlowAnswerMedia: VoiceMedia {
    var onConnection: ((Bool) -> Void)?
    private var hold: CheckedContinuation<Void, Never>?
    private(set) var waiting = false
    private(set) var closed = 0
    func makeOffer() async throws -> String { "v=0 offer" }
    func setAnswer(_ sdp: String) async throws { waiting = true; await withCheckedContinuation { hold = $0 }; waiting = false }
    func release() { hold?.resume(); hold = nil }
    func setMuted(_ muted: Bool) {}
    func setVoiceSilenced(_ on: Bool) {}
    func close() { closed += 1; hold?.resume(); hold = nil }
}

/// The voice routes of the daemon, from fields. Each ping takes the next entry of `pings` (nil: ok with no state).
final class FakeVoiceAPI: VoiceAPI {
    struct State {
        var answer: VoiceAnswer
        var startError: DaemonError?
        var status: VoiceStatus? = nil
        var statusError: DaemonError? = nil
        var started: [String] = []
        var projects: [String?] = []
        var pings: [Result<VoiceState?, DaemonError>] = []
        var pingCalls = 0
        var interrupts: [String] = []
        var ends: [String] = []
        /// Holds the start answer until `release()`.
        var gated = false
        var waiting: [CheckedContinuation<Void, Never>] = []
    }
    let box: Mutex<State>
    init(answer: VoiceAnswer) { box = Mutex(State(answer: answer)) }
    func set(_ change: (inout State) -> Void) { box.withLock { change(&$0) } }
    var started: [String] { box.withLock { $0.started } }
    var projects: [String?] { box.withLock { $0.projects } }
    var pingCalls: Int { box.withLock { $0.pingCalls } }
    var ends: [String] { box.withLock { $0.ends } }
    var interrupts: [String] { box.withLock { $0.interrupts } }
    func release() { let w = box.withLock { s in defer { s.waiting = []; s.gated = false }; return s.waiting }; w.forEach { $0.resume() } }

    func voiceStatus() async throws -> VoiceStatus {
        try box.withLock { s in
            if let e = s.statusError { throw e }
            return s.status ?? voiceStatusOf(provider: "realtime", kind: "webrtc", keyState: "ok")
        }
    }
    func startVoice(sdp: String, project: String?) async throws -> VoiceAnswer {
        let gated = box.withLock { s in s.started.append(sdp); s.projects.append(project); return s.gated }
        if gated { await withCheckedContinuation { c in box.withLock { $0.waiting.append(c) } } }
        return try box.withLock { s in
            if let e = s.startError { throw e }
            return s.answer
        }
    }
    func pingVoice(_ id: String) async throws -> VoiceState? {
        try box.withLock { s in
            s.pingCalls += 1
            let next = s.pings.isEmpty ? .success(nil) : s.pings.removeFirst()
            return try next.get()
        }
    }
    func interruptVoice(_ id: String) async throws { box.withLock { $0.interrupts.append(id) } }
    func endVoice(_ id: String) async throws { box.withLock { $0.ends.append(id) } }
}

func voiceStatusOf(provider: String, kind: String, keyState: String, needsKey: String = "openai") -> VoiceStatus {
    VoiceStatus(keySet: keyState == "ok", settings: .object(["provider": .string(provider), "model": .string("m")]),
                providers: [VoiceProvider(id: provider, label: provider.capitalized, kind: kind, needsKey: needsKey, keyState: keyState)])
}

/// The durations that the session slept, in order.
final class VoiceSleeps: Sendable {
    private let box = Mutex<[Duration]>([])
    var all: [Duration] { box.withLock { $0 } }
    func add(_ d: Duration) { box.withLock { $0.append(d) } }
}

/// A sleep that returns at once for the durations in `instant`, and else waits (cancellable) for a long time.
func voiceSleep(_ record: VoiceSleeps? = nil, instant: Set<Duration> = []) -> @Sendable (Duration) async -> Void {
    { d in
        record?.add(d)
        if instant.contains(d) { return }
        try? await Task.sleep(for: .seconds(100_000))
    }
}

/// Waits (at most 2 s) until `done` is true.
@MainActor func until(_ done: () -> Bool) async {
    for _ in 0..<400 where !done() { try? await Task.sleep(for: .milliseconds(5)) }
}

private let answerV1 = VoiceAnswer(id: "v1", sdp: "v=0 answer", provider: "realtime", model: "gpt-realtime")

@MainActor private func session(_ api: FakeVoiceAPI = FakeVoiceAPI(answer: answerV1), media: FakeMedia = FakeMedia(offer: "v=0 offer"),
                                audio: FakeAudio = FakeAudio(), sleep: @escaping @Sendable (Duration) async -> Void = voiceSleep()) -> VoiceSession {
    VoiceSession(api: api, media: media, audio: audio, sleep: sleep, now: { Date(timeIntervalSince1970: 1_800_000_000) })
}

/// The state after every path: nothing live, the microphone and the audio session released, a new start possible.
@MainActor private func expectReleased(_ s: VoiceSession, _ media: FakeMedia, _ audio: FakeAudio, sourceLocation: SourceLocation = #_sourceLocation) {
    #expect(s.id == nil, sourceLocation: sourceLocation)
    #expect(s.state == nil, sourceLocation: sourceLocation)
    #expect(!s.isLive, sourceLocation: sourceLocation)
    #expect(!media.open, sourceLocation: sourceLocation)
    #expect(!audio.active, sourceLocation: sourceLocation)
}

// MARK: - Tests

@Suite struct VoiceSessionTests {
    @Test @MainActor func startPostsTheOfferAndSetsTheAnswer() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(api.started == ["v=0 offer"]);  #expect(media.answers == ["v=0 answer"]);  #expect(s.id == "v1")
        #expect(api.projects == [nil])
        #expect(s.state == .connecting);  #expect(s.startedAt == Date(timeIntervalSince1970: 1_800_000_000))
        #expect(audio.active);  #expect(audio.asked == 1);  #expect(s.problem == nil)
        await s.end()
    }

    @Test @MainActor func theOrderIsStatusMicrophoneAudioOfferDaemonAnswer() async {
        // The audio session is active before the offer (the track needs it), and the offer goes before the POST.
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.gated = true }
        let s = session(api, media: media, audio: audio)
        let t = Task { await s.start(project: "p1") }
        await until { !api.started.isEmpty }
        #expect(audio.active);  #expect(media.offers == 1);  #expect(media.answers.isEmpty);  #expect(s.id == nil);  #expect(s.state == .connecting)
        api.release();  await t.value
        #expect(media.answers == ["v=0 answer"]);  #expect(api.projects == ["p1"])
        await s.end()
    }

    @Test @MainActor func eachStateEventOfTheSessionSetsTheState() async {
        let s = session();  await s.start(project: nil)
        for st in [VoiceState.listening, .hearing, .thinking, .speaking, .confirming] {
            s.apply(.voiceState(id: "v1", state: st, reason: nil, error: nil));  #expect(s.state == st)
        }
        await s.end()
    }

    @Test @MainActor func stateEventsOfAnotherSessionAreIgnored() async {
        let s = session();  await s.start(project: nil)
        s.apply(.voiceState(id: "v1", state: .listening, reason: nil, error: nil))
        s.apply(.voiceState(id: "other", state: .speaking, reason: nil, error: nil))
        #expect(s.state == .listening)
        s.apply(.voiceState(id: "other", state: .ended, reason: "user", error: nil))
        #expect(s.id == "v1")
        await s.end()
    }

    @Test @MainActor func eventsBeforeTheAnswerAreKeptForTheSession() async {
        // The daemon broadcasts `connecting` and can send `listening` before the POST answers.
        let api = FakeVoiceAPI(answer: answerV1);  api.set { $0.gated = true }
        let s = session(api)
        let t = Task { await s.start(project: nil) }
        await until { !api.started.isEmpty }
        s.apply(.voiceState(id: "v1", state: .listening, reason: nil, error: nil))
        s.apply(.voiceState(id: "old", state: .speaking, reason: nil, error: nil))
        api.release();  await t.value
        #expect(s.state == .listening)
        await s.end()
    }

    @Test @MainActor func endedClosesTheMedia() async {
        let media = FakeMedia(offer: "v=0 offer"), audio = FakeAudio()
        let s = session(media: media, audio: audio);  await s.start(project: nil)
        s.apply(.voiceState(id: "v1", state: .ended, reason: "idle", error: nil))
        #expect(media.closed == 1);  #expect(s.ended != nil);  #expect(s.id == nil)
        #expect(s.ended == "Voice ended after 3 minutes of silence.")
        expectReleased(s, media, audio)
    }

    @Test @MainActor func eachEndReasonHasTheWebLine() {
        #expect(voiceEndedLine(reason: "idle", error: nil, idleSeconds: 60) == "Voice ended after 1 minute of silence.")
        #expect(voiceEndedLine(reason: "lost", error: nil, idleSeconds: 180) == "Voice ended. The connection was lost.")
        #expect(voiceEndedLine(reason: "max", error: nil, idleSeconds: 180) == "Voice ended. The session reached its time limit.")
        #expect(voiceEndedLine(reason: "replaced", error: nil, idleSeconds: 180) == "Voice ended. A newer voice session took its place.")
        #expect(voiceEndedLine(reason: "error", error: " Boom. ", idleSeconds: 180) == "Voice ended. Boom.")
        #expect(voiceEndedLine(reason: "error", error: nil, idleSeconds: 180) == "Voice ended because of an error.")
        #expect(voiceEndedLine(reason: "user", error: nil, idleSeconds: 180) == nil)
    }

    @Test @MainActor func theIdleLineUsesTheLimitOfTheStatus() async {
        let api = FakeVoiceAPI(answer: answerV1)
        var st = voiceStatusOf(provider: "realtime", kind: "webrtc", keyState: "ok");  st.idleEndSeconds = 120
        api.set { $0.status = st }
        let s = session(api);  await s.start(project: nil)
        s.apply(.voiceState(id: "v1", state: .ended, reason: "idle", error: nil))
        #expect(s.ended == "Voice ended after 2 minutes of silence.")
    }

    @Test @MainActor func endByTheOwnerPostsEndAndReleasesAll() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        await s.end()
        #expect(api.ends == ["v1"]);  #expect(s.ended == nil);  #expect(s.problem == nil)
        expectReleased(s, media, audio)
        // A new call works after it.
        await s.start(project: nil)
        #expect(s.id == "v1");  #expect(api.started.count == 2);  #expect(media.open)
        await s.end()
    }

    @Test @MainActor func muteGoesToTheMediaAndANewCallStartsUnmuted() async {
        let media = FakeMedia(offer: "v=0 offer")
        let s = session(media: media);  await s.start(project: nil)
        s.toggleMute();  #expect(s.muted);  s.toggleMute();  #expect(!s.muted)
        #expect(media.mutes == [true, false])
        s.toggleMute();  await s.end();  #expect(!s.muted)
        await s.start(project: nil);  #expect(!s.muted)
        await s.end()
    }

    @Test @MainActor func muteWithNoCallDoesNothing() {
        let media = FakeMedia(offer: "v=0 offer")
        let s = session(media: media);  s.toggleMute()
        #expect(!s.muted);  #expect(media.mutes.isEmpty)
    }

    @Test @MainActor func interruptPostsAndSilencesTheVoiceForAMoment() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), sleeps = VoiceSleeps()
        let s = session(api, media: media, sleep: voiceSleep(sleeps, instant: [VoiceSession.interruptMute]))
        await s.start(project: nil)
        await s.interrupt()
        #expect(api.interrupts == ["v1"])
        await until { media.silences.count == 2 }
        #expect(media.silences == [true, false]);  #expect(sleeps.all.contains(.milliseconds(1500)))
        await s.end()
    }

    @Test @MainActor func cardsOfTheSessionAreKeptNewestLast() async {
        let s = session();  await s.start(project: nil)
        let a = VoiceCard(id: "d1", kind: "url", title: "The release note", url: "https://x", body: nil, at: 1)
        let b = VoiceCard(id: "d2", kind: "card", title: "Second", url: nil, body: "b", at: 2)
        s.apply(.voiceSend(sessionId: "v1", item: a));  s.apply(.voiceSend(sessionId: "other", item: b))
        #expect(s.cards == [a])
        s.apply(.voiceSend(sessionId: "v1", item: b));  #expect(s.cards.last == b)
        await s.end();  #expect(s.cards.isEmpty)
    }

    @Test @MainActor func threePingsThatFailEndTheCall() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio(), sleeps = VoiceSleeps()
        api.set { $0.pings = Array(repeating: .failure(.unreachable(.timedOut)), count: 3) }
        let s = session(api, media: media, audio: audio, sleep: voiceSleep(sleeps, instant: [VoiceSession.pingEvery]))
        await s.start(project: nil)
        await until { s.ended != nil }
        #expect(s.ended == "Voice ended. The connection was lost.");  #expect(api.pingCalls == 3)
        #expect(sleeps.all.filter { $0 == VoiceSession.pingEvery }.count == 3);  #expect(VoiceSession.pingEvery == .seconds(15))
        expectReleased(s, media, audio)
    }

    @Test @MainActor func aPingThatWorksResetsTheMissesAndSetsTheState() async {
        let api = FakeVoiceAPI(answer: answerV1)
        api.set { $0.pings = [.failure(.unreachable(.timedOut)), .failure(.unreachable(.timedOut)), .success(.speaking),
                              .failure(.unreachable(.timedOut)), .failure(.unreachable(.timedOut)), .failure(.unreachable(.timedOut))] }
        let s = session(api, sleep: voiceSleep(instant: [VoiceSession.pingEvery]))
        await s.start(project: nil)
        await until { s.ended != nil }
        #expect(api.pingCalls == 6)
        #expect(s.ended == "Voice ended. The connection was lost.")
    }

    @Test @MainActor func aPingAnswered404EndsAtOnce() async {
        // The daemon restarted or ended the session while the socket was down.
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.pings = [.failure(.http(status: 404, error: "That voice session is not open."))] }
        let s = session(api, media: media, audio: audio, sleep: voiceSleep(instant: [VoiceSession.pingEvery]))
        await s.start(project: nil)
        await until { s.ended != nil }
        #expect(api.pingCalls == 1);  #expect(s.ended == "Voice ended. The connection was lost.")
        expectReleased(s, media, audio)
    }

    @Test @MainActor func aPingThatSaysEndedFinishesTheCall() async {
        let api = FakeVoiceAPI(answer: answerV1), media = FakeMedia(offer: "v=0 offer"), audio = FakeAudio()
        api.set { $0.pings = [.success(.ended)] }
        let s = session(api, media: media, audio: audio, sleep: voiceSleep(instant: [VoiceSession.pingEvery]))
        await s.start(project: nil)
        await until { !s.isLive }
        expectReleased(s, media, audio)
    }

    @Test @MainActor func theMediaDropsForFiveSecondsAndTheCallIsLost() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio(), sleeps = VoiceSleeps()
        let s = session(api, media: media, audio: audio, sleep: voiceSleep(sleeps, instant: [VoiceSession.lostAfter]))
        await s.start(project: nil)
        media.onConnection?(false)
        await until { s.ended != nil }
        #expect(s.ended == "Voice ended. The connection was lost.");  #expect(sleeps.all.contains(.seconds(5)))
        await until { !api.ends.isEmpty }
        #expect(api.ends == ["v1"])
        expectReleased(s, media, audio)
    }

    @Test @MainActor func aShortDropThatComesBackIsNotLost() async {
        let media = FakeMedia(offer: "v=0 offer")
        let s = session(media: media)            // the 5 s wait never ends by itself
        await s.start(project: nil)
        media.onConnection?(false);  media.onConnection?(true)
        try? await Task.sleep(for: .milliseconds(30))
        #expect(s.isLive);  #expect(s.ended == nil)
        await s.end()
    }

    @Test @MainActor func aSecondStartWhileOneRunsDoesNothing() async {
        let api = FakeVoiceAPI(answer: answerV1), media = FakeMedia(offer: "v=0 offer")
        api.set { $0.gated = true }
        let s = session(api, media: media)
        let t = Task { await s.start(project: nil) }
        await until { !api.started.isEmpty }
        await s.start(project: nil)                         // while it connects
        api.release();  await t.value
        await s.start(project: nil)                         // while it is live
        #expect(api.started.count == 1);  #expect(media.offers == 1);  #expect(s.id == "v1")
        await s.end()
    }

    @Test @MainActor func endWhileTheDaemonWorksEndsTheSessionItMakes() async {
        let api = FakeVoiceAPI(answer: answerV1), media = FakeMedia(offer: "v=0 offer"), audio = FakeAudio()
        api.set { $0.gated = true }
        let s = session(api, media: media, audio: audio)
        let t = Task { await s.start(project: nil) }
        await until { !api.started.isEmpty }
        await s.end()
        expectReleased(s, media, audio)
        api.release();  await t.value
        await until { !api.ends.isEmpty }
        #expect(api.ends == ["v1"]);  #expect(media.answers.isEmpty)
        expectReleased(s, media, audio)
    }

    // MARK: The daemon refuses

    @Test @MainActor func noKeyIn409NamesTheKey() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.startError = .http(status: 409, error: "Voice needs an OpenAI key.") }
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .noKey("OpenAI"))
        expectReleased(s, media, audio)
    }

    @Test @MainActor func aStatusWithNoKeyStopsBeforeTheMicrophone() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.status = voiceStatusOf(provider: "realtime", kind: "webrtc", keyState: "none") }
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .noKey("OpenAI"));  #expect(audio.asked == 0);  #expect(media.offers == 0);  #expect(api.started.isEmpty)
        expectReleased(s, media, audio)
    }

    @Test @MainActor func aPipelineProviderStopsBeforeTheMicrophone() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.status = voiceStatusOf(provider: "cartesia", kind: "pipeline", keyState: "ok", needsKey: "cartesia") }
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .needsRealtimeProvider);  #expect(audio.asked == 0);  #expect(api.started.isEmpty)
        #expect(VoiceProblem.needsRealtimeProvider.text == "Voice in the app needs a realtime provider for now. Pick OpenAI Realtime or GPT-Live in Settings > Voice on the Mac.")
        expectReleased(s, media, audio)
    }

    @Test @MainActor func noStatusAnswerStillTries() async {
        // The web client goes on: the session request says what is wrong.
        let api = FakeVoiceAPI(answer: answerV1);  api.set { $0.statusError = .unreachable(.timedOut) }
        let s = session(api);  await s.start(project: nil)
        #expect(s.id == "v1")
        await s.end()
    }

    @Test @MainActor func aKeyThatTheProviderRefused() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.startError = .http(status: 502, error: "The voice key was refused by the provider.", code: "key_refused") }
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .keyRefused)
        expectReleased(s, media, audio)
    }

    @Test @MainActor func fiveHundredsGiveTheDaemonsReason() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        api.set { $0.startError = .http(status: 503, error: "Chat is unavailable.") }
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .unavailable("Chat is unavailable."))
        expectReleased(s, media, audio)
        api.set { $0.startError = .http(status: 502, error: "The voice provider could not be reached.") }
        await s.start(project: nil)
        #expect(s.problem == .startFailed("The voice provider could not be reached."))
        expectReleased(s, media, audio)
        api.set { $0.startError = .http(status: 500, error: "Internal server error") }
        await s.start(project: nil)
        #expect(s.problem == .startFailed("Internal server error"))
        api.set { $0.startError = .unreachable(.notConnectedToInternet) }
        await s.start(project: nil)
        #expect(s.problem == .startFailed(nil))
        #expect(VoiceProblem.startFailed(nil).text == "Dispatch did not answer. Tap Talk to try again.")
        expectReleased(s, media, audio)
    }

    @Test @MainActor func anAnswerWithNoSdpEndsThatSession() async {
        // The owner picked a pipeline provider on the Mac between the status and the start.
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: VoiceAnswer(id: "p1", sdp: nil, provider: "cartesia", model: "sonic-2")), audio = FakeAudio()
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .needsRealtimeProvider)
        await until { !api.ends.isEmpty }
        #expect(api.ends == ["p1"])
        expectReleased(s, media, audio)
    }

    @Test @MainActor func anAnswerThatTheMediaRefusesEndsThatSession() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        media.answerError = URLError(.cannotParseResponse)
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .startFailed(nil))
        await until { !api.ends.isEmpty }
        #expect(api.ends == ["v1"])
        expectReleased(s, media, audio)
    }

    @Test @MainActor func anOfferThatFailsReleasesTheAudio() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        media.offerError = URLError(.unknown)
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .startFailed(nil));  #expect(api.started.isEmpty);  #expect(media.closed >= 1)
        expectReleased(s, media, audio)
    }

    // MARK: The microphone and the audio session

    @Test @MainActor func aRefusedMicrophoneSaysSoAndOpensSettings() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        audio.allowed = false
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .micBlocked);  #expect(VoiceProblem.micBlocked.opensSettings);  #expect(media.offers == 0);  #expect(api.started.isEmpty)
        expectReleased(s, media, audio)
    }

    @Test @MainActor func anAudioSessionThatCannotStart() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        audio.activateError = URLError(.unknown)
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        #expect(s.problem == .micBusy);  #expect(media.offers == 0)
        expectReleased(s, media, audio)
    }

    @Test @MainActor func theBackgroundKeepsTheCallAndTheForegroundChecksIt() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        s.appEnteredBackground()
        #expect(s.isLive);  #expect(media.open);  #expect(audio.active)
        // Back: one ping at once. The daemon ended the call while the app slept.
        api.set { $0.pings = [.failure(.http(status: 404, error: "That voice session is not open."))] }
        await s.appBecameActive()
        #expect(api.pingCalls == 1);  #expect(s.ended == "Voice ended. The connection was lost.")
        expectReleased(s, media, audio)
    }

    @Test @MainActor func theForegroundWithNoCallSendsNothing() async {
        let api = FakeVoiceAPI(answer: answerV1)
        let s = session(api);  await s.appBecameActive()
        #expect(api.pingCalls == 0)
    }

    @Test @MainActor func aPhoneCallHoldsTheCallAndItsEndResumesIt() async {
        let media = FakeMedia(offer: "v=0 offer"), audio = FakeAudio()
        let s = session(media: media, audio: audio);  await s.start(project: nil)
        s.audioInterruptionBegan()
        #expect(s.held);  #expect(media.mutes.last == true);  #expect(s.isLive)
        s.audioInterruptionEnded()
        #expect(!s.held);  #expect(media.mutes.last == false);  #expect(audio.activations == 2);  #expect(audio.active)
        // The owner's own mute stays through a phone call.
        s.toggleMute();  s.audioInterruptionBegan();  s.audioInterruptionEnded()
        #expect(s.muted);  #expect(media.mutes.last == true)
        await s.end()
    }

    @Test @MainActor func anAudioSessionThatDoesNotComeBackEndsTheCall() async {
        let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        let s = session(api, media: media, audio: audio);  await s.start(project: nil)
        s.audioInterruptionBegan()
        audio.activateError = URLError(.unknown)
        s.audioInterruptionEnded()
        #expect(s.ended == "Voice ended. The audio did not come back after the interruption.")
        await until { !api.ends.isEmpty }
        #expect(api.ends == ["v1"])
        expectReleased(s, media, audio)
    }

    @Test @MainActor func anInterruptionWithNoCallDoesNothing() {
        let media = FakeMedia(offer: "v=0 offer"), audio = FakeAudio()
        let s = session(media: media, audio: audio)
        s.audioInterruptionBegan();  s.audioInterruptionEnded()
        #expect(!s.held);  #expect(audio.activations == 0);  #expect(media.mutes.isEmpty)
    }

    // MARK: Availability and the route

    @Test func aPipelineProviderNeedsARealtimeOne() throws {
        #expect(voiceAvailability(voiceStatusOf(provider: "cartesia", kind: "pipeline", keyState: "ok")) == .needsRealtimeProvider)
        #expect(voiceAvailability(voiceStatusOf(provider: "realtime", kind: "webrtc", keyState: "ok")) == .ready)
        #expect(voiceAvailability(voiceStatusOf(provider: "live", kind: "webrtc", keyState: "missing")) == .needsKey)
        // The recorded status: realtime is picked, and no secret is picked for its key.
        let recorded = try Fixture.decode(VoiceStatus.self, "voice-status.json")
        #expect(voiceAvailability(recorded) == .needsKey)
        #expect(voiceKeyLabel(recorded) == "OpenAI")
        #expect(recorded.idleEndSeconds == 180)
    }

    @Test func aProviderThatThisAppDoesNotKnow() {
        let st = VoiceStatus(keySet: true, settings: .object(["provider": .string("hologram")]), providers: [])
        guard case .off = voiceAvailability(st) else { Issue.record("not off"); return }
    }

    @Test func theRouteGoesToTheSpeakerOnlyWithNoPrivateDevice() {
        #expect(speakerOverride(preferSpeaker: true, privateRoute: false))
        #expect(!speakerOverride(preferSpeaker: true, privateRoute: true))       // headphones in, or Bluetooth
        #expect(!speakerOverride(preferSpeaker: false, privateRoute: false))     // the owner picked the earpiece
        #expect(!speakerOverride(preferSpeaker: false, privateRoute: true))
    }

    @Test func theStateWordsAreThoseOfTheWebBar() {
        #expect(voiceStateWord(.connecting, muted: false) == "Connecting")
        #expect(voiceStateWord(.listening, muted: false) == "Listening")
        #expect(voiceStateWord(.hearing, muted: false) == "Hearing you")
        #expect(voiceStateWord(.thinking, muted: false) == "Thinking")
        #expect(voiceStateWord(.speaking, muted: false) == "Speaking")
        #expect(voiceStateWord(.confirming, muted: false) == "Say yes to send")
        #expect(voiceStateWord(.listening, muted: true) == "Muted")
        #expect(voiceStateWord(.hearing, muted: true) == "Muted")
        #expect(voiceStateWord(.speaking, muted: true) == "Speaking")
    }

    @Test func theStartBodyIsTheWebClients() throws {
        let body = try JSONEncoder().encode(VoiceStartBody(sdp: "v=0", project: nil))
        let json = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        #expect(json?["sdp"] as? String == "v=0")
        let target = json?["target"] as? [String: Any]
        #expect(target?["kind"] as? String == "chat");  #expect(target?.keys.contains("project") == true);  #expect(target?["project"] is NSNull)
    }

    @Test func theRoutesAndTheirMethods() async throws {
        let t = RecordingTransport([.json(201, #"{"id":"v1","sdp":"v=0 a","provider":"realtime","model":"m","target":{"kind":"chat","id":"chat","label":"Chat"}}"#),
                                    .json(200, #"{"ok":true,"state":"listening"}"#), .json(200, #"{"ok":true}"#), .json(200, #"{"ok":true}"#)])
        let c = DaemonClient(address: DaemonAddress("http://mini:3456")!, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        let a = try await c.startVoice(sdp: "v=0 o", project: "p")
        #expect(a == VoiceAnswer(id: "v1", sdp: "v=0 a", provider: "realtime", model: "m"))
        #expect(try await c.pingVoice("v1") == .listening)
        try await c.interruptVoice("v1");  try await c.endVoice("v1")
        #expect(t.requests.map { "\($0.httpMethod!) \($0.url!.path(percentEncoded: true))" } ==
                ["POST /api/voice/session", "POST /api/voice/session/v1/ping", "POST /api/voice/session/v1/interrupt", "POST /api/voice/session/v1/end"])
    }

    @Test func aPingAnswerWithAStateThisAppDoesNotKnowIsNoState() async throws {
        let t = RecordingTransport([.json(200, #"{"ok":true,"state":"pondering"}"#)])
        let c = DaemonClient(address: DaemonAddress("http://mini:3456")!, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        #expect(try await c.pingVoice("v1") == nil)
    }

    /// A merge of the tolerant wire decoder (review C13) and the voice session: a state that this app does not
    /// know keeps the state that shows.
    @Test func aStateEventThisAppDoesNotKnowDecodesToUnknown() throws {
        let state = try JSONDecoder().decode(VoiceState.self, from: Data(#""pondering""#.utf8))
        #expect(state == .unknown)
    }

    // MARK: - Review E10

    /// V1 of review E. The early events play only when nothing newer came: a `listening` during `setAnswer` stays.
    @Test @MainActor func earlyEventsDoNotUndoANewerState() async {
        let api = FakeVoiceAPI(answer: answerV1);  api.set { $0.gated = true }
        let media = SlowAnswerMedia()
        let s = VoiceSession(api: api, media: media, audio: FakeAudio(), sleep: voiceSleep())
        let start = Task { await s.start(project: nil) }
        await until { api.started.count == 1 }
        s.apply(.voiceState(id: "v1", state: .thinking, reason: nil, error: nil))           // no id yet: kept
        s.apply(.voiceState(id: "v1", state: .connecting, reason: nil, error: nil))
        api.release()
        await until { media.waiting }
        s.apply(.voiceState(id: "v1", state: .listening, reason: nil, error: nil))          // the id is known: at once
        #expect(s.state == .listening)
        media.release();  await start.value
        #expect(s.state == .listening, "the old 'connecting' was played after the newer 'listening': \(String(describing: s.state))")
        await s.end()
    }

    /// With no newer event, only the newest early state plays.
    @Test @MainActor func onlyTheNewestEarlyStatePlays() async {
        let api = FakeVoiceAPI(answer: answerV1);  api.set { $0.gated = true }
        let s = session(api)
        let start = Task { await s.start(project: nil) }
        await until { api.started.count == 1 }
        s.apply(.voiceState(id: "v1", state: .listening, reason: nil, error: nil))
        s.apply(.voiceState(id: "v1", state: .thinking, reason: nil, error: nil))
        s.apply(.voiceState(id: "other", state: .speaking, reason: nil, error: nil))
        api.release();  await start.value
        #expect(s.state == .thinking)
        await s.end()
    }

    /// V2 of review E. A card that comes before the id is known shows only when it is this session's.
    @Test @MainActor func aCardOfAnotherSessionDuringTheStartIsNotShown() async {
        let api = FakeVoiceAPI(answer: answerV1);  api.set { $0.gated = true }
        let s = session(api)
        let start = Task { await s.start(project: nil) }
        await until { api.started.count == 1 }
        s.apply(.voiceSend(sessionId: "other", item: VoiceCard(id: "c1", kind: "link", title: "From the other call", url: nil, body: nil, at: 0)))
        s.apply(.voiceSend(sessionId: "v1", item: VoiceCard(id: "c2", kind: "link", title: "Of this call", url: nil, body: nil, at: 0)))
        api.release();  await start.value
        #expect(s.cards.map(\.title) == ["Of this call"], "the card of session 'other' shows under the orb")
        await s.end()
    }

    /// V3 of review E. The end of an interruption does not always come: the next foreground ends the hold.
    @Test @MainActor func anInterruptionWithNoEndIsHealedAtTheNextForeground() async {
        let audio = FakeAudio(), media = FakeMedia(offer: "v=0 offer")
        let s = session(media: media, audio: audio)
        await s.start(project: nil)
        s.audioInterruptionBegan();  #expect(s.held)
        await s.appBecameActive()
        #expect(!s.held, "no end notification: the call stays on hold (microphone off)")
        #expect(audio.activations == 2);  #expect(media.mutes.last == false)
        await s.end()
    }

    /// The foreground cannot take the audio back (another app holds it): the call ends with a clear line.
    @Test @MainActor func aHoldThatCannotEndEndsTheCall() async {
        let api = FakeVoiceAPI(answer: answerV1), audio = FakeAudio()
        let s = session(api, audio: audio)
        await s.start(project: nil)
        s.audioInterruptionBegan()
        audio.activateError = URLError(.unknown)
        await s.appBecameActive()
        #expect(!s.isLive);  #expect(s.ended == "Voice ended. The audio did not come back after the interruption.")
    }

    /// The key refusal is found by the daemon's `code`, not by its text.
    @Test @MainActor func aRefusedKeyIsFoundByItsCode() async {
        let api = FakeVoiceAPI(answer: answerV1)
        api.set { $0.startError = .http(status: 502, error: "Der Schlüssel wurde abgelehnt.", code: "key_refused") }
        let s = session(api)
        await s.start(project: nil)
        #expect(s.problem == .keyRefused)
    }

    /// After a call, other apps' audio comes back: the audio session goes off after the media is closed, and a
    /// failure is tried again once after a short wait.
    @Test @MainActor func theAudioGoesOffAfterTheMediaAndIsTriedAgainOnce() async {
        let media = FakeMedia(offer: "v=0 offer"), audio = FakeAudio()
        var mediaOpen: [Bool] = []
        audio.onDeactivate = { mediaOpen.append(media.open) }
        audio.deactivateFailures = 1
        let s = session(media: media, audio: audio, sleep: voiceSleep(instant: [VoiceSession.deactivateRetry]))
        await s.start(project: nil)
        await s.end()
        await until { audio.deactivations == 2 }
        #expect(mediaOpen == [false, false], "the audio session went off while the media was open")
        #expect(audio.deactivations == 2);  #expect(!audio.active)
    }
}

