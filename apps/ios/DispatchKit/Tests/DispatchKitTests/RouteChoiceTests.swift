import Foundation
import Testing
@testable import DispatchKit

@Suite struct RouteChoiceTests {
    @Test func routeChoice() {
        let ts = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, lan = DaemonAddress("http://192.168.1.20:3456")!
        #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: true, address: ts) == .tailscale)
        #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: true, address: lan) == .direct)
        #expect(chooseRoute(wanted: true, frameworkInBuild: false, signedIn: true, address: ts) == .direct)
        #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: false, address: ts) == .direct)
        #expect(chooseRoute(wanted: false, frameworkInBuild: true, signedIn: true, address: ts) == .direct)
    }

    @Test func aTailnetIPAddressIsATailnetAddress() {
        let ip = DaemonAddress("http://100.101.102.103:3456")!
        #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: true, address: ip) == .tailscale)
    }
}
