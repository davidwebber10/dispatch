import XCTest
import DispatchKit
@testable import DispatchApp

/// The real media with a real RTCPeerConnection and a real offer, on the simulator. No network: no
/// ICE server, and nothing goes to the daemon or to a provider.
@MainActor final class WebRTCVoiceMediaTests: XCTestCase {
    func testTheOfferHasTheMicrophoneAndTheEventsChannel() async throws {
        let media = WebRTCVoiceMedia()
        let sdp = try await media.makeOffer()
        XCTAssertTrue(sdp.hasPrefix("v=0"))
        XCTAssertTrue(sdp.contains("m=audio"))
        XCTAssertTrue(sdp.contains("m=application"))
        XCTAssertTrue(sdp.contains("a=sendrecv"))
        media.setMuted(true)
        media.setVoiceSilenced(true)
        media.close()
        // A second call on the same object: a new connection.
        let again = try await media.makeOffer()
        XCTAssertTrue(again.contains("m=audio"))
        media.close()
    }

    func testAnAnswerWithNoConnectionFails() async {
        let media = WebRTCVoiceMedia()
        do { try await media.setAnswer("v=0"); XCTFail("no error") } catch {}
    }
}
