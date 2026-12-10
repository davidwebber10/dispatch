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

    @Test func aDeviceThatOneServerHasPicksThatServer() {
        let servers = [PushServerCandidate(id: "main", devices: ["dev-a"]), PushServerCandidate(id: "b", devices: ["dev-b", "dev-b2"])]
        #expect(pushServer(device: "dev-b2", servers: servers) == .server("b"))
        #expect(pushServer(device: "dev-a", servers: servers) == .server("main"))
        #expect(pushServer(device: "dev-x", servers: servers) == .none)           // no server has it
        #expect(pushServer(device: nil, servers: servers) == .none)               // an older daemon, several servers
        #expect(pushServer(device: "", servers: servers) == .none)
        #expect(pushServer(device: nil, servers: [servers[0]]) == .server("main"))   // one server: as before
        #expect(pushServer(device: "dev-x", servers: [servers[0]]) == .none)      // named, but not this one
        // Two servers that claim the same device: none (equality picks one server or nothing).
        #expect(pushServer(device: "dev-a", servers: [servers[0], PushServerCandidate(id: "c", devices: ["dev-a"])]) == .none)
    }

    @Test func thePayloadsDeviceIsCheckedByTheIdRule() {
        func payload(_ device: String) -> PushPayload {
            let json = #"{"aps":{},"dispatch":{"kind":"chat","device":\#(device)}}"#
            return PushPayload(userInfo: try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [AnyHashable: Any])
        }
        #expect(payload(#""dev-a1""#).device == "dev-a1")
        for bad in [#""..""#, #""a/b""#, #""""#, #"12"#, #"true"#, "\"\(String(repeating: "x", count: 129))\"", #""a b""#] {
            #expect(payload(bad).device == nil, "\(bad)")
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
}
