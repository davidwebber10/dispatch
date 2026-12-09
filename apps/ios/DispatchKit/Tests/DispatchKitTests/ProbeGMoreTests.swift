import Testing
import Foundation
@testable import DispatchKit

/// The probes of review G8 and G9: hidden characters, the cut of long lists, the host line and the disk name.
@Suite struct ProbeGMore {
    // MARK: G8 hidden characters

    @Test func aDirectionCharacterIsFound() {
        let c = "ls \u{202E}txt.exe"
        #expect(InboxHidden.has(c))
        #expect(InboxHidden.pieces(c) == [.text("ls "), .mark("<U+202E>"), .text("txt.exe")])
    }

    @Test func aTabAndANewlineAreNotHidden() {
        #expect(!InboxHidden.has("a\tb"))
        #expect(InboxHidden.pieces("make\n  test") == [.text("make"), .lineBreak, .text("  test")])
    }

    @Test func controlAndFormatCharactersAreFound() {
        for s in ["a\u{0}b", "a\u{1B}[2Kb", "a\rb", "a\u{7F}b", "a\u{200B}b", "a\u{2066}b", "a\u{061C}b", "a\u{FEFF}b", "a\u{2028}b"] {
            #expect(InboxHidden.has(s), "U+\(String(s.unicodeScalars.dropFirst().first!.value, radix: 16, uppercase: true))")
        }
        #expect(!InboxHidden.has("café ünïcödé 日本 👍🏽"))
        #expect(InboxHidden.pieces("a\u{1B}b") == [.text("a"), .mark("<U+001B>"), .text("b")])
    }

    @Test func anItemWithHiddenCharactersIsFoundInEachPlace() {
        func drop(_ k: InboxKind, commands: [String]? = nil, steps: [InboxStep]? = nil, url: String? = nil, files: [InboxFile] = []) -> InboxDrop {
            InboxDrop(id: "d", threadId: nil, threadTitle: nil, projectId: nil, projectName: nil, title: "t", note: nil, kind: k, createdAt: "",
                      read: false, files: files, text: nil, url: url, commands: commands, cwd: nil, language: nil, steps: steps, secret: nil)
        }
        #expect(InboxHidden.has(drop(.command, commands: ["ok", "rm \u{202E}x"])))
        #expect(InboxHidden.has(drop(.steps, steps: [InboxStep(text: "Run", command: "a\u{200B}b")])))
        #expect(InboxHidden.has(drop(.link, url: "https://a\u{202E}.com")))
        #expect(InboxHidden.has(drop(.files, files: [InboxFile(id: "f", name: "x\u{202E}gnp.exe", size: 1, type: "", url: "")])))
        #expect(!InboxHidden.has(drop(.command, commands: ["make test"])))
        #expect(InboxHidden.warning == "This command has hidden characters. Read it before you run it.")
    }

    @Test func aCommandListIsCut() {
        let cut = InboxItem.cut(Array(0..<75), max: InboxItem.commandsMax)
        #expect(cut.shown == Array(0..<50) && cut.more == 25)
        #expect(InboxItem.moreText(25) == "+25 more")
        #expect(InboxItem.cut([1, 2], max: 50).more == 0)
        #expect(InboxItem.commandsMax == 50 && InboxItem.stepsMax == 30 && InboxItem.filesMax == 20)
    }

    // MARK: G9a the host line

    private func host(_ s: String) -> String? { InboxItem.httpURL(s).map(InboxItem.host(of:)) }

    @Test func aNonASCIIHostShowsAsPunycode() {
        #expect(host("https://bücher.example/x") == "xn--bcher-kva.example")
        #expect(host("https://аpple.com") == "xn--pple-43d.com", "a Cyrillic a looks like a Latin a")
        #expect(host("https://例え.テスト") == "xn--r8jz45g.xn--zckzah")
        #expect(host("https://Example.COM") == "example.com")
    }

    @Test func anIPv6HostHasBrackets() {
        #expect(host("http://[::1]:8080/") == "[::1]:8080")
        #expect(host("https://[2001:db8::1]/") == "[2001:db8::1]")
    }

    @Test func theDefaultPortIsNotShown() {
        #expect(host("https://example.com:443/") == "example.com")
        #expect(host("http://example.com:80/") == "example.com")
        #expect(host("https://example.com:8443/") == "example.com:8443")
        #expect(host("http://example.com:443/") == "example.com:443")
    }

    @Test func punycodeMatchesRFC3492() {
        #expect(Punycode.encode("bücher") == "bcher-kva")
        #expect(Punycode.encode("ü") == "tda")
        #expect(Punycode.encode("例え") == "r8jz45g")
    }
}
