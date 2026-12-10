import Foundation
import Observation

/// One recording: its audio file and its length.
public struct DictationRecording: Sendable, Equatable {
    public let url: URL
    public let duration: TimeInterval
    public init(url: URL, duration: TimeInterval) { self.url = url; self.duration = duration }
}

/// The microphone of a dictation. The app's one records with `AVAudioRecorder`; tests give a stand-in.
@MainActor public protocol DictationRecorder: AnyObject {
    /// The first call asks the owner; later calls read the answer.
    func permission() async -> Bool
    /// Starts a new recording in a new file.
    func start() throws
    /// Stops the recording and keeps its file. Nil: there is no recording.
    func stop() -> DictationRecording?
    /// Stops the recording and deletes its file.
    func cancel()
    /// The level of the sound now, from 0 (silence) to 1.
    var level: Double { get }
}

/// The dictation of the composer: record, then send the audio to the Mac, which gives back the text. The rules are
/// those of the web (`useDictation.ts`, `transcribeJob.ts`): a network failure tries again twice (after 1 s and 3 s),
/// an HTTP answer does not; the audio file stays until its text is in the draft or the owner discards it.
@MainActor @Observable public final class DictationModel {
    public enum Phase: Equatable, Sendable {
        case idle
        case recording
        /// The upload: the part that is sent (0 to 1).
        case sending(Double)
        /// The Mac waits for the provider.
        case transcribing
        /// The short text of the error. The recording is kept.
        case failed(String)
        /// The Mac has no dictation setup. The recording is kept.
        case noSetup
        /// The owner did not allow the microphone.
        case denied
    }

    public static let mimeType = "audio/mp4"
    /// A recording stops at this length, and its transcription starts.
    public static let limit: TimeInterval = 30 * 60
    public static let retryDelays: [Duration] = [.seconds(1), .seconds(3)]
    public static let noSetupText = "Set up dictation on your Mac: Settings › Dictation."
    public static let deniedText = "Dispatch has no access to the microphone."
    public static let startFailedText = "The microphone did not start."

    public private(set) var phase: Phase = .idle
    /// The seconds of the recording so far.
    public private(set) var elapsed: TimeInterval = 0
    /// The level of the sound now (0 to 1), while it records.
    public private(set) var level: Double = 0
    /// The recording that waits for its text.
    public private(set) var recording: DictationRecording?

    /// The text of a transcription (not empty). The composer puts it into the draft.
    @ObservationIgnored public var onText: ((String) -> Void)?

    @ObservationIgnored private let recorder: DictationRecorder
    @ObservationIgnored private let api: DictationAPI
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let sleep: @Sendable (Duration) async -> Void
    @ObservationIgnored private let tickEvery: Duration?
    @ObservationIgnored private var startedAt = Date()
    @ObservationIgnored private var ticker: Task<Void, Never>?
    @ObservationIgnored private var job: Task<Void, Never>?
    @ObservationIgnored private var starting = false
    /// The app went to the background while it recorded: the transcription starts when the app is active again.
    @ObservationIgnored private var waitsForActive = false
    /// Each try of an upload has its own number: a late event of an older try changes nothing.
    @ObservationIgnored private var attempt = 0

    /// `now`: the clock of the recording's length. `sleep`: the waits before a new try. `tickEvery`: how often the
    /// level and the time are read while it records; nil: never by itself (tests call `tick()`).
    public init(recorder: DictationRecorder, api: DictationAPI, now: @escaping () -> Date = Date.init,
                sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }, tickEvery: Duration? = .milliseconds(100)) {
        self.recorder = recorder
        self.api = api
        self.now = now
        self.sleep = sleep
        self.tickEvery = tickEvery
    }

    /// It records, sends or transcribes now (the row shows no button but Cancel and Done).
    public var isBusy: Bool {
        switch phase {
        case .recording, .sending, .transcribing: return true
        default: return false
        }
    }

    /// The microphone button: asks for the permission on first use, then records.
    public func start() async {
        guard !starting, phase == .idle || phase == .denied else { return }
        starting = true
        defer { starting = false }
        guard await recorder.permission() else { phase = .denied; return }
        do { try recorder.start() } catch { phase = .failed(Self.startFailedText); return }
        startedAt = now()
        elapsed = 0
        level = 0
        phase = .recording
        if let every = tickEvery {
            ticker = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: every)
                    guard !Task.isCancelled, let self else { return }
                    self.tick()
                }
            }
        }
    }

    /// Reads the time and the level. At the limit the recording stops and its transcription starts.
    public func tick() {
        guard phase == .recording else { return }
        elapsed = max(0, now().timeIntervalSince(startedAt))
        level = min(1, max(0, recorder.level))
        if elapsed >= Self.limit { done() }
    }

    /// Cancel: the recording stops and its file goes.
    public func cancel() {
        guard phase == .recording else { return }
        stopTicker()
        recorder.cancel()
        recording = nil
        phase = .idle
    }

    /// A switch to another server (review 1, finding 11): whatever runs stops in any phase (a recording, an upload, a
    /// wait for a new try), nothing of it reaches the composer, and the kept recording goes (no file stays with no owner).
    public func abandon() {
        stopTicker()
        if phase == .recording { recorder.cancel() }
        job?.cancel()
        job = nil
        attempt += 1                                // a late event of the upload changes nothing
        waitsForActive = false
        deleteRecording()
        phase = .idle
    }

    /// Done: the recording stops and its transcription starts.
    public func done() {
        guard phase == .recording else { return }
        guard stopRecording() else { return }
        job = Task { [weak self] in await self?.transcribe() }
    }

    /// Try again: the kept recording goes to the Mac again; with none, a new recording starts.
    public func retry() {
        switch phase {
        case .failed, .noSetup:
            if recording != nil { job = Task { [weak self] in await self?.transcribe() } }
            else { phase = .idle; job = Task { [weak self] in await self?.start() } }
        default: break
        }
    }

    /// Discard: the kept recording goes.
    public func discard() {
        switch phase {
        case .failed, .noSetup, .denied:
            deleteRecording()
            phase = .idle
        default: break
        }
    }

    /// The app goes to the background: a recording stops and is kept.
    public func didEnterBackground() {
        guard phase == .recording, stopRecording() else { return }
        waitsForActive = true
    }

    /// The app is active again: the transcription of a recording that stopped in the background starts.
    public func didBecomeActive() {
        guard waitsForActive else { return }
        waitsForActive = false
        job = Task { [weak self] in await self?.transcribe() }
    }

    /// The work that runs now (a transcription) is done (tests).
    public func settle() async { await job?.value }

    // MARK: - Inside

    /// Stops the microphone and keeps the file; the row shows "Sending…". False: there was no recording.
    private func stopRecording() -> Bool {
        stopTicker()
        elapsed = max(0, now().timeIntervalSince(startedAt))
        level = 0
        guard let r = recorder.stop() else { phase = .failed(Self.startFailedText); return false }
        recording = r
        phase = .sending(0)
        return true
    }

    private func stopTicker() {
        ticker?.cancel()
        ticker = nil
    }

    private func transcribe() async {
        guard let rec = recording else { phase = .idle; return }
        phase = .sending(0)
        let audio: Data
        do { audio = try await Task.detached(priority: .userInitiated) { try Data(contentsOf: rec.url) }.value }
        catch { phase = .failed("The recording cannot be read."); return }
        guard !Task.isCancelled else { return }
        var tries = 0
        while true {
            attempt += 1
            let this = attempt
            phase = .sending(0)
            do {
                let setup = try await api.dictationSetup()
                guard this == attempt, !Task.isCancelled else { return }
                guard setup.isReady else { phase = .noSetup; return }
                let text = try await api.transcribe(audio: audio, setup: setup, mimeType: Self.mimeType) { [weak self] part in
                    Task { @MainActor in self?.sent(part, attempt: this) }
                }
                guard this == attempt, !Task.isCancelled else { return }     // `abandon` ran meanwhile
                finish(text, rec)
                return
            } catch {
                guard this == attempt, !Task.isCancelled else { return }
                if Self.isNetwork(error), tries < Self.retryDelays.count {
                    await sleep(Self.retryDelays[tries])
                    guard this == attempt, !Task.isCancelled else { return }
                    tries += 1
                    continue
                }
                phase = .failed(Self.shortText(error))
                return
            }
        }
    }

    /// An upload event: the part that is sent; all of it, and the Mac transcribes.
    private func sent(_ part: Double, attempt this: Int) {
        guard this == attempt, case .sending = phase else { return }
        phase = part >= 1 ? .transcribing : .sending(part)
    }

    private func finish(_ text: String, _ rec: DictationRecording) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        deleteRecording()
        phase = .idle
        if !clean.isEmpty { onText?(clean) }
    }

    private func deleteRecording() {
        if let url = recording?.url { try? FileManager.default.removeItem(at: url) }
        recording = nil
    }

    /// No answer of the Mac (no network, a timeout, a lost connection). An HTTP answer is not one.
    nonisolated static func isNetwork(_ error: Error) -> Bool {
        if case DaemonError.unreachable = error { return true }
        return error is URLError
    }

    /// The text of the failure row: one line, at most 120 characters.
    public nonisolated static func shortText(_ error: Error) -> String {
        let text: String
        switch error {
        case DaemonError.http(413, _, _): text = "The recording is too large for the Mac (25 MB at most)."
        case DaemonError.http(_, let e, _): text = e
        case DaemonError.unreachable, is URLError: text = "The Mac does not answer."
        case DaemonError.notProven: text = "The Mac's address did not prove that it is the Mac."
        case DaemonError.redirected: text = DaemonError.redirectedText
        case DaemonError.badAnswer: text = "The answer of the Mac cannot be read."
        default: text = "The transcription failed."
        }
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        if line.isEmpty { return "The transcription failed." }
        return line.count > 120 ? String(line.prefix(119)) + "…" : line
    }

    /// The time of the row: "0:07", "12:30".
    public nonisolated static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds.rounded(.down)))
        return "\(s / 60):" + String(format: "%02d", s % 60)
    }

    /// Puts `text` into `draft` at `caret` (UTF-16 offset; nil or out of range: the end). One space goes before it
    /// when the character before the caret is not white space, and one after it when the character after the caret is
    /// not white space. Returns the new draft and the caret after the text.
    public nonisolated static func insert(_ text: String, into draft: String, at caret: Int?) -> (text: String, caret: Int) {
        let ns = draft as NSString
        var at = caret ?? ns.length
        if at < 0 || at > ns.length { at = ns.length }
        if at < ns.length {                                 // never inside a character (an emoji, a letter with its mark)
            let r = ns.rangeOfComposedCharacterSequence(at: at)
            if r.location != at { at = r.location + r.length }
        }
        let before = ns.substring(to: at)
        let after = ns.substring(from: at)
        let spaceBefore = before.last.map { !$0.isWhitespace } ?? false
        let spaceAfter = after.first.map { !$0.isWhitespace } ?? false
        let piece = (spaceBefore ? " " : "") + text + (spaceAfter ? " " : "")
        let out = before + piece + after
        return (out, (before as NSString).length + ((spaceBefore ? " " : "") + text as NSString).length)
    }
}
