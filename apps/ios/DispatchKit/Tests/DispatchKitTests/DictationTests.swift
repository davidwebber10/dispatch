import Foundation
import Synchronization
import Testing
@testable import DispatchKit

/// A microphone with no sound: each start writes a small file, and the test sets the permission and the level.
@MainActor final class FakeRecorder: DictationRecorder {
    var allowed = true
    var startFails = false
    var level: Double = 0.4
    private(set) var starts = 0
    private(set) var cancels = 0
    private(set) var file: URL?
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("dictation-\(UUID().uuidString)", isDirectory: true)

    func permission() async -> Bool { allowed }
    func start() throws {
        if startFails { throw CocoaError(.fileWriteUnknown) }
        starts += 1
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent("rec-\(starts).m4a")
        try Data([0x00, 0xFF, 0x0D, 0x0A, 0x2D, 0x2D]).write(to: url)
        file = url
    }
    func stop() -> DictationRecording? {
        defer { file = nil }
        return file.map { DictationRecording(url: $0, duration: 7) }
    }
    func cancel() {
        cancels += 1
        if let file { try? FileManager.default.removeItem(at: file) }
        file = nil
    }
}

/// The dictation routes of a test: the setup and a list of answers for the uploads, in order.
final class FakeDictationAPI: DictationAPI {
    enum Answer: Sendable { case text(String), error(DaemonError) }
    private let state: Mutex<(setup: DictationSetup, answers: [Answer], uploads: Int, mimes: [String])>
    init(setup: DictationSetup = .init(provider: "assemblyai", model: "universal-3-pro", secretName: "ASSEMBLYAI", saved: true), _ answers: [Answer]) {
        state = Mutex((setup, answers, 0, []))
    }
    var uploads: Int { state.withLock { $0.uploads } }
    var mimes: [String] { state.withLock { $0.mimes } }
    func dictationSetup() async throws -> DictationSetup { state.withLock { $0.setup } }
    func transcribe(audio: Data, setup: DictationSetup, mimeType: String, sent: @escaping @Sendable (Double) -> Void) async throws -> String {
        let a = state.withLock { s -> Answer in
            s.uploads += 1
            s.mimes.append(mimeType)
            return s.answers.isEmpty ? .text("") : s.answers.removeFirst()
        }
        sent(0.5)
        sent(1)
        switch a {
        case .text(let t): return t
        case .error(let e): throw e
        }
    }
}

/// A list that a closure adds to from any thread.
final class Log<T: Sendable>: Sendable {
    private let m = Mutex<[T]>([])
    func add(_ v: T) { m.withLock { $0.append(v) } }
    var all: [T] { m.withLock { $0 } }
}

/// A clock that the test moves.
final class FakeClock: Sendable {
    private let t = Mutex(Date(timeIntervalSince1970: 1_000_000))
    var now: Date { t.withLock { $0 } }
    func advance(_ s: TimeInterval) { t.withLock { $0 = $0.addingTimeInterval(s) } }
}

@MainActor @Suite struct DictationModelTests {
    let recorder = FakeRecorder()
    let clock = FakeClock()
    let waits = Log<Duration>()

    func model(_ api: FakeDictationAPI) -> (DictationModel, Log<String>) {
        let clock = clock, waits = waits
        let m = DictationModel(recorder: recorder, api: api, now: { clock.now }, sleep: { d in waits.add(d) }, tickEvery: nil)
        let texts = Log<String>()
        m.onText = { t in texts.add(t) }
        return (m, texts)
    }

    /// Review 1, finding 11: a switch to another server abandons the dictation in any phase: no text reaches the
    /// composer and no recording file stays.
    @Test func abandonStopsAnUploadAndDeletesTheRecording() async throws {
        let api = FakeDictationAPI([.text("for the old server")])
        let (m, texts) = model(api)
        await m.start()
        m.done()                                    // the upload is queued
        let url = try #require(m.recording?.url)
        m.abandon()
        await m.settle()
        try await Task.sleep(for: .milliseconds(50))
        #expect(texts.all.isEmpty)
        #expect(m.phase == .idle)
        #expect(m.recording == nil)
        #expect(!FileManager.default.fileExists(atPath: url.path))
    }

    @Test func abandonWhileItRecordsCancelsTheMicrophone() async {
        let (m, _) = model(FakeDictationAPI([]))
        await m.start()
        m.abandon()
        #expect(recorder.cancels == 1)
        #expect(m.phase == .idle)
    }

    @Test func abandonAfterAFailureDeletesTheKeptRecording() async throws {
        let api = FakeDictationAPI([.error(.http(status: 500, error: "Broken"))])
        let (m, _) = model(api)
        await m.start()
        m.done()
        await m.settle()
        let url = try #require(m.recording?.url)
        m.abandon()
        #expect(m.recording == nil)
        #expect(!FileManager.default.fileExists(atPath: url.path))
        #expect(m.phase == .idle)
    }

    @Test func aRecordingIsTranscribedAndItsFileGoes() async throws {
        let api = FakeDictationAPI([.text("  Hello from the phone.\n")])
        let (m, texts) = model(api)
        await m.start()
        #expect(m.phase == .recording)
        clock.advance(7.4)
        m.tick()
        #expect(abs(m.elapsed - 7.4) < 0.001 && m.level == 0.4)
        #expect(DictationModel.clock(m.elapsed) == "0:07")
        let file = try #require(recorder.file)
        m.done()
        #expect(m.phase == .sending(0))
        await m.settle()
        #expect(m.phase == .idle)
        #expect(texts.all == ["Hello from the phone."])
        #expect(api.mimes == ["audio/mp4"])
        #expect(!FileManager.default.fileExists(atPath: file.path))
        #expect(m.recording == nil)
    }

    @Test func noSetupKeepsTheRecordingAndSendsNothing() async throws {
        let api = FakeDictationAPI(setup: .init(provider: "assemblyai", model: "m", secretName: "S", saved: false), [.text("x")])
        let (m, texts) = model(api)
        await m.start()
        m.done()
        await m.settle()
        #expect(m.phase == .noSetup)
        #expect(api.uploads == 0)
        let kept = try #require(m.recording)
        #expect(FileManager.default.fileExists(atPath: kept.url.path))
        #expect(texts.all.isEmpty)
        let empty = FakeDictationAPI(setup: .init(provider: "", model: "m", secretName: "S", saved: true), [])
        let (m2, _) = model(empty)
        await m2.start()
        m2.done()
        await m2.settle()
        #expect(m2.phase == .noSetup)
        m2.discard()
        #expect(m2.phase == .idle && m2.recording == nil)
    }

    @Test func anHTTPErrorDoesNotTryAgain() async throws {
        let api = FakeDictationAPI([.error(.http(status: 502, error: "assemblyai 401: {\"error\":\"Invalid API key\"}\nmore")), .text("later")])
        let (m, texts) = model(api)
        await m.start()
        m.done()
        await m.settle()
        #expect(api.uploads == 1)
        #expect(waits.all.isEmpty)
        #expect(m.phase == .failed("assemblyai 401: {\"error\":\"Invalid API key\"}"))
        let kept = try #require(m.recording)
        #expect(FileManager.default.fileExists(atPath: kept.url.path))
        m.retry()                                               // Try again: the same recording
        await m.settle()
        #expect(m.phase == .idle && texts.all == ["later"])
        #expect(!FileManager.default.fileExists(atPath: kept.url.path))
        #expect(recorder.starts == 1)
    }

    @Test func aNetworkErrorTriesTwiceMoreThenFails() async throws {
        let api = FakeDictationAPI([.error(.unreachable(.timedOut)), .error(.unreachable(.networkConnectionLost)), .error(.unreachable(.notConnectedToInternet))])
        let (m, _) = model(api)
        await m.start()
        m.done()
        await m.settle()
        #expect(api.uploads == 3)
        #expect(waits.all == [.seconds(1), .seconds(3)])
        #expect(m.phase == .failed("The Mac does not answer."))
        #expect(m.recording != nil)
    }

    @Test func aNetworkErrorThenSuccess() async {
        let api = FakeDictationAPI([.error(.unreachable(.timedOut)), .text("second try")])
        let (m, texts) = model(api)
        await m.start()
        m.done()
        await m.settle()
        #expect(api.uploads == 2 && waits.all == [.seconds(1)])
        #expect(m.phase == .idle && texts.all == ["second try"])
    }

    @Test func cancelDeletesTheRecordingAndSendsNothing() async throws {
        let api = FakeDictationAPI([.text("x")])
        let (m, texts) = model(api)
        await m.start()
        let file = try #require(recorder.file)
        m.cancel()
        await m.settle()
        #expect(m.phase == .idle && m.recording == nil)
        #expect(recorder.cancels == 1 && api.uploads == 0)
        #expect(!FileManager.default.fileExists(atPath: file.path))
        #expect(texts.all.isEmpty)
    }

    @Test func theRecordingStopsAtThirtyMinutesAndIsTranscribed() async {
        let api = FakeDictationAPI([.text("a long one")])
        let (m, texts) = model(api)
        await m.start()
        clock.advance(29 * 60 + 59)
        m.tick()
        #expect(m.phase == .recording)
        clock.advance(1)
        m.tick()
        #expect(m.phase == .sending(0))
        #expect(DictationModel.clock(m.elapsed) == "30:00")
        await m.settle()
        #expect(texts.all == ["a long one"])
    }

    @Test func theBackgroundStopsTheRecordingAndActiveTranscribesIt() async {
        let api = FakeDictationAPI([.text("said before the lock")])
        let (m, texts) = model(api)
        await m.start()
        m.didEnterBackground()
        #expect(m.recording != nil)
        await m.settle()
        #expect(api.uploads == 0)                               // nothing goes while the app is in the background
        m.didBecomeActive()
        await m.settle()
        #expect(api.uploads == 1 && texts.all == ["said before the lock"])
        m.didBecomeActive()                                     // a second active starts nothing
        await m.settle()
        #expect(api.uploads == 1)
    }

    @Test func aDeniedMicrophoneRecordsNothing() async {
        recorder.allowed = false
        let (m, _) = model(FakeDictationAPI([]))
        await m.start()
        #expect(m.phase == .denied && recorder.starts == 0)
        m.discard()
        #expect(m.phase == .idle)
    }

    @Test func aMicrophoneThatDoesNotStartFails() async {
        recorder.startFails = true
        let (m, _) = model(FakeDictationAPI([]))
        await m.start()
        #expect(m.phase == .failed(DictationModel.startFailedText) && m.recording == nil)
        recorder.startFails = false
        m.retry()                                               // no recording: Try again records again
        await m.settle()
        #expect(m.phase == .recording)
    }

    @Test func theErrorTextIsShort() {
        let long = String(repeating: "x", count: 300)
        #expect(DictationModel.shortText(DaemonError.http(status: 502, error: long)).count == 120)
        #expect(DictationModel.shortText(DaemonError.http(status: 413, error: "Audio too large (max 25MB)")) == "The recording is too large for the Mac (25 MB at most).")
        #expect(DictationModel.shortText(DaemonError.http(status: 400, error: "")) == "The transcription failed.")
    }
}

@Suite struct DictationInsertTests {
    @Test func theTextGoesAtTheCaret() {
        #expect(DictationModel.insert("hello", into: "", at: nil) == ("hello", 5))
        #expect(DictationModel.insert("world", into: "Say", at: nil) == ("Say world", 9))           // no white space at the end
        #expect(DictationModel.insert("world", into: "Say ", at: nil) == ("Say world", 9))          // white space at the end
        #expect(DictationModel.insert("world", into: "Say\n", at: nil) == ("Say\nworld", 9))
        #expect(DictationModel.insert("big", into: "a cat", at: 2) == ("a big cat", 5))            // after a space, before a word
        #expect(DictationModel.insert("big", into: "a cat", at: 0) == ("big a cat", 3))
        #expect(DictationModel.insert("x", into: "ab", at: 99) == ("ab x", 4))                     // out of range: the end
        #expect(DictationModel.insert("x", into: "e\u{301}", at: 1) == ("e\u{301} x", 4))             // never inside a character (a letter and its mark)
    }
}

@Suite struct MultipartTests {
    @Test func theBodyHasTheFieldsInOrderThenTheFile() {
        let setup = DictationSetup(provider: "assemblyai", model: "universal-3-pro", secretName: "ASSEMBLYAI", saved: true)
        let audio = Data([0x00, 0xFF, 0x0D, 0x0A, 0x2D, 0x2D, 0x42, 0x00])          // NUL, 0xFF, CRLF and "--" go in as they are
        let body = Multipart.body(fields: Multipart.transcribeFields(setup, mimeType: "audio/mp4"), fileField: "file", filename: "audio.m4a",
                                  contentType: "audio/mp4", file: audio, boundary: "B0")
        var want = Data()
        let head = """
        --B0\r
        Content-Disposition: form-data; name="provider"\r
        \r
        assemblyai\r
        --B0\r
        Content-Disposition: form-data; name="model"\r
        \r
        universal-3-pro\r
        --B0\r
        Content-Disposition: form-data; name="secretName"\r
        \r
        ASSEMBLYAI\r
        --B0\r
        Content-Disposition: form-data; name="mimeType"\r
        \r
        audio/mp4\r
        --B0\r
        Content-Disposition: form-data; name="file"; filename="audio.m4a"\r
        Content-Type: audio/mp4\r
        \r

        """
        want.append(Data(head.utf8))
        want.append(audio)
        want.append(Data("\r\n--B0--\r\n".utf8))
        #expect(body == want)
        #expect(Multipart.contentType(boundary: "B0") == "multipart/form-data; boundary=B0")
        #expect(Multipart.transcribeFields(setup, mimeType: "audio/mp4", language: "en").last! == ("language", "en"))
    }

    @Test func aQuoteInANameCannotEndTheHeader() {
        let body = Multipart.body(fields: [], fileField: "file", filename: "a\"b\r\n.m4a", contentType: "audio/mp4", file: Data(), boundary: "B")
        #expect(String(decoding: body, as: UTF8.self).contains(#"filename="a%22b%0D%0A.m4a""#))
    }

    @Test func theBoundaryIsNew() { #expect(Multipart.boundary() != Multipart.boundary()) }

    /// The client: the setup route, then the upload with its content type, the cookie (after the proof) and the long timeout.
    @Test func theClientSendsTheForm() async throws {
        let t = RecordingTransport(byPath: [
            "/api/settings/dictation": .json(200, #"{"provider":"assemblyai","model":"universal-3-pro","secretName":"ASSEMBLYAI","saved":true}"#),
            "/api/transcribe": .json(200, #"{"text":"It works.","language":"en"}"#),
        ])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(testCookie), transport: t, appVersion: "1.0")
        let setup = try await c.dictationSetup()
        #expect(setup.isReady)
        let text = try await c.transcribe(audio: Data([1, 2, 3]), setup: setup, mimeType: "audio/mp4") { _ in }
        #expect(text == "It works.")
        let r = try #require(t.requests.last)
        #expect(r.httpMethod == "POST" && r.url?.path == "/api/transcribe")
        let type = try #require(r.value(forHTTPHeaderField: "Content-Type"))
        #expect(type.hasPrefix("multipart/form-data; boundary=DispatchBoundary-"))
        #expect(r.value(forHTTPHeaderField: "Cookie") == "dispatch_access=\(testCookie)")
        #expect(r.timeoutInterval == DaemonClient.transcribeTimeout)
        let boundary = String(type.dropFirst("multipart/form-data; boundary=".count))
        let body = String(decoding: r.httpBody ?? Data(), as: UTF8.self)
        #expect(body.hasPrefix("--\(boundary)\r\nContent-Disposition: form-data; name=\"provider\""))
        #expect(body.contains("name=\"file\"; filename=\"audio.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n\u{1}\u{2}\u{3}\r\n--\(boundary)--\r\n"))
    }

    @Test func anErrorAnswerIsAnHTTPError() async {
        let t = RecordingTransport(byPath: ["/api/transcribe": .json(502, #"{"error":"assemblyai 500: down"}"#)])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore(testCookie), transport: t, appVersion: "1.0")
        let setup = DictationSetup(provider: "assemblyai", model: "m", secretName: "S", saved: true)
        await #expect(throws: DaemonError.http(status: 502, error: "assemblyai 500: down")) {
            try await c.transcribe(audio: Data(), setup: setup, mimeType: "audio/mp4") { _ in }
        }
    }
}
