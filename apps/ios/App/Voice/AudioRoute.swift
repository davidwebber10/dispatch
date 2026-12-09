// The audio session of a call (Task 29): `.playAndRecord` in the mode `.voiceChat`, Bluetooth allowed,
// the speaker by default. It is active only for a call; at the end it is deactivated so other apps'
// audio comes back. The call goes on with the screen locked (the `audio` background mode of project.yml).
@preconcurrency import WebRTC
import AVFoundation
import AVKit
import UIKit
import DispatchKit

@MainActor @Observable final class AudioRoute: VoiceAudio {
    /// The owner's pick: the speaker (the default of each call), or the system route (earpiece, headphones, Bluetooth).
    private(set) var preferSpeaker = true
    /// The interruption and its end, for the session (VoiceModel sets them).
    @ObservationIgnored var onInterruption: ((Bool) -> Void)?
    @ObservationIgnored private var active = false
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    init() {
        // WebRTC must not start the audio by itself: the app turns it on for a call only.
        let rtc = RTCAudioSession.sharedInstance()
        rtc.useManualAudio = true
        rtc.isAudioEnabled = false
        let c = RTCAudioSessionConfiguration.webRTC()
        c.category = AVAudioSession.Category.playAndRecord.rawValue
        c.mode = AVAudioSession.Mode.voiceChat.rawValue
        c.categoryOptions = [.allowBluetoothHFP, .allowBluetoothA2DP]
        RTCAudioSessionConfiguration.setWebRTC(c)
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                MainActor.assumeIsolated { self?.interrupted(raw.flatMap(AVAudioSession.InterruptionType.init)) }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.applyRoute() }
            },
        ]
    }

    /// The first call asks the system (the usage text of project.yml); later calls read the answer.
    func microphoneAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    func activate() throws {
        let rtc = RTCAudioSession.sharedInstance()
        rtc.lockForConfiguration()
        defer { rtc.unlockForConfiguration() }
        try rtc.setConfiguration(RTCAudioSessionConfiguration.webRTC(), active: true)
        rtc.isAudioEnabled = true
        active = true
        applyRoute()
    }

    /// After the media is closed (the session calls it then). The session goes off with `.notifyOthersOnDeactivation`
    /// first, so other apps' audio comes back; a failure (audio still running) throws, and the session tries again.
    func deactivate() throws {
        let rtc = RTCAudioSession.sharedInstance()
        rtc.isAudioEnabled = false
        active = false
        preferSpeaker = true
        rtc.lockForConfiguration()
        defer { rtc.unlockForConfiguration() }
        try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        try? rtc.setActive(false)                       // WebRTC's own count of activations (the session is off already)
    }

    /// The speaker button: the speaker, or the system route.
    func toggleSpeaker() {
        preferSpeaker.toggle()
        applyRoute()
    }

    /// iOS clears the override at each route change (headphones in or out), so it is set again each time.
    private func applyRoute() {
        guard active else { return }
        let s = AVAudioSession.sharedInstance()
        let privateKinds: Set<AVAudioSession.Port> = [.headphones, .bluetoothHFP, .bluetoothA2DP, .bluetoothLE, .carAudio, .airPlay, .usbAudio]
        let isPrivate = s.currentRoute.outputs.contains { privateKinds.contains($0.portType) }
        try? s.overrideOutputAudioPort(speakerOverride(preferSpeaker: preferSpeaker, privateRoute: isPrivate) ? .speaker : .none)
    }

    private func interrupted(_ type: AVAudioSession.InterruptionType?) {
        guard active, let type else { return }
        switch type {
        case .began: onInterruption?(true)
        case .ended: onInterruption?(false)
        @unknown default: break
        }
    }
}

/// The system route picker (a long press on the speaker button): an invisible AVRoutePickerView whose button is tapped.
@MainActor enum RoutePicker {
    static func show() {
        let picker = AVRoutePickerView(frame: .zero)
        guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return }
        picker.isHidden = true
        window.addSubview(picker)
        picker.subviews.compactMap { $0 as? UIButton }.first?.sendActions(for: .touchUpInside)
        Task { try? await Task.sleep(for: .seconds(1)); picker.removeFromSuperview() }
    }
}
