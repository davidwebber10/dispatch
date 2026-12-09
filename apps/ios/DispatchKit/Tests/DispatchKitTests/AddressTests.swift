import Foundation
import Testing
@testable import DispatchKit

@Suite struct AddressTests {
    @Test func addressRules() {
        #expect(DaemonAddress("mini.tail1a2b.ts.net:3456")?.url.absoluteString == "http://mini.tail1a2b.ts.net:3456")
        #expect(DaemonAddress("https://d.example.com/")?.url.absoluteString == "https://d.example.com")
        #expect(DaemonAddress("http://100.101.102.103:3456")!.needsPlainHTTPWarning == false)
        #expect(DaemonAddress("http://192.168.1.20:3456")!.needsPlainHTTPWarning == false)
        #expect(DaemonAddress("http://203.0.113.9:3456")!.needsPlainHTTPWarning == true)
        #expect(DaemonAddress("https://203.0.113.9")!.needsPlainHTTPWarning == false)
        #expect(DaemonAddress("http://mini.tail1a2b.ts.net:3456")!.eventsURL.absoluteString == "ws://mini.tail1a2b.ts.net:3456/api/events")
        #expect(DaemonAddress("   ") == nil)
    }

    @Test func anAddressDropsThePathTheQueryAndSpaces() {
        #expect(DaemonAddress("  http://mini:3456/some/page?x=1#code=ABCD-2345 ")?.url.absoluteString == "http://mini:3456")
        #expect(DaemonAddress("https://d.example.com")!.eventsURL.absoluteString == "wss://d.example.com/api/events")
        #expect(DaemonAddress("ftp://mini") == nil)
        #expect(DaemonAddress("http://") == nil)
        #expect(DaemonAddress("http://[fd7a:115c:a1e0::1]:3456")?.url.absoluteString == "http://[fd7a:115c:a1e0::1]:3456")
    }

    @Test func privateAndTailnetAddresses() {
        for text in ["http://10.0.0.5", "http://172.16.0.1", "http://172.31.255.1", "http://192.168.0.1", "http://127.0.0.1:3456",
                     "http://169.254.1.1", "http://100.64.0.1", "http://100.127.255.255", "http://[fd7a:115c:a1e0::1]", "http://[fe80::1]",
                     "http://mini.tail1a2b.ts.net", "http://mini.local", "http://mini", "http://localhost:3456"] {
            #expect(DaemonAddress(text)!.isPrivateOrTailnet, "\(text)")
        }
        for text in ["http://172.32.0.1", "http://100.128.0.1", "http://8.8.8.8", "http://d.example.com", "http://[2001:db8::1]"] {
            #expect(!DaemonAddress(text)!.isPrivateOrTailnet, "\(text)")
        }
        #expect(DaemonAddress("http://100.101.102.103")!.isTailnet)
        #expect(DaemonAddress("http://mini.tail1a2b.ts.net")!.isTailnet)
        #expect(!DaemonAddress("http://192.168.1.20")!.isTailnet)
        #expect(DaemonAddress("http://192.168.1.20")!.isPlainHTTP)
        #expect(!DaemonAddress("https://d.example.com")!.isPlainHTTP)
    }

    /// Review C10: a host that is a number in another form is not a private name. Each of these is plain HTTP to a
    /// host that may be public, so the app must ask before it pairs.
    @Test func aNumberThatIsAnAddressIsNotAPrivateName() {
        for text in ["http://134744072:3456", "http://0x8080808", "http://0X8080808:3456", "http://010.1.2.3:3456", "http://0x8.0x8.0x8.0x8",
                     "http://10.1", "http://203.0.113.9:3456"] {
            #expect(DaemonAddress(text)?.needsPlainHTTPWarning == true, "\(text)")
        }
        for text in ["http://mini:3456", "http://mini-2", "http://m1", "http://10.0.0.5", "http://192.168.1.20:3456"] {
            #expect(DaemonAddress(text)?.needsPlainHTTPWarning == false, "\(text)")
        }
        #expect(PairingLink(scanned: "http://203.0.113.9:3456/#code=ABCD-2345")?.address.needsPlainHTTPWarning == true)
    }

    @Test func theFirstLabelNamesTheMac() {
        #expect(DaemonAddress("http://mini.tail1a2b.ts.net:3456")!.firstLabel == "mini")
        #expect(DaemonAddress("http://192.168.1.20:3456")!.firstLabel == "192.168.1.20")
        #expect(DaemonAddress("http://mini:3456")!.firstLabel == "mini")
    }

    @Test func anAddressIsCodable() throws {
        let a = DaemonAddress("mini.tail1a2b.ts.net:3456")!
        #expect(try JSONDecoder().decode(DaemonAddress.self, from: JSONEncoder().encode(a)) == a)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(DaemonAddress.self, from: Data(#""   ""#.utf8)) }
    }

    @Test func pairingLinkRules() {
        let l = PairingLink(scanned: "http://mini.tail1a2b.ts.net:3456/#code=ABCD-2345")
        #expect(l?.address.url.absoluteString == "http://mini.tail1a2b.ts.net:3456");  #expect(l?.code == "ABCD2345")
        #expect(PairingLink.normalize(code: "abcd 2345") == "ABCD2345")
        #expect(PairingLink.normalize(code: "ABCD-234") == nil);  #expect(PairingLink.normalize(code: "ABCD-2340") == nil)   // 0 is not in the alphabet
        #expect(PairingLink(scanned: "https://example.com/") == nil)
    }

    @Test func moreCodeRules() {
        #expect(PairingLink.normalize(code: " abcd-2345 ") == "ABCD2345")
        #expect(PairingLink.normalize(code: "ABCDI234") == nil)          // I is not in the alphabet
        #expect(PairingLink.normalize(code: "ABCD23456") == nil)
        #expect(PairingLink(scanned: "http://mini:3456/#code=ZZZZ-2O22") == nil)   // O is not in the alphabet
        #expect(PairingLink(scanned: "not a link") == nil)
    }
}
