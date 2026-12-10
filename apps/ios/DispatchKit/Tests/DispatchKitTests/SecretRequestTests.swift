import Foundation
import Testing
@testable import DispatchKit

/// Inbox → Send a secret: the request that `POST /api/plugins/previews/secrets` takes
/// (packages/core/src/routes/inbox-secrets.ts) and the record it answers.
@Suite struct SecretRequestTests {
    @Test func secretRequestRules() {
        // The web sends the project always, and the thread too when there is one (previews/web.js SendSecret).
        #expect(SecretRequest.make(name: " Stripe key ", value: "sk_x", projectId: "p1", threadId: nil)
                == .success(SecretRequest(name: "Stripe key", value: "sk_x", sessionId: "p1", terminalId: nil, allowReveal: false)))
        #expect(SecretRequest.make(name: "k", value: "v", projectId: "p1", threadId: "t1")
                == .success(SecretRequest(name: "k", value: "v", sessionId: "p1", terminalId: "t1", allowReveal: false)))
        #expect(SecretRequest.make(name: "k", value: "v", projectId: nil, threadId: "t1")
                == .success(SecretRequest(name: "k", value: "v", sessionId: nil, terminalId: "t1", allowReveal: false)))
        #expect(SecretRequest.make(name: "", value: "v", projectId: "p1", threadId: nil) == .failure(.nameMissing))
        #expect(SecretRequest.make(name: "   ", value: "v", projectId: "p1", threadId: nil) == .failure(.nameMissing))
        #expect(SecretRequest.make(name: String(repeating: "n", count: 101), value: "v", projectId: "p1", threadId: nil) == .failure(.nameTooLong))
        #expect(SecretRequest.make(name: "k", value: "", projectId: "p1", threadId: nil) == .failure(.valueMissing))
        #expect(SecretRequest.make(name: "k", value: String(repeating: "v", count: 64 * 1024 + 1), projectId: "p1", threadId: nil) == .failure(.valueTooLarge))
        #expect(SecretRequest.make(name: "k", value: "v", projectId: nil, threadId: nil) == .failure(.targetMissing))
        #expect(SecretRequest.make(name: "k", value: "v", projectId: "", threadId: "") == .failure(.targetMissing))
    }

    @Test func theLimitsCountAsTheDaemonDoes() {
        // JavaScript's `length`: UTF-16 code units. 64 KB exactly is allowed; an emoji is two units.
        #expect((try? SecretRequest.make(name: "k", value: String(repeating: "v", count: 64 * 1024), projectId: "p1", threadId: nil).get()) != nil)
        #expect(SecretRequest.make(name: "k", value: String(repeating: "\u{1F511}", count: 32 * 1024 + 1), projectId: "p1", threadId: nil) == .failure(.valueTooLarge))
        #expect((try? SecretRequest.make(name: String(repeating: "n", count: 100), value: "v", projectId: "p1", threadId: nil).get()) != nil)
        // The value is not trimmed: a space may be part of it.
        #expect((try? SecretRequest.make(name: "k", value: " v ", projectId: "p1", threadId: nil).get())?.value == " v ")
    }

    @Test func theBodyHasTheFieldsOfTheRoute() throws {
        let r = try SecretRequest.make(name: "k", value: "sk-test-EXAMPLE-not-a-key", projectId: "p1", threadId: "t1", allowReveal: true).get()
        let o = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(r)) as? [String: Any])
        #expect(Set(o.keys) == ["name", "value", "sessionId", "terminalId", "allowReveal"])
        #expect(o["allowReveal"] as? Bool == true)
        let p = try SecretRequest.make(name: "k", value: "v", projectId: "p1", threadId: nil).get()
        let q = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(p)) as? [String: Any])
        #expect(q["terminalId"] == nil)
        #expect(q["allowReveal"] as? Bool == false)
    }

    @Test func theRecordDecodesAndGivesTheLine() throws {
        let json = #"{"id":"7KQ2MX","sessionId":"p1","terminalId":null,"terminalLabel":null,"name":"Stripe key","allowReveal":false,"createdAt":"2026-12-09T14:41:00.000Z","expiresAt":"2026-12-10T14:41:00.000Z","usedAt":null,"usedBy":null,"usedByLabel":null,"usedTo":null,"state":"waiting"}"#
        let r = try JSONDecoder().decode(SecretRecord.self, from: Data(json.utf8))
        #expect(r.id == "7KQ2MX" && r.name == "Stripe key" && r.state == "waiting" && r.expiresAt == "2026-12-10T14:41:00.000Z")
        // previews/web.js: `The secret "<name>" is in my Inbox: <id>`.
        #expect(r.line == #"The secret "Stripe key" is in my Inbox: 7KQ2MX"#)
    }

    @Test func eachErrorHasAText() {
        for e in [SecretRequestError.nameMissing, .nameTooLong, .valueMissing, .valueTooLarge, .targetMissing] { #expect(!e.text.isEmpty) }
    }

    /// The web's field is an `<input type="password">`: its value sanitization strips CR and LF (the HTML standard,
    /// "strip newlines"), so a pasted value with a line break goes to the Mac with no line break. The phone sends the
    /// same. Other characters, tabs and spaces included, stay as they are (the value is not trimmed).
    @Test func aPastedValueLosesItsLineBreaksAsInTheWebField() {
        #expect(SecretRequest.fieldValue("sk-test-\nEXAMPLE\r\n-not-\ra-key") == "sk-test-EXAMPLE-not-a-key")
        #expect(SecretRequest.fieldValue(" a\tb ") == " a\tb ")
        #expect(SecretRequest.fieldValue("\n\r\n") == "")
        #expect(SecretRequest.fieldValue("caf\u{E9}\u{2028}x") == "caf\u{E9}\u{2028}x")
    }
}
