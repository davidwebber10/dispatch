// Spike B: the WebRTC package makes an offer. Throwaway code (see Spikes/RESULTS.md).
import SwiftUI

@main
struct SpikeWebRTCApp: App {
    @State private var result = "-"

    var body: some Scene {
        WindowGroup {
            VStack(spacing: 12) {
                Button("make-offer") {
                    Task {
                        do {
                            let sdp = try await OfferMaker().makeOffer()
                            result = "ok, \(sdp.count) bytes, audio=\(sdp.contains("m=audio")) data=\(sdp.contains("m=application"))"
                        } catch {
                            result = "error: \(error)"
                        }
                    }
                }
                .accessibilityIdentifier("make-offer")
                Text(result).accessibilityIdentifier("offer-result")
            }
            .padding()
        }
    }
}
