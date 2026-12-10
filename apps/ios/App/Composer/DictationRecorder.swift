import AVFoundation
import DispatchKit

/// The microphone of a dictation: AAC in an `.m4a` file in the app's caches, mono, about 32 kbit/s (`audio/mp4`).
/// The audio session records only while a recording runs, then it goes off so other apps' audio comes back. A voice
/// call sets its own session at its start (`AudioRoute.activate`), so a call after a dictation gets the call's setup.
@MainActor final class AudioDictationRecorder: DictationRecorder {
    private var recorder: AVAudioRecorder?

    static var folder: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Dictation", isDirectory: true)
    }

    static let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: 22_050,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 32_000,
        AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
    ]

    func permission() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    func start() throws {
        cancel()
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default, options: [.allowBluetoothHFP])
        try session.setActive(true)
        do {
            try FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
            let url = Self.folder.appendingPathComponent("dictation-\(UUID().uuidString).m4a")
            let r = try AVAudioRecorder(url: url, settings: Self.settings)
            r.isMeteringEnabled = true
            guard r.record() else { throw CocoaError(.fileWriteUnknown) }
            recorder = r
        } catch {
            endSession()
            throw error
        }
    }

    func stop() -> DictationRecording? {
        guard let r = recorder else { return nil }
        let duration = r.currentTime                    // zero once it stops
        r.stop()
        recorder = nil
        endSession()
        return DictationRecording(url: r.url, duration: duration)
    }

    func cancel() {
        guard let r = recorder else { return }
        r.stop()
        r.deleteRecording()
        recorder = nil
        endSession()
    }

    /// The average power of the last moment, from -50 dB (silence) to 0 dB, as 0 to 1.
    var level: Double {
        guard let r = recorder else { return 0 }
        r.updateMeters()
        return min(1, max(0, (Double(r.averagePower(forChannel: 0)) + 50) / 50))
    }

    private func endSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

#if DEBUG
/// The microphone of a scene (screen tests): no permission prompt and no sound. Each start writes a few bytes
/// to a file, and the level moves on its own.
@MainActor final class SceneDictationRecorder: DictationRecorder {
    private var file: URL?
    private var started = Date()

    func permission() async -> Bool { true }

    func start() throws {
        try FileManager.default.createDirectory(at: AudioDictationRecorder.folder, withIntermediateDirectories: true)
        let url = AudioDictationRecorder.folder.appendingPathComponent("scene-\(UUID().uuidString).m4a")
        try Data("scene audio".utf8).write(to: url)
        file = url
        started = Date()
    }

    func stop() -> DictationRecording? {
        defer { file = nil }
        return file.map { DictationRecording(url: $0, duration: Date().timeIntervalSince(started)) }
    }

    func cancel() {
        if let file { try? FileManager.default.removeItem(at: file) }
        file = nil
    }

    var level: Double { file == nil ? 0 : 0.5 + 0.4 * sin(Date().timeIntervalSince(started) * 6) }
}
#endif
