import Foundation
import Testing
@testable import DispatchKit

@Suite struct SwitchPacerTests {
    @Test func atLeastFiveSecondsThenLonger() {
        var p = SwitchPacer()
        var allowed: [Int] = []
        for t in 0...200 where p.mayStart(at: .seconds(t)) { allowed.append(t) }
        #expect(allowed == [0, 5, 15, 35, 75, 135, 195])
        p.reset()
        let afterAnAnswer = p.mayStart(at: .seconds(196)), tooSoon = p.mayStart(at: .seconds(200))
        #expect(afterAnAnswer)
        #expect(!tooSoon)
    }

    @Test func theCodesOfNoNetwork() {
        for c in [URLError.Code.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff] { #expect(meansNoNetwork(c)) }
        for c in [URLError.Code.timedOut, .cannotConnectToHost, .cannotFindHost] { #expect(!meansNoNetwork(c)) }
    }
}
