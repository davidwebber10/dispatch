import Foundation
import Testing
@testable import DispatchKit

@Suite struct AddressTests {
    /// Review 4, F1: a percent-encoded `@`, `/`, `?` or `#` in the host; a host that is too long; a port that overflows.
    @Test func anEncodedSignInTheHostIsRefused() {
        let refused = [
            "https://good.example%40evil.example",
            "good.example%40evil.example",
            "https://good.example%2Fevil",
            "https://good.example%3Fq=1",
            "https://good.example%23frag",
            "http://mini%2Etail1a2b.ts.net:3456",              // any % outside an IPv6 zone id
            "http://" + String(repeating: "a", count: 250) + ".com",
            String(repeating: "abcdefghi.", count: 26) + "com",
        ]
        for text in refused { #expect(DaemonAddress(text) == nil, "\(text)") }
        #expect(PairingLink(scanned: "https://good.example%40evil.example/#code=ABCD-2345") == nil)
        #expect(DaemonAddress.parse("http://mini:99999999999999999999") == .failure(.badPort))
        #expect(DaemonAddress.parse("https://d.example.com:99999999999999999999") == .failure(.badPort))
        // Still accepted: an IPv6 zone id, a host of 253 characters, a name in capitals (shown in lower case by the URL).
        #expect(DaemonAddress("http://[fe80::1%25en0]:3456") != nil)
        let host253 = String(repeating: "a", count: 63) + "." + String(repeating: "b", count: 63) + "." + String(repeating: "c", count: 63) + "." + String(repeating: "d", count: 61)
        #expect(host253.count == 253)
        #expect(DaemonAddress("http://\(host253)") != nil)
        #expect(DaemonAddress("http://\(host253)e") == nil)
        #expect(DaemonAddress("http://MINI.Tail1a2b.ts.net:3456") != nil)
        // A stored address (Codable) goes through the same door.
        let bad = Data(#""https://good.example%40evil.example""#.utf8)
        #expect((try? JSONDecoder().decode(DaemonAddress.self, from: bad)) == nil)
        #expect(DaemonAddress.parseFallback("https://good.example%40evil.example") == .failure(.noAddress))
    }

    /// Review 3, DA-1: a text that the system can read as another host than the one that the owner sees is refused.
    /// Review 5, R5-3: a host with `:` must be an IPv6 address that the system accepts, with a short zone id; the name
    /// rules (`.ts.net`, `.local`, `localhost`) are never read from a zone id.
    @Test func aHostWithAColonIsARealIPv6Address() {
        let refused = [
            "https://good.example%3A443", "http://a%3Ab", "a%3Ab", "a%3Ab:80",
            "http://[x:y.local]", "http://[x:evil.ts.net]:80", "http://[v1.fe80::a+en1]", "http://[vF.good.example:80]",
            "http://[::1%2540evil.example]", "http://[::1%25evil.ts.net]", "http://[2001:db8::1%25x.ts.net]",
            "http://[fe80::1%25en%200]", "http://[fe80::1%25a.b]", "http://[fe80::1%25]",
            "http://[fe80::1%25" + String(repeating: "a", count: 33) + "]",
        ]
        for t in refused {
            #expect(DaemonAddress(t) == nil, "\(t)")
            if case .success = DaemonAddress.parseFallback(t) { Issue.record("fallback accepted \(t)") }
        }
        for t in ["http://[fe80::1%25en0]:3456", "http://[::1]:3456", "::1", "fe80::1", "http://[fd7a:115c:a1e0::1]:3456",
                  "http://[fe80::1%25" + String(repeating: "a", count: 32) + "]"] {
            #expect(DaemonAddress(t) != nil, "\(t)")
        }
        #expect(DaemonAddress("http://[fe80::1%25en0]:3456")?.isPrivateOrTailnet == true)
        #expect(DaemonAddress("http://[2001:db8::1]")?.isTailnet == false)
        #expect(DaemonAddress("http://[2001:db8::1]")?.needsPlainHTTPWarning == true)
        if case .success = DaemonAddress.parseFallback("http://[fd7a:115c:a1e0::1]:3456") {} else { Issue.record("a Tailscale IPv6 fallback was refused") }
    }

    /// Review 5, R5-4: an IPv4 part has ASCII digits only. `+10.0.0.1` is a name to the system (it asks DNS): not
    /// private, so plain http asks first; `+100.64.0.1` is not a Tailscale address.
    @Test func anIPv4PartHasDigitsOnly() {
        for t in ["http://+10.0.0.1", "http://10.0.0.+1", "http://-0.0.0.1", "http://+100.64.0.1", "http://+192.168.1.2"] {
            guard let a = DaemonAddress(t) else { continue }        // refused is also safe
            #expect(a.isPrivateOrTailnet == false, "\(t)")
            #expect(a.isTailnet == false, "\(t)")
            #expect(a.needsPlainHTTPWarning, "\(t)")
        }
        #expect(DaemonAddress("http://10.0.0.1")?.isPrivateOrTailnet == true)
        #expect(DaemonAddress("http://100.64.0.1")?.isTailnet == true)
        #expect(DaemonAddress("http://192.168.1.2:3456")?.needsPlainHTTPWarning == false)
    }

    @Test func anAddressThatCanHideItsHostIsRefused() {
        let refused: [(String, AddressProblem)] = [
            (#"http://good.example.com\@evil.example.com"#, .noAddress),        // the backslash form
            (#"good.example.com\evil.example.com"#, .noAddress),
            ("user@mini.tail1a2b.ts.net:3456", .noAddress),
            ("https://user:pass@d.example.com", .noAddress),
            ("http://mini\u{202E}moc.example:3456", .noAddress),                // a direction mark inside the host
            ("http://mi\u{200E}ni:3456", .noAddress),
            ("http://mi\u{200B}ni.tail1a2b.ts.net:3456", .noAddress),         // a zero-width character
            ("mini\u{00AD}.local", .noAddress),                                 // a soft hyphen (default-ignorable)
            ("http://mini\u{0007}:3456", .noAddress),                           // a control character
            ("http://mini.tail1a2b.ts.net:3456?next=evil", .hasPath),           // a query
            ("http://mini.tail1a2b.ts.net:3456/?a=1", .hasPath),
            ("http://mini.tail1a2b.ts.net:3456#top", .hasPath),                 // a fragment
            ("https://d.example.com/#code=ABCD-2345", .hasPath),                // a link's fragment on a plain address
        ]
        for (text, problem) in refused {
            #expect(DaemonAddress.parse(text) == .failure(problem), "\(text.unicodeScalars.map { String($0.value, radix: 16) })")
        }
        // Each normal form still parses.
        #expect(DaemonAddress("https://d.example.com")?.url.absoluteString == "https://d.example.com")
        #expect(DaemonAddress("http://mini.tail1a2b.ts.net:3456")?.url.absoluteString == "http://mini.tail1a2b.ts.net:3456")
        #expect(DaemonAddress("mini.tail1a2b.ts.net:3456")?.url.absoluteString == "http://mini.tail1a2b.ts.net:3456")
        #expect(DaemonAddress("192.168.1.20:3456")?.url.absoluteString == "http://192.168.1.20:3456")
        #expect(DaemonAddress("http://[fd7a:115c:a1e0::1]:3456")?.url.absoluteString == "http://[fd7a:115c:a1e0::1]:3456")
        #expect(DaemonAddress("fd7a:115c:a1e0::1")?.url.absoluteString == "http://[fd7a:115c:a1e0::1]")
        // A pairing link with its code works; a link whose address hides its host does not.
        let link = PairingLink(scanned: "https://mini.tail1a2b.ts.net:3456/#code=ABCD-2345")
        #expect(link?.address.url.absoluteString == "https://mini.tail1a2b.ts.net:3456")
        #expect(link?.code == "ABCD2345")
        #expect(PairingLink(scanned: "http://good.example.com@evil.example.com/#code=ABCD-2345") == nil)
        #expect(PairingLink(scanned: #"http://good.example.com\@evil.example.com/#code=ABCD-2345"#) == nil)
        #expect(PairingLink(scanned: "http://mini.tail1a2b.ts.net:3456/?x=1#code=ABCD-2345") == nil)
        #expect(PairingInput.resolve(address: "http://mini:99999/#code=ABCD-2345", code: "") == .failure(.address(.badPort)))
    }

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

    @Test func anAddressDropsTheFragmentAndSpaces() {
        // Review 3, DA-1: a fragment on an address is refused; a pairing link gives the part before its `#code=`.
        #expect(DaemonAddress("  http://mini:3456/#code=ABCD-2345 ") == nil)
        #expect(DaemonAddress(PairingLink.addressPart(of: "  http://mini:3456/#code=ABCD-2345 "))?.url.absoluteString == "http://mini:3456")
        #expect(DaemonAddress("  http://mini:3456/some/page?x=1#code=ABCD-2345 ") == nil)                 // review C14: a path is refused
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

    /// Review C14: the forms of an address, as a table: the text, then the URL (nil: refused) or the problem.
    @Test func addressForms() {
        let ok: [(String, String)] = [
            ("[fd7a:115c::1]:3456", "http://[fd7a:115c::1]:3456"),
            ("fd7a:115c:a1e0::1", "http://[fd7a:115c:a1e0::1]"),
            ("http://[fd7a:115c::1]", "http://[fd7a:115c::1]"),
            ("mini.tail1a2b.ts.net.", "http://mini.tail1a2b.ts.net"),
            ("http://mini.tail1a2b.ts.net.:3456/", "http://mini.tail1a2b.ts.net:3456"),
            ("mini:65535", "http://mini:65535"),
        ]
        for (text, url) in ok { #expect(DaemonAddress.parse(text) == .success(DaemonAddress(url)!), "\(text)") }
        #expect(DaemonAddress("mini.tail1a2b.ts.net.")?.isTailnet == true)
        #expect(DaemonAddress("mini.tail1a2b.ts.net.")?.firstLabel == "mini")
        #expect(DaemonAddress("fd7a:115c:a1e0::1")?.isPrivateOrTailnet == true)
        let refused: [(String, AddressProblem)] = [
            ("http://example.com:99999", .badPort), ("mini:0", .badPort), ("mini:65536", .badPort),
            ("http://mini:3456/#code=ABCD-2345", .hasPath),          // review 3, DA-1: only PairingLink takes the fragment
            ("http://mini:3456/some/page", .hasPath), ("http://mini:3456/dispatch/#code=ABCD-2345", .hasPath), ("mini:3456?x=1", .hasPath),
            ("   ", .noAddress), ("ftp://mini", .noAddress), ("http://", .noAddress),
        ]
        for (text, problem) in refused { #expect(DaemonAddress.parse(text) == .failure(problem), "\(text)") }
        #expect(AddressProblem.hasPath.text == "Use the address only, with no path.")
        #expect(AddressProblem.badPort.text == "The port must be a number from 1 to 65535.")
        #expect(PairingInput.resolve(address: "http://mini:3456/dispatch", code: "ABCD-2345") == .failure(.address(.hasPath)))
        #expect(PairingInput.resolve(address: "http://mini:3456/dispatch/#code=ABCD-2345", code: "") == .failure(.address(.hasPath)))
    }

    /// Review C14: the code is read as the daemon reads it (pair-code.ts: upper case, each other sign left out).
    @Test func codeForms() {
        for c in ["abcd 2345", "ABCD-2345", "ABCD–2345", "ABCD—2345", "ABCD.2345", "ABCD 2345", " abcd-2345\n", "ABCD\u{00A0}2345", "ABCD2345", "abcd - 2345"] {
            #expect(PairingLink.normalize(code: c) == "ABCD2345", "[\(c)]")
        }
        for c in ["ABCD-234O", "ABCD-2341", "ABCD-234", "ＡＢＣＤ2345"] { #expect(PairingLink.normalize(code: c) == nil, "[\(c)]") }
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

    /// Review F3: a fallback address is https or a Tailscale address; any other is refused with one text.
    @Test func theFallbackAddressRule() {
        let ok = ["https://mac.example.com", "https://mac.example.com:8443", "https://192.168.1.20:3456", "mini.tail1a2b.ts.net:3456",
                  "http://mini.tail1a2b.ts.net:3456", "100.64.0.9:3456", "http://100.127.255.254:3456", "http://[fd7a:115c:a1e0::1]:3456",
                  "fd7a:115c:a1e0:ab12::9"]
        for t in ok {
            guard case .success = DaemonAddress.parseFallback(t) else { Issue.record("refused \(t)"); continue }
        }
        let refused = ["192.168.1.20:3456", "http://10.0.0.5:3456", "mini.local:3456", "mini:3456", "http://203.0.113.9:3456",
                       "http://mac.example.com", "http://100.128.0.1:3456", "http://[fd7a:115c:a1e1::1]:3456", "http://[fe80::1]:3456",
                       "localhost:3456", "http://ts.net.example.com:3456"]
        for t in refused { #expect(DaemonAddress.parseFallback(t) == .failure(.fallbackNotSafe), "\(t)") }
        // The same parser as the first address: its own reasons first.
        #expect(DaemonAddress.parseFallback("https://mac.example.com/dispatch") == .failure(.hasPath))
        #expect(DaemonAddress.parseFallback("   ") == .failure(.noAddress))
        #expect(AddressProblem.fallbackNotSafe.text == "A fallback address must use https or be a Tailscale address. A Wi-Fi address can belong to another machine on another network, and the app would send your sign-in there.")
    }
}
