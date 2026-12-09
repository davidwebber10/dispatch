import XCTest
@testable import SpikeWebRTC

final class OfferTests: XCTestCase {
    func testOfferHasAudioAndTheEventsChannel() async throws {
        let sdp = try await OfferMaker().makeOffer()          // an audio track, and a data channel "oai-events"
        XCTAssertTrue(sdp.contains("m=audio"))
        XCTAssertTrue(sdp.contains("m=application"))
        XCTAssertTrue(sdp.hasPrefix("v=0"))
    }
}
