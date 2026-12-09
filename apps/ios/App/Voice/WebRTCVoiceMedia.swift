// The real media of a call (Task 29): Google's WebRTC from stasel/WebRTC (Decision: webrtc stasel).
// As thin as it can be: all the rules are in DispatchKit's VoiceSession. The headers have no Sendable
// marks, so the import is @preconcurrency (Spikes/RESULTS.md). Nothing here logs an SDP.
@preconcurrency import WebRTC
import DispatchKit

@MainActor final class WebRTCVoiceMedia: VoiceMedia {
    enum MediaError: Error { case noPeerConnection, noDataChannel, noLocalDescription }

    /// One factory for the app; `RTCInitializeSSL` once before it.
    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
    }()

    var onConnection: ((Bool) -> Void)?
    private var connection: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var microphone: RTCAudioTrack?
    private var watcher: ConnectionWatcher?

    /// A new connection: one microphone track, the data channel `oai-events` (the provider expects it; nothing
    /// is sent on it), the offer, then the ICE candidates for `VoiceSession.iceWait` at most.
    func makeOffer() async throws -> String {
        close()
        let factory = Self.factory
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let watcher = ConnectionWatcher { [weak self] up in Task { @MainActor in self?.onConnection?(up) } }
        guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: watcher) else { throw MediaError.noPeerConnection }
        connection = pc
        self.watcher = watcher
        let track = factory.audioTrack(with: factory.audioSource(with: constraints), trackId: "mic0")
        pc.add(track, streamIds: ["voice0"])
        microphone = track
        guard let dc = pc.dataChannel(forLabel: "oai-events", configuration: RTCDataChannelConfiguration()) else { throw MediaError.noDataChannel }
        channel = dc
        let offer = try await pc.offer(for: constraints)
        try await pc.setLocalDescription(offer)
        let deadline = ContinuousClock.now + VoiceSession.iceWait
        while pc.iceGatheringState != .complete, ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(50))
        }
        guard connection === pc, let sdp = pc.localDescription?.sdp else { throw MediaError.noLocalDescription }
        return sdp
    }

    func setAnswer(_ sdp: String) async throws {
        guard let pc = connection else { throw MediaError.noPeerConnection }
        try await pc.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
    }

    func setMuted(_ muted: Bool) { microphone?.isEnabled = !muted }

    func setVoiceSilenced(_ on: Bool) {
        for t in connection?.transceivers ?? [] where t.mediaType == .audio { t.receiver.track?.isEnabled = !on }
    }

    func close() {
        microphone?.isEnabled = false
        channel?.close()
        connection?.close()
        channel = nil; connection = nil; microphone = nil; watcher = nil
    }
}

/// The delegate of a connection. WebRTC calls it on its own thread, so it holds only a Sendable closure
/// and is Sendable itself (final, immutable): no `@unchecked`.
private final class ConnectionWatcher: NSObject, RTCPeerConnectionDelegate, Sendable {
    let changed: @Sendable (Bool) -> Void
    init(_ changed: @escaping @Sendable (Bool) -> Void) { self.changed = changed }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        switch newState {
        case .failed, .closed, .disconnected: changed(false)
        case .connected: changed(true)
        default: break
        }
    }
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}
