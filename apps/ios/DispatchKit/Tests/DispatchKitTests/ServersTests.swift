import Foundation
import Testing
@testable import DispatchKit

@Suite struct ServersTests {
    // MARK: - The id rule

    @Test func anIdIsOneTo64LowerCaseLettersDigitsOrDashes() {
        for good in ["main", "a", "0f3c2a9e-1b2c-4d5e-8f90-123456789abc", String(repeating: "a", count: 64)] { #expect(ServerID.isValid(good), "\(good)") }
        for bad in ["", "Main", "a/b", "..", ".", "a.b", "a b", "a_b", "é", String(repeating: "a", count: 65), "a\n", "../main", "a%2f"] {
            #expect(!ServerID.isValid(bad), "\(bad)")
        }
    }

    @Test func aNewIdIsALowerCaseUUIDThatPassesTheRule() {
        let id = ServerID.make()
        #expect(ServerID.isValid(id))
        #expect(UUID(uuidString: id) != nil)
        #expect(id != ServerID.make())
    }

    // MARK: - The list

    @Test func noKeptListIsTheFirstServerOfAnInstall() {
        let l = ServerList(ids: nil, active: nil)
        #expect(l.ids == ["main"])
        #expect(l.active == "main")
        #expect(ServerList(ids: [], active: "x").ids == ["main"])
    }

    @Test func badIdsAndRepeatsAreDroppedAndAnUnknownActiveIsTheFirst() {
        let l = ServerList(ids: ["main", "../x", "main", "b-2", "B"], active: "zz")
        #expect(l.ids == ["main", "b-2"])
        #expect(l.active == "main")
        #expect(ServerList(ids: ["main", "b-2"], active: "b-2").active == "b-2")
        #expect(ServerList(ids: ["../x"], active: "../x").ids == ["main"])
    }

    @Test func addActivateAndRemove() {
        var l = ServerList(ids: nil, active: nil)
        var ok = l.add("b"); #expect(ok)
        ok = l.add("b"); #expect(!ok)               // once
        ok = l.add("B/../c"); #expect(!ok)          // the id rule
        ok = l.activate("b"); #expect(ok)
        ok = l.activate("nope"); #expect(!ok)
        #expect(l.active == "b")
        ok = l.remove("b"); #expect(ok)             // the active one goes: the first left is active
        #expect(l.active == "main")
        ok = l.remove("main"); #expect(!ok)         // never the last one
        #expect(l.ids == ["main"])
        ok = l.remove("gone"); #expect(!ok)
    }

    // MARK: - The name rule

    @Test func theNameIsTheOwnersThenTheServersThenTheFirstLabel() {
        #expect(ServerName.display(owner: "Studio", daemon: "Mac mini", address: "http://mini.tail.ts.net:3456") == "Studio")
        #expect(ServerName.display(owner: "  ", daemon: "Mac mini", address: "http://mini.tail.ts.net:3456") == "Mac mini")
        #expect(ServerName.display(owner: nil, daemon: nil, address: "http://mini.tail.ts.net:3456") == "mini")
        #expect(ServerName.display(owner: nil, daemon: "", address: "http://192.168.1.4:3456") == "192.168.1.4")
        #expect(ServerName.display(owner: nil, daemon: nil, address: nil) == "Server")
        #expect(ServerName.clean("  Office  ") == "Office")
        #expect(ServerName.clean(String(repeating: "x", count: 200))?.count == ServerName.maxLength)
        #expect(ServerName.clean("\n") == nil)
    }

    // MARK: - The same address

    @Test func theSameServerIsTheSameSchemeHostAndPort() throws {
        let a = try #require(DaemonAddress("http://Mini.tail.ts.net:3456"))
        #expect(a.sameServer(as: try #require(DaemonAddress("mini.tail.ts.net:3456"))))
        #expect(!a.sameServer(as: try #require(DaemonAddress("mini.tail.ts.net:3457"))))
        #expect(!a.sameServer(as: try #require(DaemonAddress("https://mini.tail.ts.net:3456"))))
        #expect(try #require(DaemonAddress("https://d.example.com")).sameServer(as: try #require(DaemonAddress("https://d.example.com:443"))))
        #expect(try #require(DaemonAddress("d.example.com")).sameServer(as: try #require(DaemonAddress("http://d.example.com:80"))))
    }

    @Test func anAddressInTheListIsRefusedWithTheNameOfItsServer() throws {
        let list = [KnownServer(id: "main", name: "Mac mini", address: "http://mini.tail.ts.net:3456"),
                    KnownServer(id: "b", name: "Studio", address: "https://studio.example.com")]
        #expect(ServerAdding.existing(try #require(DaemonAddress("MINI.tail.ts.net:3456")), in: list) == "Mac mini")
        #expect(ServerAdding.existing(try #require(DaemonAddress("https://studio.example.com:443")), in: list) == "Studio")
        #expect(ServerAdding.existing(try #require(DaemonAddress("other.example.com")), in: list) == nil)
        // Its own address (a pairing again of that server) is not a repeat.
        #expect(ServerAdding.existing(try #require(DaemonAddress("mini.tail.ts.net:3456")), in: list, except: "main") == nil)
        #expect(ServerAdding.alreadyAddedText("Studio") == "This server is in the app already, as Studio.")
    }

    // MARK: - The routing of a notification

    /// The vector of the daemon's test (packages/core src/push/note.test.ts, PUSH_TAG_VECTOR).
    static let vector = (cookie: "v2.iphone-0001.IHAai-M55hC91vjqO1kFP1GfcV7SS1VoP1iIBjswIfo", tag: "5120eae66ed604708a6cb73150e4ddc3")

    @Test func theTagIsTheDaemonsTag() {
        #expect(PushFromTag.make(cookieValue: Self.vector.cookie) == Self.vector.tag)
        #expect(PushFromTag.make(cookieValue: "not-a-cookie") == nil)
        // Another device id in the same cookie shape: another tag.
        #expect(PushFromTag.make(cookieValue: "v2.iphone-0002.IHAai-M55hC91vjqO1kFP1GfcV7SS1VoP1iIBjswIfo") != Self.vector.tag)
    }

    @Test func aTagThatOneServerMakesPicksThatServer() throws {
        let a = try #require(PushFromTag.make(cookieValue: "v2.device-aaaa.SIGA"))
        let b = try #require(PushFromTag.make(cookieValue: "v2.device-bbbb.SIGB"))
        let servers = [PushServerCandidate(id: "main", tag: a), PushServerCandidate(id: "b", tag: b)]
        #expect(pushServer(from: b, servers: servers) == .server("b"))
        #expect(pushServer(from: a, servers: servers) == .server("main"))
        #expect(pushServer(from: String(repeating: "0", count: 32), servers: servers) == .none)   // a wrong tag
        #expect(pushServer(from: nil, servers: servers) == .none)               // an older daemon, several servers
        #expect(pushServer(from: nil, servers: [servers[0]]) == .server("main"))   // one server: as before
        #expect(pushServer(from: b, servers: [servers[0]]) == .none)            // a tag, but not this server's
        #expect(pushServer(from: a, servers: [servers[0], PushServerCandidate(id: "c", tag: a)]) == .none)   // two: none
        #expect(pushServer(from: a, servers: [PushServerCandidate(id: "main", tag: nil), servers[1]]) == .none)   // no credential
    }

    /// Review 2, N11: a letter that draws nothing (and every other default-ignorable code point) goes, so "Mac mini"
    /// with an invisible tail is the same name.
    @Test func invisibleCharactersThatAreLettersGo() {
        for invisible in ["\u{3164}", "\u{115F}", "\u{1160}", "\u{FFA0}", "\u{FE0F}", "\u{180E}", "\u{E0041}"] {
            #expect(ServerName.clean("Mac mini" + invisible) == "Mac mini", "\(invisible.unicodeScalars.first!.value)")
            #expect(ServerName.clean("Mac" + invisible + " mini") == "Mac mini")
            #expect(ServerName.isTaken("Mac mini" + invisible, by: [KnownServer(id: "main", name: "Mac mini", address: nil)], except: "b"))
        }
        #expect(ServerName.clean("\u{3164}\u{3164}") == nil)
    }

    /// Review 3, G1: emoji sequences stay whole; the same marks next to letters still go.
    /// Review 4, F7: two names that look the same have one key, so the second one is refused as a duplicate.
    @Test func namesThatLookTheSameHaveOneKey() {
        let pairs: [(String, String)] = [
            ("Mac \u{1F600}", "Mac \u{1F600}\u{FE0F}"),
            ("Mac \u{1F600}", "Mac \u{1F600}\u{200D}"),
            ("Mac \u{1F600}", "Mac \u{1F600}\u{E0061}\u{E007F}"),
            ("Studio \u{2764}", "Studio \u{2764}\u{FE0F}"),
            ("Mac \u{1F600}", "Mac \u{1F600}\u{FE0F}\u{200D}"),
        ]
        for (a, b) in pairs {
            #expect(ServerName.key(a) == ServerName.key(b), "\(b.unicodeScalars.map { String($0.value, radix: 16) })")
            #expect(ServerName.isTaken(b, by: [KnownServer(id: "main", name: a, address: nil)], except: "b"))
        }
        // The display keeps the joiners inside an emoji.
        #expect(ServerName.clean("Studio \u{2764}\u{FE0F}") == "Studio \u{2764}\u{FE0F}")
    }

    @Test func emojiSequencesStayWhole() {
        let heart = "\u{2764}\u{FE0F}", keycap = "1\u{FE0F}\u{20E3}"
        let scotland = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"
        let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"
        for e in [heart, keycap, scotland, family] {
            #expect(ServerName.clean("Studio " + e) == "Studio " + e, "\(e.unicodeScalars.map { String($0.value, radix: 16) })")
            #expect(ServerName.clean("Studio " + e)?.count == 8)
        }
        #expect(ServerName.clean("Mac mini\u{200D}") == "Mac mini")
        #expect(ServerName.clean("Mac mini\u{3164}") == "Mac mini")
        #expect(ServerName.clean("Mac\u{FE0F} mini") == "Mac mini")
        #expect(ServerName.clean("Mac 1\u{FE0F}") == "Mac 1")
        #expect(ServerName.isTaken("Mac mini\u{200D}", by: [KnownServer(id: "main", name: "Mac mini", address: nil)], except: "b"))
    }

    /// Review 3, A1: a notification's title is one clean line.
    @Test func aNotificationTitleIsOneCleanLine() {
        #expect(ServerName.cleanLine("Build done \u{B7} 09:14\nThis reply goes to Mac mini", limit: 120) == "Build done \u{B7} 09:14 This reply goes to Mac mini")
        #expect(ServerName.cleanLine("\u{202E}evil\u{200B} title", limit: 120) == "evil title")
        #expect(ServerName.cleanLine("\u{200B}\u{3164} \n", limit: 120) == nil)
        #expect(ServerName.cleanLine(String(repeating: "a", count: 300), limit: 120)?.count == 120)
    }

    /// Review A2 (missing tests): which delivered notifications are a server's. A tagged one is the server's only with
    /// its own tag; an untagged one only when the app has one server.
    @Test func anOriginOwnsOnlyItsOwnNotifications() throws {
        let a = try #require(PushFromTag.make(cookieValue: "v2.device-aaaa.SIGA"))
        let b = try #require(PushFromTag.make(cookieValue: "v2.device-bbbb.SIGB"))
        let mine = PushOrigin(tag: a, sole: false)
        #expect(mine.owns(threadId: "chat", group: "chat", from: a))
        #expect(mine.owns(threadId: "\(a.prefix(8)):chat", group: "chat", from: a))
        #expect(!mine.owns(threadId: "chat", group: "chat", from: b))
        #expect(!mine.owns(threadId: "\(b.prefix(8)):chat", group: "chat", from: b))
        #expect(!mine.owns(threadId: "chat", group: "chat", from: nil), "an untagged one with two servers")
        #expect(!mine.owns(threadId: "inbox", group: "chat", from: a), "another group")
        #expect(PushOrigin(tag: a, sole: true).owns(threadId: "chat", group: "chat", from: nil))
        #expect(PushOrigin.single.owns(threadId: "chat", group: "chat", from: nil))
        #expect(!PushOrigin(tag: nil, sole: false).owns(threadId: "chat", group: "chat", from: a), "no credential now")
    }

    /// Review A2: at each foreground the notifications of a tag that no server makes go; untagged ones stay.
    @Test func aTagThatNoServerMakesIsStray() throws {
        let a = try #require(PushFromTag.make(cookieValue: "v2.device-aaaa.SIGA"))
        let b = try #require(PushFromTag.make(cookieValue: "v2.device-bbbb.SIGB"))
        #expect(!PushOrigin.isStray(from: a, knownTags: [a, b]))
        #expect(PushOrigin.isStray(from: b, knownTags: [a]))
        #expect(PushOrigin.isStray(from: a, knownTags: []))
        #expect(!PushOrigin.isStray(from: nil, knownTags: [a]))
    }

    /// Review A1: B's daemon knows A's device id (it is not a secret), but not A's cookie: no form of that id routes to A.
    @Test func anotherServerCannotNameThisServer() throws {
        let a = try #require(PushFromTag.make(cookieValue: "v2.device-aaaa.SIGA"))
        let servers = [PushServerCandidate(id: "main", tag: a), PushServerCandidate(id: "b", tag: PushFromTag.make(cookieValue: "v2.device-bbbb.SIGB"))]
        for forged in ["device-aaaa", "v2.device-aaaa", PushFromTag.make(cookieValue: "v2.device-aaaa.SIGB")!, a.uppercased()] {
            #expect(pushServer(from: forged, servers: servers) != .server("main"), "\(forged)")
        }
    }

    @Test func thePayloadsTagMustBe32LowerCaseHex() {
        func payload(_ from: String) -> PushPayload {
            let json = #"{"aps":{},"dispatch":{"kind":"chat","from":\#(from)}}"#
            return PushPayload(userInfo: try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [AnyHashable: Any])
        }
        #expect(payload("\"\(Self.vector.tag)\"").from == Self.vector.tag)
        for bad in [#""..""#, #""""#, #"12"#, #"true"#, "\"\(Self.vector.tag.uppercased())\"", "\"\(Self.vector.tag)0\"", "\"\(Self.vector.tag.dropLast())\""] {
            #expect(payload(bad).from == nil, "\(bad)")
        }
    }

    // MARK: - The last server

    @Test func theNodeAndTheRegistrationGoOnlyWithTheLastServer() {
        struct Locked: Error {}
        #expect(LastServerRule.isLast(otherCredentials: []))
        #expect(LastServerRule.isLast(otherCredentials: [{ nil }, { nil }]))
        #expect(!LastServerRule.isLast(otherCredentials: [{ nil }, { "v2.x" }]))
        #expect(!LastServerRule.isLast(otherCredentials: [{ throw Locked() }]))   // a locked Keychain keeps them
    }

    /// Review 1, finding 3: the clean rule of a name.
    @Test func aNameLosesControlDirectionAndLineCharacters() {
        #expect(ServerName.clean("Mac\u{202E}inim") == "Macinim")               // a right-to-left override
        #expect(ServerName.clean("Mac\u{200B} mini") == "Mac mini")             // a zero-width space
        #expect(ServerName.clean("Mac\nmini") == "Mac mini")                    // review 3, A1: a newline is a word break
        #expect(ServerName.clean("Mac\u{2028}mini") == "Mac mini")              // the line separator
        #expect(ServerName.clean("Mac\u{2029}mini") == "Mac mini")              // the paragraph separator
        #expect(ServerName.clean("Mac   \t mini") == "Mac mini")
        #expect(ServerName.clean("\u{202E}\u{200B}") == nil)
        #expect(ServerName.cleanDaemon(String(repeating: "y", count: 80))?.count == ServerName.daemonMaxLength)
        #expect(ServerName.cleanDaemon("Mac mini   ") == "Mac mini")
    }

    /// Review 1, finding 3: names are compared in one form (NFKC, case, width, white space).
    @Test func twoNamesThatReadTheSameAreTheSameName() {
        let list = [KnownServer(id: "main", name: "Mac mini", address: nil)]
        for n in ["mac mini", "MAC  MINI", "\u{FF2D}\u{FF41}\u{FF43} mini", "Mac\u{200B} mini", " Mac mini "] {
            #expect(ServerName.isTaken(n, by: list, except: "b"), "\(n)")
        }
        #expect(!ServerName.isTaken("Mac mini", by: list, except: "main"))
        #expect(!ServerName.isTaken("Mac mini 2", by: list, except: "b"))
    }

    @Test func aNewServerGetsAFreeName() {
        let list = [KnownServer(id: "main", name: "Mac mini", address: nil), KnownServer(id: "b", name: "Mac mini 2", address: nil)]
        #expect(ServerName.unique("Mac mini", among: list, except: "c") == "Mac mini 3")
        #expect(ServerName.unique("Studio", among: list, except: "c") == "Studio")
        #expect(ServerName.unique("MAC MINI", among: list, except: "main") == "MAC MINI")
        #expect(ServerName.unique(String(repeating: "z", count: 60), among: [KnownServer(id: "a", name: String(repeating: "z", count: 60), address: nil)], except: "c").count <= ServerName.maxLength)
    }
}
