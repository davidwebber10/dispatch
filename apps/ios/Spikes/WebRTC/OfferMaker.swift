// Spike B: one WebRTC offer with an audio track and the "oai-events" data channel.
// The WebRTC headers have no Sendable marks, so the import is @preconcurrency.
@preconcurrency import WebRTC

final class OfferMaker {
    enum OfferError: Error { case noPeerConnection, noDataChannel }

    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(),
                                        decoderFactory: RTCDefaultVideoDecoderFactory())
    }()

    private var connection: RTCPeerConnection?
    private var channel: RTCDataChannel?

    func makeOffer() async throws -> String {
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.iceServers = []
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let factory = Self.factory
        guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: nil) else {
            throw OfferError.noPeerConnection
        }
        connection = pc

        let source = factory.audioSource(with: constraints)
        let track = factory.audioTrack(with: source, trackId: "audio0")
        pc.add(track, streamIds: ["stream0"])

        guard let dc = pc.dataChannel(forLabel: "oai-events", configuration: RTCDataChannelConfiguration()) else {
            throw OfferError.noDataChannel
        }
        channel = dc

        let offer = try await pc.offer(for: constraints)
        try await pc.setLocalDescription(offer)
        return offer.sdp
    }

    deinit { connection?.close() }
}
