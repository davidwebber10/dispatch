import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// A microphone with no sound for the composer tests.
@MainActor final class SilentRecorder: DictationRecorder {
    private var file: URL?
    func permission() async -> Bool { true }
    func start() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("dictation-\(UUID().uuidString).m4a")
        try Data([1, 2, 3]).write(to: url)
        file = url
    }
    func stop() -> DictationRecording? { defer { file = nil }; return file.map { DictationRecording(url: $0, duration: 3) } }
    func cancel() { file.map { try? FileManager.default.removeItem(at: $0) }; file = nil }
    var level: Double { 0.5 }
}

/// The Mac's dictation for the composer tests: a setup and one text.
final class TextDictationAPI: DictationAPI {
    let text: String
    init(_ text: String) { self.text = text }
    func dictationSetup() async throws -> DictationSetup { DictationSetup(provider: "assemblyai", model: "m", secretName: "S", saved: true) }
    func transcribe(audio: Data, setup: DictationSetup, mimeType: String, sent: @escaping @Sendable (Double) -> Void) async throws -> String { text }
}

@MainActor
final class ComposerDictationTests: XCTestCase {
    private let api = ComposerFakeAPI()

    private func composer(turn: TurnStatus = .idle, said: String = "from the microphone") throws -> ComposerModel {
        let cache = try ChatCache(url: composerCacheURL())
        let chat = ChatStore(api: api, cache: cache)
        chat.apply(.turn(TurnState(status: turn, error: nil)))
        let dictation = DictationModel(recorder: SilentRecorder(), api: TextDictationAPI(said), tickEvery: nil)
        return ComposerModel(chat: chat, api: api, cache: cache, dictation: dictation)
    }

    private func waitFor(_ what: @autoclosure () -> Bool, _ message: String = "") async {
        for _ in 0..<100 where !what() { try? await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(what(), message)
    }

    /// The microphone shows beside each of the three right buttons.
    func testTheMicrophoneShowsBesideEachRightButton() throws {
        let voice = try composer(turn: .idle)
        XCTAssertEqual(voice.rightButton, .voice);  XCTAssertTrue(voice.showsMic);  XCTAssertTrue(voice.micEnabled)
        voice.text = "hi"
        XCTAssertEqual(voice.rightButton, .send);  XCTAssertTrue(voice.showsMic)
        let stop = try composer(turn: .running)
        XCTAssertEqual(stop.rightButton, .stop);  XCTAssertTrue(stop.showsMic)
    }

    /// While it records and while it transcribes the row is there and the microphone is not; the voice button waits.
    func testTheMicrophoneHidesWhileItRecordsAndTheTextGoesToTheCaret() async throws {
        let m = try composer(said: "big")
        m.text = "a cat"
        m.caret.location = 2                                    // the owner's caret: after "a "
        m.tapMic()
        await waitFor(m.dictation.phase == .recording, "no recording")
        XCTAssertFalse(m.showsMic)
        XCTAssertFalse(m.voiceEnabled)
        XCTAssertEqual(m.text, "a cat")                         // the draft stays
        m.dictation.done()
        XCTAssertFalse(m.showsMic)                              // sending
        await m.dictation.settle()
        XCTAssertTrue(m.showsMic)
        XCTAssertTrue(m.voiceEnabled)
        XCTAssertEqual(m.text, "a big cat")
        XCTAssertEqual(m.caret.next, 5)                         // the caret goes after the text
        XCTAssertTrue(api.sent.isEmpty, "a dictation sent the message")
    }

    /// A draft with no white space at its end gets one space before the text.
    func testTheTextGoesAtTheEndWithASpace() async throws {
        let m = try composer(said: "and more")
        m.text = "Some words"
        m.tapMic()
        await waitFor(m.dictation.phase == .recording)
        m.dictation.done()
        await m.dictation.settle()
        XCTAssertEqual(m.text, "Some words and more")
    }

    /// A voice call has the microphone: the button cannot be used.
    func testTheMicrophoneIsDisabledDuringACall() async throws {
        let m = try composer()
        m.isCallLive = { true }
        XCTAssertTrue(m.showsMic)
        XCTAssertFalse(m.micEnabled)
        m.tapMic()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(m.dictation.phase, .idle)
        m.isCallLive = { false }
        XCTAssertTrue(m.micEnabled)
    }
}
