import Foundation
import Testing
@testable import DispatchKit

/// The userInfo of a notification with this `dispatch` object (as APNs gives it: JSON through Foundation).
private func userInfo(_ dispatch: String, aps: String = #"{"alert":{"title":"T","body":"B"}}"#) -> [AnyHashable: Any] {
    let json = #"{"aps":\#(aps),"dispatch":\#(dispatch)}"#
    return try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [AnyHashable: Any]
}

private func payload(_ dispatch: String) -> PushPayload { PushPayload(userInfo: userInfo(dispatch)) }

@Suite struct PushPayloadTests {
    @Test func whereATapGoes() {
        #expect(destination(for: payload(#"{"kind":"chat","i":412}"#)) == .chat(i: 412))
        #expect(destination(for: payload(#"{"kind":"chat"}"#)) == .chat(i: nil))
        // The daemon's web payload treats `notify` as a thread kind (push/note.ts THREAD_KINDS): a tap opens the thread.
        #expect(destination(for: payload(#"{"kind":"notify","i":413,"terminalId":"t1","sessionId":"s1"}"#)) == .threads(terminalId: "t1", sessionId: "s1"))
        #expect(destination(for: payload(#"{"kind":"notify","i":413}"#)) == .chat(i: 413))
        #expect(destination(for: payload(#"{"kind":"thread","terminalId":"t1","sessionId":"s1"}"#)) == .threads(terminalId: "t1", sessionId: "s1"))
        #expect(destination(for: payload(#"{"kind":"inbox","dropId":"d1"}"#)) == .inboxItem("d1"))
        #expect(destination(for: payload(#"{"kind":"inbox"}"#)) == .inbox)
        #expect(destination(for: payload(#"{"kind":"role","terminalId":"t2"}"#)) == .threads(terminalId: "t2"))
        #expect(destination(for: payload(#"{"kind":"share","terminalId":"t3","sessionId":"s3"}"#)) == .threads(terminalId: "t3", sessionId: "s3"))
        for k in ["account", "plugin", "hologram"] { #expect(destination(for: payload(#"{"kind":"\#(k)"}"#)) == .chat(i: nil)) }
        #expect(PushPayload(userInfo: ["aps": ["alert": "x"]]).kind == .unknown)
    }

    @Test func aMissingOrBadIdGoesToTheChatTail() {
        // A role push with no thread (group `account`), a thread kind with no id: the Chat tail.
        for k in ["thread", "role", "share", "notify"] { #expect(destination(for: payload(#"{"kind":"\#(k)"}"#)) == .chat(i: nil), "\(k)") }
        // Values of the wrong type or form are dropped, never trusted.
        #expect(payload(#"{"kind":"chat","i":"412"}"#).i == nil)
        #expect(payload(#"{"kind":"chat","i":-3}"#).i == nil)
        #expect(payload(#"{"kind":"chat","i":4.5}"#).i == nil)
        #expect(payload(#"{"kind":"thread","terminalId":"../../x"}"#).terminalId == nil)
        #expect(payload(#"{"kind":"thread","terminalId":""}"#).terminalId == nil)
        #expect(payload(#"{"kind":"inbox","dropId":42}"#).dropId == nil)
        #expect(destination(for: payload(#"{"kind":"inbox","dropId":"a/b"}"#)) == .inbox)
        #expect(payload(#"{"kind":"thread","terminalId":"\#(String(repeating: "a", count: 200))"}"#).terminalId == nil)
        // No `dispatch` object, or one that is not an object.
        #expect(PushPayload(userInfo: [:]) == PushPayload(kind: .unknown))
        #expect(PushPayload(userInfo: ["dispatch": "chat"]).kind == .unknown)
        #expect(PushPayload(userInfo: ["dispatch": ["kind": 3]]).kind == .unknown)
    }

    @Test func eachFieldIsRead() {
        let p = payload(#"{"kind":"notify","i":7,"terminalId":"t-1","sessionId":"3ed9dd5f-68cc","dropId":"d_1","url":"/chat"}"#)
        #expect(p == PushPayload(kind: .notify, i: 7, terminalId: "t-1", sessionId: "3ed9dd5f-68cc", dropId: "d_1", url: "/chat"))
    }

    /// Review F10h: the url is a path on the Mac: one leading "/", not "//" (a host of its own), no scheme, no "\\".
    @Test func theURLIsAPathOnTheMacOnly() {
        for good in ["/", "/chat", "/inbox?x=1", "/t/abc#top"] {
            #expect(payload(#"{"kind":"notify","url":"\#(good)"}"#).url == good, "\(good)")
        }
        for bad in ["//evil.example/x", "///x", "https://evil.example", "chat", "/\\\\evil.example", "/\\evil", " /chat", ""] {
            #expect(PushPayload(userInfo: ["dispatch": ["kind": "notify", "url": bad]]).url == nil, "\(bad)")
        }
    }

    @Test func environmentFromTheEntitlement() {
        #expect(APSEnvironment(entitlement: "development") == .sandbox)
        #expect(APSEnvironment(entitlement: "production") == .production)
        #expect(APSEnvironment(entitlement: "") == .production)
    }

    @Test func theBannerInTheForeground() {
        let chat = payload(#"{"kind":"chat","i":1}"#)
        let thread = payload(#"{"kind":"thread","terminalId":"t1","sessionId":"s1"}"#)
        let notice = payload(#"{"kind":"notify","terminalId":"t1","sessionId":"s1"}"#)
        let inbox = payload(#"{"kind":"inbox","dropId":"d1"}"#)
        // What the owner looks at shows no banner; any other place shows one.
        #expect(!showsBanner(chat, on: .chat))
        #expect(showsBanner(chat, on: .inbox))
        #expect(showsBanner(chat, on: .thread("t1")))
        #expect(showsBanner(chat, on: .other))
        #expect(!showsBanner(thread, on: .thread("t1")))
        #expect(!showsBanner(notice, on: .thread("t1")))
        #expect(showsBanner(notice, on: .thread("t2")))
        #expect(showsBanner(thread, on: .chat))
        #expect(!showsBanner(inbox, on: .inbox))
        #expect(showsBanner(inbox, on: .chat))
        #expect(showsBanner(PushPayload(kind: .unknown), on: .chat))
    }

    @Test func theTokenAsHex() {
        #expect(hexToken(Data([0xA1, 0xB2, 0x00, 0x0F])) == "a1b2000f")
    }
}
